/**
 * The browser environment around a renderer's canvas (platform/browser-env.ts),
 * headless and without network:
 *
 *   - window is the global object: a page's window.foo is the global foo,
 *     and events dispatched on window reach its listeners
 *   - the canvas is in the page: its parentElement is document.body, which
 *     contains it (pages host overlays there: Babylon's coastal cliff test
 *     styles canvas.parentElement)
 *   - the canvas has a layout size: Babylon restores the engine to its
 *     offsetWidth/Height when an XR session ends
 */
import { installBrowserEnvironment } from "../src/platform/browser-env.js";
import { xrEnv, xrEnvDebug } from "../src/config/config.js";
import { createHeadlessCanvas } from "../src/platform/headless-canvas.js";

function fail(msg: string): never {
  console.error(`BROWSER-ENV SMOKE: FAIL (${msg})`);
  process.exit(1);
}

async function main(): Promise<void> {
  process.env.XR_NET = "offline";
  const env = xrEnv(process.env, xrEnvDebug(process.env));
  const canvas = (await installBrowserEnvironment(64, 48, () => createHeadlessCanvas(64, 48, () => null), env)) as unknown as { parentElement: unknown; offsetWidth: number; offsetHeight: number };
  const body = (globalThis as unknown as { document: { body: { contains(node: unknown): boolean; style: unknown } } }).document.body;
  if (canvas.parentElement !== body) fail("the canvas's parentElement is not document.body");
  if (!body.contains(canvas)) fail("document.body does not contain the canvas");
  if (typeof body.style !== "object") fail("document.body has no style");
  console.log("[browser-env] canvas in document.body: ok");
  if (canvas.offsetWidth !== 64 || canvas.offsetHeight !== 48) fail(`the canvas's offset size is ${canvas.offsetWidth}x${canvas.offsetHeight}, not 64x48`);
  console.log("[browser-env] canvas offset size: ok");

  const G = globalThis as unknown as Record<string, any>;
  if (G.window !== globalThis) fail("window is not the global object");
  G.window.pageValue = 42;
  if ((0, eval)("pageValue") !== 42) fail("window.pageValue is not the global pageValue");
  let heard = false;
  G.window.addEventListener("resize", () => (heard = true));
  G.window.dispatchEvent(new Event("resize"));
  if (!heard) fail("an event dispatched on window did not reach its listener");
  console.log("[browser-env] window is the global object: ok");
  console.log("BROWSER-ENV SMOKE: PASS");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(err);
  fail("exception");
});
