/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// One adapter over the engine's split-view API; SplitView.sys.mjs is the only
// caller. Upstream names: gBrowser.addTabSplitView(), TabSplitView.tabs/panels/
// unsplitTabs(), tab.splitview and tabpanels.splitViewSplitter.

export function splitViewOf(tab) {
  return tab?.splitview ?? null;
}

export function panelList(splitview) {
  return splitview?.panels ?? [];
}

export function tabList(splitview) {
  return splitview?.tabs ?? [];
}

export function splitViewsOf(gb) {
  const out = [];
  for (const tab of gb?.tabs ?? []) {
    const splitview = splitViewOf(tab);
    if (splitview && !out.includes(splitview)) out.push(splitview);
  }
  return out;
}

export function createSplitView(gb, tabs) {
  try {
    return gb?.addTabSplitView?.(tabs, { trigger: null }) ?? null;
  } catch {
    return null;
  }
}

export function unsplitView(splitview, reason) {
  splitview.unsplitTabs(reason);
}

export function splitterOf(gb) {
  return gb?.tabpanels?.splitViewSplitter ?? null;
}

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

export function setPanelWidth(panel, width) {
  try {
    panel.style.flex = "0 0 auto";
    panel.style.width = `${Math.round(width)}px`;
    panel.setAttribute("width", String(Math.round(width)));
  } catch {
    // Detached.
  }
}

export function clearPanelWidth(panel) {
  try {
    panel.removeAttribute("width");
    panel.style.removeProperty("width");
    panel.style.removeProperty("flex");
  } catch {
    // Detached.
  }
}

/** Keep a laid-out pane out of paint and hit testing without reflowing it. */
export function setPanelParked(panel, parked) {
  try {
    if (parked) panel.style.visibility = "hidden";
    else panel.style.removeProperty("visibility");
  } catch {
    // Detached.
  }
}
