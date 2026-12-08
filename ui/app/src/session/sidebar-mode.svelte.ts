import { commands } from "$shared/ipc/bindings";
import {
  COMPACT_WIDTH,
  DEFAULT_EXPANDED_WIDTH,
  MAX_EXPANDED_WIDTH,
  MIN_EXPANDED_WIDTH,
  SIDEBAR_MODE_KEY,
  SIDEBAR_STATE_KEY,
  legacySidebarMode,
  parseSidebarState,
  serializeSidebarState,
  shapeOfMode,
  type SidebarMode,
  type SidebarState,
} from "./sidebar-store";

export { COMPACT_WIDTH, MAX_EXPANDED_WIDTH, MIN_EXPANDED_WIDTH } from "./sidebar-store";
export type { SidebarMode } from "./sidebar-store";

/** What the toggle puts the column into. */
const PUT_AWAY: SidebarMode = "hidden";

/**
 * Dragging the handle below this snaps to the rail, and dragging back out of
 * the rail snaps to the minimum expanded width. Nothing settles in the gap,
 * so the sidebar is always in one of its two designed shapes.
 */
export const SNAP_THRESHOLD = 140;

let mode = $state.raw<SidebarMode>("default");
let desiredMode: SidebarMode = "default";
let expandedWidth = $state.raw(DEFAULT_EXPANDED_WIDTH);
let drag: {
  mode: SidebarMode;
  desired: SidebarMode;
  expanded: number;
  pending: number;
  published: number;
} | null = null;
/**
 * The width the column shows while the handle is held. It follows the pointer
 * on every move (the layout is never left to snap on release), but the shape
 * the column settles into is still decided when the drag ends.
 */
let dragPreview = $state.raw<number | null>(null);
let resizeSettlement = $state(0);
// One ordering counter, seeded above every earlier owner: an earlier
// document, and an earlier copy of this module in the same document, which a
// module reloaded in place leaves behind with native still holding its count.
let resizeRevision = $state(Math.trunc((performance.timeOrigin + performance.now()) * 1024));
export const sidebarResizeRevision = () => resizeRevision;
export function claimSidebarResizeOwner() {
  return ++resizeRevision;
}
export const sidebarResizeActive = () => drag !== null;
export const sidebarResizeSettlement = () => resizeSettlement;

export const sidebarMode = () => mode;
export const isCompact = () => mode === "compact";
export const isHidden = () => mode === "hidden" && !held;

/** Whether the column, or the card a put-away column slides out as, is on
 *  screen. The card carries the column's own head, so the same control has to
 *  own the address field while it is out. */
let cardShown = $state.raw(false);
export const sidebarCardShown = () => cardShown;
export function setSidebarCardShown(value: boolean) {
  if (value === cardShown) return;
  cardShown = value;
}

/** A destination that wants the column in view, the rail of Work or a tool,
 *  holds a hidden sidebar out for as long as it is shown. */
let held = $state.raw(false);
export function holdShown(value: boolean) {
  if (value === held) return;
  held = value;
  if (mode === "hidden") publish(true);
}
export const expanded = () => expandedWidth;
/** The live width a held handle is showing, or null when no drag is running. */
export const sidebarDragWidth = () => dragPreview;
/** The chrome gap between the rail and an open utility panel. */
export const PANEL_GAP = 8;
let panelExtent = $state.raw(0);

/** The column's own width, beside the rail: what the resize handle moves and
 *  what the tool and settings panels add to. */
export const effectiveWidth = () =>
  panelExtent > 0
    ? COMPACT_WIDTH + PANEL_GAP + panelExtent
    : mode === "compact"
      ? COMPACT_WIDTH
      : // Hidden keeps its width: it comes back over the page at that width.
        expandedWidth;

/** What native insets the page by. The tools live inside the column now, so
 *  the column's own width is the whole sidebar. */
export const publishedWidth = () => effectiveWidth();

export const hasPanel = () => panelExtent > 0;

/** A utility panel borrows width beside the rail without changing the persisted mode. */
export function setPanelExtent(extent: number) {
  const next = Math.max(0, Math.min(MAX_EXPANDED_WIDTH - COMPACT_WIDTH - PANEL_GAP, extent));
  if (next === panelExtent) return;
  panelExtent = next;
  publish(true);
}

function clampExpanded(value: number) {
  return Math.max(MIN_EXPANDED_WIDTH, Math.min(MAX_EXPANDED_WIDTH, Math.round(value)));
}

/** Resolves a raw drag width to whichever designed shape it lands in. */
export function resolveDragWidth(value: number): { mode: SidebarMode; expanded: number } {
  if (!Number.isFinite(value) || value < SNAP_THRESHOLD) {
    return { mode: PUT_AWAY, expanded: expandedWidth };
  }
  return { mode: "default", expanded: clampExpanded(value) };
}

/**
 * Tells native the column's width. `travel` marks a deliberate change of
 * shape — a toggle, a snap, a tool opening — which the page slides with;
 * a drag in progress or a restored preference moves it without ceremony.
 */
function publish(travel = false) {
  resizeRevision++;
  if (drag) cancelSidebarResize();
  const width = publishedWidth();
  void commands.sidebarSetWidth(width, travel, resizeRevision);
  void commands.sidebarSetHidden(isHidden());
}

export function applyDragWidth(value: number) {
  if (drag) {
    drag.pending = value;
    previewSidebarResize(value);
    return;
  }
  const next = resolveDragWidth(value);
  if (next.mode === mode && next.expanded === expandedWidth) return;
  const modeChanged = next.mode !== mode;
  mode = next.mode;
  expandedWidth = next.expanded;
  desiredMode = mode;
  publish(modeChanged);
  save();
}

export function beginSidebarResize() {
  if (drag) return;
  const width = effectiveWidth();
  drag = { mode, desired: desiredMode, expanded: expandedWidth, pending: width, published: width };
  dragPreview = width;
}

/**
 * Moves the column to the pointer's width without settling the shape. The
 * bounds are the expanded ones, so the live edge never passes the minimum the
 * column can actually occupy; a release below the snap point still puts it away.
 */
export function previewSidebarResize(value: number) {
  if (!drag) return;
  const raw = Number.isFinite(value) ? value : drag.pending;
  drag.pending = Math.max(COMPACT_WIDTH, Math.min(MAX_EXPANDED_WIDTH, Math.round(raw)));
  const next = Math.max(MIN_EXPANDED_WIDTH, drag.pending);
  if (next === dragPreview) return;
  dragPreview = next;
}

/**
 * Tells native where the live edge is. Called at most once per display frame
 * by the handle, when the bound width actually changes.
 */
export function publishSidebarResize() {
  if (!drag || dragPreview === null || drag.published === dragPreview) return;
  drag.published = dragPreview;
  resizeRevision++;
  // No travel: the page tracks the pointer instead of chasing it.
  void commands.sidebarSetWidth(dragPreview, false, resizeRevision);
}

export function finishSidebarResize(value: number) {
  if (!drag) return;
  drag = null;
  dragPreview = null;
  adoptResizeWidth(value);
  // The page travels the last few pixels to the settled shape.
  void commands.sidebarSetWidth(publishedWidth(), true, resizeRevision);
}

export function cancelSidebarResize() {
  if (!drag) return;
  drag = null;
  if (dragPreview === null) return;
  dragPreview = null;
  // A cancelled drag published live widths; put the page back at the shape
  // the column never left.
  publish();
}

/** Native has admitted one final width; adopt its display shape without another layout command. */
export function adoptResizeWidth(value: number, revision = resizeRevision) {
  if (revision !== resizeRevision) return;
  if (!Number.isFinite(value)) return;
  // A fast drag overshoots the bounds; it lands on the nearest one.
  const next = resolveDragWidth(Math.max(COMPACT_WIDTH, Math.min(MAX_EXPANDED_WIDTH, value)));
  if (next.mode === "hidden") {
    expandedWidth = next.expanded;
    resizeSettlement++;
    cancelSidebarResize();
    if (mode !== "hidden") {
      mode = "hidden";
      desiredMode = "hidden";
      publish(true);
    }
    save();
    return;
  }
  mode = next.mode;
  desiredMode = mode;
  expandedWidth = next.expanded;
  resizeSettlement++;
  save();
}

let resizeListenerInstalled = false;
function installResizeListener() {
  if (resizeListenerInstalled) return;
  resizeListenerInstalled = true;
  window.addEventListener("astra:sidebar-width-selected", (event) => {
    if (!(event instanceof CustomEvent) || !event.detail || typeof event.detail !== "object")
      return;
    const { width, revision } = event.detail;
    if (typeof width === "number" && typeof revision === "number")
      adoptResizeWidth(width, revision);
  });
}

// The shape this column last saved, until the store reports it back. Values
// arriving meanwhile are the store catching up with saves made here, not a
// change from elsewhere: adopting them would snap the column back to a shape
// it has already left. A save whose report never comes stops counting.
let saving: { mode: SidebarMode; timer: ReturnType<typeof setTimeout> } | null = null;

/** The record written for this column. The mode is mirrored to its own key so
 *  the Settings page reads the shape that is actually on screen. */
function state(): SidebarState {
  return { shape: shapeOfMode(mode), mode, width: expandedWidth };
}

function save() {
  if (saving) clearTimeout(saving.timer);
  saving = { mode, timer: setTimeout(() => (saving = null), 2000) };
  void commands.settingSet(SIDEBAR_STATE_KEY, serializeSidebarState(state()));
  void commands.settingSet(SIDEBAR_MODE_KEY, mode);
}

/** The rail was once a shape a person picked; it is the hidden one now. */
const chosen = (stored: SidebarMode): SidebarMode => (stored === "compact" ? PUT_AWAY : stored);

/** A stored preference reached this column: from here, or from elsewhere. */
export function adoptMode(stored: SidebarMode) {
  const next = chosen(stored);
  if (saving) {
    if (next === saving.mode) {
      clearTimeout(saving.timer);
      saving = null;
    }
    return;
  }
  cancelSidebarResize();
  if (next === mode) return;
  mode = next;
  desiredMode = next;
  publish();
  save();
}

export function setMode(next: SidebarMode) {
  cancelSidebarResize();
  if (next === mode) return;
  mode = next;
  desiredMode = next;
  publish(true);
  save();
}

/**
 * Shows the full column for a moment without touching the preference. The
 * returned function puts the rail back, unless a shape was chosen meanwhile.
 */
export function expandBriefly(): () => void {
  cancelSidebarResize();
  const away = mode;
  if (away === "default") return () => {};
  mode = "default";
  publish(true);
  return () => {
    if (mode !== "default" || desiredMode !== away) return;
    cancelSidebarResize();
    mode = away;
    publish(true);
  };
}

export function toggleMode() {
  cancelSidebarResize();
  desiredMode = desiredMode === "default" ? PUT_AWAY : "default";
  setMode(desiredMode);
}

/**
 * Adopts the persisted mode. The width is published afterwards so native
 * layout matches the restored shape on the first paint rather than after the
 * first interaction.
 */
export async function init(): Promise<void> {
  installResizeListener();
  const raw = await read(SIDEBAR_STATE_KEY);
  const stored = parseSidebarState(raw);
  if (stored) {
    mode = chosen(stored.mode);
    desiredMode = mode;
    expandedWidth = clampExpanded(stored.width);
  } else if (raw === null) {
    const legacy = legacySidebarMode(await read(SIDEBAR_MODE_KEY));
    if (legacy) {
      mode = chosen(legacy);
      desiredMode = mode;
    }
  }
  publish();
}

/** A missing or unreadable value is not a startup failure; the default shape
 *  and width are always valid. */
async function read(key: string): Promise<string | null> {
  try {
    return await commands.settingGet(key);
  } catch {
    return null;
  }
}
