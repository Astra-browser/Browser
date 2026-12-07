#!/usr/bin/env node
// Native surfaces contract: every command this lane declares is routed, has a
// Host method, has a UI caller, and the split-view model refuses the states it
// must refuse. Static checks keep `unknown_command` out of the product; pure
// model checks keep pane geometry and arrangement restore deterministic.
//
// Usage: node tests/contract/native_surfaces.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { loadManifest } from "./lib/manifest.mjs";
import fs from "node:fs";
import { ROOT, HOST, UI, check, passed, failed } from "./lib/harness.mjs";

const SplitView = await import(pathToFileURL(path.join(HOST, "SplitView.sys.mjs")).href);
const SpaceHistory = await import(pathToFileURL(path.join(HOST, "SpaceHistory.sys.mjs")).href);
const HistoryCall = await import(pathToFileURL(path.join(HOST, "HistoryCall.sys.mjs")).href);
const Tabs = await import(pathToFileURL(path.join(HOST, "Tabs.sys.mjs")).href);
const SpaceExtensions = await import(pathToFileURL(path.join(HOST, "SpaceExtensions.sys.mjs")).href);
const SpaceClone = await import(pathToFileURL(path.join(HOST, "SpaceClone.sys.mjs")).href);
const Peek = await import(pathToFileURL(path.join(HOST, "Peek.sys.mjs")).href);
const HostAPI = await import(pathToFileURL(path.join(HOST, "HostAPI.sys.mjs")).href);
HostAPI.__resetForTests();

// --- pure model ------------------------------------------------------------
check("ratio clamps low", SplitView.clampRatio(0.001) === SplitView.MIN_RATIO);
check("ratio clamps high", SplitView.clampRatio(0.999) === SplitView.MAX_RATIO);
check("ratio rejects NaN", SplitView.clampRatio(Number.NaN) === null);
check("pane count caps at three", SplitView.paneCount(9) === 3);
check("pane count refuses one", SplitView.paneCount(1) === 2);
check("pane order right", JSON.stringify(SplitView.paneOrder({ source: "a", target: "b" })) === '["a","b"]');
check("pane order left", JSON.stringify(SplitView.paneOrder({ source: "a", target: "b", placement: "left" })) === '["b","a"]');
check("pane order refuses itself", SplitView.paneOrder({ source: "a", target: "a" }).length === 0);
check(
  "leave removes exactly one member",
  JSON.stringify(SplitView.membersAfterLeave(["a", "b", "c"], "b")) === '["a","c"]',
);
check("an arrangement refuses a file pane", SplitView.validArrangement({
  id: "x", name: "x", panes: [{ url: "file:///etc/passwd" }, { url: "https://b/" }], ratio: 0.5,
}) === null);
check("an arrangement needs two panes", SplitView.validArrangement({
  id: "x", name: "x", panes: [{ url: "https://a/" }], ratio: 0.5,
}) === null);
check("an arrangement keeps its ratio", (() => {
  const row = SplitView.validArrangement({
    id: "x", name: "x", ratio: 0.3,
    panes: [{ url: "https://a/", title: "A" }, { url: "https://b/", title: "B" }],
  });
  return row !== null && row.ratio === 0.3 && row.panes.length === 2;
})());
check("restore reuses an open pane", (() => {
  const matched = SplitView.matchPane(
    [{ url: "https://a/" }, { url: "https://c/" }],
    [{ astra_tab_id: "tab-1", url: "https://a/" }, { astra_tab_id: "tab-2", url: "https://b/" }],
  );
  return matched[0].reuse === true && matched[1].reuse === false;
})());
check("restore never reuses one tab twice", (() => {
  const matched = SplitView.matchPane(
    [{ url: "https://a/" }, { url: "https://a/" }],
    [{ astra_tab_id: "tab-1", url: "https://a/" }],
  );
  return matched.filter((row) => row.reuse).length === 1;
})());
check("pane widths follow the stage width", (() => {
  const wide = SplitView.paneWidths(900, [0.5, 0.5]);
  const narrow = SplitView.paneWidths(600, [0.5, 0.5]);
  return wide?.[0] > narrow?.[0] && wide[0] <= 900 && narrow[0] <= 600;
})());
check("pane widths keep a flexible last pane", (() => {
  const widths = SplitView.paneWidths(900, [0.3, 0.3, 0.4]);
  return widths?.length === 3 && widths.at(-1) === null
    && widths[0] >= SplitView.MIN_PANE_PX && widths[1] >= SplitView.MIN_PANE_PX
    && widths[0] + widths[1] < 900;
})());
check("pane widths clamp a tiny share to the floor", (() => {
  const widths = SplitView.paneWidths(900, [0.01, 0.99]);
  return widths?.[0] === SplitView.MIN_PANE_PX && widths.at(-1) === null;
})());
check("pane widths refuse a stage with no geometry", SplitView.paneWidths(0, [0.5, 0.5]) === null);
check("pane shares are a helper on the module", typeof SplitView.paneWidths === "function");
check("a blank pane address is allowed for a split", SplitView.normalisePaneUrl("about:blank") === "about:blank");
check("a pane refuses a non-web scheme", SplitView.normalisePaneUrl("file:///etc/passwd") === null);
check("a pane normalises a web address", SplitView.normalisePaneUrl("https://example.com/a") === "https://example.com/a");
check("leaving a pane keeps the others' shares", (() => {
  const shares = SplitView.sharesForRemaining([0.3, 0.2, 0.5], [0, 2]);
  return !!shares && Math.abs(shares[0] - 0.375) < 1e-9 && Math.abs(shares[1] - 0.625) < 1e-9;
})());
check("leaving a pane refuses a missing share", SplitView.sharesForRemaining([0.5, 0.5], [0, 5]) === null);

// --- host method surface ---------------------------------------------------
for (const method of [
  "open",
  "openUrl",
  "replace",
  "leave",
  "unsplit",
  "focus",
  "ratio",
  "drop",
  "bookmarkSave",
  "bookmarkList",
  "bookmarkDelete",
  "bookmarkRestore",
  "state",
]) {
  check(`SplitView.${method} is a method`, typeof SplitView.SplitView[method] === "function");
}

// No window is bound in Node: the surface must refuse honestly, never throw
// and never pretend a split exists.
for (const [name, call] of [
  ["open", () => SplitView.SplitView.open({ other: "tab-2" })],
  ["openUrl", () => SplitView.SplitView.openUrl({ url: "https://example.com/" })],
  ["unsplit", () => SplitView.SplitView.unsplit({})],
  ["leave", () => SplitView.SplitView.leave({ id: "tab-2" })],
  ["state", () => SplitView.SplitView.state({})],
]) {
  const reply = await call();
  check(`${name} refuses without a window`, reply?.error?.code === "no_window");
}

check("Host API exports SplitView", HostAPI.SplitView === SplitView.SplitView);
check("reset clears split bindings", typeof HostAPI.__resetForTests === "function");

// --- per-space history -----------------------------------------------------
check("a private visit is never indexed", SpaceHistory.noteVisit({
  url: "https://private.example/", space_id: "space-1", private: true,
}).recorded === false);
check("a non-web visit is not storable", SpaceHistory.noteVisit({
  url: "about:config", space_id: "space-1",
}).recorded === false);
check("an unknown space is not confirmed", SpaceHistory.noteVisit({
  url: "https://a.example/", space_id: "space-999",
}).reason === "space_not_owned");
check("a normal visit is indexed", SpaceHistory.noteVisit({
  url: "https://space.example/a#fragment", space_id: "space-1", visited_at: 1,
}).recorded === true);
const historyStatus = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check("status counts this space", historyStatus.entries >= 1 && historyStatus.scope === "space");
const badHistory = await SpaceHistory.SpaceHistory.call({ profile: "default", call: null });
check("a malformed history call is refused", badHistory.error?.code === "invalid");

// F-034: a clear must survive a reload. The persisted index is shared with
// other windows, so a flush may only merge rows the user did not delete.
const historyPrefs = new Map();
globalThis.Services = {
  prefs: {
    getStringPref(name, fallback = "") {
      return historyPrefs.has(name) ? historyPrefs.get(name) : fallback;
    },
    setStringPref(name, value) {
      historyPrefs.set(name, value);
    },
  },
};
const HISTORY_INDEX_PREF = "astra.history.spaces.v1";
const HISTORY_WATERMARK_PREF = "astra.history.spaces.watermarks.v1";
const seededVisit = {
  url: "https://cleared.example/secret",
  space_id: "space-1",
  title: "a private page",
  visited_at: 1,
};
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([seededVisit]));
SpaceHistory.__resetSpaceHistoryForTests();
const seededStatus = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check("a persisted visit loads after a restart", seededStatus.entries === 1);
const clearReply = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
check("clear reports the persisted visit", clearReply.cleared === 1);
check(
  "the persisted index no longer holds the cleared url",
  !String(historyPrefs.get(HISTORY_INDEX_PREF)).includes("cleared.example"),
);
SpaceHistory.__resetSpaceHistoryForTests();
const afterRestart = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check("a cleared visit does not survive a restart", afterRestart.entries === 0);
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([seededVisit]));
SpaceHistory.__resetSpaceHistoryForTests();
const afterStaleMerge = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check("a stale merge does not resurrect a cleared visit", afterStaleMerge.entries === 0);
const revisited = SpaceHistory.noteVisit({
  url: seededVisit.url,
  space_id: "space-1",
  visited_at: Date.now(),
});
SpaceHistory.__flushSpaceHistory();
SpaceHistory.__resetSpaceHistoryForTests();
const afterRevisit = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check("a fresh visit after a clear survives a restart", revisited.recorded === true && afterRevisit.entries === 1);
// A clear that arrives before anything loaded the index must still see the
// rows it is deleting: raising the watermark before the snapshot would hide
// them and skip both the index delete and the Places forget.
await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
const coldVisit = SpaceHistory.noteVisit({
  url: "https://cold.example/secret",
  space_id: "space-1",
  visited_at: Date.now(),
});
SpaceHistory.__flushSpaceHistory();
SpaceHistory.__resetSpaceHistoryForTests();
const coldClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
check("clear sees rows on a cold index", coldVisit.recorded === true && coldClear.cleared === 1);
check(
  "clear removes a cold index row from the persisted index",
  !String(historyPrefs.get(HISTORY_INDEX_PREF)).includes("cold.example"),
);
// A window that cached the row before another window cleared it must drop it
// on its own flush, not merge it back.
const staleRow = {
  url: "https://stale.example/secret",
  space_id: "space-1",
  title: "stale",
  visited_at: 5,
};
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([staleRow]));
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const staleLoaded = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
historyPrefs.set(HISTORY_WATERMARK_PREF, JSON.stringify({ "space-1": 1 }));
historyPrefs.set(HISTORY_INDEX_PREF, "[]");
SpaceHistory.noteVisit({ url: "https://fresh.example/after", space_id: "space-1", visited_at: 6 });
SpaceHistory.__flushSpaceHistory();
check(
  "flush drops a stale cached row below the watermark",
  staleLoaded.entries === 1 &&
    !String(historyPrefs.get(HISTORY_INDEX_PREF)).includes("stale.example"),
);
// A read in a stale window must not keep showing a row another window cleared.
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([staleRow]));
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const cachedRead = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
historyPrefs.set(HISTORY_WATERMARK_PREF, JSON.stringify({ "space-1": 1 }));
historyPrefs.set(HISTORY_INDEX_PREF, "[]");
const afterRemoteClear = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check("a read drops a cached row another window cleared", cachedRead.entries === 1 && afterRemoteClear.entries === 0);
// A watermark write that fails must not let this process's flush re-merge the
// rows the clear deleted from the index.
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([staleRow]));
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const beforeFailedClear = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
const realSetStringPref = globalThis.Services.prefs.setStringPref;
globalThis.Services.prefs.setStringPref = function setStringPref(name, value) {
  if (name === HISTORY_WATERMARK_PREF) throw new Error("watermark pref is locked");
  return realSetStringPref.call(this, name, value);
};
const failedClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
globalThis.Services.prefs.setStringPref = realSetStringPref;
SpaceHistory.__resetSpaceHistoryForTests();
const afterFailedClear = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check("a failed watermark write is reported", failedClear.error?.code === "unavailable");
check(
  "a failed watermark write still removes the row from the index",
  beforeFailedClear.entries === 1 && afterFailedClear.entries === 0,
);
// After a failed watermark write a row can carry a generation above the
// persisted watermark. The next clear must advance past it, not to it.
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([{ ...staleRow, gen: 1 }]));
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const beforeRecoveryClear = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
const recoveryClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
SpaceHistory.__resetSpaceHistoryForTests();
const afterRecoveryClear = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check(
  "a clear advances past rows written above the persisted watermark",
  beforeRecoveryClear.entries === 1 &&
    recoveryClear.cleared === 1 &&
    afterRecoveryClear.entries === 0,
);
// A row another window wrote after this window cached the index is not in the
// cache; the clear still has to see it and raise past its generation.
const cachedRow = { url: "https://cached.example/", space_id: "space-1", visited_at: 7, gen: 1 };
const aboveRow = {
  url: "https://above.example/secret",
  space_id: "space-1",
  title: "above",
  visited_at: 8,
  gen: 2,
};
historyPrefs.set(HISTORY_WATERMARK_PREF, JSON.stringify({ "space-1": 1 }));
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([cachedRow]));
SpaceHistory.__resetSpaceHistoryForTests();
const cachedBefore = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify([cachedRow, aboveRow]));
const aboveClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
SpaceHistory.__resetSpaceHistoryForTests();
const afterAboveClear = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check(
  "a clear sees persisted rows the cache never loaded",
  cachedBefore.entries === 1 &&
    aboveClear.cleared === 2 &&
    afterAboveClear.entries === 0,
);

// F-036: the Places side of a clear is many bounded forgets, and a refusal is
// never reported as a completed clear.
const forgetUrls = [];
let forgetChunks = [];
const restoreBulkForget = HistoryCall.__setHistoryCallBackend({
  async list() {
    return [];
  },
  async forget(urls) {
    forgetChunks.push(urls.length);
    forgetUrls.push(...urls);
    return urls.length;
  },
  async clear() {
    return 0;
  },
});
const bulkRows = [];
for (let i = 0; i < 1025; i += 1) {
  bulkRows.push({ url: `https://bulk.example/${i}`, space_id: "space-1", title: `p${i}`, visited_at: 10 });
}
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify(bulkRows));
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const bulkClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
check(
  "a clear larger than the forget bound removes every address",
  bulkClear.cleared === 1025 && bulkClear.removed === 1025,
);
check(
  "the bulk clear asks inside the bound and names each address once",
  forgetChunks.length === 2 &&
    forgetChunks.every((size) => size <= 1024) &&
    forgetUrls.length === 1025 &&
    new Set(forgetUrls).size === 1025,
);
forgetChunks = [];
let forgetAttempts = 0;
const restoreRefusedForget = HistoryCall.__setHistoryCallBackend({
  async list() {
    return [];
  },
  async forget(urls) {
    forgetAttempts += 1;
    if (forgetAttempts === 2) throw new Error("database is locked");
    return urls.length;
  },
  async clear() {
    return 0;
  },
});
historyPrefs.set(HISTORY_INDEX_PREF, JSON.stringify(bulkRows));
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const refusedClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
check(
  "a clear whose forget is refused is not reported as a clear",
  refusedClear.error?.code === "unavailable" && refusedClear.cleared === undefined,
);
check("the refused bulk clear still tried both bounded calls", forgetAttempts === 2);
const strandedStatus = await SpaceHistory.SpaceHistory.status({ space_id: "space-1" });
check(
  "a refused clear keeps the address Places still holds on the list",
  strandedStatus.entries === 1,
);
const restoreRetryForget = HistoryCall.__setHistoryCallBackend({
  async list() {
    return [];
  },
  async forget(urls) {
    forgetChunks.push(urls.length);
    return urls.length;
  },
  async clear() {
    return 0;
  },
});
const retryClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
check(
  "a retry clears what the refused clear left",
  retryClear.cleared === 1 && retryClear.removed === 1,
);
restoreRetryForget();
restoreRefusedForget();
forgetChunks = [];
const restoreLongUrlForget = HistoryCall.__setHistoryCallBackend({
  async list() {
    return [];
  },
  async forget(urls) {
    forgetChunks.push(urls.length);
    return urls.length;
  },
  async clear() {
    return 0;
  },
});
const longUrl = `https://long.example/${"x".repeat(9000)}`;
historyPrefs.set(
  HISTORY_INDEX_PREF,
  JSON.stringify([
    { url: "https://fits.example/", space_id: "space-1", visited_at: 10 },
    { url: longUrl, space_id: "space-1", visited_at: 11 },
  ]),
);
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const longClear = await SpaceHistory.SpaceHistory.clear({ space_id: "space-1" });
check(
  "an address longer than a wire call may name is still forgotten",
  forgetChunks.length === 1 && forgetChunks[0] === 2 && longClear.cleared === 2 && longClear.removed === 2,
);
restoreLongUrlForget();
restoreBulkForget();

// F-035: a space-scoped page is projected from that space's index rows. The
// global Places store may hold the same URL visited in another space; that
// visit must never appear, and the space page must not even read it.
Tabs.__applySpaces(
  [
    { id: "space-1", name: "One", profile_id: "default" },
    { id: "space-2", name: "Two", profile_id: "default" },
  ],
  "space-2",
);
let placesListCalls = 0;
const restoreHistoryBackend = HistoryCall.__setHistoryCallBackend({
  async list() {
    placesListCalls += 1;
    return [
      { id: "1", url: "https://f035.example/shared", title: "visited in space-1", visited_at: "1000" },
      { id: "2", url: "https://f035.example/shared", title: "visited in space-2", visited_at: "2000" },
    ];
  },
  async forget() {
    return 0;
  },
  async clear() {
    return 0;
  },
});
historyPrefs.set(
  HISTORY_INDEX_PREF,
  JSON.stringify([
    { url: "https://f035.example/shared", space_id: "space-2", title: "recorded in space-2", visited_at: 2000 },
  ]),
);
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
const spacePage = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 50 });
check(
  "a space page returns only the visit recorded in that space",
  spacePage.kind === "page" &&
    spacePage.visits.length === 1 &&
    spacePage.visits[0].url === "https://f035.example/shared" &&
    spacePage.visits[0].title === "recorded in space-2",
);
check("a space page never asks the visit store for visits", placesListCalls === 0);
const sharedRow = { url: "https://f035.example/shared", space_id: "space-1", visited_at: 1000 };
check(
  "another space's row is refused for the same url",
  SpaceHistory.spaceVisits([sharedRow], "space-2").visits.length === 0,
);
check(
  "the owning space admits its own row",
  SpaceHistory.spaceVisits([sharedRow], "space-1").visits.length === 1,
);
check(
  "show-other admits every space",
  SpaceHistory.spaceVisits([sharedRow], "space-2", { showOther: true }).visits.length === 1,
);
check("a legacy millisecond timestamp reads as seconds", SpaceHistory.visitSeconds(1795979911205) === 1795979911);
const profilePage = await SpaceHistory.SpaceHistory.list({
  space_id: "space-2",
  profile: "default",
  show_other: true,
  limit: 50,
});
check(
  "the explicit profile scope still reads the global store",
  profilePage.kind === "page" && profilePage.visits.length === 2 && placesListCalls === 1,
);
historyPrefs.set(
  HISTORY_INDEX_PREF,
  JSON.stringify([
    { url: "https://f035.example/shared", space_id: "space-2", title: "", visited_at: 2000 },
  ]),
);
SpaceHistory.__resetSpaceHistoryForTests();
const untitled = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 50 });
check(
  "a space page does not borrow the shared page title another space wrote",
  untitled.kind === "page" && untitled.visits.length === 1 && untitled.visits[0].title === "",
);
historyPrefs.set(HISTORY_INDEX_PREF, "[]");
historyPrefs.delete(HISTORY_WATERMARK_PREF);
SpaceHistory.__resetSpaceHistoryForTests();
SpaceHistory.noteVisit({
  url: "https://f035.example/fragment#scrolled",
  space_id: "space-2",
  visited_at: 6000,
});
const fragment = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 50 });
check(
  "a visited fragment is stored without it",
  fragment.kind === "page" && fragment.visits.length === 1 && fragment.visits[0].url === "https://f035.example/fragment",
);
historyPrefs.set(
  HISTORY_INDEX_PREF,
  JSON.stringify([
    { url: "https://f035.example/legacy", space_id: "space-2", title: "legacy", visited_at: 4000 },
  ]),
);
SpaceHistory.__resetSpaceHistoryForTests();
const legacyFirst = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 50 });
SpaceHistory.__flushSpaceHistory();
SpaceHistory.__resetSpaceHistoryForTests();
const legacySecond = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 50 });
check(
  "a legacy row keeps its cursor across a flush and a reload",
  legacyFirst.visits.length === 1 &&
    legacyFirst.visits[0].id === legacySecond.visits[0]?.id,
);
historyPrefs.set(
  HISTORY_INDEX_PREF,
  JSON.stringify([
    {
      url: "https://f035.example/dup-a",
      space_id: "space-2",
      title: "dup a",
      visited_at: 3000,
      visits: [{ id: 9, at: 3000 }],
    },
    {
      url: "https://f035.example/dup-b",
      space_id: "space-2",
      title: "dup b",
      visited_at: 2000,
      visits: [{ id: 9, at: 2000 }],
    },
  ]),
);
SpaceHistory.__resetSpaceHistoryForTests();
const dupFirst = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 1 });
const dupSecond = await SpaceHistory.SpaceHistory.list({
  space_id: "space-2",
  profile: "default",
  limit: 1,
  before: dupFirst.next,
});
check(
  "a duplicate visit id across rows is reassigned so paging still advances",
  dupFirst.visits[0].url === "https://f035.example/dup-a" &&
    dupSecond.visits.length === 1 &&
    dupSecond.visits[0].url === "https://f035.example/dup-b",
);
historyPrefs.set(
  HISTORY_INDEX_PREF,
  JSON.stringify([
    {
      url: "https://f035.example/repeat",
      space_id: "space-2",
      title: "repeat",
      visited_at: 3000,
      visits: [
        { id: 1, at: 3000 },
        { id: 2, at: 2000 },
      ],
    },
  ]),
);
SpaceHistory.__resetSpaceHistoryForTests();
const repeated = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 50 });
check(
  "two visits to one address stay two rows",
  repeated.kind === "page" &&
    repeated.visits.length === 2 &&
    repeated.visits[0].visited_at === "3000" &&
    repeated.visits[1].visited_at === "2000",
);
historyPrefs.set(
  HISTORY_INDEX_PREF,
  JSON.stringify([
    { url: "https://f035.example/a", space_id: "space-2", title: "a", visited_at: 30 },
    { url: "https://f035.example/b", space_id: "space-2", title: "b", visited_at: 20 },
    { url: "https://f035.example/c", space_id: "space-2", title: "c", visited_at: 10 },
  ]),
);
SpaceHistory.__resetSpaceHistoryForTests();
const firstPage = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", limit: 2 });
const secondPage = await SpaceHistory.SpaceHistory.list({
  space_id: "space-2",
  profile: "default",
  limit: 2,
  before: firstPage.next,
});
check(
  "a space page pages through its own rows",
  firstPage.visits.length === 2 &&
    firstPage.next !== null &&
    secondPage.visits.length === 1 &&
    secondPage.next === null &&
    secondPage.visits[0].url === "https://f035.example/c",
);
const ranged = await SpaceHistory.SpaceHistory.list({ space_id: "space-2", profile: "default", range: "hour" });
check("a one-hour range drops older rows", ranged.kind === "page" && ranged.visits.length === 0);
restoreHistoryBackend();
delete globalThis.Services;

// --- per-space extensions --------------------------------------------------
check("a theme is not an assignment member", SpaceExtensions.assignable({ type: "theme" }) === false);
check("a system extension is excluded", SpaceExtensions.assignable({ type: "extension", isSystem: true }) === false);
check("a user extension is assignable", SpaceExtensions.assignable({ type: "extension" }) === true);
check("SpaceExtensions exposes assign", typeof SpaceExtensions.SpaceExtensions.assign === "function");

// --- clonins ---------------------------------------------------------------
check("SpaceClone exposes clone", typeof SpaceClone.SpaceClone.clone === "function");
const noWindowClone = await SpaceClone.SpaceClone.clone({ tab: "tab-1", space: "space-1" });
check("a clone without a window is refused", noWindowClone.error?.code === "no_window");

// --- peek model ------------------------------------------------------------
check("an http target is previewable", Peek.validTarget({ url: "https://example.com/" }) !== null);
check("a file target is not previewable", Peek.validTarget({ url: "file:///etc/passwd" }) === null);
check("an about target is not previewable", Peek.validTarget({ url: "about:config" }) === null);
check("peek identity follows a tab", Peek.peekId({ tab_id: "tab-1", url: "" }) === "tab:tab-1");
check("peek identity follows a URL", Peek.peekId({ tab_id: "", url: "https://a/" }) === "url:https://a/");
check("peeks are bounded", Peek.trimPeeks(
  Array.from({ length: 9 }, (_, i) => ({ id: `p-${i}`, captured_at: i })),
).length === Peek.MAX_PEEKS);
check("the peek defaults are complete", (() => {
  const config = Peek.defaultConfig();
  return ["enabled", "trigger", "delay", "size", "position", "scale", "restore", "closeOnLeave", "showUrl", "showTitle"]
    .every((key) => key in config);
})());
const noWindowPeek = await Peek.Peek.open({ url: "https://example.com/" });
check("a peek without a window is refused", noWindowPeek.error?.code === "no_window");

// --- routing and callers ---------------------------------------------------
// The route table is built from the command manifest (D-55), so these checks
// read the manifest, not the transport's text.
const { COMMAND_MANIFEST } = await loadManifest();
const routeModule = new Map(
  COMMAND_MANIFEST.filter((entry) => entry.state === "routed").map((entry) => [
    entry.name,
    entry.module,
  ]),
);
const declared = [
  "tabs_split",
  "tabs_unsplit",
  "tabs_leave_split",
  "split_open_url",
  "split_replace",
  "split_bookmark_save",
  "split_bookmark_list",
  "split_bookmark_restore",
  "split_bookmark_delete",
];
for (const name of declared) {
  check(`${name} has a host route`, routeModule.get(name) === "SplitView");
}

const surfaceRoutes = {
  peek_open: "Peek",
  peek_close: "Peek",
  peek_close_all: "Peek",
  peek_capture: "Peek",
  peek_list: "Peek",
  peek_open_tab: "Peek",
  peek_open_split: "Peek",
  peek_restore: "Peek",
  peek_configure: "Peek",
  space_history_note: "SpaceHistory",
  space_history_list: "SpaceHistory",
  space_history_clear: "SpaceHistory",
  space_history_status: "SpaceHistory",
  space_extensions_list: "SpaceExtensions",
  space_extensions_assign: "SpaceExtensions",
  space_extensions_copy: "SpaceExtensions",
  space_extensions_apply: "SpaceExtensions",
  tabs_clone_to_space: "SpaceClone",
  tab_group_create: "TabGroups",
  tab_group_list: "TabGroups",
  tab_group_collapse: "TabGroups",
  tab_group_ungroup: "TabGroups",
  tabs_unload_scope: "Performance",
};
for (const [name, module] of Object.entries(surfaceRoutes)) {
  check(`${name} routes to ${module}`, routeModule.get(name) === module);
}
check("history reads through the space index", routeModule.get("history_call") === "SpaceHistory");

const commandText = fs.readFileSync(
  path.join(ROOT, "ui", "app", "src", "shared", "ipc", "surfaces.ts"),
  "utf8",
);
for (const name of [
  "split_open_url",
  "split_replace",
  "split_bookmark_save",
  "split_bookmark_list",
  "split_bookmark_restore",
  "split_bookmark_delete",
  "peek_open",
  "peek_close",
  "peek_close_all",
  "peek_capture",
  "peek_list",
  "peek_open_tab",
  "peek_open_split",
  "peek_restore",
  "peek_configure",
  "space_history_clear",
  "space_history_status",
  "space_extensions_list",
  "space_extensions_assign",
  "space_extensions_copy",
  "tabs_clone_to_space",
  "tab_group_create",
  "tab_group_collapse",
  "tab_group_ungroup",
  "tabs_unload_scope",
]) {
  check(`${name} has a typed UI caller`, commandText.includes(`"${name}"`));
}

const jar = fs.readFileSync(path.join(ROOT, "overlay", "astra", "jar.mn"), "utf8");
check("SplitView is packaged in jar.mn", jar.includes("host/SplitView.sys.mjs"));

// The engine's split method lives behind one adapter. A second module naming it
// is how a future upstream rename would break the shell instead of one file.
const splitAdapterCallers = fs
  .readdirSync(HOST)
  .filter((name) => name.endsWith(".sys.mjs"))
  .filter((name) =>
    /\baddTabSplitView\b/u.test(fs.readFileSync(path.join(HOST, name), "utf8")),
  );
check(
  "only the split adapter references the engine's split method",
  JSON.stringify(splitAdapterCallers) === JSON.stringify(["SplitAdapter.sys.mjs"]),
  splitAdapterCallers.join(" "),
);

const splitEngineReferences = (pattern) =>
  fs
    .readdirSync(HOST)
    .filter((name) => name.endsWith(".sys.mjs"))
    .filter((name) =>
      pattern.test(fs.readFileSync(path.join(HOST, name), "utf8")),
    );

const unsplitCallers = splitEngineReferences(/\bunsplitTabs\b/u);
check(
  "only the split adapter references the engine's unsplit method",
  JSON.stringify(unsplitCallers) === JSON.stringify(["SplitAdapter.sys.mjs"]),
  unsplitCallers.join(" "),
);

const splitPropertyReaders = splitEngineReferences(/\.splitview\b/u);
check(
  "only the split adapter reads the engine's tab split property",
  JSON.stringify(splitPropertyReaders) === JSON.stringify(["SplitAdapter.sys.mjs"]),
  splitPropertyReaders.join(" "),
);
check(
  "the split adapter is packaged in jar.mn",
  jar.includes("host/SplitAdapter.sys.mjs"),
);

// The split picker is the tab menu's only caller, and drag-to-tab is a real
// setting rather than a hard-coded gesture.
const picker = fs.readFileSync(path.join(ROOT, "ui", "app", "src", "features", "split", "components", "SplitPicker.svelte"), "utf8");
const tabsPage = fs.readFileSync(path.join(ROOT, "ui", "app", "src", "features", "settings", "components", "sections", "TabsPage.svelte"), "utf8");
const catalogText = fs.readFileSync(path.join(ROOT, "ui", "app", "src", "features", "settings", "lib", "catalog.ts"), "utf8");
const prefDefaults = fs.readFileSync(path.join(ROOT, "ui", "app", "src", "domain", "preferences", "preferences.svelte.ts"), "utf8");
check("the split picker names both tabs it pairs", picker.includes("tabs.splitWith(origin, target)"));
check("the picker offers a new blank pane", picker.includes("tabs.splitNewPane(origin)"));
check("the drag-to-tab setting has a row", tabsPage.includes('preference="split.drag-tab"'));
check("the drag-to-tab setting is described", catalogText.includes('"split.drag-tab"'));
check("the drag-to-tab setting defaults on", prefDefaults.includes('"split.drag-tab": "true"'));
for (const file of ["Peek", "SpaceHistory", "SpaceExtensions", "SpaceClone", "TabGroups"]) {
  check(`${file} is packaged in jar.mn`, jar.includes(`host/${file}.sys.mjs`));
}
check(
  "the native split footer is suppressed",
  fs
    .readFileSync(path.join(ROOT, "overlay", "astra", "chrome", "shell-chrome.css"), "utf8")
    .includes("split-view-footer"),
);
// The reader document is presentation only: Astra's control enters and leaves
// it, so the engine's own toolbar must not answer over the article.
const readerPatch = fs.readFileSync(
  path.join(ROOT, "patches", "ASTRA-0024-astra-reader-toolbar.patch"),
  "utf8",
);
check(
  "the native reader toolbar is suppressed",
  readerPatch.includes(".toolbar-container") && /display:\s*none\s*!important/u.test(readerPatch),
);

// DOM fullscreen (a video player's own fullscreen): the content slot is only
// the rectangle the native deck is docked over. If the slot is raised above
// the deck or takes the pointer, an invisible sheet covers the page, the page
// never sees hover and its own controls never appear (owner report
// 2026-11-20). The live proof is fullscreen-probe.py; this keeps the rule from
// being "fixed" back to a transparent wall.
const chromeCss = fs.readFileSync(
  path.join(ROOT, "overlay", "astra", "chrome", "shell-chrome.css"),
  "utf8",
);
const fullscreenSlot =
  chromeCss.match(/:root\[inDOMFullscreen\] #astra-root \.astra-content \{([^}]*)\}/);
check("the DOM-fullscreen content slot exists", Boolean(fullscreenSlot));
check(
  "the DOM-fullscreen content slot stays under the page deck",
  Boolean(fullscreenSlot) && /z-index:\s*0\s*;/u.test(fullscreenSlot[1]),
);
check(
  "the DOM-fullscreen content slot takes no pointer",
  Boolean(fullscreenSlot) && /pointer-events:\s*none\s*;/u.test(fullscreenSlot[1]),
);

// A page's window.open popup keeps the engine's reduced chrome: the product
// shell must not mount there and the native chrome must stay visible.
const shellEntry = fs.readFileSync(path.join(ROOT, "ui", "shell", "src", "main.js"), "utf8");
check(
  "a popup window never mounts the product shell",
  shellEntry.includes("isPopupWindow(window)") && shellEntry.includes("target.remove()"),
);
check(
  "the popup keeps the native chrome visible",
  /:root:where\(:not\(\[data-astra-popup\]\):not\(\[popup-window\]\):not\(\[chromehidden~="toolbar"\]\)\)/u.test(
    chromeCss,
  ),
);
check(
  "the Firefox 160 popup marker hides the Astra root",
  /:root\[popup-window\] #astra-root/u.test(chromeCss),
);
check(
  "the popup hide rule cannot outrank the native deck dock",
  chromeCss.includes(":root:where(") &&
    !/:root:not\(\[data-astra-popup\]\):not\(\[popup-window\]\):not\(\[chromehidden~="toolbar"\]\)/u.test(
      chromeCss,
    ),
);
check(
  "the popup marks its document for the shell CSS",
  shellEntry.includes("POPUP_ATTRIBUTE"),
);

console.log(`\nnative surfaces: ${passed}/${passed + failed} checks passed`);
if (failed > 0) {
  console.error(`${failed} FAILED`);
  process.exit(1);
}
