/** Every XR_* environment variable the app reads (config.ts parses them). */
import type { XrEnvDebug } from "./xr-env-debug.js";

export type Renderer = "webgl2" | "webgpu";

export interface XrEnv {
  profile: "dev" | "perf" | "auto";
  renderScale: number;
  /** undefined = profile default. */
  timing: boolean | undefined;
  passthrough: boolean;
  renderer: Renderer;
  webgpuValidate: boolean;
  premultipliedAlpha: boolean;
  eyeHeight: number;
  net: "auto" | "offline" | "online";
  synthInput: boolean;
  debug: XrEnvDebug;
}
