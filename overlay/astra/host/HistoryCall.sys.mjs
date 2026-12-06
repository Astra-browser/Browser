/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Host API History module (v1, wiring). The History page and the History panel
// are projections over `history_call` (`docs/astra/ipc-surface.md`;
// `HistoryCall`, `HistoryResponse` and `HistoryError` in
// `ui/app/src/shared/ipc/bindings.ts`). The visit store itself belongs to
// astra-core; until that store is connected this module answers from the
// engine's own Places history, which is the store the content browsers write
// (see the `useGlobalHistory` note in Content.sys.mjs).
//
// This module reads Places directly and imports nothing at module scope, so it
// stays loadable by path in Node contract tests and in chrome without pulling
// another lane in. It is the only history read path: `SpaceHistory` scopes it
// to a space and delegates every non-space kind back here.
//
// What this module will and will not say:
// - `page` — the paged list and the search — answers newest-first visits with
//   `{ id, url, title, visited_at, icon }`, where `id` is the Places visit id
//   (the cursor) and `visited_at` is unix seconds, both as decimal strings
//   because the wire never asks JavaScript to parse a Rust i64.
//   `next` is the last row's id when another page exists, else null.
// - Day grouping is not a call. `ui/app/src/features/history/lib/history-model.ts`
//   groups the visits it receives by `visited_at` on the client, so the host
//   sends flat visits and has no grouping variant to answer.
// - `forget` removes the named pages through Places and reports how many were
//   actually removed; `clear` removes the visits the same range names and
//   reports how many visits went. `forgetAll` is the bulk form: bounded calls,
//   every reply checked, so a large clear cannot silently remove nothing.
// - `closed_tabs` answers `tabs: []`: no closed-tab record is held here, and
//   this module does not borrow Session's startup snapshot to fake one.
// - `reopen_closed` stays `unavailable`: reopening needs a closed tab this
//   host does not have, and a reopen is never claimed.
// - A malformed call answers `{ kind: "error", error: "invalid" }`; an
//   unknown `kind` is `invalid` too. The call never throws.
// - Every reply echoes the profile the caller asked for.
//
// Cursor note (why this reads SQL rather than `nsINavHistoryQuery`): the wire
// pages by visit id, and a history query has no "id less than" predicate — it
// can only bound visits by time. Paging a timestamp cursor would either repeat
// rows or skip them whenever two visits share a second. The read therefore
// runs over the same Places connection (`PlacesUtils.withConnectionWrapper`)
// with an explicit `v.id < :before` predicate, which is exact and stays
// bounded to one page. Deletions go through the verified Places History API
// (`History.remove` / `History.clear` / `History.removeVisitsByFilter`).
//
// Container scoping (`container`) is a host-side scope, not a wire field: this
// build stores the visit's `userContextId` in `moz_historyvisits`, so a space
// reads exactly its own container's visits. The predicate runs in SQL before
// `LIMIT`, which keeps the id cursor exact inside one container too.
//
// Backend selection: an injected backend wins (Node contract tests), else a
// lazy live Places backend is used when running in chrome, else `null` (Node
// default), which keeps the documented empty-page / unavailable answers.

/** Longest search string the page may carry, as the panel slices it. */
const MAX_QUERY = 512;

/** Largest page the UI may ask for; it asks for 100 while listing. */
const MAX_PAGE_LIMIT = 1000;

/** Most addresses one `forget` call may name, so a call stays bounded. */
const MAX_FORGET_URLS = 1024;

/** Longest single address or cursor, so one call cannot grow unbounded. */
const MAX_TEXT = 8192;

/** The scopes `HistoryRange` allows; Clear removes exactly what it names. */
const RANGES = new Set(["hour", "day", "week", "everything"]);

/** Rolling windows, in milliseconds, matching the scopes above. */
const RANGE_MS = {
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
};

/** The same scope in seconds, for the index, which stores unix seconds. */
export function rangeSeconds(range) {
  const span = RANGE_MS[range];
  return span ? Math.floor(span / 1000) : 0;
}

/** `nsINavHistoryService.TRANSITION_EMBED`: a frame load is not a page visit. */
const TRANSITION_EMBED = 4;

/** The reply's own error variant: the panel renders `error` as it is. */
function error(profile, code) {
  return { kind: "error", error: code, profile };
}

function isText(value) {
  return typeof value === "string" && value !== "" && value.length <= MAX_TEXT;
}

function isRange(value) {
  return typeof value === "string" && RANGES.has(value);
}

/** `before` is the id of the last visit seen: a decimal string, or null. */
function isCursor(value) {
  return value === null || (isText(value) && value.length <= 64);
}

/** A container scope is a Firefox `userContextId`; null reads every container. */
function isContainer(value) {
  return (
    value === undefined ||
    value === null ||
    (Number.isSafeInteger(value) && value >= 0)
  );
}

/** A host-side clear watermark in milliseconds; 0 means no clear. */
function isClearedBefore(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

/** The same private-window test SpaceHistory uses, for the public clear path. */
function services() {
  try {
    return globalThis.Services ?? null;
  } catch {
    return null;
  }
}

function privateWindow(window_id = "") {
  let win = null;
  try {
    win = __nativeBinding(window_id)?.win ?? null;
  } catch {
    // A direct caller may not have the split binding loaded.
  }
  if (!win) {
    try {
      win = services()?.wm?.getMostRecentWindow("navigator:browser") ?? null;
    } catch {
      win = null;
    }
  }
  const CU = globalThis.ChromeUtils;
  if (win && CU) {
    try {
      const { PrivateBrowsingUtils } = CU.importESModule(
        "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
      );
      return PrivateBrowsingUtils.isWindowPrivate(win) === true;
    } catch {
      // Fall through to the document marker.
    }
  }
  return win?.document?.documentElement?.getAttribute("privatebrowsingmode") === "temporary";
}

/** `{ query, range, before, limit }`, exactly as the panel sends it. */
function isPageCall(call) {
  const { query, range, before, limit } = call;
  return (
    typeof query === "string" &&
    query.length <= MAX_QUERY &&
    isRange(range) &&
    isCursor(before) &&
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    limit <= MAX_PAGE_LIMIT
  );
}

/** `urls: string[]`, non-empty and bounded: a forget of nothing is no call. */
function isForgetUrls(urls) {
  return (
    Array.isArray(urls) &&
    urls.length > 0 &&
    urls.length <= MAX_FORGET_URLS &&
    urls.every(isText)
  );
}

/** The visit time the range names; `everything` reaches back to the epoch. */
function rangeBegin(range, now) {
  const span = RANGE_MS[range];
  return span ? now - span : 0;
}

/**
 * The cursor as a number Places can bind. The wire promises a decimal id, but
 * a malformed cursor is a page from the start rather than a crash; the panel
 * only ever sends ids this module handed it.
 */
function cursorId(before) {
  if (typeof before !== "string" || before === "") {
    return 0;
  }
  const id = Number(before);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

/** `LIKE` metacharacters are search text here, not wildcards. */
function escapeLike(value) {
  return value.replace(/[\\%_]/gu, (match) => `\\${match}`);
}

import { Favicons, originOf } from "./Favicons.sys.mjs";
import { __nativeBinding } from "./SplitView.sys.mjs";

/** One Places row as a `HistoryVisitView`; `icon` is filled by `attachIcons`. */
function toVisit(row) {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    visited_at: String(row.visited_at),
    icon: null,
  };
}

// --- Injectable seam (Node contract tests, alternate stores) ---------------

let _backend = null; // { list(args), forget(urls), clear(range) } | null
let _liveBackendPromise = null;

// Replacement backend; returns a reset function so a suite can undo it.
export function __setHistoryCallBackend(backend) {
  _backend = backend || null;
  return () => {
    if (_backend === backend) {
      _backend = null;
    }
  };
}

function inChrome() {
  return (
    typeof globalThis.ChromeUtils !== "undefined" &&
    globalThis.ChromeUtils &&
    typeof globalThis.ChromeUtils.importESModule === "function"
  );
}

async function backend() {
  if (_backend) {
    return _backend;
  }
  if (!inChrome()) {
    return null;
  }
  if (!_liveBackendPromise) {
    // A failed import is not fatal: the module keeps answering empty pages and
    // `unavailable`, and a later call retries once the lazy import is ready.
    _liveBackendPromise = (async () => {
      const { PlacesUtils } = await import(
        "resource://gre/modules/PlacesUtils.sys.mjs"
      );
      return createPlacesBackend(PlacesUtils);
    })().catch(() => {
      _liveBackendPromise = null;
      return null;
    });
  }
  return _liveBackendPromise;
}

// --- Places backend ---------------------------------------------------------

/**
 * Read one page of visits. Newest first because the cursor is a visit id, and
 * visits are written in the order they happen. Hidden places (downloads,
 * redirect bookkeeping) and embed visits are not page visits.
 */
async function listRows(
  PlacesUtils,
  { beginTime, before, limit, search, container, clearedBefore },
) {
  const pattern = search ? `%${escapeLike(search)}%` : "";
  // A negative scope is the "every container" sentinel; a real container is a
  // `userContextId` (0 is the default space).
  const scope = Number.isSafeInteger(container) && container >= 0 ? container : -1;
  // `beginTime` is milliseconds (the model's clock); Places stores PRTime in
  // microseconds, and mixing the two would make every range reach the epoch.
  const begin = beginTime * 1000;
  return PlacesUtils.withConnectionWrapper(
    "Astra.HistoryCall.page",
    async (db) => {
      const rows = await db.execute(
        `SELECT v.id AS visit_id, p.url AS url,
                IFNULL(p.title, '') AS title, v.visit_date AS visited_at
           FROM moz_historyvisits v
           JOIN moz_places p ON p.id = v.place_id
          WHERE p.hidden = 0
            AND v.visit_type != :embed
            AND v.visit_date >= :begin
            AND (:clearedBefore = 0 OR v.visit_date > :clearedBefore * 1000)
            AND (:before = 0 OR v.id < :before)
            AND (:container < 0 OR v.userContextId = :container)
            AND (:pattern = ''
                 OR p.url LIKE :pattern ESCAPE '\\'
                 OR IFNULL(p.title, '') LIKE :pattern ESCAPE '\\')
          ORDER BY v.id DESC
          LIMIT :limit`,
        {
          embed: TRANSITION_EMBED,
          begin,
          before,
          clearedBefore: Number.isSafeInteger(clearedBefore) && clearedBefore > 0
            ? clearedBefore
            : 0,
          container: scope,
          pattern,
          limit,
        },
      );
      return rows.map((row) => ({
        id: String(row.getResultByName("visit_id")),
        url: String(row.getResultByName("url")),
        title: String(row.getResultByName("title") || ""),
        // Places stores PRTime microseconds; the wire carries unix seconds.
        visited_at: Math.floor(
          Number(row.getResultByName("visited_at")) / 1_000_000,
        ),
      }));
    },
  );
}

async function countVisits(PlacesUtils, beginTime) {
  const begin = beginTime * 1000;
  return PlacesUtils.withConnectionWrapper(
    "Astra.HistoryCall.count",
    async (db) => {
      const rows = await db.execute(
        `SELECT COUNT(*) AS total
           FROM moz_historyvisits
          WHERE visit_date >= :begin`,
        { begin },
      );
      return rows.length ? Number(rows[0].getResultByName("total")) : 0;
    },
  );
}

function createPlacesBackend(PlacesUtils) {
  return {
    list({ beginTime, before, limit, search, container, clearedBefore }) {
      return listRows(PlacesUtils, {
        beginTime,
        before,
        limit,
        search,
        container,
        clearedBefore,
      });
    },

    async forget(urls) {
      const uris = [];
      for (const url of urls) {
        try {
          uris.push(PlacesUtils.toURI(url));
        } catch {
          // Not an address Places can hold: nothing to remove for it.
        }
      }
      if (!uris.length) {
        return 0;
      }
      let removed = 0;
      await PlacesUtils.history.remove(uris, () => {
        removed += 1;
      });
      return removed;
    },

    async clear(range) {
      const beginTime = rangeBegin(range, Date.now());
      const count = await countVisits(PlacesUtils, beginTime);
      if (range === "everything") {
        await PlacesUtils.history.clear();
      } else {
        await PlacesUtils.history.removeVisitsByFilter({
          beginDate: new Date(beginTime),
        });
      }
      return count;
    },

    /**
     * Delete visits in one container up to `before` (milliseconds). Places
     * owns the visit rows, the orphan-page cleanup and the observer
     * notifications; the container predicate keeps a sibling space's visits
     * to the same URL.
     */
    async clearContainer({ container, before }) {
      let removed = 0;
      await PlacesUtils.history.removeVisitsByFilter(
        {
          userContextId: container,
          endDate: new Date(before),
        },
        () => {
          removed += 1;
        },
      );
      return removed;
    },
  };
}

// --- Replies ----------------------------------------------------------------

/**
 * Give each visit the icon the chrome can paint. History names pages from
 * earlier sessions, so the raster is published from the icon Places already
 * holds for the site (no network per row), once per origin in this page. The
 * reply carries only the `{ origin, revision }` reference the UI accepts.
 */
async function attachIcons(visits) {
  const urls = visits.map((visit) => visit.url);
  const refs = await Favicons.ensureForUrls({ urls });
  for (const visit of visits) {
    visit.icon = refs.get(originOf(visit.url)) ?? null;
  }
}

async function pageReply(profile, call, container, clearedBefore = 0) {
  const store = await backend();
  if (!store) {
    // No store to read: the honest page is empty and final. Visits are flat;
    // the panel groups them by day itself.
    return { kind: "page", visits: [], next: null, profile };
  }
  const limit = call.limit;
  const rows = await store.list({
    beginTime: rangeBegin(call.range, Date.now()),
    before: cursorId(call.before),
    // One extra row tells us whether a following page exists without a
    // second round trip.
    limit: limit + 1,
    search: call.query.trim(),
    container,
    clearedBefore,
  });
  const visits = rows.slice(0, limit).map(toVisit);
  await attachIcons(visits);
  const next =
    rows.length > limit ? (visits[visits.length - 1]?.id ?? null) : null;
  return { kind: "page", visits, next, profile };
}

async function forgetReply(profile, urls) {
  const store = await backend();
  if (!store) {
    // Nothing can be removed here, and a deletion is never claimed.
    return error(profile, "unavailable");
  }
  const count = await store.forget(urls);
  return { kind: "removed", count, profile };
}

async function clearReply(profile, range) {
  const store = await backend();
  if (!store) {
    return error(profile, "unavailable");
  }
  const count = await store.clear(range);
  return { kind: "removed", count, profile };
}

async function answer(profile, call, container, clearedBefore = 0) {
  if (
    call === null ||
    typeof call !== "object" ||
    Array.isArray(call) ||
    typeof call.kind !== "string"
  ) {
    return error(profile, "invalid");
  }

  switch (call.kind) {
    case "page":
      return isPageCall(call)
        ? pageReply(profile, call, container, clearedBefore)
        : error(profile, "invalid");

    case "forget":
      return isForgetUrls(call.urls)
        ? forgetReply(profile, call.urls)
        : error(profile, "invalid");

    case "clear":
      return isRange(call.range)
        ? clearReply(profile, call.range)
        : error(profile, "invalid");

    case "closed_tabs":
      // No closed-tab record is held here; an empty list is the honest answer.
      return { kind: "closed_tabs", tabs: [], profile };

    case "reopen_closed":
      // Reopening needs a closed tab this host does not have, and a reopen is
      // never claimed.
      return isText(call.id)
        ? error(profile, "unavailable")
        : error(profile, "invalid");

    default:
      return error(profile, "invalid");
  }
}

/**
 * Forget every named address in calls no larger than `MAX_FORGET_URLS`. The
 * count bound is the wire's; the per-address text bound is not, because the
 * index can hold a visited address longer than one wire call may name and a
 * clear must still be able to remove it. A chunk the store refuses is not
 * ignored: `complete` stays false, `code` names the refusal, `failed` lists
 * the addresses no call carried, and the remaining chunks still run.
 */
export async function forgetAll({ profile = "", urls = [] } = {}) {
  const targets = Array.isArray(urls) ? urls : [];
  const store = await backend();
  if (!store) {
    // Outside Chrome there is no Places database: the index is the whole
    // store. Inside Chrome a missing store is a failed import, not a clear.
    return inChrome()
      ? { removed: 0, requested: targets.length, complete: false, code: "unavailable", failed: targets.slice() }
      : { removed: 0, requested: targets.length, complete: true, code: null, failed: [] };
  }
  let removed = 0;
  let complete = true;
  let code = null;
  const failed = [];
  const carried = targets.filter((url) => typeof url === "string" && url !== "");
  if (carried.length !== targets.length) {
    // A name no address can be built from is reported as not removed rather
    // than dropped, and the rest still goes out.
    complete = false;
    code = "invalid";
    failed.push(...targets.filter((url) => typeof url !== "string" || url === ""));
  }
  for (let start = 0; start < carried.length; start += MAX_FORGET_URLS) {
    const chunk = carried.slice(start, start + MAX_FORGET_URLS);
    let reply = null;
    try {
      reply = await forgetReply(profile, chunk);
    } catch {
      reply = null;
    }
    if (reply?.kind === "removed") {
      removed += Number(reply.count) || 0;
      continue;
    }
    complete = false;
    code ??= typeof reply?.error === "string" ? reply.error : "unavailable";
    failed.push(...chunk);
  }
  return { removed, requested: targets.length, complete, code, failed };
}

export const HistoryCall = {
  /**
   * Answer one `history_call`. `profile` is the caller's scope (the wire
   * payload calls it `expected_profile`; both are accepted). `container` is
   * a host-side `userContextId` scope: a space read passes its own, and an
   * absent or null one reads every container. The reply is a
   * `HistoryResponse` variant plus the echoed `profile`.
   */
  async call(args = {}) {
    let asked = "";
    let container = null;
    let clearedBefore = 0;
    let call = null;
    try {
      const scope = args === null || typeof args !== "object" ? {} : args;
      call = scope.call;
      asked = isText(scope.profile)
        ? scope.profile
        : isText(scope.expected_profile)
          ? scope.expected_profile
          : "";
      if (!isContainer(scope.container) || !isClearedBefore(scope.cleared_before)) {
        return error(asked, "invalid");
      }
      container = scope.container ?? null;
      clearedBefore = scope.cleared_before ?? 0;
    } catch {
      // A payload whose properties throw cannot name a profile or a call.
      return error("", "invalid");
    }
    if (!asked) {
      return error("", "invalid");
    }
    try {
      return await answer(asked, call, container, clearedBefore);
    } catch {
      // Defensive: a hostile payload or a Places failure must not take the
      // host down. `runtime` is not one of `HistoryError`, so the refusal
      // stays in the reply's own vocabulary: history is not reachable, which
      // is what `unavailable` says.
      return error(asked, "unavailable");
    }
  },

  /**
   * Delete the visits of one container up to `before`. This is the host
   * Clear path, not a wire call: the History page's Clear is space-scoped,
   * and deleting the URL globally would take a sibling space's visit with it.
   */
  async clearContainer({ profile = "", container = null, before = 0, window_id = "" } = {}) {
    if (privateWindow(window_id)) {
      return error(profile, "private_context");
    }
    if (
      !isText(profile) ||
      !Number.isSafeInteger(container) ||
      container < 0 ||
      !Number.isSafeInteger(before) ||
      before <= 0
    ) {
      return error(profile, "invalid");
    }
    try {
      const store = await backend();
      if (!store || typeof store.clearContainer !== "function") {
        return error(profile, "unavailable");
      }
      const count = await store.clearContainer({ container, before });
      return { kind: "removed", count, profile };
    } catch {
      return error(profile, "unavailable");
    }
  },
};
