/**
 * WebP decoding through the system's libwebp (koffi), for image-polyfill.ts.
 *
 * Browsers decode WebP natively. Babylon's SOG Gaussian-splat format packs
 * its data into WebP images (opacity in sh0's alpha, rotation modes in
 * quats' alpha), and glTF's EXT_texture_webp references WebP textures, so
 * the decode must give the exact, unpremultiplied RGBA a browser's decoder
 * gives: @napi-rs/canvas decodes WebP too, but only asynchronously and
 * through a premultiplied canvas, which wipes the colour of low-alpha pixels.
 *
 * libwebp is loaded on first use (libwebp.so.7, Debian/Ubuntu package
 * libwebp7; or the decoder-only libwebpdecoder.so.3), and koffi with it, so a
 * process (or image-decode worker) that never meets a WebP loads neither: a
 * worker thread loading koffi's native module while the process exited
 * aborted it. Still images only: an animated WebP fails to
 * decode, as it would through WebPDecode in any decoder.
 */
import { createRequire } from "node:module";

const LIBRARIES = ["libwebp.so.7", "libwebpdecoder.so.3", "libwebp.so"];

interface WebpFns {
  getInfo: (data: Uint8Array, size: number, width: Int32Array, height: Int32Array) => number;
  decodeRgbaInto: (data: Uint8Array, size: number, out: Uint8Array, outSize: number, stride: number) => unknown;
}

let fns: WebpFns | null | undefined;

function loadWebp(): WebpFns | null {
  if (fns !== undefined) return fns;
  fns = null;
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
  for (const name of LIBRARIES) {
    let lib: ReturnType<typeof koffi.load>;
    try {
      lib = koffi.load(name);
    } catch {
      continue;
    }
    fns = {
      getInfo: lib.func("int WebPGetInfo(const uint8_t *data, size_t size, _Out_ int *width, _Out_ int *height)") as WebpFns["getInfo"],
      decodeRgbaInto: lib.func(
        "void *WebPDecodeRGBAInto(const uint8_t *data, size_t size, _Inout_ uint8_t *out, size_t outSize, int stride)",
      ) as WebpFns["decodeRgbaInto"],
    };
    break;
  }
  return fns;
}

/** WebP magic: a RIFF container of form type WEBP. */
export function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && // RIFF
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50 // WEBP
  );
}

/** Decodes a WebP to unpremultiplied RGBA8, top row first. */
export function decodeWebp(bytes: Uint8Array): { data: Uint8Array; width: number; height: number } {
  const webp = loadWebp();
  if (webp === null) {
    throw new Error(`image-polyfill: WebP needs libwebp (${LIBRARIES.join(", ")}; Debian/Ubuntu package libwebp7)`);
  }
  const width = new Int32Array(1);
  const height = new Int32Array(1);
  if (webp.getInfo(bytes, bytes.length, width, height) === 0) throw new Error("image-polyfill: invalid WebP header");
  const data = new Uint8Array(width[0] * height[0] * 4);
  if (webp.decodeRgbaInto(bytes, bytes.length, data, data.length, width[0] * 4) === null) {
    throw new Error("image-polyfill: WebP decoding failed (animated WebP is not supported)");
  }
  return { data, width: width[0], height: height[0] };
}
