/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Build-time product flag: the Work environment. Off unless `"true"`. */
  readonly VITE_ASTRA_WORK?: string;
  /**
   * Build-time debug gate for the chrome instrument. The release bundle never
   * sets it, so the instrument is not in the release graph at all; a debug
   * bundle also needs `ASTRA_STRICT=1` in the process environment to arm.
   */
  readonly VITE_ASTRA_STRICT?: string;
}

// P2-T08: Firefox chrome modules (`overlay/astra/host/*.sys.mjs`) resolve
// only in the chrome document at runtime (cf. ui/shell/src/host.js). The
// `/* @vite-ignore */` dynamic import keeps the specifier out of the bundle;
// this declaration keeps the typechecker quiet outside the browser.
declare module "resource://*" {
  const module: unknown;
  export default module;
}
