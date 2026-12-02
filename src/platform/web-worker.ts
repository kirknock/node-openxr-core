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
 *   - fetch() that also answers file: URLs (decoders fetch their .wasm)
 *   - no Node globals (process, module, exports, require), as in a browser
 *     worker: UMD bundles set their global, Emscripten takes its worker path
 * Messages and transfer lists go through worker_threads unchanged. An error
 * in the worker reaches the page as an "error" event, never as a crash.
 */
import { readFileSync } from "node:fs";
import { resolveObjectURL } from "node:buffer";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker as ThreadWorker, type Transferable } from "node:worker_threads";
import { mirrorOptions } from "./mirror.js";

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
globalThis.location = { href: workerData.href };
globalThis.navigator ??= { userAgent: "node-openxr", hardwareConcurrency: 1 };
globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, Array.isArray(transfer) ? transfer : transfer?.transfer);
globalThis.addEventListener = (type, fn) => { if (type === "message") listeners.add(fn); };
globalThis.removeEventListener = (type, fn) => { if (type === "message") listeners.delete(fn); };
globalThis.close = () => nodeProcess.exit(0);
const sources = workerData.sources;
// The page's mirror policy (XR_NET, the mirror copy, the timeout fallback):
// the child loads the platform's mirror.js and hands the script back on fd 3,
// apart from anything the platform logs.
const FETCH_SYNC = "const [url, options, mirror] = process.argv.slice(1); const m = await import(mirror); m.configureMirror(JSON.parse(options)); " +
  "const r = await m.fetchRemote(new URL(url), { method: 'GET', headers: {}, timeoutMs: 0, signal: new AbortController().signal }); " +
  "if (r.status < 200 || r.status > 299) throw new Error(r.status + ' ' + url); (await import('node:fs')).writeSync(3, r.bytes);";
function scriptSync(url) {
  if (sources[url] !== undefined) return sources[url];
  if (/^https?:/.test(url)) {
    const { execArgv, mirror, options } = workerData.fetch;
    const run = nodeRequire("node:child_process").spawnSync(nodeProcess.execPath, [...execArgv, "--input-type=module", "-e", FETCH_SYNC, url, JSON.stringify(options), mirror], {
      stdio: ["ignore", "ignore", "pipe", "pipe"],
      maxBuffer: 64 << 20,
    });
    if (run.status !== 0) throw new Error("importScripts " + url + ": " + String(run.stderr).trim().split("\\n").pop());
    return run.output[3].toString("utf8");
  }
  return readFileSync(url.startsWith("file:") ? fileURLToPath(url) : url, "utf8");
}
globalThis.importScripts = (...urls) => {
  for (const url of urls) vm.runInThisContext(scriptSync(String(url)), { filename: String(url) });
};
const nodeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("file:")) return nodeFetch(input, init);
  const type = url.endsWith(".wasm") ? "application/wasm" : url.endsWith(".js") ? "text/javascript" : "application/octet-stream";
  return Promise.resolve(new Response(readFileSync(fileURLToPath(url)), { headers: { "content-type": type } }));
};
parentPort.on("message", (data) => {
  const event = { data, target: globalThis };
  if (typeof globalThis.onmessage === "function") globalThis.onmessage(event);
  for (const fn of listeners) fn(event);
});
vm.runInThisContext(workerData.script, { filename: workerData.href });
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

  constructor(url: string | URL) {
    super();
    const href = String(url);
    void (async () => {
      const script = await scriptText(href);
      // importScripts of blob: URLs runs synchronously in the thread: their texts go along.
      const sources: Record<string, string> = {};
      for (const m of script.matchAll(/blob:[^"'\s)]+/g)) sources[m[0]] = await scriptText(m[0]).catch(() => "");
      if (this.#terminated) return;
      // Fetching http(s) scripts: the mirror module beside this one (run from source by tsx: the same loader flags).
      const fetch = { execArgv: process.execArgv, mirror: new URL(`./mirror${extname(fileURLToPath(import.meta.url))}`, import.meta.url).href, options: mirrorOptions() };
      const thread = new ThreadWorker(BOOTSTRAP, { eval: true, workerData: { href, script, sources, fetch } });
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
