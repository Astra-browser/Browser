/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The per-tab exclusions shared by the sleeping driver and group unload. Pure:
// no Firefox internals. The order matches `sleeping.rs`, with a host-only
// unsaved check last.

export function tabState({
  id = "",
  url = "",
  space_id = null,
  window_id = "",
  last_active_ms = 0,
  active = false,
  audible = false,
  pinned = false,
  devtools_open = false,
  discarded = false,
  unsaved = false,
} = {}) {
  return {
    id,
    url,
    space_id,
    window_id,
    last_active_ms,
    active: active === true,
    audible: audible === true,
    pinned: pinned === true,
    devtools_open: devtools_open === true,
    discarded: discarded === true,
    unsaved: unsaved === true,
  };
}

/** The exclusion for a tab, or null. */
export function exclusionReason(tab) {
  if (tab.active) return "active";
  if (tab.discarded) return "already-discarded";
  if (tab.audible) return "audible";
  if (tab.pinned) return "pinned";
  if (tab.devtools_open) return "devtools";
  if (tab.unsaved) return "unsaved";
  return null;
}

/**
 * Split one Space's tabs into what the host may unload and what it must leave
 * alone, naming the exclusion. Tabs outside the Space are not reported at all:
 * they are not part of the decision.
 */
export function selectForUnload(tabs, scope = {}) {
  const space = scope?.space_id;
  const unload = [];
  const kept = [];
  if (space === undefined || space === null || space === "") {
    return { unload, kept };
  }
  for (const tab of tabs) {
    if (tab.space_id !== space) continue;
    const reason = exclusionReason(tab);
    if (reason === null) unload.push(tab.id);
    else kept.push({ id: tab.id, reason });
  }
  return { unload, kept };
}
