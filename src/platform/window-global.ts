/**
 * `window` is the global object, as on a web page: a page's `window.foo = x`
 * is the global `foo`, and a global `foo` is `window.foo`. Babylon's snippets
 * rely on it (Babylon.js test page). The global object also gets what a
 * window has and Node's doesn't: event listeners on a real EventTarget (IWER
 * dispatches its session events on window), matchMedia, devicePixelRatio,
 * and a window size. Leaves an existing window alone.
 */
export function installWindowAsGlobal(innerWidth: number, innerHeight: number): void {
  const G = globalThis as Record<string, unknown>;
  if (G.window !== undefined) return;
  const events = new EventTarget();
  G.addEventListener ??= events.addEventListener.bind(events);
  G.removeEventListener ??= events.removeEventListener.bind(events);
  G.dispatchEvent ??= events.dispatchEvent.bind(events);
  G.matchMedia ??= () => ({ matches: false, addEventListener(): void {}, removeEventListener(): void {} });
  G.devicePixelRatio ??= 1;
  G.innerWidth ??= innerWidth;
  G.innerHeight ??= innerHeight;
  G.window = globalThis;
}
