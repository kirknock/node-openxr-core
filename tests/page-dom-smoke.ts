/**
 * The page around the canvas (platform/page-dom.ts and what it installs),
 * headless and without network:
 *
 *   Worker:      a blob: worker answers a message and gets a transferred buffer;
 *                it sees no Node globals; importScripts of an https URL is
 *                served by the page's mirror (offline here), as is the page's
 *                own fetch() of it; a module worker
 *                imports its file: script and what it imports; a worker's fetch
 *                resolves relative URLs and goes through the mirror
 *   FileReader:  readAsArrayBuffer / readAsText / readAsDataURL, onload with event.target
 *   <script>:    a classic inline script (one probing for Node sees a web page,
 *                its var and function still globals) and a module script (importing a
 *                file: module) appended to <head> run, then fire onload; a
 *                failing one fires onerror
 *   elements:    a <span> has attributes and a zero getBoundingClientRect;
 *                one line of inline content lays out as Babylon measures a
 *                font (text from the font's ascent and descent, an inline-block
 *                aligned to the line's bottom or baseline);
 *                getElementsByTagName("head") is <head>
 *   rAF:         a global requestAnimationFrame when no XR pump is installed
 *   others:      PointerEvent, screen.orientation, OffscreenCanvas (2D)
 *   images:      createImageBitmap's result is an ImageBitmap (instanceof);
 *                createElement("img") loads; a 2D context draws it and an ImageBitmap;
 *                a WebP decodes to exact unpremultiplied RGBA (a pixel of alpha 10
 *                keeps its colour: Babylon's SOG splats keep data in alpha) and
 *                loads through <img>, from a data: or a blob: URL; an SVG
 *                <img> is rasterized at its intrinsic size
 *   fonts:       "Arial" on a 2D canvas measures as fontconfig's match for it
 *                (Liberation Sans here), as in a browser on Linux
 *   canvas:      the renderers' canvas is an EventTarget: a PointerEvent a page
 *                dispatches on it reaches a listener, with the canvas as target,
 *                and so does a KeyboardEvent
 *   XHR:         a blob: URL answers with the blob's bytes; a revoked one is a
 *                network error
 *   tree:        insertBefore, firstChild, cloneNode(true), remove, body.querySelector (lil-gui, Babylon GUI and
 *                Babylon's loading screen build their elements with them);
 *                getComputedStyle; HTMLCanvasElement exists (instanceof works)
 *   transitions: an opacity transition ends with transitionend on window,
 *                whose target is the element (Babylon's hideLoadingUI)
 *   overlays:    an SVG data: <img> whose colours come from <style> classes
 *                renders in them; paintPageOverlay paints the body's
 *                elements: a grey full-page box, the SVG centred over it
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installBrowserGlobals } from "../src/platform/browser-env.js";
import { installCanvas2d } from "../src/platform/canvas-2d.js";
import { createHeadlessCanvas } from "../src/platform/headless-canvas.js";
import { decodeImage, installImagePolyfills } from "../src/platform/image-polyfill.js";
import { configureMirror, writeMirror } from "../src/platform/mirror.js";
import { installPageDom } from "../src/platform/page-dom.js";
import { paintPageOverlay } from "../src/platform/page-paint.js";
import { installXmlHttpRequest } from "../src/platform/xhr.js";

function fail(msg: string): never {
  console.error(`PAGE-DOM SMOKE: FAIL (${msg})`);
  process.exit(1);
}

type Any = Record<string, any>;

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what}: timed out`)), 5000))]);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "page-dom-smoke-"));
  try {
    configureMirror({ dir: join(dir, "mirror"), mode: "offline" });
    installBrowserGlobals();
    installCanvas2d();
    await installPageDom(320, 200);
    const G = globalThis as unknown as Any;

    // Worker: blob URL, message round trip, transfer list.
    const source = `self.onmessage = (e) => { const a = new Float32Array(e.data.buffer); self.postMessage({ sum: a.reduce((x, y) => x + y, 0), cjs: [typeof module, typeof exports, typeof require, typeof process].join(","), buffer: a.buffer }, [a.buffer]); };`;
    const worker = new G.Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    const buffer = new Float32Array([1, 2, 3.5]).buffer;
    const reply = await withTimeout(
      new Promise<Any>((resolve) => {
        worker.onmessage = (e: Any) => resolve(e.data);
        worker.postMessage({ buffer }, [buffer]);
      }),
      "Worker",
    );
    worker.terminate();
    if (reply.sum !== 6.5 || reply.buffer.byteLength !== 12) fail(`Worker answered ${JSON.stringify(reply)}`);
    // No Node globals, as in a browser worker: UMD takes its global branch, Emscripten its worker path.
    if (reply.cjs !== "undefined,undefined,undefined,undefined") fail(`the worker sees Node globals (module, exports, require, process: ${reply.cjs})`);
    console.log("[page-dom] Worker: ok");

    // importScripts(https://...) goes through the mirror, as the page's own requests do.
    await writeMirror(new URL("https://scripts.example.test/lib.js"), new TextEncoder().encode("self.libAnswer = 42;"));
    const importer = new G.Worker(
      URL.createObjectURL(new Blob(['self.onmessage = () => { importScripts("https://scripts.example.test/lib.js"); self.postMessage(self.libAnswer); };'])),
    );
    const imported = await withTimeout(
      new Promise<unknown>((resolve, reject) => {
        importer.onmessage = (e: Any) => resolve(e.data);
        importer.onerror = (e: Any) => reject(new Error(e.message));
        importer.postMessage(0);
      }),
      "Worker importScripts",
    );
    importer.terminate();
    if (imported !== 42) fail(`importScripts from the mirror gave ${String(imported)}`);
    console.log("[page-dom] Worker importScripts through the mirror: ok");

    // The page's fetch() of an https URL goes through the mirror too (offline here).
    const fetched = await withTimeout((async () => await (await G.fetch("https://scripts.example.test/lib.js")).text())(), "page fetch");
    if (!String(fetched).includes("libAnswer")) fail(`the page's fetch through the mirror gave ${String(fetched)}`);
    console.log("[page-dom] page fetch through the mirror: ok");

    // A module worker (Babylon's USD importer): an ES module with a relative import and import.meta.
    writeFileSync(join(dir, "answer.mjs"), "export const answer = 7;");
    writeFileSync(
      join(dir, "module-worker.mjs"),
      'import { answer } from "./answer.mjs"; self.onmessage = async () => { const near = await (await fetch("answer.mjs")).text(); ' +
        'const remote = await (await fetch("https://scripts.example.test/lib.js")).text(); ' +
        'self.postMessage(answer * 6 + "|" + import.meta.url.endsWith("module-worker.mjs") + "|" + near.includes("answer") + "|" + remote.includes("libAnswer") + "|" + location.pathname.endsWith("/module-worker.mjs")); };',
    );
    const moduleWorker = new G.Worker(pathToFileURL(join(dir, "module-worker.mjs")).href, { type: "module" });
    const moduleReply = await withTimeout(
      new Promise<unknown>((resolve, reject) => {
        moduleWorker.onmessage = (e: Any) => resolve(e.data);
        moduleWorker.onerror = (e: Any) => reject(new Error(e.message));
        moduleWorker.postMessage(0);
      }),
      "module Worker",
    );
    moduleWorker.terminate();
    if (moduleReply !== "42|true|true|true|true") fail(`a module worker answered ${String(moduleReply)} (import, import.meta, relative fetch, fetch through the mirror, location.pathname)`);
    console.log("[page-dom] module Worker: ok");

    // FileReader, its handlers reading event.target.result.
    const read = (how: string): Promise<unknown> =>
      withTimeout(
        new Promise((resolve, reject) => {
          const reader = new G.FileReader();
          reader.onload = (e: Any) => resolve(e.target.result);
          reader.onerror = () => reject(new Error(`FileReader ${how} failed`));
          reader[how](new Blob(["hello"], { type: "text/plain" }));
        }),
        `FileReader ${how}`,
      );
    const bytes = (await read("readAsArrayBuffer")) as ArrayBuffer;
    if (bytes.byteLength !== 5) fail(`readAsArrayBuffer: ${bytes.byteLength} bytes`);
    if ((await read("readAsText")) !== "hello") fail("readAsText");
    if ((await read("readAsDataURL")) !== "data:text/plain;base64,aGVsbG8=") fail("readAsDataURL");
    console.log("[page-dom] FileReader: ok");

    // <script> elements appended to <head>.
    const append = (setup: (script: Any) => void): Promise<string> =>
      withTimeout(
        new Promise((resolve) => {
          const script = G.document.createElement("script");
          setup(script);
          script.onload = () => resolve("load");
          script.onerror = () => resolve("error");
          G.document.getElementsByTagName("head")[0].appendChild(script);
        }),
        "script",
      );
    if ((await append((s) => (s.innerText = "globalThis.__classicRan = 41 + 1;"))) !== "load" || G.__classicRan !== 42) fail("classic inline script");
    // A script that probes for Node (Emscripten) sees a web page; its top-level var is still a global.
    const probe = "var __probedEnv = typeof process == 'object' && typeof process.versions == 'object' ? 'node' : typeof require; function __probeFn() { return typeof process; }";
    if ((await append((s) => (s.innerText = probe))) !== "load" || G.__probedEnv !== "undefined" || G.__probeFn?.() !== "undefined") {
      fail(`a classic script probing for Node saw ${String(G.__probedEnv)} / ${String(G.__probeFn?.())}`);
    }
    const moduleFile = join(dir, "answer.mjs");
    writeFileSync(moduleFile, "export default 7;");
    const moduleCode = `import answer from ${JSON.stringify(pathToFileURL(moduleFile).href)}; globalThis.__moduleRan = answer * 6;`;
    const outcome = await append((s) => {
      s.setAttribute("type", "module");
      s.innerText = moduleCode;
    });
    if (outcome !== "load" || G.__moduleRan !== 42) fail(`module script: ${outcome}, ${G.__moduleRan}`);
    if ((await append((s) => (s.innerText = "throw new Error('expected');"))) !== "error") fail("a failing script fired no onerror");
    console.log("[page-dom] <script>: ok");

    // Elements.
    const span = G.document.createElement("span");
    span.setAttribute("type", "x");
    if (span.getAttribute("type") !== "x" || span.getBoundingClientRect().width !== 0) fail("element stub");

    // Babylon's GetFontOffsetFromDom: "Hg" beside a zero-height inline-block, aligned bottom, then baseline.
    const text = G.document.createElement("span");
    text.textContent = "Hg";
    text.style.font = "20px Arial";
    const block = G.document.createElement("div");
    Object.assign(block.style, { display: "inline-block", width: "1px", height: "0px", verticalAlign: "bottom" });
    const line = G.document.createElement("div");
    line.appendChild(text);
    line.appendChild(block);
    const fontHeight = block.getBoundingClientRect().top - text.getBoundingClientRect().top;
    block.style.verticalAlign = "baseline";
    const fontAscent = block.getBoundingClientRect().top - text.getBoundingClientRect().top;
    const measure = G.document.createElement("canvas").getContext("2d");
    measure.font = "20px Arial";
    const metrics = measure.measureText("Hg");
    const ascent = Math.round(metrics.fontBoundingBoxAscent);
    const descent = Math.round(metrics.fontBoundingBoxDescent);
    if (fontAscent !== ascent || fontHeight !== ascent + descent) {
      fail(`a line of "Hg" at 20px Arial measured ascent ${fontAscent}, height ${fontHeight}; the font has ${ascent} + ${descent}`);
    }
    if (G.document.getElementsByTagName("head")[0] !== G.document.head) fail("getElementsByTagName(head)");
    console.log("[page-dom] elements: ok");

    // Headless rAF and the others.
    const time = await withTimeout(new Promise<number>((resolve) => G.requestAnimationFrame(resolve)), "requestAnimationFrame");
    if (typeof time !== "number") fail("requestAnimationFrame");
    const pointer = new G.PointerEvent("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 10 });
    if (pointer.pointerId !== 3 || pointer.pointerType !== "touch" || pointer.offsetX !== 10) fail("PointerEvent");
    if (G.screen.orientation.angle !== 0) fail("screen.orientation");
    const offscreen = new G.OffscreenCanvas(8, 4);
    if (offscreen.getContext("2d") === null || offscreen.getContext("webgl2") !== null) fail("OffscreenCanvas contexts");
    const blob = (await offscreen.convertToBlob()) as Blob;
    if (blob.type !== "image/png" || blob.size === 0) fail("OffscreenCanvas.convertToBlob");
    console.log("[page-dom] rAF, PointerEvent, screen, OffscreenCanvas: ok");

    // createImageBitmap's result is an ImageBitmap, as Babylon's .env upload checks.
    installImagePolyfills();
    installXmlHttpRequest();
    const decoded = await G.createImageBitmap(await offscreen.convertToBlob());
    if (typeof G.ImageBitmap !== "function" || !(decoded instanceof G.ImageBitmap) || decoded.width !== 8) fail("createImageBitmap result is not an ImageBitmap");
    console.log("[page-dom] ImageBitmap: ok");

    // <img> from createElement loads a PNG, and a 2D context draws it and the bitmap.
    const redCanvas = new G.OffscreenCanvas(2, 2);
    const redContext = redCanvas.getContext("2d");
    redContext.fillStyle = "#ff0000";
    redContext.fillRect(0, 0, 2, 2);
    const redPng = Buffer.from(await (await redCanvas.convertToBlob()).arrayBuffer()).toString("base64");
    const img = G.document.createElement("img");
    if (!(img instanceof G.Image)) fail("createElement(img) is not the platform's Image");
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = (e: unknown) => reject(new Error(String(e)));
        img.src = `data:image/png;base64,${redPng}`;
      }),
      "img load",
    );
    const target = G.document.createElement("canvas");
    target.width = 4;
    target.height = 2;
    const context = target.getContext("2d");
    context.drawImage(img, 0, 0);
    const redBitmap = await G.createImageBitmap(new Blob([Buffer.from(redPng, "base64")], { type: "image/png" }));
    context.drawImage(redBitmap, 2, 0, 2, 2);
    const drawn = context.getImageData(0, 0, 4, 2).data;
    if (!(drawn[0] === 255 && drawn[1] === 0 && drawn[3] === 255)) fail(`drawImage(<img>) drew ${Array.from(drawn.subarray(0, 4)).join(",")}`);
    if (drawn[2 * 4 + 3] !== 255) fail("drawImage(ImageBitmap) drew nothing");
    console.log("[page-dom] <img> load and drawImage: ok");

    // A data: URI's declared type doesn't decide, as in a browser: PNG bytes as octet/stream load.
    const sniffed = new G.Image();
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sniffed.onload = () => resolve();
        sniffed.onerror = (e: unknown) => reject(new Error(String(e)));
        sniffed.src = `data:octet/stream;base64,${redPng}`;
      }),
      "octet/stream image",
    );
    if (sniffed.width !== 2) fail("a PNG declared as octet/stream did not decode");
    console.log("[page-dom] data: URI decoded by content: ok");

    // Lossless 2x1 WebP: (200,100,50,10), (0,255,0,255).
    const webp = "UklGRiAAAABXRUJQVlA4TBQAAAAvAQAAEA/wsv9BHpkv/EcaMqL/AQ==";
    const webpPixels = decodeImage(new Uint8Array(Buffer.from(webp, "base64")));
    const expected = [200, 100, 50, 10, 0, 255, 0, 255];
    if (webpPixels.width !== 2 || webpPixels.height !== 1 || expected.some((v, i) => webpPixels[i] !== v)) {
      fail(`WebP decoded to ${webpPixels.width}x${webpPixels.height} ${Array.from(webpPixels).join(",")}, not ${expected.join(",")}`);
    }
    const webpImage = new G.Image();
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        webpImage.onload = () => resolve();
        webpImage.onerror = (e: unknown) => reject(new Error(String(e)));
        webpImage.src = `data:image/webp;base64,${webp}`;
      }),
      "WebP image",
    );
    if (webpImage.width !== 2) fail("a WebP <img> did not load");
    console.log("[page-dom] WebP: exact unpremultiplied RGBA, <img> loads: ok");

    // An SVG <img> (Babylon GUI's Image control), rasterized at its intrinsic size.
    writeFileSync(join(dir, "red.svg"), '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"><rect width="4" height="2" fill="#ff0000"/></svg>');
    const svgImage = new G.Image();
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        svgImage.onload = () => resolve();
        svgImage.onerror = (e: unknown) => reject(new Error(String(e)));
        svgImage.src = pathToFileURL(join(dir, "red.svg")).href;
      }),
      "SVG image",
    );
    const svgPixels = svgImage.decoded as Uint8Array | undefined;
    if (svgImage.width !== 4 || svgImage.height !== 2 || svgPixels?.[0] !== 255 || svgPixels?.[1] !== 0 || svgPixels?.[3] !== 255) {
      fail(`an SVG <img> came out ${svgImage.width}x${svgImage.height} ${Array.from(svgPixels?.subarray(0, 4) ?? []).join(",")}`);
    }
    console.log("[page-dom] SVG <img>: rasterized: ok");

    // Babylon's streamed splats decode WebP pages through <img src=blob:...>.
    const blobUrl = URL.createObjectURL(new Blob([Buffer.from(webp, "base64")], { type: "image/webp" }));
    const blobImage = new G.Image();
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        blobImage.onload = () => resolve();
        blobImage.onerror = (e: unknown) => reject(new Error(String(e)));
        blobImage.src = blobUrl;
      }),
      "blob: image",
    );
    if (blobImage.width !== 2) fail("an <img> from a blob: URL did not load");
    URL.revokeObjectURL(blobUrl);
    const revoked = await withTimeout(
      new Promise<number>((resolve) => {
        const xhr = new G.XMLHttpRequest();
        xhr.open("GET", blobUrl);
        xhr.onload = () => resolve(xhr.status);
        xhr.onerror = () => resolve(-1);
        xhr.send();
      }),
      "revoked blob: XHR",
    );
    if (revoked !== -1) fail(`XHR of a revoked blob: URL answered ${revoked}, not a network error`);
    console.log("[page-dom] blob: URLs: <img> loads, revoked is a network error: ok");

    // Web font names resolve through fontconfig (Babylon GUI's default font is Arial).
    const match = spawnSync("fc-match", ["-f", "%{family[0]}", "Arial"], { encoding: "utf8" });
    if (match.status === 0 && match.stdout !== "") {
      const ctx = G.document.createElement("canvas").getContext("2d");
      const width = (font: string): number => {
        ctx.font = font;
        return ctx.measureText("Hello GUI text 123").width as number;
      };
      if (width("20px Arial") !== width(`20px ${match.stdout}`)) fail(`"Arial" does not measure as fontconfig's ${match.stdout}`);
      if (width("bold 20px Arial") !== width(`bold 20px ${match.stdout}`)) fail(`bold "Arial" does not measure as bold ${match.stdout}`);
      console.log(`[page-dom] fonts: Arial is ${match.stdout}: ok`);
    } else {
      console.log("[page-dom] fonts: no fontconfig, skipped");
    }

    // Babylon's picking and GUI tests click with canvas.dispatchEvent(new PointerEvent(...)).
    const canvas = createHeadlessCanvas(320, 200, () => null);
    let heard: { x: number; target: unknown } | null = null;
    canvas.addEventListener("pointerdown", (e) => {
      heard = { x: (e as unknown as { clientX: number }).clientX, target: e.target };
    });
    canvas.dispatchEvent(new G.PointerEvent("pointerdown", { clientX: 42, pointerId: 1 }));
    const got = heard as { x: number; target: unknown } | null;
    if (got === null || got.x !== 42 || got.target !== canvas) fail("a PointerEvent dispatched on the canvas did not reach its listener");
    canvas.setPointerCapture(1);
    let key = "";
    canvas.addEventListener("keydown", (e) => {
      key = `${(e as unknown as { key: string }).key}/${(e as unknown as { keyCode: number }).keyCode}`;
    });
    canvas.dispatchEvent(new G.KeyboardEvent("keydown", { key: "a", keyCode: 65 }));
    if (key !== "a/65") fail(`a KeyboardEvent reached the canvas listener as "${key}"`);
    console.log("[page-dom] canvas events: dispatchEvent reaches listeners: ok");

    // The page's tree.
    const doc = G.document as Any;
    const parent = doc.createElement("div");
    const first = doc.createElement("span");
    const second = doc.createElement("span");
    parent.appendChild(second);
    parent.insertBefore(first, second);
    if (parent.children[0] !== first || parent.firstChild !== first || first.parentElement !== parent) fail("insertBefore did not put the element first");
    first.style.color = "red";
    const copy = parent.cloneNode(true);
    if (copy.children.length !== 2 || copy.children[0] === first || copy.children[0].style.color !== "red") fail("cloneNode(true) did not copy the children and their style");
    first.remove();
    if (parent.children.length !== 1 || first.parentElement !== null) fail("remove() did not take the element out of its parent");
    if (G.getComputedStyle(parent).position !== "static") fail("getComputedStyle has no default position");
    const svgObject = doc.createElement("object");
    svgObject.data = "icons.svg";
    doc.body.appendChild(svgObject);
    if (doc.body.querySelector('object[data="icons.svg"]') !== svgObject || doc.body.querySelector('object[data="other.svg"]') !== null) fail("document.body.querySelector does not find an <object> by its data");
    svgObject.remove();
    if (typeof G.HTMLCanvasElement !== "function" || canvas instanceof G.HTMLCanvasElement) fail("HTMLCanvasElement is missing or matches the headless canvas");
    console.log("[page-dom] tree: insertBefore, cloneNode, remove, getComputedStyle, HTMLCanvasElement: ok");

    // A transition ends with transitionend on window.
    const fading = doc.createElement("div");
    fading.style.transition = "opacity 0.05s ease";
    fading.style.opacity = "1";
    const ended = withTimeout(
      new Promise<unknown>((resolve) => G.window.addEventListener("transitionend", (e: Event) => resolve(e.target))),
      "transitionend",
    );
    fading.style.opacity = "0";
    if ((await ended) !== fading) fail("transitionend's target is not the element");
    console.log("[page-dom] transitions: transitionend on window: ok");

    // An overlay: a grey page-sized box and a class-styled SVG centred over it.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><style>.red{fill:#ff0000;}</style></defs><rect class="red" width="10" height="10"/></svg>`;
    const box = doc.createElement("div");
    Object.assign(box.style, { position: "absolute", left: "0px", top: "0px", width: "320px", height: "200px", backgroundColor: "gray" });
    const overlayImage = new G.Image();
    Object.assign(overlayImage.style, { position: "absolute", width: "40px", top: "50%", left: "50%", transform: "translate(-50%, -50%)" });
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        overlayImage.onload = () => resolve();
        overlayImage.onerror = (e: unknown) => reject(e instanceof Error ? e : new Error(String(e)));
        overlayImage.src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
      }),
      "SVG data: image",
    );
    box.appendChild(overlayImage);
    doc.body.appendChild(box);
    const overlay = paintPageOverlay(320, 200);
    box.remove();
    if (overlay === null) fail("paintPageOverlay painted nothing");
    const at = (x: number, y: number): string => Array.from(overlay.subarray((y * 320 + x) * 4, (y * 320 + x) * 4 + 4)).join(",");
    if (at(5, 5) !== "128,128,128,255") fail(`the box paints ${at(5, 5)}, not grey`);
    if (at(160, 100) !== "255,0,0,255") fail(`the SVG's centre paints ${at(160, 100)}, not its class's red`);
    if (at(160 + 25, 100) !== "128,128,128,255") fail(`beside the 40px SVG paints ${at(185, 100)}, not grey`);
    if (paintPageOverlay(320, 200) !== null) fail("paintPageOverlay painted a removed element");
    console.log("[page-dom] overlays: SVG class styles, paintPageOverlay: ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("PAGE-DOM SMOKE: PASS");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(err);
  fail("exception");
});
