/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The one adapter over the engine's split-view API.
//
// Upstream dependency: `gBrowser.addTabSplitView()`, the `TabSplitView` wrapper
// it returns (`tabs`, `panels`, `unsplitTabs()`), the `tab.splitview` back
// reference, and the `tabpanels.splitViewSplitter` node, all in the engine's
// `browser/components/tabbrowser` chrome. The engine opens two panes itself;
// Astra's third pane is the same wrapper rebuilt with three tabs, and the pane
// widths are the `width` attributes the engine reads.
//
// This module exists so those names live in exactly one file. It carries no
// policy and keeps no state: every helper answers with the live engine object,
// so a future upstream change breaks this adapter rather than the shell.
// `overlay/astra/host/SplitView.sys.mjs` is the only caller.

/** The engine's split wrapper a tab belongs to, or null for a lone tab. */
export function splitViewOf(tab) {
  return tab?.splitview ?? null;
}

/** The live pane nodes of one split, in tab order (the engine's flex order). */
export function panelList(splitview) {
  return splitview?.panels ?? [];
}

/** The live tabs of one split, in the engine's member order. */
export function tabList(splitview) {
  return splitview?.tabs ?? [];
}

/** Every distinct split view the window currently carries, active or parked. */
export function splitViewsOf(gb) {
  const out = [];
  for (const tab of gb?.tabs ?? []) {
    const splitview = splitViewOf(tab);
    if (splitview && !out.includes(splitview)) out.push(splitview);
  }
  return out;
}

/** Build one split over live tabs, or null when the engine refuses it. */
export function createSplitView(gb, tabs) {
  try {
    return gb?.addTabSplitView?.(tabs, { trigger: null }) ?? null;
  } catch {
    return null;
  }
}

/** Take a split apart. Throws exactly as the engine does; callers decide. */
export function unsplitView(splitview, reason) {
  splitview.unsplitTabs(reason);
}

/** The engine's own divider, or null where the deck has no splitter. */
export function splitterOf(gb) {
  return gb?.tabpanels?.splitViewSplitter ?? null;
}

/** The engine events that change split membership or which pane is in front. */
export const SPLIT_EVENTS = [
  "TabSplitViewActivate",
  "TabSplitViewDeactivate",
  "SplitViewCreated",
  "SplitViewRemoved",
  "SplitViewTabChange",
];

/** The width the engine has stored for a pane, or null when it is flexible.
 *
 * The engine keeps pane sizes as an inline `width` and a `width` attribute;
 * the attribute survives a re-render the inline style does not. */
export function storedPanelWidth(panel) {
  const inline = Number.parseFloat(panel?.style?.width ?? "");
  if (Number.isFinite(inline) && inline > 0) return inline;
  const attr = Number(panel?.getAttribute?.("width"));
  if (Number.isFinite(attr) && attr > 0) return attr;
  return null;
}

/** Set the engine's pane width; the last pane stays flexible. */
export function setPanelWidth(panel, width) {
  try {
    panel.style.flex = "0 0 auto";
    panel.style.width = `${Math.round(width)}px`;
    panel.setAttribute("width", String(Math.round(width)));
  } catch {
    // Detached.
  }
}

/** Return a pane to the engine's flexible layout. */
export function clearPanelWidth(panel) {
  try {
    panel.removeAttribute("width");
    panel.style.removeProperty("width");
    panel.style.removeProperty("flex");
  } catch {
    // Detached.
  }
}

/** Keep a laid-out pane out of paint and hit testing, or put it back.
 *
 * A parked split keeps its boxes and its pane widths so re-entering it never
 * resizes or reloads its pages, but a parked split is not the page in front:
 * `visibility` is the one property that leaves the box laid out while making
 * it neither painted nor a hit-test target. */
export function setPanelParked(panel, parked) {
  try {
    if (parked) panel.style.visibility = "hidden";
    else panel.style.removeProperty("visibility");
  } catch {
    // Detached.
  }
}
