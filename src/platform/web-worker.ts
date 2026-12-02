/**
 * A Web Worker (global `Worker`) over node:worker_threads, enough for the
 * workers Babylon.js starts: the Gaussian Splatting sort, Draco, the KTX2 and
 * Basis transcoders, meshopt, Recast. Without one Babylon either throws
 * ("Worker is not defined") or waits forever for a sort or a decode.
 *
 * The script is a blob: URL (URL.createObjectURL of a Blob, which is what
 * Babylon uses), a file: URL or a path. Inside the worker:
 *   - self, postMessage(data, transfer), onmessage / addEventListener("message"),
 *     close(), location, navigator
 *   - importScripts, synchronous as on the web: blob: texts referenced by the
 *     script are handed over at start, file: URLs and paths are read, http(s)
 *     URLs are fetched by a short child process through the page's mirror
 *     (mirror.ts: XR_NET, cached copies)
 *   - fetch() that resolves relative URLs against the worker's location,
 *     answers file: URLs (decoders fetch their .wasm) and sends http(s) GETs
 *     through the page's mirror
 *   - no Node globals (process, module, exports, require), as in a browser
 *     worker: UMD bundles set their global, Emscripten takes its worker path
 * A module worker (new Worker(url, { type: "module" }), Babylon's USD
 * importer) imports its script as an ES module instead, from a file: URL, the
 * page's module cache for http(s), or a data: URL for a blob.
 * Messages and transfer lists go through worker_threads unchanged. An error
 * in the worker reaches the page as an "error" event, never as a crash.
 */
import { readFileSync } from "node:fs";
import { resolveObjectURL } from "node:buffer";
import { extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker as ThreadWorker, type Transferable } from "node:worker_threads";
import { mirrorOptions } from "./mirror.js";
import { cacheModule } from "./page-scripts.js";

/** Runs inside the thread: makes a worker scope, then evaluates the script. */
const BOOTSTRAP = `
const nodeRequire = require;
const { parentPort, workerData } = nodeRequire("node:worker_threads");
const { readFileSync } = nodeRequire("node:fs");
const { fileURLToPath } = nodeRequire("node:url");
const vm = nodeRequire("node:vm");
const nodeProcess = process;
// A browser worker has no Node globals. With them, UMD bundles (Babylon's
// babylon.ktx2Decoder.js) took their CommonJS branch and never set their
// global (KTX2DECODER), and Emscripten decoders (Draco, Basis) took their
// Node path; without process they take the web-worker path, which fetches
// their .wasm (file: URLs answered below) or gets the binary passed in.
for (const name of ["module", "exports", "require", "__filename", "__dirname", "process"]) delete globalThis[name];
const listeners = new Set();
globalThis.self = globalThis;
// WorkerLocation: the script URL's parts (Emscripten packages derive their path from location.pathname).
globalThis.location = new URL(workerData.href);
globalThis.navigator ??= { userAgent: "node-openxr", hardwareConcurrency: 1 };
globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, Array.isArray(transfer) ? transfer : transfer?.transfer);
globalThis.addEventListener = (type, fn) => { if (type === "message") listeners.add(fn); };
globalThis.removeEventListener = (type, fn) => { if (type === "message") listeners.delete(fn); };
globalThis.close = () => nodeProcess.exit(0);
const sources = workerData.sources;
// The page's mirror policy (XR_NET, the mirror copy, the timeout fallback):
// the child loads the platform's mirror.js (from source under tsx: with the
// parent's loader flags, which a worker thread does not apply) and hands the
// body back on fd 3 and the status on fd 4, apart from anything it logs.
const FETCH_SYNC = "const [url, options, mirror] = process.argv.slice(1); const m = await import(mirror); m.configureMirror(JSON.parse(options)); " +
  "const r = await m.fetchRemote(new URL(url), { method: 'GET', headers: {}, timeoutMs: 0, signal: new AbortController().signal }); " +
  "const fs = await import('node:fs'); fs.writeSync(4, JSON.stringify({ status: r.status, statusText: r.statusText, type: r.headers.get('content-type') ?? null })); fs.writeSync(3, r.bytes);";
/** An http(s) GET through the page's mirror, synchronously (a short child process). */
function mirrorGetSync(url) {
  const { execArgv, mirror, options } = workerData.fetch;
  const run = nodeRequire("node:child_process").spawnSync(nodeProcess.execPath, [...execArgv, "--input-type=module", "-e", FETCH_SYNC, url, JSON.stringify(options), mirror], {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    maxBuffer: 256 << 20,
  });
  if (run.status !== 0) throw new Error(url + ": " + String(run.stderr).trim().split("\\n").pop());
  return { ...JSON.parse(run.output[4].toString("utf8")), bytes: run.output[3] };
}
function scriptSync(url) {
  if (sources[url] !== undefined) return sources[url];
  if (/^https?:/.test(url)) {
    const r = mirrorGetSync(url);
    if (r.status < 200 || r.status > 299) throw new Error("importScripts " + url + ": HTTP " + r.status);
    return r.bytes.toString("utf8");
  }
  return readFileSync(url.startsWith("file:") ? fileURLToPath(url) : url, "utf8");
}
globalThis.importScripts = (...urls) => {
  for (const url of urls) vm.runInThisContext(scriptSync(String(url)), { filename: String(url) });
};
const nodeFetch = globalThis.fetch;
// Relative URLs resolve against the worker's location, as in a browser (Emscripten
// fetches its .data package by a relative name); file: URLs are read from disk;
// http(s) GETs go through the page's mirror.
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input), globalThis.location.href);
  const type = url.pathname.endsWith(".wasm") ? "application/wasm" : url.pathname.endsWith(".js") ? "text/javascript" : "application/octet-stream";
  if (url.protocol === "file:") return new Response(readFileSync(fileURLToPath(url)), { headers: { "content-type": type } });
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (!/^https?:$/.test(url.protocol) || method !== "GET") return nodeFetch(input instanceof Request ? input : url.href, init);
  const r = mirrorGetSync(url.href);
  return new Response(r.status === 204 || r.status === 304 ? null : r.bytes, { status: r.status, statusText: r.statusText, headers: { "content-type": r.type ?? type } });
};
parentPort.on("message", (data) => {
  const event = { data, target: globalThis };
  if (typeof globalThis.onmessage === "function") globalThis.onmessage(event);
  for (const fn of listeners) fn(event);
});
if (workerData.moduleUrl !== undefined) {
  // A module worker: no importScripts, as in a browser. A failed import is the worker's error event.
  delete globalThis.importScripts;
  import(workerData.moduleUrl).catch((error) => setImmediate(() => { throw error; }));
} else {
  vm.runInThisContext(workerData.script, { filename: workerData.href });
}
`;

/** A script's text by URL: blob: (registered blobs), file: URLs and paths. */
async function scriptText(url: string): Promise<string> {
  if (url.startsWith("blob:")) {
    const blob = resolveObjectURL(url);
    if (blob === undefined) throw new Error(`Worker: ${url} is not a registered blob`);
    return await blob.text();
  }
  return readFileSync(url.startsWith("file:") ? fileURLToPath(url) : url, "utf8");
}

/**
 * What a module worker's thread imports: a file: URL as it is, an http(s)
 * module (and what it imports) from the page's module cache, a blob: as a
 * data: URL (self-contained; nothing relative to import from).
 */
async function moduleWorkerUrl(href: string): Promise<string> {
  if (href.startsWith("blob:")) return `data:text/javascript,${encodeURIComponent(await scriptText(href))}`;
  if (/^https?:/.test(href)) return pathToFileURL(await cacheModule(href)).href;
  return href.startsWith("file:") ? href : pathToFileURL(href).href;
}

type WorkerEvent = Event & { data?: unknown; message?: string; error?: unknown };

function transferList(transfer: unknown): Transferable[] | undefined {
  if (Array.isArray(transfer)) return transfer as Transferable[];
  return (transfer as { transfer?: Transferable[] } | undefined)?.transfer;
}

export class WebWorker extends EventTarget {
  onmessage: ((event: WorkerEvent) => void) | null = null;
  onerror: ((event: WorkerEvent) => void) | null = null;
  #thread: ThreadWorker | null = null;
  #queue: [unknown, Transferable[] | undefined][] = [];
  #terminated = false;

  constructor(url: string | URL, options?: { type?: string }) {
    super();
    const href = String(url);
    void (async () => {
      const moduleUrl = options?.type === "module" ? await moduleWorkerUrl(href) : undefined;
      const script = moduleUrl === undefined ? await scriptText(href) : "";
      // importScripts of blob: URLs runs synchronously in the thread: their texts go along.
      const sources: Record<string, string> = {};
      for (const m of script.matchAll(/blob:[^"'\s)]+/g)) sources[m[0]] = await scriptText(m[0]).catch(() => "");
      if (this.#terminated) return;
      // Fetching http(s) scripts: the mirror module beside this one (run from source by tsx: the same loader flags).
      const fetch = { execArgv: process.execArgv, mirror: new URL(`./mirror${extname(fileURLToPath(import.meta.url))}`, import.meta.url).href, options: mirrorOptions() };
      const thread = new ThreadWorker(BOOTSTRAP, { eval: true, workerData: { href, script, sources, fetch, moduleUrl } });
      thread.unref();
      thread.on("message", (data: unknown) => this.#dispatch("message", { data }));
      thread.on("error", (error: Error) => this.#dispatch("error", { message: error.message, error }));
      this.#thread = thread;
      for (const [data, transfer] of this.#queue) thread.postMessage(data, transfer);
      this.#queue = [];
    })().catch((error: unknown) => this.#dispatch("error", { message: String(error), error }));
  }

  #dispatch(type: "message" | "error", init: Record<string, unknown>): void {
    const event = Object.assign(new Event(type), init) as WorkerEvent;
    if (type === "message") this.onmessage?.(event);
    else this.onerror?.(event);
    this.dispatchEvent(event);
  }

  postMessage(data: unknown, transfer?: unknown): void {
    const list = transferList(transfer);
    if (this.#thread === null) this.#queue.push([data, list]);
    else this.#thread.postMessage(data, list);
  }

  terminate(): void {
    this.#terminated = true;
    void this.#thread?.terminate();
  }
}

/** Installs `Worker` unless the environment has one. */
export function installWebWorker(): void {
  (globalThis as Record<string, unknown>).Worker ??= WebWorker;
}
