/**
 * 2D canvas for the platform: `document.createElement("canvas")` returns an
 * @napi-rs/canvas canvas (Skia, prebuilt binary) with the few DOM members
 * Babylon touches added. Babylon's DynamicTexture — the stock teleport
 * landing zone, GUI, text textures — draws into it with the standard 2D
 * API; uploads go through the WebGL2 shim, which reads canvases via
 * getImageData (nodexr-webgl webgl2-shim.ts asDomPixels).
 *
 * The app's WebGL canvas is the platform's own (startNodeXR().canvas). A
 * document-created canvas also gives a WebGL context when the renderer package
 * registered a factory (setCanvasWebGLFactory): its own context, as a browser
 * gives each canvas, which Babylon's DumpTools render into and encode with
 * toBlob. A canvas has one kind of context, as in a browser; toBlob,
 * convertToBlob and toDataURL of a WebGL canvas encode its drawing buffer (PNG exactly, other
 * types through Skia).
 *
 * Font families resolve through fontconfig, as in a browser on Linux
 * (registerWebFontFamilies).
 *
 * drawImage also takes the platform's images, as a browser's context takes
 * <img> elements and ImageBitmaps: a HeadlessImage (document.createElement("img"),
 * what Babylon GUI's Image control draws) and a DecodedImage (createImageBitmap).
 * Skia draws only its own images and canvases, so they go through a canvas of
 * their pixels, made once per image; an SVG draws as its Skia image, so it
 * scales as vectors, as in a browser.
 */
import { spawnSync } from "node:child_process";
import { createCanvas, GlobalFonts, Image, ImageData } from "@napi-rs/canvas";
import { encodePng } from "./png-encode.js";
import { svgSources } from "./image-polyfill.js";

/** A canvas's own WebGL context and a readback of its drawing buffer (top row first, RGBA). */
export interface CanvasWebGL {
  gl: unknown;
  readPixels(): { data: Uint8Array; width: number; height: number };
}

/** Makes a WebGL context for a canvas, or null; registered by the renderer package. */
export type CanvasWebGLFactory = (canvas: { width: number; height: number }) => CanvasWebGL | null;

let webglFactory: CanvasWebGLFactory | null = null;

/** Lets document-created canvases give WebGL contexts (node-openxr-webgl registers one). */
export function setCanvasWebGLFactory(factory: CanvasWebGLFactory | null): void {
  webglFactory = factory;
}

const WEBGL_TYPES = new Set(["webgl2", "webgl", "experimental-webgl", "experimental-webgl2"]);

/** A WebGL canvas's drawing buffer encoded as `type` (image/png exactly; others through Skia). */
function encodeWebGL(webgl: CanvasWebGL, type: string, quality?: number): { bytes: Uint8Array; type: string } {
  const { data, width, height } = webgl.readPixels();
  if (type !== "image/jpeg" && type !== "image/webp") return { bytes: encodePng(data, width, height), type: "image/png" };
  const skia = createCanvas(width, height);
  skia.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), width, height), 0, 0);
  const q = quality === undefined ? undefined : Math.round(quality * 100);
  return { bytes: type === "image/jpeg" ? skia.toBuffer("image/jpeg", q) : skia.toBuffer("image/webp", q), type };
}

type Pixels = Uint8Array & { width: number; height: number };

/** The decoded pixels of a platform image: a DecodedImage itself, or a loaded HeadlessImage's. */
function platformPixels(source: unknown): Pixels | null {
  if (source instanceof Uint8Array && typeof (source as { close?: unknown }).close === "function") return source as Pixels;
  const decoded = (source as { decoded?: unknown } | null)?.decoded;
  return decoded instanceof Uint8Array ? (decoded as Pixels) : null;
}

const drawable = new WeakMap<Uint8Array, unknown>();

const svgRenders = new WeakMap<Uint8Array, Map<string, Image>>();

/**
 * drawImage's arguments for an SVG, rendered as vectors at the scale it is
 * drawn (Skia renders an SVG Image at the size set before its src,
 * synchronously), with the source rectangle scaled to match.
 */
function svgDraw(pixels: Pixels, svg: Buffer, rest: number[]): unknown[] {
  const [sx, sy, sw, sh] = rest.length >= 8 ? rest : [0, 0, pixels.width, pixels.height];
  const [dw, dh] = rest.length >= 8 ? [rest[6], rest[7]] : rest.length >= 4 ? [rest[2], rest[3]] : [pixels.width, pixels.height];
  const kx = sw > 0 ? Math.abs(dw / sw) : 1;
  const ky = sh > 0 ? Math.abs(dh / sh) : 1;
  const width = Math.min(8192, Math.max(1, Math.round(pixels.width * kx)));
  const height = Math.min(8192, Math.max(1, Math.round(pixels.height * ky)));
  let renders = svgRenders.get(pixels);
  if (renders === undefined) svgRenders.set(pixels, (renders = new Map()));
  let image = renders.get(`${width}x${height}`);
  if (image === undefined) {
    image = new Image();
    image.width = width;
    image.height = height;
    image.src = svg;
    renders.set(`${width}x${height}`, image);
  }
  const fx = width / pixels.width;
  const fy = height / pixels.height;
  if (rest.length >= 8) return [image, sx * fx, sy * fy, sw * fx, sh * fy, ...rest.slice(4, 8)];
  if (rest.length >= 4) return [image, ...rest.slice(0, 4)];
  return [image, ...rest.slice(0, 2)];
}

/** A Skia canvas holding a platform image's pixels, cached per image. */
function asDrawable(pixels: Pixels): unknown {
  let canvas = drawable.get(pixels);
  if (canvas === undefined) {
    const c = createCanvas(pixels.width, pixels.height);
    c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), pixels.width, pixels.height), 0, 0);
    canvas = c;
    drawable.set(pixels, canvas);
  }
  return canvas;
}

/** A browser-ish canvas element backed by @napi-rs/canvas. */
export function createDomCanvas(width = 300, height = 150): unknown {
  const canvas = createCanvas(width, height);
  const getContext = canvas.getContext.bind(canvas);
  const toBlob = (canvas as unknown as { toBlob: (...args: unknown[]) => void }).toBlob.bind(canvas);
  const toDataURL = canvas.toDataURL.bind(canvas) as (...args: unknown[]) => string;
  const convertToBlob = (canvas as unknown as { convertToBlob?: (o?: unknown) => Promise<Blob> }).convertToBlob?.bind(canvas) ?? (async (o?: { type?: string; quality?: number }) =>
    await new Promise<Blob>((resolve) => toBlob((blob: Blob) => resolve(blob), o?.type ?? "image/png", o?.quality)));
  let kind: "2d" | "webgl" | undefined;
  let webgl: CanvasWebGL | null = null;
  return Object.assign(canvas, {
    style: {},
    dataset: {},
    parentElement: null,
    ownerDocument: (globalThis as { document?: unknown }).document ?? null,
    tagName: "CANVAS",
    nodeName: "CANVAS",
    addEventListener(): void {},
    removeEventListener(): void {},
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: canvas.width, bottom: canvas.height, width: canvas.width, height: canvas.height }),
    getContext: (type: string, options?: unknown) => {
      if (WEBGL_TYPES.has(type)) {
        if (kind === "2d") return null;
        webgl ??= webglFactory?.(canvas) ?? null;
        if (webgl === null) return null;
        kind = "webgl";
        return webgl.gl;
      }
      if (type !== "2d" || kind === "webgl") return null;
      kind = "2d";
      const context = getContext("2d", options as never) as unknown as Record<string, unknown> & { __platformImages?: boolean };
      if (context.__platformImages !== true) {
        const drawImage = (context.drawImage as (...args: unknown[]) => void).bind(context);
        context.drawImage = (image: unknown, ...rest: unknown[]) => {
          const pixels = platformPixels(image);
          if (pixels === null) return drawImage(image, ...rest);
          const svg = svgSources.get(pixels);
          if (svg !== undefined && pixels.width > 0 && pixels.height > 0) return drawImage(...svgDraw(pixels, svg, rest as number[]));
          if (pixels.width > 0 && pixels.height > 0) drawImage(asDrawable(pixels), ...rest);
        };
        context.__platformImages = true;
      }
      return context;
    },
    toBlob: (callback: (blob: Blob | null) => void, type = "image/png", quality?: number) => {
      if (webgl === null) return toBlob(callback, type, quality);
      const encoded = encodeWebGL(webgl, type, quality);
      setTimeout(() => callback(new Blob([encoded.bytes], { type: encoded.type })));
    },
    // Babylon's ToBlob takes the OffscreenCanvas path for this class (page-dom's OffscreenCanvas is the same).
    convertToBlob: async (options?: { type?: string; quality?: number }) => {
      if (webgl === null) return await (convertToBlob as (o?: unknown) => Promise<Blob>)(options);
      const encoded = encodeWebGL(webgl, options?.type ?? "image/png", options?.quality);
      return new Blob([encoded.bytes], { type: encoded.type });
    },
    toDataURL: (type = "image/png", quality?: number) => {
      if (webgl === null) return toDataURL(type, quality);
      const encoded = encodeWebGL(webgl, type, quality);
      return `data:${encoded.type};base64,${Buffer.from(encoded.bytes).toString("base64")}`;
    },
  });
}

/** CSS generic families and the common web fonts pages name. */
const WEB_FONT_FAMILIES = [
  "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui",
  "Arial", "Helvetica", "Times New Roman", "Times", "Courier New", "Courier", "Verdana", "Georgia",
  "Tahoma", "Trebuchet MS", "Segoe UI", "Impact", "Comic Sans MS",
];
const FONT_STYLES = ["", ":bold", ":italic", ":bold:italic"];
let webFontsRegistered = false;

/**
 * Font families resolved as a browser on Linux resolves them, through
 * fontconfig: Skia (@napi-rs/canvas) knows only installed family names, so
 * "Arial", "Helvetica" and even "serif" all fell back to one face, with other
 * metrics. Babylon GUI's default font is Arial; fontconfig gives
 * metric-compatible Liberation Sans, so text measures as with Arial
 * (resizeToFit). Each family not already known gets fc-match's file for its
 * regular, bold, italic and bold italic styles. Without fontconfig nothing
 * changes.
 */
function registerWebFontFamilies(): void {
  if (webFontsRegistered) return;
  webFontsRegistered = true;
  const families = WEB_FONT_FAMILIES.filter((family) => !GlobalFonts.has(family));
  const patterns = families.flatMap((family) => FONT_STYLES.map((style) => `${family}${style}`));
  // One shell for all the lookups: a path per line, in order.
  const script = 'for p in "$@"; do fc-match -f "%{file}\\n" "$p" || echo; done';
  const run = spawnSync("sh", ["-c", script, "sh", ...patterns], { encoding: "utf8" });
  if (run.status !== 0 || typeof run.stdout !== "string") return;
  const files = run.stdout.split("\n");
  patterns.forEach((pattern, i) => {
    const file = files[i]?.trim();
    if (file) GlobalFonts.registerFromPath(file, pattern.split(":")[0]);
  });
}

/** Routes document.createElement("canvas") to createDomCanvas. */
export function installCanvas2d(): void {
  registerWebFontFamilies();
  const doc = (globalThis as { document?: { createElement?: (tag: string) => unknown } }).document;
  if (doc === undefined || typeof doc.createElement !== "function") {
    throw new Error("installCanvas2d: install the document shim first");
  }
  const original = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => (tag.toLowerCase() === "canvas" ? createDomCanvas() : original(tag));
}
