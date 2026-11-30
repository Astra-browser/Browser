/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Per-space browsing history.
//
// Places keeps one visit database per running profile directory, and this
// build must not fork it. Aster therefore owns a visit-to-space index and the
// History surface reads through this module: a visit made in space A is not
// listed, counted or searched while space B is in front. The raw Places file
// is not partitioned; that limit is stated in Settings and in
// `NATIVE_SURFACES.md`.
//
// Index shape: (space, url) -> { url, space_id, title, visited_at, gen }. URL
// is normalised without its fragment, so a fragment scroll does not create a
// second entry. The index is bounded (MAX_ENTRIES); the oldest rows are
// dropped. Writes are debounced, and the one timer is cleared by
// `__resetSpaceHistoryForTests`.
//
// Deletion: flush merges the persisted index so another window's visits
// survive, which means a bare delete cannot be written back. Each space
// therefore carries a generation watermark; a clear raises it, every row
// records the generation it was written in, and any row below the space's
// watermark is dropped on load and on merge. A stale window can no longer
// resurrect a cleared visit, including after a restart.
//
// Isolation: a private window calls `note` with `private: true` and nothing is
// recorded. A space id that does not belong to the active profile is refused
// without confirming that it exists.

import { HOST_API_VERSION, err, ok } from "./Envelope.sys.mjs";
import {
  __activeProfileId,
  __activeSpaceId,
  __spacesState,
  __tabsState,
} from "./Tabs.sys.mjs";
import { HistoryCall } from "./HistoryCall.sys.mjs";
import { __nativeBinding } from "./SplitView.sys.mjs";

export const INDEX_PREF = "astra.history.spaces.v1";
export const WATERMARK_PREF = "astra.history.spaces.watermarks.v1";
export const MAX_ENTRIES = 5000;
export const PAGE_LIMIT = 100;
const MAX_SCAN_PAGES = 8;

let _index = null; // Map url -> entry
let _watermarks = null; // Map space_id -> generation
let _timer = null;

function services() {
  try {
    return globalThis.Services ?? null;
  } catch {
    return null;
  }
}

function privateWindow(window_id = "") {
  try {
    const win =
      __nativeBinding(window_id)?.win ??
      services()?.wm?.getMostRecentWindow("navigator:browser") ??
      null;
    const CU = globalThis.ChromeUtils;
    if (win && CU) {
      const { PrivateBrowsingUtils } = CU.importESModule(
        "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
      );
      return PrivateBrowsingUtils.isWindowPrivate(win) === true;
    }
    return win?.document?.documentElement?.getAttribute("privatebrowsingmode") === "temporary";
  } catch {
    return false;
  }
}

function settingFlag(name, fallback) {
  try {
    const prefs = services()?.prefs;
    if (!prefs) return fallback;
    const raw = prefs.getStringPref(name, "");
    if (raw === "true") return true;
    if (raw === "false") return false;
    return prefs.getBoolPref(name, fallback);
  } catch {
    return fallback;
  }
}

function normalise(url) {
  if (typeof url !== "string" || url === "") return "";
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) return "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
}

function load() {
  if (_index) return _index;
  _index = new Map();
  const marks = watermarks();
  try {
    const raw = services()?.prefs?.getStringPref(INDEX_PREF, "[]") ?? "[]";
    const rows = JSON.parse(raw);
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!row || typeof row.url !== "string" || typeof row.space_id !== "string") continue;
        if (isCleared(row, marks)) continue;
        _index.set(`${row.space_id}\u0000${row.url}`, {
          url: row.url,
          space_id: row.space_id,
          title: typeof row.title === "string" ? row.title : "",
          visited_at: Number.isFinite(row.visited_at) ? row.visited_at : 0,
          gen: generation(row),
        });
      }
    }
  } catch {
    _index = new Map();
  }
  return _index;
}

/** Read the persisted space generations; the cache is refreshed on a merge. */
function readWatermarks() {
  const marks = new Map();
  try {
    const raw = services()?.prefs?.getStringPref(WATERMARK_PREF, "{}") ?? "{}";
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [space, value] of Object.entries(parsed)) {
        if (typeof space === "string" && Number.isSafeInteger(value) && value > 0) {
          marks.set(space, value);
        }
      }
    }
  } catch {
    // A corrupt watermark reads as none: older rows still load, and the next
    // clear rewrites the table.
  }
  return marks;
}

function watermarks({ refresh = false } = {}) {
  if (!_watermarks) {
    _watermarks = readWatermarks();
    return _watermarks;
  }
  if (refresh) {
    // A generation never decreases, so keep the higher of the persisted table
    // and this process's cache. If the watermark write failed, the cache still
    // holds the raised generation and flush drops the rows it protects instead
    // of re-merging them from the stale persisted table.
    const persisted = readWatermarks();
    for (const [space, value] of _watermarks) {
      if (value > (persisted.get(space) ?? 0)) persisted.set(space, value);
    }
    _watermarks = persisted;
  }
  return _watermarks;
}

function watermarkOf(space, marks) {
  return asGeneration(marks.get(space));
}

function generation(row) {
  return asGeneration(row?.gen);
}

/** One normalisation for both a row's generation and a space's watermark. */
function asGeneration(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** A row belongs to a clear once its generation is below the space watermark. */
function isCleared(row, marks) {
  return generation(row) < watermarkOf(row.space_id, marks);
}

/** The persisted index as a Map, with already-cleared rows left out. */
function persistedIndex(marks) {
  const rows = new Map();
  try {
    const raw = JSON.parse(services()?.prefs?.getStringPref(INDEX_PREF, "[]") ?? "[]");
    for (const row of Array.isArray(raw) ? raw : []) {
      if (!row?.url || !row?.space_id || isCleared(row, marks)) continue;
      rows.set(`${row.space_id}\u0000${row.url}`, row);
    }
  } catch {
    // A corrupt store reads as empty; this window's index still writes.
  }
  return rows;
}

/** Drop cleared rows from the cache and return what survives the merge. */
function purgeCleared(marks) {
  const index = load();
  for (const [key, row] of index) {
    if (isCleared(row, marks)) index.delete(key);
  }
  return index;
}

/** The cached index with any row another window has since cleared removed. */
function visibleIndex() {
  return purgeCleared(watermarks({ refresh: true }));
}

function persistWatermarks() {
  try {
    const prefs = services()?.prefs;
    if (!prefs) return false;
    prefs.setStringPref(WATERMARK_PREF, JSON.stringify(Object.fromEntries(watermarks())));
    return true;
  } catch {
    return false;
  }
}

function flush() {
  if (_timer !== null) {
    clearTimeout(_timer);
    _timer = null;
  }
  // Merge with the store before writing: another window's module has its own
  // cache and last-writer-wins would erase its visits. Rows below a space's
  // watermark are the exception: they were deleted, so they never merge back.
  const marks = watermarks({ refresh: true });
  const merged = new Map(persistedIndex(marks));
  for (const [key, row] of purgeCleared(marks)) merged.set(key, row);
  const rows = [...merged.values()]
    .sort((a, b) => b.visited_at - a.visited_at)
    .slice(0, MAX_ENTRIES);
  try {
    const prefs = services()?.prefs;
    if (!prefs) return false;
    prefs.setStringPref(INDEX_PREF, JSON.stringify(rows));
    return true;
  } catch {
    return false;
  }
}

function scheduleFlush() {
  if (_timer !== null) return;
  _timer = setTimeout(() => {
    _timer = null;
    flush();
  }, 1500);
}

/** A space is addressable only while it belongs to the profile in front. */
function ownedSpace(spaceId) {
  const id = typeof spaceId === "string" && spaceId !== "" ? spaceId : __activeSpaceId();
  const spaces = __spacesState()?.spaces ?? [];
  const space = spaces.find((row) => row.id === id);
  if (!space || space.profile_id !== __activeProfileId()) return null;
  return id;
}

/** Pure filter used by the list path and the contract test. */
export function filterVisits(rows, allowedUrls, { showOther = false } = {}) {
  if (showOther) return rows;
  const allowed = allowedUrls instanceof Set ? allowedUrls : new Set(allowedUrls ?? []);
  return rows.filter((row) => allowed.has(normalise(row.url)));
}

/** Record one committed visit for the tab's own space. */
export function noteVisit({ url, space_id = "", title = "", visited_at = 0, private: isPrivate = false } = {}) {
  if (isPrivate) return { recorded: false, reason: "private_context" };
  const clean = normalise(url);
  if (clean === "") return { recorded: false, reason: "not_storable" };
  const space = ownedSpace(space_id);
  if (!space) return { recorded: false, reason: "space_not_owned" };
  const index = load();
  // A URL may be visited in two spaces. The index therefore keys by
  // (space, url), so one space's visit never moves or hides another's.
  index.set(`${space}\u0000${clean}`, {
    url: clean,
    space_id: space,
    title: typeof title === "string" ? title.slice(0, 300) : "",
    visited_at: Number.isFinite(visited_at) && visited_at > 0 ? visited_at : Date.now(),
    gen: watermarkOf(space, watermarks({ refresh: true })),
  });
  if (index.size > MAX_ENTRIES) {
    const oldest = [...index.values()].sort((a, b) => a.visited_at - b.visited_at).slice(0, index.size - MAX_ENTRIES);
    for (const row of oldest) index.delete(`${row.space_id}\u0000${row.url}`);
  }
  scheduleFlush();
  return { recorded: true };
}

/** Record a visit from a native tab, resolving its space in the model. */
export function noteTabVisit(astraTabId, url, title = "") {
  try {
    const tab = __tabsState()?.tabs?.get(astraTabId);
    if (!tab) return { recorded: false, reason: "no_such_tab" };
    return noteVisit({
      url,
      space_id: tab.space_id,
      title,
      private: tab.private === true,
    });
  } catch {
    return { recorded: false, reason: "no_such_tab" };
  }
}

export const SpaceHistory = {
  /**
   * The `history_call` seam used by the History page and panel. A page read
   * is scoped to the space in front; the other kinds keep the engine's own
   * answers so a closed tab and a forget behave exactly as before.
   */
  async call({ request_id = "", profile = "", expected_profile = "", call = null, window_id = "" } = {}) {
    const scope = typeof profile === "string" && profile !== "" ? profile : expected_profile;
    if (privateWindow(window_id)) {
      return err(request_id, "private_context", "a private window keeps no history");
    }
    if (!call || typeof call !== "object") return err(request_id, "invalid", "a history call is required");
    if (call.kind === "page") {
      return SpaceHistory.list({
        request_id,
        profile: scope,
        window_id,
        query: call.query,
        before: call.before,
        limit: call.limit,
        range: call.range,
        show_other:
          services()?.prefs?.getStringPref("astra.settings.history.scope", "space") === "profile" ||
          settingFlag("astra.settings.history.show-other", false),
      });
    }
    if (call.kind === "clear") {
      const cleared = await SpaceHistory.clear({ request_id, space_id: "", profile: scope, window_id });
      if (cleared.error) return cleared;
      return { kind: "removed", removed: cleared.removed, profile: scope };
    }
    return HistoryCall.call({ request_id, profile: scope, call });
  },

  /** Record a visit (the content binding calls this on a real commit). */
  async note({ request_id = "", url = "", space_id = "", title = "", visited_at = 0, private: isPrivate = false, window_id = "" } = {}) {
    if (privateWindow(window_id)) {
      return err(request_id, "private_context", "a private window keeps no history");
    }
    const result = noteVisit({ url, space_id, title, visited_at, private: isPrivate });
    if (!result.recorded) {
      return err(request_id, result.reason, "this visit is not recorded");
    }
    return ok(request_id, result);
  },

  /** The History page's page cursor, scoped to one space. */
  async list(
    {
      request_id = "",
      space_id = "",
      query = "",
      before = null,
      limit = PAGE_LIMIT,
      range = "everything",
      show_other = false,
      profile = "default",
      window_id = "",
    } = {},
  ) {
    if (privateWindow(window_id)) {
      return err(request_id, "private_context", "a private window keeps no history");
    }
    const space = ownedSpace(space_id);
    if (!space) return err(request_id, "space_not_owned", "that space is not in this profile");
    const size = Math.min(500, Math.max(1, Number(limit) || PAGE_LIMIT));
    const index = visibleIndex();
    const showOther = show_other === true;
    const allowed = new Set([...index.values()].filter((row) => row.space_id === space).map((row) => row.url));
    let cursor = typeof before === "string" && before !== "" ? before : null;
    let out = [];
    let rawLast = null;
    let exhausted = false;
    for (let page = 0; page < MAX_SCAN_PAGES && out.length < size && !exhausted; page += 1) {
      const reply = await HistoryCall.call({
        profile,
        call: {
          kind: "page",
          query: typeof query === "string" ? query : "",
          range: typeof range === "string" ? range : "everything",
          before: cursor,
          limit: 200,
        },
      });
      if (!reply || reply.kind !== "page") return err(request_id, "history_unavailable", "the history store is not reachable");
      const rows = Array.isArray(reply.visits) ? reply.visits : [];
      const kept = filterVisits(rows, allowed, { showOther });
      out = out.concat(kept);
      rawLast = rows.length > 0 ? rows[rows.length - 1].id : null;
      cursor = reply.next ?? null;
      exhausted = cursor === null || rows.length === 0;
    }
    out = out.slice(0, size);
    return ok(request_id, {
      kind: "page",
      profile,
      scope: showOther ? "profile" : "space",
      space_id: space,
      visits: out,
      next: exhausted ? null : (out[out.length - 1]?.id ?? rawLast),
    });
  },

  /**
   * Clear one space's history. A URL that no sibling space also recorded is
   * removed from Places; a shared URL stays for the sibling and only its
   * index row for this space goes.
   */
  async clear({ request_id = "", space_id = "", profile = "default", window_id = "" } = {}) {
    if (privateWindow(window_id)) {
      return err(request_id, "private_context", "a private window keeps no history");
    }
    const space = ownedSpace(space_id);
    if (!space) return err(request_id, "space_not_owned", "that space is not in this profile");
    // Snapshot the rows before raising the watermark: load drops rows below it,
    // so raising first would hide the very URLs the Places forget below needs.
    // The persisted store is included because this window's cache may predate
    // a row another window wrote, and that row still has to be cleared.
    const marks = watermarks({ refresh: true });
    const index = purgeCleared(marks);
    const union = persistedIndex(marks);
    for (const [key, row] of index) union.set(key, row);
    const mine = [...union.values()].filter((row) => row.space_id === space);
    const otherUrls = new Set(
      [...union.values()].filter((row) => row.space_id !== space).map((row) => row.url),
    );
    // Raise past every generation already written for this space, not just the
    // persisted watermark: after a failed watermark write, rows can carry an
    // uncommitted generation and a retry must still clear them.
    const nextGeneration = mine.reduce(
      (high, row) => Math.max(high, generation(row) + 1),
      watermarkOf(space, marks) + 1,
    );
    marks.set(space, nextGeneration);
    const watermarkPersisted = persistWatermarks();
    for (const row of mine) index.delete(`${row.space_id}\u0000${row.url}`);
    const indexPersisted = flush();
    const urls = mine.map((row) => row.url).filter((url) => !otherUrls.has(url));
    let removed = 0;
    if (urls.length > 0) {
      try {
        const reply = await HistoryCall.call({ profile, call: { kind: "forget", urls } });
        if (reply?.kind === "forgotten") removed = Number(reply.removed) || 0;
      } catch {
        // The index is still cleared; the panel sees the bounded result.
      }
    }
    // A clear that could not be written down is not claimed. The in-memory
    // watermark still keeps this process from re-merging the rows, and the
    // index write above still removes them when only the watermark failed.
    if (!watermarkPersisted || !indexPersisted) {
      return err(request_id, "unavailable", "the clear could not be recorded");
    }
    return ok(request_id, { cleared: mine.length, removed, space_id: space });
  },

  /** The index size for one space, for the Settings row and the probe. */
  async status({ request_id = "", space_id = "", window_id = "" } = {}) {
    if (privateWindow(window_id)) {
      return err(request_id, "private_context", "a private window keeps no history");
    }
    const space = ownedSpace(space_id);
    if (!space) return err(request_id, "space_not_owned", "that space is not in this profile");
    const rows = [...visibleIndex().values()];
    return ok(request_id, {
      space_id: space,
      entries: rows.filter((row) => row.space_id === space).length,
      total: rows.length,
      scope: "space",
    });
  },
};

/** Flush a pending index write before a window goes away. */
export function __flushSpaceHistory() {
  if (_timer !== null) flush();
}

export function __resetSpaceHistoryForTests() {
  if (_timer !== null) clearTimeout(_timer);
  _timer = null;
  _index = null;
  _watermarks = null;
}

/** Test-only index injection (no profile prefs in Node). */
export function __setSpaceHistoryIndexForTests(rows) {
  _index = new Map();
  const marks = watermarks({ refresh: true });
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.url) continue;
    const space = row.space_id ?? "space-1";
    _index.set(`${space}\u0000${row.url}`, {
      ...row,
      space_id: space,
      gen: generation(row) || watermarkOf(space, marks),
    });
  }
}
