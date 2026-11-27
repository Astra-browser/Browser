/**
 * Astra's own persisted sidebar model: the shape the column was left in, the
 * mode the person chose and the width. It is Astra state in Astra's settings
 * store; nothing here reads the engine's sidebar controller or a native
 * sidebar preference.
 *
 * A record is validated as a whole on read. A shape that no longer matches the
 * mode the current model can render (a retained card in a window that opens as
 * a full column), an unknown version, a retired field or a width outside the
 * designed bounds is not repaired field by field: the caller gets no record and
 * falls back to the default, so a stale write can never produce a broken
 * column.
 */

export type SidebarShape = "column" | "card";
export type SidebarMode = "default" | "compact" | "hidden";

export type SidebarState = {
  shape: SidebarShape;
  mode: SidebarMode;
  width: number;
};

/** The record key; `sidebar.mode` stays the mode the Settings page edits. */
export const SIDEBAR_STATE_KEY = "sidebar.state";
export const SIDEBAR_MODE_KEY = "sidebar.mode";
export const SIDEBAR_STATE_VERSION = 1;

export const COMPACT_WIDTH = 56;
export const MIN_EXPANDED_WIDTH = 252;
export const MAX_EXPANDED_WIDTH = 460;
export const DEFAULT_EXPANDED_WIDTH = 260;

export const DEFAULT_SIDEBAR_STATE: SidebarState = {
  shape: "column",
  mode: "default",
  width: DEFAULT_EXPANDED_WIDTH,
};

/** The shape each mode renders as: the rail and the put-away card are cards. */
export function shapeOfMode(mode: SidebarMode): SidebarShape {
  return mode === "default" ? "column" : "card";
}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSidebarMode(value: unknown): value is SidebarMode {
  return value === "default" || value === "compact" || value === "hidden";
}

function isSidebarShape(value: unknown): value is SidebarShape {
  return value === "column" || value === "card";
}

function isExpandedWidth(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_EXPANDED_WIDTH &&
    value <= MAX_EXPANDED_WIDTH
  );
}

/** A stored record, or null when it no longer fits the current model. */
export function parseSidebarState(raw: string | null): SidebarState | null {
  if (raw === null) return null;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(stored)) return null;
  if (stored["version"] !== SIDEBAR_STATE_VERSION) return null;
  const mode = stored["mode"];
  const shape = stored["shape"];
  const width = stored["width"];
  if (!isSidebarMode(mode) || !isSidebarShape(shape) || !isExpandedWidth(width)) return null;
  if (shape !== shapeOfMode(mode)) return null;
  return { shape, mode, width };
}

export function serializeSidebarState(state: SidebarState): string {
  return JSON.stringify({
    version: SIDEBAR_STATE_VERSION,
    shape: state.shape,
    mode: state.mode,
    width: state.width,
  });
}

/** The pre-record mode key, still read so an upgrade keeps the shape. */
export function legacySidebarMode(raw: string | null): SidebarMode | null {
  return isSidebarMode(raw) ? raw : null;
}
