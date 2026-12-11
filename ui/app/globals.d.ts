/** Untrusted globals this app reaches for, declared once at the boundary. */
import type { HostModules } from "@astra/bridge";

declare global {
  interface Window {
    Services?: {
      astraHost?: HostModules;
      astraHosts?: WeakMap<Window, HostModules>;
      env?: { get: (name: string) => string | null };
    };
    __astraHost?: {
      Frame?: { dispatchWindowControl?: (opts: { action: string }) => Promise<unknown> };
    };
    /** 0 normal, 1 maximized, 2 minimized. */
    windowState?: number;
    __astraInvoke?: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
    __astraStrict?: {
      report: () => Promise<unknown>;
      summary: () => void;
      stop: () => void;
    };
    /** Chrome-only globals the debug instrument writes its report through. */
    PathUtils?: {
      join: (...parts: string[]) => string;
      tmpDir?: string;
      profileDir?: string;
    };
    IOUtils?: {
      writeUTF8?: (path: string, text: string) => Promise<number>;
      write?: (path: string, data: Uint8Array) => Promise<number>;
    };
    __TAURI_INTERNALS__?: Record<string, unknown>;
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

  var __ASTRA_READY__: ((mode: string) => void) | undefined;
}

export {};
