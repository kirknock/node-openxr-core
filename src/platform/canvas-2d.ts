/**
 * 2D canvas for the platform: `document.createElement("canvas")` returns an
 * @napi-rs/canvas canvas (Skia, prebuilt binary) with the few DOM members
 * Babylon touches added. Babylon's DynamicTexture — the stock teleport
 * landing zone, GUI, text textures — draws into it with the standard 2D
 * API; uploads go through the WebGL2 shim, which reads canvases via
 * getImageData (nodexr-webgl webgl2-shim.ts asDomPixels).
 *
 * Only the 2D context is offered: the app's WebGL2 canvas is the platform's
 * own (startNodeXR().canvas), not a document-created one.
 *
 * drawImage also takes the platform's images, as a browser's context takes
 * <img> elements and ImageBitmaps: a HeadlessImage (document.createElement("img"),
 * what Babylon GUI's Image control draws) and a DecodedImage (createImageBitmap).
 * Skia draws only its own images and canvases, so they go through a canvas of
 * their pixels, made once per image.
 */
import { createCanvas, ImageData } from "@napi-rs/canvas";

type Pixels = Uint8Array & { width: number; height: number };

/** The decoded pixels of a platform image: a DecodedImage itself, or a loaded HeadlessImage's. */
function platformPixels(source: unknown): Pixels | null {
  if (source instanceof Uint8Array && typeof (source as { close?: unknown }).close === "function") return source as Pixels;
  const decoded = (source as { decoded?: unknown } | null)?.decoded;
  return decoded instanceof Uint8Array ? (decoded as Pixels) : null;
}

const drawable = new WeakMap<Uint8Array, unknown>();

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
    // 2D only; WebGL contexts come from the platform canvas.
    getContext: (type: string, options?: unknown) => {
      if (type !== "2d") return null;
      const context = getContext("2d", options as never) as unknown as Record<string, unknown> & { __platformImages?: boolean };
      if (context.__platformImages !== true) {
        const drawImage = (context.drawImage as (...args: unknown[]) => void).bind(context);
        context.drawImage = (image: unknown, ...rest: unknown[]) => {
          const pixels = platformPixels(image);
          if (pixels === null) return drawImage(image, ...rest);
          if (pixels.width > 0 && pixels.height > 0) drawImage(asDrawable(pixels), ...rest);
        };
        context.__platformImages = true;
      }
      return context;
    },
  });
}

/** Routes document.createElement("canvas") to createDomCanvas. */
export function installCanvas2d(): void {
  const doc = (globalThis as { document?: { createElement?: (tag: string) => unknown } }).document;
  if (doc === undefined || typeof doc.createElement !== "function") {
    throw new Error("installCanvas2d: install the document shim first");
  }
  const original = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => (tag.toLowerCase() === "canvas" ? createDomCanvas() : original(tag));
}
