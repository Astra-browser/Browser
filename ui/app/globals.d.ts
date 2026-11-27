/**
 * The untrusted globals this app reaches for, declared once.
 *
 * Each of these is a boundary: Firefox chrome exposes `Services`, the shell
 * publishes `__astraHost`, and the test harness installs `__TAURI_INTERNALS__`.
 * Declaring their shapes here keeps the call sites typed instead of asserted.
 */
import type { HostModules } from "@astra/bridge";

declare global {
  interface Window {
    /** Firefox `Services`, the per-process singleton shared by chrome documents. */
    Services?: {
      astraHost?: HostModules;
      astraHosts?: WeakMap<Window, HostModules>;
    };
    /** The shell's Frame dispatch, on the embedding chrome window. */
    __astraHost?: {
      Frame?: { dispatchWindowControl?: (opts: { action: string }) => Promise<unknown> };
    };
    /** Firefox `nsIDOMWindow.windowState`: 0 normal, 1 maximized, 2 minimized. */
    windowState?: number;
    /** Test and probe seam: the bridge's live route call. */
    __astraInvoke?: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
    /** Tauri's internals object, installed by the host or a test harness. */
    __TAURI_INTERNALS__?: Record<string, unknown>;
    /** The content-script style API, and its semantic runtime, on a content window. */
    __astra_content_style_v1__?: unknown;
    __astraSemanticRuntimeV1?: unknown;
  }

  interface CSS {
    highlights?: Map<string, Highlight>;
  }

  /** Firefox chrome's module loader. */
  var ChromeUtils:
    | {
        importESModule: (id: string) => {
          PrivateBrowsingUtils?: { isWindowPrivate: (win: Window) => boolean };
        };
      }
    | undefined;

  /** The shell's ready hook, installed before the chrome entry is imported. */
  var __ASTRA_READY__: ((mode: string) => void) | undefined;
}

export {};
