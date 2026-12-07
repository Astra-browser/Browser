/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The per-tab exclusions shared by the sleeping driver and the group-unload
// action. Pure: no Firefox internals, so the contract test runs it in Node.
// The order matches `crates/astra-core/src/sleeping.rs`: active, already
// discarded, audible, pinned, DevTools.

export function tabState({
  id = "",
  space_id = null,
  folder_id = null,
  last_active_ms = 0,
  active = false,
  audible = false,
  pinned = false,
  devtools_open = false,
  discarded = false,
} = {}) {
  return {
    id,
    space_id,
    folder_id,
    last_active_ms,
    active: active === true,
    audible: audible === true,
    pinned: pinned === true,
    devtools_open: devtools_open === true,
    discarded: discarded === true,
  };
}

/** The exclusion for a tab, or null. */
export function exclusionReason(tab) {
  if (tab.active) return "active";
  if (tab.discarded) return "already-discarded";
  if (tab.audible) return "audible";
  if (tab.pinned) return "pinned";
  if (tab.devtools_open) return "devtools";
  return null;
}

function inScope(tab, scope) {
  const space = scope?.space_id;
  const folder = scope?.folder_id;
  if (space !== undefined && space !== null && space !== "") {
    return tab.space_id === space;
  }
  if (folder !== undefined && folder !== null && folder !== "") {
    return tab.folder_id === folder;
  }
  return false;
}

/**
 * Split every tab of one Space or folder into what the host may unload and
 * what it must leave alone, naming the exclusion. Tabs outside the scope are
 * not reported at all: they are not part of the decision.
 */
export function selectForUnload(tabs, scope = {}) {
  const unload = [];
  const kept = [];
  for (const tab of tabs) {
    if (!inScope(tab, scope)) continue;
    const reason = exclusionReason(tab);
    if (reason === null) unload.push(tab.id);
    else kept.push({ id: tab.id, reason });
  }
  return { unload, kept };
}
