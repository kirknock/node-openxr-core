/**
 * XrEnv as JSON, for an app that keeps its XR_* settings (config.ts) in a
 * settings file instead of environment variables, e.g. as an "env" section:
 *
 *   "env": { "profile": "auto", "renderScale": 1, "passthrough": false, "renderer": "webgl2",
 *            "webgpuValidate": false, "premultipliedAlpha": true, "eyeHeight": 1.6, "net": "auto",
 *            "synthInput": false,
 *            "debug": { "input": false, "scene": false, "pixel": false, "gl": false, "glTraceAll": false } }
 *
 * The defaults are core's for an empty environment. A field left out keeps its
 * default ("timing" left out is the profile's default, as with no XR_TIMING);
 * a wrong type, a name that isn't one of the choices or a number out of range
 * is an error. An XrEnvConfig is an XrEnv: pass it wherever one is needed.
 * It imports only config.ts (which imports only types), so an app can load it
 * before the platform.
 */
import { xrEnv, xrEnvDebug } from "./config.js";
import type { Renderer, XrEnv } from "./xr-env.js";
import type { XrEnvDebug } from "./xr-env-debug.js";

const DEFAULTS: Readonly<XrEnv> = xrEnv({}, xrEnvDebug({}));

/** The fields that are plain values (debug is a section of its own). */
type ScalarFields = Omit<XrEnv, "debug">;

const CHOICES: Partial<Record<keyof ScalarFields, readonly string[]>> = {
  profile: ["dev", "perf", "auto"] satisfies readonly XrEnv["profile"][],
  renderer: ["webgl2", "webgpu"] satisfies readonly Renderer[],
  net: ["auto", "offline", "online"] satisfies readonly XrEnv["net"][],
};
/** [min, max, min excluded]: renderScale is 0 < s <= 1, eyeHeight > 0 (as core accepts them). */
const RANGES: Partial<Record<keyof ScalarFields, [min: number, max: number, minExcluded: boolean]>> = {
  renderScale: [0, 1, true],
  eyeHeight: [0, Infinity, true],
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function field<K extends keyof ScalarFields>(json: Record<string, unknown>, key: K, source: string): ScalarFields[K] | undefined {
  const value = json[key];
  if (value === undefined) return undefined;
  // timing's default is undefined (the profile decides); its type is boolean.
  const expected = key === "timing" ? "boolean" : typeof DEFAULTS[key];
  if (typeof value !== expected) throw new Error(`${source}: "${key}" must be a ${expected}, got ${JSON.stringify(value)}`);
  const choices = CHOICES[key];
  if (choices !== undefined && !choices.includes(value as string)) {
    throw new Error(`${source}: "${key}" must be one of ${choices.map((c) => JSON.stringify(c)).join(", ")}, got ${JSON.stringify(value)}`);
  }
  const range = RANGES[key];
  if (range !== undefined) {
    const [min, max, minExcluded] = range;
    const n = value as number;
    if (!Number.isFinite(n) || (minExcluded ? n <= min : n < min) || n > max) {
      const upper = max === Infinity ? "" : ` and at most ${max}`;
      throw new Error(`${source}: "${key}" must be a number ${minExcluded ? "above" : "from"} ${min}${upper}, got ${JSON.stringify(value)}`);
    }
  }
  return value as ScalarFields[K];
}

function debugFromJSON(value: unknown, source: string): XrEnvDebug {
  if (!isObject(value)) throw new Error(`${source}: expected a JSON object`);
  const flag = (key: keyof XrEnvDebug): boolean => {
    const v = value[key];
    if (v === undefined) return DEFAULTS.debug[key];
    if (typeof v !== "boolean") throw new Error(`${source}: "${key}" must be a boolean, got ${JSON.stringify(v)}`);
    return v;
  };
  return { input: flag("input"), scene: flag("scene"), pixel: flag("pixel"), gl: flag("gl"), glTraceAll: flag("glTraceAll") };
}

export class XrEnvConfig implements XrEnv {
  profile: XrEnv["profile"];
  renderScale: number;
  timing: boolean | undefined;
  passthrough: boolean;
  renderer: Renderer;
  webgpuValidate: boolean;
  premultipliedAlpha: boolean;
  eyeHeight: number;
  net: XrEnv["net"];
  synthInput: boolean;
  debug: XrEnvDebug;

  constructor(fields: Partial<XrEnv> = {}) {
    this.profile = fields.profile ?? DEFAULTS.profile;
    this.renderScale = fields.renderScale ?? DEFAULTS.renderScale;
    this.timing = fields.timing ?? DEFAULTS.timing;
    this.passthrough = fields.passthrough ?? DEFAULTS.passthrough;
    this.renderer = fields.renderer ?? DEFAULTS.renderer;
    this.webgpuValidate = fields.webgpuValidate ?? DEFAULTS.webgpuValidate;
    this.premultipliedAlpha = fields.premultipliedAlpha ?? DEFAULTS.premultipliedAlpha;
    this.eyeHeight = fields.eyeHeight ?? DEFAULTS.eyeHeight;
    this.net = fields.net ?? DEFAULTS.net;
    this.synthInput = fields.synthInput ?? DEFAULTS.synthInput;
    this.debug = { ...(fields.debug ?? DEFAULTS.debug) };
  }

  static fromJSON(value: unknown, source = "env"): XrEnvConfig {
    if (!isObject(value)) throw new Error(`${source}: expected a JSON object`);
    return new XrEnvConfig({
      profile: field(value, "profile", source),
      renderScale: field(value, "renderScale", source),
      timing: field(value, "timing", source),
      passthrough: field(value, "passthrough", source),
      renderer: field(value, "renderer", source),
      webgpuValidate: field(value, "webgpuValidate", source),
      premultipliedAlpha: field(value, "premultipliedAlpha", source),
      eyeHeight: field(value, "eyeHeight", source),
      net: field(value, "net", source),
      synthInput: field(value, "synthInput", source),
      debug: value.debug === undefined ? undefined : debugFromJSON(value.debug, `${source}: debug`),
    });
  }

  /** The file's fields; "timing" is left out while it is the profile's default. */
  toJSON(): XrEnv {
    return {
      profile: this.profile,
      renderScale: this.renderScale,
      timing: this.timing,
      passthrough: this.passthrough,
      renderer: this.renderer,
      webgpuValidate: this.webgpuValidate,
      premultipliedAlpha: this.premultipliedAlpha,
      eyeHeight: this.eyeHeight,
      net: this.net,
      synthInput: this.synthInput,
      debug: { ...this.debug },
    };
  }
}
