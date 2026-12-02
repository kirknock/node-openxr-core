/**
 * <script> elements that run when appended to the page, as in a browser.
 * Babylon.js loads libraries that way (Tools.LoadScript,
 * _LoadScriptModuleAsync): the Adobe SPZ decoder for .spz splats, manifold for
 * CSG2, the EXR decoder, the USDZ and 3MF exporters, glslang/twgsl when given
 * a jsPath. A script that is only recorded fires neither onload nor onerror,
 * and the load waits forever.
 *
 *   - classic, with src: fetched (http(s) through the mirror, see mirror.ts;
 *     file: URLs from disk) and run with vm.runInThisContext; then onload,
 *     or onerror with the error
 *   - classic, inline: run the same way
 *   - a classic script that probes for Node (`typeof process`,
 *     process.versions) runs where process, require, module and exports are
 *     undefined, as on a web page: Emscripten builds (Babylon's Draco decoder
 *     with numWorkers = 0) otherwise take their Node path and call require.
 *     It runs inside a sloppy-mode `with` over those names, so its top-level
 *     var and function declarations are still globals; top-level let, const
 *     and class stay inside it (no such script seen yet declares one).
 *   - module, inline or src: Node cannot import http(s) URLs, so each remote
 *     module and what it imports (static import / export-from, literal
 *     import()) is downloaded through the mirror into `<mirror>/_modules/`,
 *     its specifiers rewritten to the cached files, and imported from there.
 *     What a module finds next to itself, new URL("x.wasm", import.meta.url),
 *     an Emscripten module's .wasm, is downloaded next to its cached copy.
 *     import.meta.url stays the cached file's URL: Emscripten builds that
 *     also run under Node call createRequire(import.meta.url).
 *
 * The page's fetch() answers file: URLs, as in workers (web-worker.ts): a web
 * Emscripten module fetches its .wasm next to itself; and sends http(s) GETs
 * through the mirror, as the platform's XMLHttpRequest does.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInThisContext } from "node:vm";
import { logger } from "../log.js";
import { fetchRemote, mirrorOptions } from "./mirror.js";

const platformLog = logger("platform");

/** Static import/export-from and literal dynamic import() specifiers. */
const SPECIFIER = /(\bimport\s*(?:[\w*{}\s,$]+\s*from\s*)?|\bexport\s*(?:\*|\{[^}]*\})\s*from\s*|\bimport\s*\(\s*)(['"])([^'"]+)\2/g;

function modulesDir(): string {
  return join(mirrorOptions().dir, "_modules");
}

/** The bytes at a URL: http(s) under the mirror policy, file: from disk. */
async function load(url: URL): Promise<Uint8Array> {
  if (url.protocol === "file:") return readFileSync(fileURLToPath(url));
  const response = await fetchRemote(url, { method: "GET", headers: {}, timeoutMs: 0, signal: new AbortController().signal });
  if (response.status < 200 || response.status > 299) throw new Error(`${url.href}: HTTP ${response.status}`);
  return response.bytes;
}

function cachePath(url: URL): string {
  const query = url.search ? `__q${createHash("sha1").update(url.search).digest("hex").slice(0, 10)}` : "";
  const safe = `${url.host}${url.pathname}${query}`.replace(/[^\w./@-]+/g, "_").replace(/\.\.+/g, "_");
  // .mjs: Node takes it as a module whatever package.json says around it.
  return join(modulesDir(), `${safe.replace(/\.(m?js)?$/, "")}.mjs`);
}

/** Files a module finds next to itself, new URL("x.wasm", import.meta.url): downloaded next to its cached copy. */
async function cacheSiblings(code: string, base: string, file: string): Promise<void> {
  for (const m of code.matchAll(/new URL\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g)) {
    const target = join(dirname(file), m[2]);
    if (existsSync(target)) continue;
    const bytes = await load(new URL(m[2], base));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}

/** The module's code with its http(s) specifiers pointing at cached files. */
async function localize(code: string, base: string, seen: Map<string, string>): Promise<string> {
  const local = new Map<string, string>();
  for (const m of code.matchAll(SPECIFIER)) {
    const spec = m[3];
    if (local.has(spec) || !/^(https?:|\.{1,2}\/|\/)/.test(spec)) continue; // bare and node: specifiers stay
    const resolved = new URL(spec, base);
    if (!/^https?:$/.test(resolved.protocol)) continue;
    local.set(spec, pathToFileURL(await cacheModule(resolved.href, seen)).href);
  }
  return code.replace(SPECIFIER, (all: string, head: string, quote: string, spec: string) => {
    const target = local.get(spec);
    return target === undefined ? all : `${head}${quote}${target}${quote}`;
  });
}

/** A remote module and what it imports, cached; returns the cached file. */
export async function cacheModule(url: string, seen: Map<string, string> = new Map()): Promise<string> {
  const known = seen.get(url);
  if (known !== undefined) return known;
  const file = cachePath(new URL(url));
  seen.set(url, file);
  if (existsSync(file)) return file;
  const source = Buffer.from(await load(new URL(url))).toString("utf8");
  const code = await localize(source, url, seen);
  mkdirSync(dirname(file), { recursive: true });
  await cacheSiblings(source, url, file);
  writeFileSync(file, code);
  return file;
}

function pageUrl(): string {
  const location = (globalThis as { location?: { href?: string } }).location;
  return String(location?.href ?? pathToFileURL(join(process.cwd(), "index.html")).href);
}

/** An inline module script: written into the cache and imported. */
async function runInlineModule(code: string): Promise<void> {
  const file = join(modulesDir(), "inline", `${createHash("sha1").update(code).digest("hex")}.mjs`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, await localize(code, pageUrl(), new Map()));
  await import(pathToFileURL(file).href);
}

type ScriptElement = Record<string, unknown> & {
  getAttribute?: (name: string) => string | null;
  onload?: ((event: Event) => void) | null;
  onerror?: ((event: Event) => void) | null;
  dispatchEvent?: (event: Event) => boolean;
};

const NODE_PROBE = /\btypeof\s+process\b|\bprocess\.versions\b/;
const WEB_SCOPE = "__nodeOpenxrWebScope";

/** Runs a classic script in the page's global scope; one that probes for Node sees none (see the module comment). */
function runClassicScript(code: string, filename: string): void {
  if (!NODE_PROBE.test(code)) {
    runInThisContext(code, { filename });
    return;
  }
  const G = globalThis as Record<string, unknown>;
  G[WEB_SCOPE] ??= Object.freeze({ process: undefined, require: undefined, module: undefined, exports: undefined, __filename: undefined, __dirname: undefined });
  // On the script's first line, so its line numbers stay the same.
  runInThisContext(`with (globalThis.${WEB_SCOPE}) {${code}\n}`, { filename });
}

/** Runs an appended script element, then fires its onload, or its onerror with the error. */
export function runScriptElement(script: ScriptElement): void {
  const attribute = (name: string): string | undefined => script.getAttribute?.(name) ?? (script[name] as string | undefined) ?? undefined;
  const src = attribute("src") || undefined;
  const isModule = attribute("type") === "module";
  const inline = String(script.text || script.textContent || script.innerText || script.innerHTML || "");
  const run = async (): Promise<void> => {
    if (isModule) {
      if (src !== undefined) await import(pathToFileURL(await cacheModule(new URL(src, pageUrl()).href)).href);
      else await runInlineModule(inline);
    } else {
      const code = src !== undefined ? Buffer.from(await load(new URL(src, pageUrl()))).toString("utf8") : inline;
      runClassicScript(code, src ?? "inline-script.js");
    }
  };
  run().then(
    () => {
      const event = new Event("load");
      script.onload?.(event);
      script.dispatchEvent?.(event);
    },
    (error: unknown) => {
      platformLog.warn(`script ${src ?? "(inline)"} failed: ${error instanceof Error ? error.message : String(error)}`);
      const event = Object.assign(new Event("error"), { error, message: String(error) });
      script.onerror?.(event);
      script.dispatchEvent?.(event);
    },
  );
}

/** Makes `parent.appendChild(script)` run the script, as a page's <head> and <body> do. */
export function runAppendedScripts(parent: Record<string, unknown> | undefined): void {
  if (parent === undefined || parent.__runsScripts === true || typeof parent.appendChild !== "function") return;
  const appendChild = (parent.appendChild as (child: unknown) => unknown).bind(parent);
  parent.appendChild = (child: unknown): unknown => {
    const result = appendChild(child);
    const element = child as ScriptElement | null;
    if (String(element?.tagName ?? "").toUpperCase() === "SCRIPT") runScriptElement(element!);
    return result;
  };
  parent.__runsScripts = true;
}

/**
 * The page's fetch(), as the platform's XMLHttpRequest loads: relative URLs
 * resolve against the page's location, file: URLs are read from disk, and
 * http(s) GETs go through the mirror (XR_NET: offline, cached copies; a
 * snippet fetching a font definition hung on a slow network). Anything else,
 * and requests with a body, go to Node's fetch.
 */
export function fetchFileUrls(): void {
  const G = globalThis as unknown as { fetch: typeof fetch & { __fileUrls?: boolean } };
  if (G.fetch.__fileUrls === true) return;
  const nodeFetch = G.fetch;
  const pageFetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const raw = String(input instanceof Request ? input.url : input);
    let url: URL;
    try {
      url = new URL(raw, pageUrl());
    } catch {
      return await nodeFetch(input, init);
    }
    const type = url.pathname.endsWith(".wasm") ? "application/wasm" : /\.m?js$/.test(url.pathname) ? "text/javascript" : "application/octet-stream";
    if (url.protocol === "file:") {
      try {
        return new Response(readFileSync(fileURLToPath(url)), { headers: { "content-type": type } });
      } catch (err) {
        throw new TypeError(`fetch ${url.href}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!/^https?:$/.test(url.protocol) || method !== "GET" || init?.body != null) return await nodeFetch(input instanceof Request ? input : url.href, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? new AbortController().signal;
    let response;
    try {
      response = await fetchRemote(url, { method: "GET", headers: {}, timeoutMs: 0, signal });
    } catch (err) {
      throw new TypeError(`fetch ${url.href}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const headers = new Headers([...response.headers]);
    if (!headers.has("content-type")) headers.set("content-type", type);
    const body = response.status === 204 || response.status === 304 ? null : response.bytes;
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  };
  G.fetch = Object.assign(pageFetch, { __fileUrls: true });
}
