/**
 * The rest of a browser page that Babylon.js content touches beyond the
 * canvas, installed by installBrowserEnvironment (browser-env.ts):
 *
 *   - document.createElement("img"): the platform's Image (image-polyfill.ts),
 *     which loads and decodes; 2D contexts draw it (canvas-2d.ts)
 *   - document.createElement of another non-canvas tag: a layout-less element with
 *     attributes, children, style, classList, cloneNode and remove, and a
 *     zero getBoundingClientRect (or one line of text, lineLayout).
 *     An opacity transition ends with a transitionend event on window, as
 *     Babylon's hideLoadingUI() waits for. What the body holds besides the
 *     canvas is painted by page-paint.ts.
 *     Babylon's GetFontOffset (GUI text) measures a <span>/<div> with it, gets
 *     zeros, and falls back to canvas metrics; script loading sets "type"
 *     and "src" attributes.
 *   - document.head, document.getElementsByTagName("head" | "body"), and
 *     <script> elements appended to either that run (page-scripts.ts)
 *   - fetch() of file: URLs (page-scripts.ts)
 *   - Worker (web-worker.ts)
 *   - FileReader over Blob: the glTF serializer reads its exports with it
 *   - a global requestAnimationFrame when no XR frame pump installed one
 *     (headless): Gaussian Splatting calls it directly, not through the engine
 *   - PointerEvent, KeyboardEvent, screen (with orientation), OffscreenCanvas (2D, over
 *     @napi-rs/canvas), window.name, window.getComputedStyle (an element's
 *     own style over the defaults), scrollX/scrollY, and SVGSVGElement (so
 *     Babylon's loading screen uses its SVG images, which image-polyfill.ts renders)
 */
import { createCanvas } from "@napi-rs/canvas";
import { querySelectorAll } from "./headless-canvas.js";
import { fetchFileUrls, runAppendedScripts } from "./page-scripts.js";
import { installWebWorker } from "./web-worker.js";

type Element = Record<string, unknown>;

/** The @napi-rs/canvas canvas behind createDomCanvas, as OffscreenCanvas uses it. */
interface DomCanvas {
  width: number;
  height: number;
  getContext(type: string, options?: unknown): unknown;
  encode(format: "png" | "jpeg"): Promise<Buffer>;
}

type Rect = { x: number; y: number; left: number; top: number; right: number; bottom: number; width: number; height: number };

const rect = (left: number, top: number, width: number, height: number): Rect => ({
  x: left, y: top, left, top, right: left + width, bottom: top + height, width, height,
});

let measureContext: { font: string; measureText(text: string): { width: number; fontBoundingBoxAscent: number; fontBoundingBoxDescent: number } } | null = null;

/** A font's ascent and descent rounded to pixels, as a browser lays text out, and a text's width. */
function fontBox(font: string, text: string): { ascent: number; descent: number; width: number } {
  measureContext ??= createCanvas(4, 4).getContext("2d") as unknown as NonNullable<typeof measureContext>;
  measureContext.font = font;
  const m = measureContext.measureText(text);
  return { ascent: Math.round(m.fontBoundingBoxAscent), descent: Math.round(m.fontBoundingBoxDescent), width: m.width };
}

type Styled = { style: Record<string, string>; textContent?: string; children?: Styled[]; parentElement?: Styled | null };

/** An element's font: its own style.font, else its ancestors', else the browser default. */
function fontOf(element: Styled | null | undefined): string {
  for (let e = element; e; e = e.parentElement) if (e.style?.font) return e.style.font;
  return "16px sans-serif";
}

/**
 * getBoundingClientRect for one line of inline content, the layout Babylon
 * uses to measure a font (engine.common.js GetFontOffsetFromDom: a text
 * <span> beside a zero-height inline-block, aligned to the line's bottom,
 * then its baseline). Text boxes span the font's ascent and descent from the
 * line's top (y 0); an inline-block sits by its vertical-align against the
 * line of its siblings' text. Anything else has no layout (zeros).
 */
function lineLayout(element: Styled): Rect {
  const text = element.textContent ?? "";
  if (text !== "" && (element.children?.length ?? 0) === 0) {
    const { ascent, descent, width } = fontBox(fontOf(element), text);
    return rect(0, 0, width, ascent + descent);
  }
  const parent = element.parentElement;
  const textSibling = parent?.children?.find((c) => c !== element && (c.textContent ?? "") !== "");
  if (element.style?.display !== "inline-block" || textSibling === undefined) return rect(0, 0, 0, 0);
  const { ascent, descent } = fontBox(fontOf(textSibling), textSibling.textContent ?? "");
  const height = parseFloat(element.style.height ?? "") || 0;
  const width = parseFloat(element.style.width ?? "") || 0;
  const align = element.style.verticalAlign ?? "baseline";
  const top = align === "bottom" ? ascent + descent - height : align === "top" ? 0 : ascent - height;
  return rect(0, top, width, height);
}

/** Seconds of a CSS time ("1.5s", "200ms"). */
function seconds(time: string): number {
  const value = parseFloat(time);
  return Number.isFinite(value) ? (time.trim().endsWith("ms") ? value / 1000 : value) : 0;
}

/**
 * An element's style: a plain record, except that setting a property with a
 * transition (style.transition "opacity 1.5s ease") ends it with a
 * transitionend event on window after its duration and delay, the event's
 * target being the element (Babylon's hideLoadingUI() removes its loading
 * screen then). Nothing is interpolated: painting shows the final value.
 */
function transitionStyle(element: Element): Record<string, string> {
  return new Proxy({} as Record<string, string>, {
    set(style, property, value) {
      const previous = style[property as string];
      style[property as string] = value as string;
      if (typeof property !== "string" || property === "transition" || previous === value) return true;
      const cssName = property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      for (const part of (style.transition ?? "").split(",")) {
        const [name, duration = "0s", ...rest] = part.trim().split(/\s+/);
        if (name !== cssName && name !== "all") continue;
        const delay = rest.find((r) => /^-?[\d.]+m?s$/.test(r)) ?? "0s";
        const ms = (seconds(duration) + seconds(delay)) * 1000;
        if (seconds(duration) <= 0) break;
        setTimeout(() => {
          const window = (globalThis as { window?: EventTarget }).window;
          if (window === undefined || typeof window.dispatchEvent !== "function") return;
          const event = new Event("transitionend");
          Object.defineProperties(event, { target: { value: element }, propertyName: { value: cssName } });
          window.dispatchEvent(event);
        }, ms).unref?.();
        break;
      }
      return true;
    },
  });
}

/** A deep or shallow copy of an element: tag, attributes' values, style, text, children. */
function cloneElement(source: Element, deep: boolean): Element {
  const G = globalThis as Record<string, unknown>;
  const create = (G.document as { createElement(tag: string): Element }).createElement;
  const copy = create.call(G.document, String(source.tagName ?? "div").toLowerCase());
  for (const key of ["id", "className", "textContent", "innerHTML"]) if (typeof source[key] === "string") copy[key] = source[key];
  Object.assign(copy.style as object, source.style as object);
  if (typeof source.src === "string" && source.src !== "") copy.src = source.src;
  if (deep) for (const child of (source.children as Element[] | undefined) ?? []) (copy.appendChild as (c: unknown) => unknown)(typeof child.cloneNode === "function" ? (child.cloneNode as (d: boolean) => unknown)(true) : child);
  return copy;
}

/** cloneNode and remove for an element of the page (also given to <img>, the platform's Image). */
export function addNodeMethods(element: Element): void {
  element.cloneNode = (deep = false) => cloneElement(element, deep === true);
  element.remove = () => {
    const parent = element.parentElement as Element | null | undefined;
    if (parent && typeof parent.removeChild === "function") (parent.removeChild as (c: unknown) => unknown)(element);
  };
}

/**
 * A page's <div>, <span>, <script>, <head>, headless: attributes, children,
 * and the one-line layout lineLayout gives getBoundingClientRect.
 */
export function createElementStub(tag: string): Element {
  const children: unknown[] = [];
  const attributes = new Map<string, string>();
  const element: Element = {
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    id: "",
    style: {},
    dataset: {},
    classList: { add(): void {}, remove(): void {}, contains: () => false, toggle: () => false },
    textContent: "",
    innerHTML: "",
    children,
    childNodes: children,
    get firstChild(): unknown {
      return children[0] ?? null;
    },
    get lastChild(): unknown {
      return children[children.length - 1] ?? null;
    },
    get firstElementChild(): unknown {
      return children[0] ?? null;
    },
    parentElement: null,
    appendChild: (child: unknown) => {
      children.push(child);
      if (child !== null && typeof child === "object") (child as Element).parentElement = element;
      return child;
    },
    removeChild: (child: unknown) => {
      const at = children.indexOf(child);
      if (at !== -1) children.splice(at, 1);
      if (child !== null && typeof child === "object" && (child as Element).parentElement === element) (child as Element).parentElement = null;
      return child;
    },
    // DOM libraries build their trees with these (lil-gui, which Babylon's fluid demos use, calls insertBefore).
    insertBefore: (child: unknown, before: unknown) => {
      const from = children.indexOf(child);
      if (from !== -1) children.splice(from, 1);
      const at = before == null ? -1 : children.indexOf(before);
      if (at === -1) children.push(child);
      else children.splice(at, 0, child);
      if (child !== null && typeof child === "object") (child as Element).parentElement = element;
      return child;
    },
    append: (...nodes: unknown[]) => {
      for (const node of nodes) (element.appendChild as (c: unknown) => unknown)(typeof node === "string" ? { textContent: node } : node);
    },
    prepend: (...nodes: unknown[]) => {
      for (const node of nodes.reverse()) (element.insertBefore as (c: unknown, b: unknown) => unknown)(typeof node === "string" ? { textContent: node } : node, children[0] ?? null);
    },
    replaceChild: (child: unknown, old: unknown) => {
      (element.insertBefore as (c: unknown, b: unknown) => unknown)(child, old);
      (element.removeChild as (c: unknown) => unknown)(old);
      return old;
    },
    contains: (node: unknown): boolean => node === element || children.some((c) => c === node || (c !== null && typeof c === "object" && typeof (c as Element).contains === "function" && ((c as Element).contains as (n: unknown) => boolean)(node))),
    querySelector: (selector: string) => querySelectorAll(element, selector)[0] ?? null,
    querySelectorAll: (selector: string) => querySelectorAll(element, selector),
    setAttribute: (name: string, value: unknown) => void attributes.set(name, String(value)),
    getAttribute: (name: string) => attributes.get(name) ?? null,
    removeAttribute: (name: string) => void attributes.delete(name),
    addEventListener(): void {},
    removeEventListener(): void {},
    getBoundingClientRect: () => lineLayout(element as unknown as Styled),
    focus(): void {},
    blur(): void {},
    click(): void {},
  };
  element.style = transitionStyle(element);
  addNodeMethods(element);
  return element;
}

/** FileReader's read methods over Blob's promise API; events as a browser fires them. */
export class BlobFileReader extends EventTarget {
  static readonly EMPTY = 0;
  static readonly LOADING = 1;
  static readonly DONE = 2;
  readyState = 0;
  result: string | ArrayBuffer | null = null;
  error: unknown = null;
  onload: ((event: Event) => void) | null = null;
  onloadend: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onloadstart: ((event: Event) => void) | null = null;
  #aborted = false;

  constructor() {
    super();
    // The on* handlers as listeners: they then get the event with its target (Babylon reads event.target.result).
    for (const type of ["loadstart", "load", "error", "loadend"] as const) {
      this.addEventListener(type, (event) => this[`on${type}`]?.call(this, event));
    }
  }

  #read(blob: Blob, as: (blob: Blob) => Promise<string | ArrayBuffer>): void {
    this.readyState = 1;
    this.#aborted = false;
    this.dispatchEvent(new Event("loadstart"));
    as(blob).then(
      (result) => {
        if (this.#aborted) return;
        this.result = result;
        this.readyState = 2;
        this.dispatchEvent(new Event("load"));
        this.dispatchEvent(new Event("loadend"));
      },
      (error: unknown) => {
        if (this.#aborted) return;
        this.error = error;
        this.readyState = 2;
        this.dispatchEvent(new Event("error"));
        this.dispatchEvent(new Event("loadend"));
      },
    );
  }

  readAsArrayBuffer(blob: Blob): void {
    this.#read(blob, (b) => b.arrayBuffer());
  }
  readAsText(blob: Blob): void {
    this.#read(blob, (b) => b.text());
  }
  readAsBinaryString(blob: Blob): void {
    this.#read(blob, async (b) => Buffer.from(await b.arrayBuffer()).toString("latin1"));
  }
  readAsDataURL(blob: Blob): void {
    this.#read(blob, async (b) => `data:${b.type || "application/octet-stream"};base64,${Buffer.from(await b.arrayBuffer()).toString("base64")}`);
  }
  abort(): void {
    this.#aborted = true;
    this.readyState = 2;
    this.result = null;
  }
}

/** A PointerEvent with the fields Babylon's input code reads. */
class HeadlessPointerEvent extends Event {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  readonly width: number;
  readonly height: number;
  readonly pressure: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly button: number;
  readonly buttons: number;
  readonly movementX: number;
  readonly movementY: number;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;

  constructor(type: string, init: Record<string, unknown> = {}) {
    super(type, init);
    const n = (key: string, fallback = 0): number => { const v = init[key]; return typeof v === "number" ? v : fallback; };
    const b = (key: string): boolean => init[key] === true;
    this.pointerId = n("pointerId");
    this.pointerType = typeof init.pointerType === "string" ? init.pointerType : "mouse";
    this.isPrimary = b("isPrimary");
    this.width = n("width", 1);
    this.height = n("height", 1);
    this.pressure = n("pressure");
    this.clientX = n("clientX");
    this.clientY = n("clientY");
    this.offsetX = n("offsetX", this.clientX);
    this.offsetY = n("offsetY", this.clientY);
    this.button = n("button");
    this.buttons = n("buttons");
    this.movementX = n("movementX");
    this.movementY = n("movementY");
    this.ctrlKey = b("ctrlKey");
    this.shiftKey = b("shiftKey");
    this.altKey = b("altKey");
    this.metaKey = b("metaKey");
  }
}

/** A KeyboardEvent with the fields Babylon's input code reads (GUI's input text tests type with it). */
class HeadlessKeyboardEvent extends Event {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly which: number;
  readonly charCode: number;
  readonly location: number;
  readonly repeat: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;

  constructor(type: string, init: Record<string, unknown> = {}) {
    super(type, init);
    const n = (key: string): number => { const v = init[key]; return typeof v === "number" ? v : 0; };
    const b = (key: string): boolean => init[key] === true;
    this.key = typeof init.key === "string" ? init.key : "";
    this.code = typeof init.code === "string" ? init.code : "";
    this.keyCode = n("keyCode");
    this.which = typeof init.which === "number" ? init.which : this.keyCode;
    this.charCode = n("charCode");
    this.location = n("location");
    this.repeat = b("repeat");
    this.ctrlKey = b("ctrlKey");
    this.shiftKey = b("shiftKey");
    this.altKey = b("altKey");
    this.metaKey = b("metaKey");
  }
}

/**
 * The page's document, globals and element behaviour (see the module comment).
 * Call after the document shim and the 2D canvas are installed.
 */
export async function installPageDom(width: number, height: number): Promise<void> {
  const G = globalThis as Record<string, unknown>;
  const doc = G.document as Element;
  const createElement = (doc.createElement as (tag: string) => unknown).bind(doc);
  doc.createElement = (tag: string) => {
    const name = String(tag).toLowerCase();
    if (name === "canvas") return createElement(tag);
    // An <img> that loads, as Babylon's createCanvasImage() expects (GUI's Image control): the platform's Image.
    const ImageClass = G.Image as (new () => unknown) | undefined;
    if (name === "img" && typeof ImageClass === "function") return new ImageClass();
    return createElementStub(tag);
  };
  doc.head ??= createElementStub("head");
  const byTag = doc.getElementsByTagName as ((tag: string) => unknown[]) | undefined;
  doc.getElementsByTagName = (tag: string) => {
    const name = String(tag).toLowerCase();
    return name === "head" ? [doc.head] : name === "body" ? [doc.body] : (byTag?.call(doc, tag) ?? []);
  };
  doc.querySelector ??= () => null;
  doc.querySelectorAll ??= () => [];
  doc.createTextNode ??= (text: string) => ({ textContent: text });
  runAppendedScripts(doc.head as Element);
  runAppendedScripts(doc.body as Element);
  fetchFileUrls();

  installWebWorker();
  G.FileReader ??= BlobFileReader;
  G.PointerEvent ??= HeadlessPointerEvent;
  G.KeyboardEvent ??= HeadlessKeyboardEvent;
  if (typeof G.requestAnimationFrame !== "function") {
    // Headless: no XR frame pump. Babylon's own render loop falls back to
    // timers anyway; this is for code that calls the global directly.
    G.requestAnimationFrame = (callback: (time: number) => void) => setTimeout(() => callback(performance.now()), 16);
    G.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
  }
  G.screen ??= {
    width,
    height,
    availWidth: width,
    availHeight: height,
    orientation: { angle: 0, type: "landscape-primary", addEventListener(): void {}, removeEventListener(): void {} },
  };
  const window = G.window as Element | undefined;
  if (window !== undefined) {
    window.name ??= "";
    window.screen ??= G.screen;
    window.scrollX ??= 0;
    window.scrollY ??= 0;
    window.pageXOffset ??= 0;
    window.pageYOffset ??= 0;
    // An element's own style over the defaults of a static element (no stylesheet cascade).
    window.getComputedStyle ??= (element: { style?: Record<string, string> } | null) => {
      const own = element?.style ?? {};
      const computed: Record<string, unknown> = { position: "static", display: "block", opacity: "1", visibility: "visible", ...own };
      computed.getPropertyValue = (name: string) => String(computed[name.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())] ?? "");
      return computed;
    };
    // SVG images are rendered (image-polyfill.ts): Babylon's loading screen then uses its own SVGs, not PNGs from the network.
    window.SVGSVGElement ??= class SVGSVGElement {};
  }
  // The element class, for Babylon's unguarded `x instanceof HTMLCanvasElement`
  // (DumpTools' Dispose threw a ReferenceError after the glTF serializer's
  // texture export). No object here is an instance, so a guarded check takes
  // the path it took without the class.
  G.HTMLCanvasElement ??= class HTMLCanvasElement {};
  if (G.OffscreenCanvas === undefined) {
    const { createDomCanvas } = await import("./canvas-2d.js");
    /** 2D only: getContext("webgl2") is null, as the platform has one GL context. */
    G.OffscreenCanvas = class OffscreenCanvas {
      readonly #canvas: DomCanvas;
      constructor(w: number, h: number) {
        this.#canvas = createDomCanvas(w, h) as DomCanvas;
      }
      get width(): number {
        return this.#canvas.width;
      }
      set width(value: number) {
        this.#canvas.width = value;
      }
      get height(): number {
        return this.#canvas.height;
      }
      set height(value: number) {
        this.#canvas.height = value;
      }
      getContext(type: string, options?: unknown): unknown {
        return this.#canvas.getContext(type, options);
      }
      async convertToBlob(options?: { type?: string }): Promise<Blob> {
        const type = options?.type === "image/jpeg" ? "jpeg" : "png";
        const bytes = await this.#canvas.encode(type);
        return new Blob([new Uint8Array(bytes)], { type: `image/${type}` });
      }
    };
  }
}
