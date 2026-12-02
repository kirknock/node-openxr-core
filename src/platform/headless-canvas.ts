/**
 * Duck-typed canvas + document shims for running Babylon's engines headless,
 * on any renderer. Babylon must get a canvas (not a bare context) because
 * Engine._CommonInit hooks focus/blur/contextmenu/pointerout events, and it
 * obtains the context via canvas.getContext(type, options).
 *
 * The canvas is an EventTarget, as an element is: Babylon's input system
 * listens on it for pointer, wheel and keyboard events, and a page (Babylon's
 * picking and GUI input tests) simulates clicks with canvas.dispatchEvent.
 * Pointer capture is accepted and has nothing to capture.
 *
 * Its layout size (clientWidth/Height, offsetWidth/Height, the bounding rect)
 * is its size at creation, as for a canvas with no CSS size. Babylon's
 * WebXRManagedOutputCanvas records offsetWidth/Height on entering XR and
 * restores the engine to them when the session ends; without them the canvas
 * became 0x0 after XR, and on WebGPU the next frame failed on a 0x0 depth
 * texture.
 */

export interface HeadlessCanvas {
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  offsetWidth: number;
  offsetHeight: number;
  style: Record<string, string>;
  dataset: Record<string, string>;
  tabIndex: number;
  parentElement: unknown;
  ownerDocument: unknown;
  getContext(type: string, _options?: unknown): unknown;
  addEventListener: EventTarget["addEventListener"];
  removeEventListener: EventTarget["removeEventListener"];
  dispatchEvent: EventTarget["dispatchEvent"];
  setPointerCapture(_pointerId: number): void;
  releasePointerCapture(_pointerId: number): void;
  hasPointerCapture(_pointerId: number): boolean;
  getBoundingClientRect(): DOMRectLike;
  focus(): void;
  blur(): void;
  appendChild(_child: unknown): void;
  removeChild(_child: unknown): void;
}

export interface DOMRectLike {
  x: number;
  y: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** `getContext` answers the canvas's getContext(type): the renderer's context, or null. */
export function createHeadlessCanvas(width: number, height: number, getContext: (type: string) => unknown): HeadlessCanvas {
  const rect = { x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height };
  const canvas: HeadlessCanvas = Object.assign(new EventTarget(), {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    offsetWidth: width,
    offsetHeight: height,
    style: {},
    dataset: {},
    tabIndex: 0,
    parentElement: null,
    ownerDocument: null,
    getContext,
    setPointerCapture(): void {
      /* no-op */
    },
    releasePointerCapture(): void {
      /* no-op */
    },
    hasPointerCapture: () => false,
    getBoundingClientRect: () => ({ ...rect }),
    focus(): void {
      /* no-op */
    },
    blur(): void {
      /* no-op */
    },
    appendChild(): void {
      /* no-op */
    },
    removeChild(): void {
      /* no-op */
    },
  });
  canvas.ownerDocument = documentShim();
  return canvas;
}

let cachedDocument: Record<string, unknown> | null = null;

/**
 * Minimal document stub for Babylon's fullscreen/pointerlock listeners in
 * Engine._CommonInit. Co-exists with IWER's richer shims: if a document
 * already exists (IWER installed first), missing methods are patched onto
 * it instead of replacing it.
 */
export function documentShim(): Record<string, unknown> {
  if (cachedDocument !== null) return cachedDocument;
  const existing = (globalThis as Record<string, unknown>).document as
    | Record<string, unknown>
    | undefined;
  if (existing !== undefined) {
    existing.addEventListener ??= () => {};
    existing.removeEventListener ??= () => {};
    existing.createElement ??= () => createCanvasStub();
    existing.documentElement ??= { style: {} };
    existing.body = documentBody(existing.body as Record<string, unknown> | undefined);
    existing.fullscreenElement ??= null;
    existing.pointerLockElement ??= null;
    cachedDocument = existing;
    return existing;
  }
  const doc: Record<string, unknown> = {
    addEventListener(): void {
      /* no-op */
    },
    removeEventListener(): void {
      /* no-op */
    },
    createElement(): unknown {
      return createCanvasStub();
    },
    documentElement: { style: {} },
    body: documentBody(undefined),
    fullscreenElement: null,
    pointerLockElement: null,
    elementFromPoint: () => null,
  };
  (globalThis as Record<string, unknown>).document = doc;
  cachedDocument = doc;
  return doc;
}

/**
 * document.body: keeps track of what is appended to it, in order, so
 * contains() answers as in a browser and the page's overlays can be painted
 * (page-paint.ts). Babylon's WebXRManagedOutputCanvas appends its canvas on
 * entering XR and asks contains() before removing it when the session ends;
 * without contains() exitXRAsync threw out of the session's end event.
 * Appended elements get the body as parentElement, so element.remove() works.
 */
function documentBody(body: Record<string, unknown> | undefined): Record<string, unknown> {
  const children: unknown[] = [];
  const self: Record<string, unknown> = Object.assign(body ?? {}, {
    tagName: "BODY",
    style: body?.style ?? {},
    children,
    childNodes: children,
    appendChild(node: unknown): unknown {
      const at = children.indexOf(node);
      if (at !== -1) children.splice(at, 1);
      children.push(node);
      if (node !== null && typeof node === "object") (node as Record<string, unknown>).parentElement = self;
      return node;
    },
    removeChild(node: unknown): unknown {
      const at = children.indexOf(node);
      if (at !== -1) children.splice(at, 1);
      if (node !== null && typeof node === "object" && (node as Record<string, unknown>).parentElement === self) (node as Record<string, unknown>).parentElement = null;
      return node;
    },
    contains: (node: unknown): boolean => children.includes(node),
    querySelector: (selector: string): unknown => querySelectorAll(self, selector)[0] ?? null,
    querySelectorAll: (selector: string): unknown[] => querySelectorAll(self, selector),
  });
  return self;
}

/**
 * The elements under `root` that match a simple selector: "tag", "#id",
 * ".class", or "tag[attr="value"]" (attributes are read as the element's
 * properties, then getAttribute). Babylon GUI's Image looks for its SVG
 * <object> in document.body with `object[data="..."]`.
 */
export function querySelectorAll(root: unknown, selector: string): unknown[] {
  const m = /^([\w-]*)(?:#([\w-]+))?(?:\.([\w-]+))?(?:\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\])?$/.exec(selector.trim());
  if (m === null) return [];
  const [, tag, id, cls, attribute, value] = m;
  const found: unknown[] = [];
  const visit = (node: Record<string, unknown>): void => {
    for (const child of (node.children as Record<string, unknown>[] | undefined) ?? []) {
      if (child === null || typeof child !== "object") continue;
      const read = (name: string): unknown => (name in child ? child[name] : typeof child.getAttribute === "function" ? (child.getAttribute as (n: string) => unknown)(name) : undefined);
      const matches =
        (!tag || String(child.tagName ?? "").toLowerCase() === tag.toLowerCase()) &&
        (!id || child.id === id) &&
        (!cls || String(child.className ?? "").split(/\s+/).includes(cls)) &&
        (!attribute || (value === undefined ? read(attribute) != null : String(read(attribute) ?? "") === value));
      if (matches) found.push(child);
      visit(child);
    }
  };
  visit(root as Record<string, unknown>);
  return found;
}

function createCanvasStub(): Record<string, unknown> {
  return {
    width: 1,
    height: 1,
    clientWidth: 1,
    clientHeight: 1,
    style: {},
    dataset: {},
    addEventListener(): void {
      /* no-op */
    },
    removeEventListener(): void {
      /* no-op */
    },
    appendChild(): void {
      /* no-op */
    },
    removeChild(): void {
      /* no-op */
    },
  };
}
