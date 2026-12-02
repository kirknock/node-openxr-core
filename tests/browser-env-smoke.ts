/**
 * The browser environment around a renderer's canvas (platform/browser-env.ts),
 * headless and without network:
 *
 *   - the canvas is in the page: its parentElement is document.body, which
 *     contains it (pages host overlays there: Babylon's coastal cliff test
 *     styles canvas.parentElement)
 */
import { installBrowserEnvironment } from "../src/platform/browser-env.js";
import { createHeadlessCanvas } from "../src/platform/headless-canvas.js";

function fail(msg: string): never {
  console.error(`BROWSER-ENV SMOKE: FAIL (${msg})`);
  process.exit(1);
}

async function main(): Promise<void> {
  process.env.XR_NET = "offline";
  const canvas = (await installBrowserEnvironment(64, 64, () => createHeadlessCanvas(64, 64, () => null))) as unknown as { parentElement: unknown };
  const body = (globalThis as unknown as { document: { body: { contains(node: unknown): boolean; style: unknown } } }).document.body;
  if (canvas.parentElement !== body) fail("the canvas's parentElement is not document.body");
  if (!body.contains(canvas)) fail("document.body does not contain the canvas");
  if (typeof body.style !== "object") fail("document.body has no style");
  console.log("[browser-env] canvas in document.body: ok");
  console.log("BROWSER-ENV SMOKE: PASS");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(err);
  fail("exception");
});
