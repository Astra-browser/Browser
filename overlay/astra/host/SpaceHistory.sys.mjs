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
// Index shape: (container, url) -> { space_id, container, title,
// visited_at }. URL is normalised without its fragment, so a fragment scroll
// does not create a second entry. The key is the space's container identity
// (`userContextId`), the same identity Places stores on the visit, so a read
// and the index agree on which visits belong to a space. The index is bounded
// (MAX_ENTRIES); the oldest rows are dropped. Writes are debounced, and the
// one timer is cleared by `__resetSpaceHistoryForTests`.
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
import { userContextForSpace } from "./Containers.sys.mjs";

export const INDEX_PREF = "astra.history.spaces.v1";
export const CLEAR_PREF = "astra.history.spaces.cleared.v1";
export const MAX_ENTRIES = 5000;
export const PAGE_LIMIT = 100;

let _index = null; // Map (container, url) -> entry
let _timer = null;
// space_id -> the instant its history was last cleared, in milliseconds. The
// read applies it to the Places query itself; it is not a bounded row set, so
// an evicted index row or a pre-existing visit cannot survive a Clear.
let _cleared = null;
let _clearTimer = null;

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

/** The container identity of an index row, including rows from an old pref. */
function containerOf(row) {
  if (Number.isSafeInteger(row?.container) && row.container >= 0) {
    return row.container;
  }
  return userContextForSpace(row?.space_id ?? "space-1");
}

/** One index row's key: the container it was visited in, and the URL. */
function indexKey(row) {
  return `${containerOf(row)}\u0000${row.url}`;
}

/** Durable per-space clear instants, in milliseconds since the epoch. */
function loadCleared() {
  // Each window has its own Host API module, so a cached map goes stale when
  // another window clears. Re-read the pref and merge this window's pending
  // values; a read is cheap and Clear must not be invisible to a sibling.
  const next = new Map();
  try {
    const raw = services()?.prefs?.getStringPref(CLEAR_PREF, "{}") ?? "{}";
    const rows = JSON.parse(raw);
    if (rows && typeof rows === "object" && !Array.isArray(rows)) {
      for (const [spaceId, at] of Object.entries(rows)) {
        if (typeof spaceId === "string" && Number.isFinite(at) && at > 0) {
          next.set(spaceId, at);
        }
      }
    }
  } catch {
    // A corrupt record is replaced by the merge below.
  }
  for (const [spaceId, at] of _cleared ?? []) {
    if ((next.get(spaceId) ?? 0) < at) next.set(spaceId, at);
  }
  _cleared = next;
  return _cleared;
}

function rememberCleared(spaceId, at) {
  if (typeof spaceId !== "string" || spaceId === "" || !Number.isFinite(at) || at <= 0) {
    return;
  }
  const cleared = loadCleared();
  if ((cleared.get(spaceId) ?? 0) < at) cleared.set(spaceId, at);
  scheduleFlushCleared();
}

/** The instant this space's history was last cleared, or 0. */
function clearedBefore(spaceId) {
  return loadCleared().get(spaceId) ?? 0;
}

function flushCleared() {
  if (_clearTimer !== null) {
    clearTimeout(_clearTimer);
    _clearTimer = null;
  }
  // Merge so another window's newer watermark is not lost.
  const merged = new Map();
  try {
    const existing = JSON.parse(services()?.prefs?.getStringPref(CLEAR_PREF, "{}") ?? "{}");
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      for (const [spaceId, at] of Object.entries(existing)) {
        if (typeof spaceId === "string" && Number.isFinite(at) && at > 0) {
          merged.set(spaceId, at);
        }
      }
    }
  } catch {
    // A corrupt record is replaced by this window's watermark set.
  }
  for (const [spaceId, at] of loadCleared()) {
    if ((merged.get(spaceId) ?? 0) < at) merged.set(spaceId, at);
  }
  try {
    services()?.prefs?.setStringPref(CLEAR_PREF, JSON.stringify(Object.fromEntries(merged)));
  } catch {
    // No profile prefs (Node tests) or a closed profile.
  }
}

function scheduleFlushCleared() {
  if (_clearTimer !== null) return;
  _clearTimer = setTimeout(() => {
    _clearTimer = null;
    flushCleared();
  }, 1500);
}

function load() {
  if (_index) return _index;
  _index = new Map();
  try {
    const raw = services()?.prefs?.getStringPref(INDEX_PREF, "[]") ?? "[]";
    const rows = JSON.parse(raw);
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!row || typeof row.url !== "string" || typeof row.space_id !== "string") continue;
        // Migrate the pre-watermark tombstone rows: they become one clear
        // instant for the space and stop being rows.
        if (Number.isFinite(row.cleared_at) && row.cleared_at > 0) {
          rememberCleared(row.space_id, row.cleared_at);
          continue;
        }
        const container = containerOf(row);
        _index.set(`${container}\u0000${row.url}`, {
          url: row.url,
          space_id: row.space_id,
          container,
          title: typeof row.title === "string" ? row.title : "",
          visited_at: Number.isFinite(row.visited_at) ? row.visited_at : 0,
        });
      }
    }
  } catch {
    _index = new Map();
  }
  return _index;
}

function flush() {
  if (_timer !== null) {
    clearTimeout(_timer);
    _timer = null;
  }
  // Merge with the store before writing: another window's module has its own
  // cache and last-writer-wins would erase its visits.
  const merged = new Map();
  try {
    const existing = JSON.parse(services()?.prefs?.getStringPref(INDEX_PREF, "[]") ?? "[]");
    for (const row of Array.isArray(existing) ? existing : []) {
      if (row?.url && row?.space_id && !(row.cleared_at > 0)) {
        merged.set(indexKey(row), { ...row, container: containerOf(row) });
      }
    }
  } catch {
    // A corrupt row is replaced by this window's index.
  }
  for (const [key, row] of load()) merged.set(key, row);
  const rows = [...merged.values()]
    .sort((a, b) => b.visited_at - a.visited_at)
    .slice(0, MAX_ENTRIES);
  try {
    services()?.prefs?.setStringPref(INDEX_PREF, JSON.stringify(rows));
  } catch {
    // No profile prefs (Node tests) or a closed profile.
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
  return { id, container: userContextForSpace(id) };
}

/** Pure URL filter, kept for the space-filter contract test. */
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
  // A URL may be visited in two spaces. The key carries the container the
  // visit happened in, so one space's visit never moves or hides another's.
  const row = {
    url: clean,
    space_id: space.id,
    container: space.container,
    title: typeof title === "string" ? title.slice(0, 300) : "",
    visited_at: Number.isFinite(visited_at) && visited_at > 0 ? visited_at : Date.now(),
  };
  index.set(indexKey(row), row);
  if (index.size > MAX_ENTRIES) {
    const oldest = [...index.values()].sort((a, b) => a.visited_at - b.visited_at).slice(0, index.size - MAX_ENTRIES);
    for (const entry of oldest) index.delete(indexKey(entry));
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
    // Load the index before the watermark read: this is where pre-watermark
    // `cleared_at` rows migrate, and a History open can precede any visit.
    load();
    const size = Math.min(500, Math.max(1, Number(limit) || PAGE_LIMIT));
    const showOther = show_other === true;
    // The space's container identity is the filter. Places applies it before
    // `LIMIT`, so the visit-id cursor stays exact: no second scan, no URL
    // allow-list that could admit a sibling space's visit of the same page.
    const reply = await HistoryCall.call({
      profile,
      container: showOther ? null : space.container,
      // The watermark is applied inside the same Places query as the
      // container, so an evicted index row or a visit Places already held
      // cannot survive a Clear. A profile-wide read is not watermarked.
      cleared_before: showOther ? 0 : clearedBefore(space.id),
      call: {
        kind: "page",
        query: typeof query === "string" ? query : "",
        range: typeof range === "string" ? range : "everything",
        before: typeof before === "string" && before !== "" ? before : null,
        limit: size,
      },
    });
    if (!reply || reply.kind !== "page") {
      return err(request_id, "history_unavailable", "the history store is not reachable");
    }
    return ok(request_id, {
      kind: "page",
      profile,
      scope: showOther ? "profile" : "space",
      space_id: space.id,
      visits: Array.isArray(reply.visits) ? reply.visits : [],
      next: reply.next ?? null,
    });
  },

  /**
   * Clear one space's history. The durable clear instant is applied to the
   * space's Places read, so this hides every visit at or before it whether or
   * not the bounded index still held a row. Places is not asked to delete a
   * URL: a shared URL's visit belongs to the sibling space too, and a missing
   * index row could otherwise delete the sibling's history. A later visit is
   * newer than the watermark and appears normally.
   */
  async clear({ request_id = "", space_id = "", profile = "default", window_id = "" } = {}) {
    if (privateWindow(window_id)) {
      return err(request_id, "private_context", "a private window keeps no history");
    }
    const space = ownedSpace(space_id);
    if (!space) return err(request_id, "space_not_owned", "that space is not in this profile");
    const clearedAt = Date.now();
    // Delete the space's container visits in Places, not just hide them. A
    // URL shared with a sibling keeps the sibling's visit: the container is
    // part of the delete filter.
    const removed = await HistoryCall.clearContainer({
      profile,
      container: space.container,
      before: clearedAt,
      window_id,
    });
    if (!removed || removed.kind !== "removed") {
      return err(
        request_id,
        "history_unavailable",
        "the history store did not remove this space's visits",
      );
    }
    // A race that inserts a visit at the same instant is still hidden; the
    // durable watermark is a backstop, not the deletion mechanism.
    rememberCleared(space.id, clearedAt);
    flushCleared();
    return ok(request_id, {
      cleared: removed.count,
      removed: removed.count,
      cleared_at: clearedAt,
      space_id: space.id,
    });
  },

  /** The index size for one space, for the Settings row and the probe. */
  async status({ request_id = "", space_id = "", window_id = "" } = {}) {
    if (privateWindow(window_id)) {
      return err(request_id, "private_context", "a private window keeps no history");
    }
    const space = ownedSpace(space_id);
    if (!space) return err(request_id, "space_not_owned", "that space is not in this profile");
    const rows = [...load().values()];
    const at = clearedBefore(space.id);
    const mine = rows.filter((row) => row.space_id === space.id);
    const millis = (row) => {
      const value = Number(row.visited_at) || 0;
      return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
    };
    return ok(request_id, {
      space_id: space.id,
      entries: mine.filter((row) => at === 0 || millis(row) > at).length,
      total: rows.length,
      scope: "space",
    });
  },
};

/** Flush every pending write (index and migrated clear) before close. */
export function __flushSpaceHistory() {
  if (_timer !== null) flush();
  if (_clearTimer !== null) flushCleared();
}

export function __resetSpaceHistoryForTests() {
  if (_timer !== null) clearTimeout(_timer);
  _timer = null;
  if (_clearTimer !== null) clearTimeout(_clearTimer);
  _clearTimer = null;
  _index = null;
  _cleared = null;
}

/** Test-only index injection (no profile prefs in Node). */
export function __setSpaceHistoryIndexForTests(rows) {
  _index = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.url) continue;
    const entry = {
      space_id: row.space_id ?? "space-1",
      ...row,
    };
    entry.container = containerOf(entry);
    _index.set(indexKey(entry), entry);
  }
}

/** Test-only watermark injection (no profile prefs in Node). */
export function __setSpaceHistoryClearedForTests(rows) {
  _cleared = new Map();
  const source = rows && typeof rows === "object" ? rows : {};
  for (const [spaceId, at] of Object.entries(source)) {
    if (typeof spaceId === "string" && Number.isFinite(at) && at > 0) {
      _cleared.set(spaceId, at);
    }
  }
}
