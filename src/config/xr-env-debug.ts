/** The XR_*_DEBUG flags (config.ts parses them). */
export interface XrEnvDebug {
  /** XR_INPUT_DEBUG=1: input/pose/controller debug logs. */
  input: boolean;
  /** XR_SCENE_DEBUG=1: per-frame floor-flash probe (costs fps). */
  scene: boolean;
  /** XR_PIXEL_DEBUG=1: swapchain pixel samples every 30 frames (costs fps). */
  pixel: boolean;
  /** XR_GL_DEBUG=1: WebGL2 shim glGetError after every call. */
  gl: boolean;
  /** XR_GL_TRACE=all: with gl, also log key pipeline calls. */
  glTraceAll: boolean;
}
