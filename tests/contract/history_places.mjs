#!/usr/bin/env node
// HistoryCall contract for a connected visit store.
//
// The Node-only contract (`history_model.mjs`) pins the answers when there is
// no store. This suite pins the same call surface once a store is injected:
// the host API must page newest-first by id, apply the range and the search
// before paging, and report removals honestly without ever throwing.
//
// The live Places backend is exercised on the wire in the shell; here the
// seam is the injectable backend, so the reply logic can be tested without a
// Places database.
//
// Usage: node tests/contract/history_places.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, passed, failed } from "./lib/harness.mjs";

const { HistoryCall, forgetAll, __setHistoryCallBackend } = await import(pathToFileURL(path.join(HOST, "HistoryCall.sys.mjs")).href);

const P = "00000000000000000000000001";
const call = (body) => HistoryCall.call({ profile: P, call: body });
const pageCall = (overrides = {}) => ({
  kind: "page",
  query: "",
  range: "everything",
  before: null,
  limit: 100,
  ...overrides,
});

/**
 * A store of 250 visits, newest id first, one per second. The backend mirrors
 * what Places would answer: newest-first, bounded to `limit`, honouring the
 * id cursor, the range and the search.
 */
function makeStore() {
  const now = Date.now();
  const rows = [];
  for (let id = 250; id >= 1; id -= 1) {
    rows.push({
      id: String(id),
      url: id % 2 === 0 ? `https://even.example/${id}` : `https://odd.example/${id}`,
      title: id % 3 === 0 ? `Report ${id}` : `Page ${id}`,
      // One visit per second, so a 100-row page spans under a minute.
      visited_at: Math.floor(now / 1000) - (250 - id),
    });
  }
  const seen = [];
  return {
    rows,
    calls: seen,
    async list({ beginTime, before, limit, search }) {
      seen.push({ beginTime, before, limit, search });
      const at = rows
        .filter((row) => row.visited_at * 1000 >= beginTime)
        .filter((row) => !before || Number(row.id) < before)
        .filter((row) => {
          if (!search) return true;
          const needle = search.toLowerCase();
          return (
            row.url.toLowerCase().includes(needle) ||
            row.title.toLowerCase().includes(needle)
          );
        })
        .slice(0, limit);
      // Places hands rows back newest-first; the reply must not re-order.
      return at;
    },
    async forget(urls) {
      const targets = new Set(urls);
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (targets.has(rows[i].url)) rows.splice(i, 1);
      }
      return before - rows.length;
    },
    async clear(range) {
      const begin = range === "everything" ? 0 : Date.now() - 7 * 24 * 60 * 60 * 1000;
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (rows[i].visited_at * 1000 >= begin) rows.splice(i, 1);
      }
      return before - rows.length;
    },
  };
}

// === Default (no store): documented empty / unavailable answers ============
{
  const page = await call(pageCall());
  check("no store answers an empty page", page.kind === "page" && page.visits.length === 0 && page.next === null);
  check("no store still refuses a deletion", (await call({ kind: "forget", urls: ["https://x.example/"] })).error === "unavailable");
}

const store = makeStore();
const reset = __setHistoryCallBackend(store);

// === First page: newest first, bounded, cursor set =========================
{
  store.calls.length = 0;
  const page = await call(pageCall({ limit: 100 }));
  check("first page is a page reply", page.kind === "page");
  check("first page holds the requested rows", page.visits.length === 100);
  check("first page is newest first", page.visits[0].id === "250" && page.visits[99].id === "151");
  check("next is the last id of the page", page.next === "151");
  check("the reader asked for one row more than the page", store.calls[0].limit === 101);
  check("the reader asked from the start", store.calls[0].before === 0);
  check("every visit carries the wire shape", page.visits.every((visit) =>
    typeof visit.id === "string" &&
    typeof visit.url === "string" &&
    typeof visit.title === "string" &&
    typeof visit.visited_at === "string" &&
    visit.icon === null));
  check("visited_at is unix seconds", Number(page.visits[0].visited_at) < 10_000_000_000);
}

// === Following pages: no overlap, no gap, final page has no cursor =========
{
  const ids = [];
  let before = null;
  let pages = 0;
  for (;;) {
    const page = await call(pageCall({ limit: 100, before }));
    ids.push(...page.visits.map((visit) => Number(visit.id)));
    pages += 1;
    if (page.next === null) break;
    before = page.next;
    if (pages > 10) break;
  }
  check("the whole store is reachable", ids.length === 250);
  check("no id is repeated across pages", new Set(ids).size === ids.length);
  check("ids stay strictly newest-first across pages", ids.every((id, i) => i === 0 || id === ids[i - 1] - 1));
  check("the walk ends on a final page", pages === 3);
}

// === Search and range are applied before paging ===========================
{
  store.calls.length = 0;
  const page = await call(pageCall({ query: "Report", limit: 10 }));
  check("search filters rows", page.visits.length > 0 && page.visits.every((visit) => visit.title.startsWith("Report")));
  check("search is trimmed before reaching the store", store.calls[0].search === "Report");
  check("a blank search filters nothing", store.calls[0].search === "Report");

  const blank = await call(pageCall({ query: "   ", limit: 5 }));
  check("a blank search is no search", blank.visits.length === 5);
  check("a blank search reaches the store empty", store.calls[1].search === "");

  store.calls.length = 0;
  await call(pageCall({ range: "hour" }));
  check("the hour range starts an hour back", Math.abs(Date.now() - store.calls.at(-1).beginTime - 3_600_000) < 5_000);
  await call(pageCall({ range: "day" }));
  check("the day range starts a day back", Math.abs(Date.now() - store.calls.at(-1).beginTime - 86_400_000) < 5_000);
  await call(pageCall({ range: "week" }));
  check("the week range starts a week back", Math.abs(Date.now() - store.calls.at(-1).beginTime - 604_800_000) < 5_000);
  await call(pageCall({ range: "everything" }));
  check("everything reaches the epoch", store.calls.at(-1).beginTime === 0);

  const odd = await call(pageCall({ query: "odd.example", limit: 100 }));
  check("a host search matches the address", odd.visits.every((visit) => visit.url.includes("odd.example")));
}

// === Removals: counted, then absent from the next page ====================
{
  const page = await call(pageCall({ limit: 3 }));
  const urls = page.visits.map((visit) => visit.url);
  const removed = await call({ kind: "forget", urls });
  check("forget is a removed reply", removed.kind === "removed");
  check("forget counts what went", removed.count === urls.length);
  check("forget echoes the profile", removed.profile === P);

  const after = await call(pageCall({ limit: 1000 }));
  check("forgotten addresses leave the list", after.visits.every((visit) => !urls.includes(visit.url)));

  const cleared = await call({ kind: "clear", range: "everything" });
  check("clear is a removed reply", cleared.kind === "removed");
  check("clear counts the visits it removed", cleared.count === after.visits.length);
  check("the store is empty afterwards", (await call(pageCall())).visits.length === 0);
}

// === A bulk forget is many bounded calls, each reply checked ==============
{
  const bulk = Array.from({ length: 2049 }, (_, i) => `https://bulk.example/${i}`);
  const chunks = [];
  const reset = __setHistoryCallBackend({
    list: async () => [],
    forget: async (urls) => {
      chunks.push(urls);
      return urls.length;
    },
    clear: async () => 0,
  });
  const result = await forgetAll({ profile: P, urls: bulk });
  check("forgetAll asks inside the single-call bound", chunks.length === 3 && chunks.every((c) => c.length <= 1024));
  check("forgetAll covers every address once", chunks.flat().length === bulk.length && new Set(chunks.flat()).size === bulk.length);
  check("forgetAll counts what the store removed", result.removed === bulk.length && result.complete === true);
  const beforeRefusal = chunks.length;
  const single = await call({ kind: "forget", urls: bulk });
  check(
    "one wire forget still refuses more than the bound",
    single.error === "invalid" && chunks.length === beforeRefusal,
  );
  chunks.length = 0;
  const exact = await forgetAll({ profile: P, urls: bulk.slice(0, 1024) });
  check("exactly the bound is one accepted call", chunks.length === 1 && exact.removed === 1024 && exact.complete === true);
  chunks.length = 0;
  const none = await forgetAll({ profile: P, urls: [] });
  check("nothing to forget asks the store nothing", chunks.length === 0 && none.removed === 0 && none.complete === true);
  chunks.length = 0;
  reset();

  let attempts = 0;
  const resetRefusing = __setHistoryCallBackend({
    list: async () => [],
    forget: async (urls) => {
      attempts += 1;
      if (attempts === 2) throw new Error("database is locked");
      return urls.length;
    },
    clear: async () => 0,
  });
  const refused = await forgetAll({ profile: P, urls: bulk });
  check(
    "a refused chunk leaves the bulk forget incomplete",
    refused.complete === false &&
      refused.code === "unavailable" &&
      refused.removed === 1025 &&
      refused.failed.length === 1024,
  );
  check("a refused chunk does not stop the remaining calls", attempts === 3 && refused.requested === bulk.length);
  resetRefusing();

  const seen = [];
  const resetLong = __setHistoryCallBackend({
    list: async () => [],
    forget: async (urls) => {
      seen.push(...urls);
      return urls.length;
    },
    clear: async () => 0,
  });
  const long = await forgetAll({
    profile: P,
    urls: ["https://ok.example/", `https://long.example/${"x".repeat(9000)}`],
  });
  check(
    "a bulk forget carries an address longer than a wire call may name",
    long.complete === true && long.removed === 2 && seen.length === 2,
  );
  resetLong();
}

// === Backend failures never escape the reply's vocabulary =================
{
  const failing = __setHistoryCallBackend({
    list: async () => {
      throw new Error("database is locked");
    },
    forget: async () => {
      throw new Error("database is locked");
    },
    clear: async () => {
      throw new Error("database is locked");
    },
  });
  check("a failing read answers unavailable", (await call(pageCall())).error === "unavailable");
  check("a failing forget answers unavailable", (await call({ kind: "forget", urls: ["https://x.example/"] })).error === "unavailable");
  check("a failing clear answers unavailable", (await call({ kind: "clear", range: "day" })).error === "unavailable");
  failing();
}

// === Malformed calls never reach the backend =============================
{
  let asked = 0;
  const counting = __setHistoryCallBackend({
    list: async () => {
      asked += 1;
      return [];
    },
    forget: async () => {
      asked += 1;
      return 0;
    },
    clear: async () => {
      asked += 1;
      return 0;
    },
  });
  check("a malformed page is invalid", (await call(pageCall({ range: "month" }))).error === "invalid");
  check("an unknown kind is invalid", (await call({ kind: "nope" })).error === "invalid");
  check("the backend saw no malformed call", asked === 0);
  counting();
}

// === Container scope: a space reads only its own visits ===================
/**
 * A store that carries the visit's container, exactly as this build's
 * `moz_historyvisits.userContextId` does. `null`/absent reads every container.
 */
function makeContainerStore() {
  const now = Date.now();
  const rows = [
    // Visits 102 and 101 share a second, and 102 shares its URL with 202 in
    // the other container: the cursor must still be exact.
    { id: "104", url: "https://one.example/wiki", title: "Wiki", visited_at: Math.floor(now / 1000) - 5, container: 0 },
    { id: "103", url: "https://one.example/a", title: "A", visited_at: Math.floor(now / 1000) - 4, container: 0 },
    { id: "102", url: "https://both.example/shared", title: "Shared in one", visited_at: Math.floor(now / 1000) - 3, container: 0 },
    { id: "101", url: "https://one.example/b", title: "B", visited_at: Math.floor(now / 1000) - 3, container: 0 },
    { id: "204", url: "https://two.example/help", title: "Help", visited_at: Math.floor(now / 1000) - 5, container: 1 },
    { id: "203", url: "https://two.example/c", title: "C", visited_at: Math.floor(now / 1000) - 2, container: 1 },
    { id: "202", url: "https://both.example/shared", title: "Shared in two", visited_at: Math.floor(now / 1000) - 1, container: 1 },
  ];
  const calls = [];
  return {
    rows,
    calls,
    async list({ beginTime, before, limit, search, container, clearedBefore }) {
      calls.push({ beginTime, before, limit, search, container, clearedBefore });
      return rows
        .filter((row) => row.visited_at * 1000 >= beginTime)
        .filter((row) => !clearedBefore || row.visited_at * 1000 > clearedBefore)
        .filter((row) => container === null || container === undefined || row.container === container)
        .filter((row) => !before || Number(row.id) < before)
        .filter((row) => {
          if (!search) return true;
          const needle = search.toLowerCase();
          return row.url.toLowerCase().includes(needle) || row.title.toLowerCase().includes(needle);
        })
        .slice(0, limit);
    },
    async forget() {
      return 0;
    },
    async clear() {
      return 0;
    },
  };
}

{
  const scoped = makeContainerStore();
  const resetScoped = __setHistoryCallBackend(scoped);

  const zero = await HistoryCall.call({ profile: P, container: 0, call: pageCall({ limit: 100 }) });
  check("container 0 reads only container 0", zero.visits.every((visit) => ["104", "103", "102", "101"].includes(visit.id)) && zero.visits.length === 4);
  check("container 0 keeps newest-first order", zero.visits.map((visit) => visit.id).join(",") === "104,103,102,101");
  check("the reader passes the container to the store", scoped.calls.at(-1).container === 0);

  const one = await HistoryCall.call({ profile: P, container: 1, call: pageCall({ limit: 100 }) });
  check("container 1 reads only container 1", one.visits.map((visit) => visit.id).join(",") === "204,203,202");
  check("containers share no row", one.visits.every((visit) => !zero.visits.some((row) => row.id === visit.id)));

  const all = await HistoryCall.call({ profile: P, container: null, call: pageCall({ limit: 100 }) });
  check("a null container reads every container", all.visits.length === 7);
  check("the unscoped read passes null", scoped.calls.at(-1).container === null);

  const omitted = await HistoryCall.call({ profile: P, call: pageCall({ limit: 100 }) });
  check("an omitted container reads every container", omitted.visits.length === 7);

  const searched = await HistoryCall.call({ profile: P, container: 0, call: pageCall({ query: "shared", limit: 100 }) });
  check("a container read still applies the search", searched.visits.length === 1 && searched.visits[0].id === "102");

  const bad = [
    ["negative", -1],
    ["fractional", 1.5],
    ["string", "1"],
    ["boolean", true],
  ];
  for (const [name, container] of bad) {
    const res = await HistoryCall.call({ profile: P, container, call: pageCall() });
    check(`a ${name} container is invalid`, res.kind === "error" && res.error === "invalid");
  }
  check("a malformed container never reaches the store", scoped.calls.length === 5);

  // Same-second paging: two visits 102/101 share a second; the id cursor must
  // neither repeat nor skip either.
  const walked = [];
  let cursor = null;
  for (let i = 0; i < 10; i += 1) {
    const page = await HistoryCall.call({ profile: P, container: 0, call: pageCall({ limit: 2, before: cursor }) });
    walked.push(...page.visits.map((visit) => visit.id));
    if (page.next === null) break;
    cursor = page.next;
  }
  check("same-second visits are reachable exactly once", walked.join(",") === "104,103,102,101");
  check("same-second paging repeats nothing", new Set(walked).size === walked.length);

  resetScoped();
}

// === A Space's read is its container, through SpaceHistory ================
{
  const { SpaceHistory, __resetSpaceHistoryForTests, __flushSpaceHistory } = await import(pathToFileURL(path.join(HOST, "SpaceHistory.sys.mjs")).href);
  const { __applySpaces } = await import(pathToFileURL(path.join(HOST, "Tabs.sys.mjs")).href);
  __resetSpaceHistoryForTests();
  __applySpaces(
    [
      { id: "space-1", name: "One", profile_id: "default" },
      { id: "space-2", name: "Two", profile_id: "default" },
    ],
    "space-1",
  );

  const scoped = makeContainerStore();
  const resetScoped = __setHistoryCallBackend(scoped);

  const one = await SpaceHistory.list({ request_id: "s-1", space_id: "space-1", limit: 50 });
  check("space 1's list is a page reply", one.kind === "page" && one.scope === "space");
  check("space 1 reads only its container", one.visits.map((visit) => visit.id).join(",") === "104,103,102,101");
  check("space 1 passes its container", scoped.calls.at(-1).container === 0);

  const two = await SpaceHistory.list({ request_id: "s-2", space_id: "space-2", limit: 50 });
  check("space 2 reads only its container", two.visits.map((visit) => visit.id).join(",") === "204,203,202");
  check("space 2 passes its container", scoped.calls.at(-1).container === 1);
  check("no visit appears in both spaces", two.visits.every((visit) => !one.visits.some((row) => row.id === visit.id)));

  const sharedOne = one.visits.find((visit) => visit.url === "https://both.example/shared");
  const sharedTwo = two.visits.find((visit) => visit.url === "https://both.example/shared");
  check("a shared URL stays two distinct visits", sharedOne?.id === "102" && sharedTwo?.id === "202");

  const all = await SpaceHistory.list({ request_id: "s-3", space_id: "space-1", limit: 50, show_other: true });
  check("show-other reads every container", all.scope === "profile" && all.visits.length === 7);

  const firstPage = await SpaceHistory.list({ request_id: "s-4", space_id: "space-2", limit: 2 });
  check("a space page is bounded", firstPage.visits.map((visit) => visit.id).join(",") === "204,203");
  check("a space page hands back the id cursor", firstPage.next === "203");
  const secondPage = await SpaceHistory.list({ request_id: "s-5", space_id: "space-2", limit: 2, before: firstPage.next });
  check("the next space page never repeats", secondPage.visits.map((visit) => visit.id).join(",") === "202");
  check("the last space page is final", secondPage.next === null);

  const savedPrefs = globalThis.Services;
  globalThis.Services = {
    wm: {
      getMostRecentWindow: () => ({
        document: { documentElement: { getAttribute: () => "temporary" } },
      }),
    },
  };
  const privateRead = await SpaceHistory.list({ request_id: "s-6", space_id: "space-1", window_id: "private" });
  const privateNote = await SpaceHistory.note({ request_id: "s-7", url: "https://private.example/", space_id: "space-1", window_id: "private" });
  const privateStatus = await SpaceHistory.status({ request_id: "s-8", space_id: "space-1", window_id: "private" });
  const privateClear = await SpaceHistory.clear({ request_id: "s-9", space_id: "space-1", window_id: "private" });
  check("a private window reads no history", privateRead.error?.code === "private_context" && privateRead.visits === undefined);
  check("a private window records nothing", privateNote.error?.code === "private_context");
  check("a private window counts nothing", privateStatus.error?.code === "private_context");
  check("a private window clears nothing", privateClear.error?.code === "private_context");
  globalThis.Services = savedPrefs;

  const unknown = await SpaceHistory.list({ request_id: "s-10", space_id: "space-999" });
  check("an unknown space is refused", unknown.error?.code === "space_not_owned");

  // Clearing one space must not keep that space's own visit to a URL that the
  // other space also visited. The shared Places row is retained to protect the
  // sibling, so the cleared space must stop resolving it too.
  const sharedClear = {
    rows: [
      { id: "102", url: "https://both.example/shared", title: "Shared in one", visited_at: Math.floor(Date.now() / 1000) - 2, container: 0 },
      { id: "202", url: "https://both.example/shared", title: "Shared in two", visited_at: Math.floor(Date.now() / 1000) - 1, container: 1 },
    ],
    async list({ beginTime, before, limit, container, clearedBefore }) {
      return this.rows
        .filter((row) => row.visited_at * 1000 >= beginTime)
        .filter((row) => !clearedBefore || row.visited_at * 1000 > clearedBefore)
        .filter((row) => container === null || container === undefined || row.container === container)
        .filter((row) => !before || Number(row.id) < before)
        .slice(0, limit);
    },
    async forget(urls) {
      const targets = new Set(urls);
      const before = this.rows.length;
      this.rows = this.rows.filter((row) => !targets.has(row.url));
      return before - this.rows.length;
    },
    async clearContainer({ container, before }) {
      const start = this.rows.length;
      this.rows = this.rows.filter(
        (row) => !(row.container === container && row.visited_at * 1000 <= before),
      );
      return start - this.rows.length;
    },
    async clear() {
      return 0;
    },
  };
  const resetShared = __setHistoryCallBackend(sharedClear);
  await SpaceHistory.note({ request_id: "s-11", url: "https://both.example/shared", space_id: "space-1" });
  await SpaceHistory.note({ request_id: "s-12", url: "https://both.example/shared", space_id: "space-2" });
  const clearedShared = await SpaceHistory.clear({ request_id: "s-13", space_id: "space-1" });
  const oneAfterClear = await SpaceHistory.list({ request_id: "s-14", space_id: "space-1", limit: 50 });
  const twoAfterClear = await SpaceHistory.list({ request_id: "s-15", space_id: "space-2", limit: 50 });
  check("clearing a space reports the shared index row",
    clearedShared.cleared === 1 && !clearedShared.error, JSON.stringify(clearedShared));
  check("a cleared space keeps no shared-URL row",
    oneAfterClear.visits.length === 0, JSON.stringify(oneAfterClear));
  check("the sibling space keeps its shared visit",
    twoAfterClear.visits.length === 1 && twoAfterClear.visits[0].id === "202");
  resetShared();

  // The clear must not depend on the bounded index. A visit Places already
  // holds with no index row (restored session, older profile, evicted row)
  // must still disappear, and a sibling's shared visit must survive even when
  // no index row names it.
  __resetSpaceHistoryForTests();
  const now = Math.floor(Date.now() / 1000);
  const watermarkStore = {
    rows: [
      { id: "700", url: "https://one.example/old", title: "Old", visited_at: now - 10, container: 0 },
      { id: "701", url: "https://both.example/shared", title: "Shared one", visited_at: now - 9, container: 0 },
      { id: "702", url: "https://both.example/shared", title: "Shared two", visited_at: now - 8, container: 1 },
    ],
    forgetCalls: 0,
    lastClearedBefore: null,
    async list({ beginTime, before, limit, container, clearedBefore }) {
      this.lastClearedBefore = clearedBefore;
      return this.rows
        .filter((row) => row.visited_at * 1000 >= beginTime)
        .filter((row) => !clearedBefore || row.visited_at * 1000 > clearedBefore)
        .filter((row) => container === null || container === undefined || row.container === container)
        .filter((row) => !before || Number(row.id) < before)
        .sort((a, b) => Number(b.id) - Number(a.id))
        .slice(0, limit);
    },
    async forget() {
      this.forgetCalls += 1;
      return 0;
    },
    async clearContainer({ container, before }) {
      const start = this.rows.length;
      this.rows = this.rows.filter(
        (row) => !(row.container === container && row.visited_at * 1000 <= before),
      );
      return start - this.rows.length;
    },
    async clear() {
      return 0;
    },
  };
  const resetWatermark = __setHistoryCallBackend(watermarkStore);
  await SpaceHistory.clear({ request_id: "s-16", space_id: "space-1" });
  const oneWatermark = await SpaceHistory.list({ request_id: "s-17", space_id: "space-1", limit: 50 });
  const watermarkAt = watermarkStore.lastClearedBefore;
  const twoWatermark = await SpaceHistory.list({ request_id: "s-18", space_id: "space-2", limit: 50 });
  const allWatermark = await SpaceHistory.list({
    request_id: "s-19", space_id: "space-1", limit: 50, show_other: true,
  });
  check("a visit with no index row is cleared", oneWatermark.visits.length === 0,
    JSON.stringify(oneWatermark));
  check("a shared sibling survives a clear with no index row",
    twoWatermark.visits.length === 1 && twoWatermark.visits[0].id === "702");
  check("clear deletes only the space's container visits",
    watermarkStore.forgetCalls === 0 &&
      watermarkStore.rows.length === 1 &&
      watermarkStore.rows[0].id === "702");
  check("a space read carries the clear watermark",
    Number.isSafeInteger(watermarkAt) && watermarkAt > 0);
  check("a profile read sees only the sibling visit after the delete",
    allWatermark.visits.length === 1 &&
      allWatermark.visits[0].id === "702" &&
      watermarkStore.lastClearedBefore === 0);
  watermarkStore.rows.push({
    id: "703", url: "https://one.example/new", title: "New", visited_at: now + 5, container: 0,
  });
  const afterNewVisit = await SpaceHistory.list({ request_id: "s-20", space_id: "space-1", limit: 50 });
  check("a visit after the clear appears",
    afterNewVisit.visits.length === 1 && afterNewVisit.visits[0].id === "703");
  resetWatermark();

  // A pre-watermark `cleared_at` row must migrate before the first read, be
  // flushed on close even if the debounce has not fired, and a clear written
  // by another window must be visible on the next read.
  {
    __resetSpaceHistoryForTests();
    const savedServices = globalThis.Services;
    const prefs = new Map();
    globalThis.Services = {
      prefs: {
        getStringPref(key, fallback = "") {
          return prefs.has(key) ? prefs.get(key) : fallback;
        },
        setStringPref(key, value) {
          prefs.set(key, value);
        },
      },
    };
    const oldVisit = Math.floor(Date.now() / 1000) - 20;
    const midVisit = Math.floor(Date.now() / 1000) - 5;
    const oldClear = Date.now() - 10_000;
    prefs.set("astra.history.spaces.v1", JSON.stringify([
      { url: "https://legacy.example/", space_id: "space-1", container: 0, visited_at: oldVisit * 1000, cleared_at: oldClear },
    ]));
    const legacyStore = {
      rows: [
        { id: "900", url: "https://legacy.example/", title: "Legacy", visited_at: oldVisit, container: 0 },
      ],
      async list({ beginTime, before, limit, container, clearedBefore }) {
        return this.rows
          .filter((row) => row.visited_at * 1000 >= beginTime)
          .filter((row) => !clearedBefore || row.visited_at * 1000 > clearedBefore)
          .filter((row) => container === null || container === undefined || row.container === container)
          .filter((row) => !before || Number(row.id) < before)
          .slice(0, limit);
      },
      async clearContainer() { return 0; },
      async forget() { return 0; },
      async clear() { return 0; },
    };
    const resetLegacy = __setHistoryCallBackend(legacyStore);
    const beforeLegacy = await SpaceHistory.list({ request_id: "s-21", space_id: "space-1", limit: 50 });
    check("a legacy clear migrates before the first read", beforeLegacy.visits.length === 0,
      JSON.stringify(beforeLegacy));
    __flushSpaceHistory();
    const savedClear = prefs.get("astra.history.spaces.cleared.v1");
    check("closing flushes a migrated clear",
      typeof savedClear === "string" && JSON.parse(savedClear)["space-1"] === oldClear,
      savedClear);
    // A visit newer than the migrated cutoff is visible until another window
    // writes a newer cutoff. Both states are needed: the first proves the old
    // cutoff is applied, the second proves loadCleared() re-reads the pref.
    legacyStore.rows.push({
      id: "901", url: "https://legacy.example/mid", title: "Mid", visited_at: midVisit, container: 0,
    });
    const betweenCutoffs = await SpaceHistory.list({ request_id: "s-21b", space_id: "space-1", limit: 50 });
    check("a visit after the migrated cutoff is visible",
      betweenCutoffs.visits.length === 1 && betweenCutoffs.visits[0].id === "901",
      JSON.stringify(betweenCutoffs));
    prefs.set("astra.history.spaces.cleared.v1", JSON.stringify({ "space-1": Date.now() }));
    const afterOtherWindow = await SpaceHistory.list({ request_id: "s-22", space_id: "space-1", limit: 50 });
    check("a clear written by another window is read on the next list",
      afterOtherWindow.visits.length === 0, JSON.stringify(afterOtherWindow));
    resetLegacy();
    globalThis.Services = savedServices;
    __resetSpaceHistoryForTests();
  }

  // The public container clear is reachable through HostAPI; a private
  // window must not be able to delete the normal profile's history with it.
  {
    const savedServices = globalThis.Services;
    const savedChromeUtils = globalThis.ChromeUtils;
    const fakeWin = { document: { documentElement: { getAttribute: () => "temporary" } } };
    globalThis.Services = { wm: { getMostRecentWindow: () => fakeWin } };
    globalThis.ChromeUtils = {
      importESModule: () => ({ PrivateBrowsingUtils: { isWindowPrivate: () => true } }),
    };
    let backendCalled = false;
    const resetPrivate = __setHistoryCallBackend({
      async list() { return []; },
      async forget() { return 0; },
      async clear() { return 0; },
      async clearContainer() { backendCalled = true; return 1; },
    });
    const refused = await HistoryCall.clearContainer({
      profile: "default", container: 0, before: Date.now(),
    });
    check("a private window cannot clear a container",
      refused?.kind === "error" && refused.error === "private_context" && !backendCalled,
      JSON.stringify(refused));
    resetPrivate();
    globalThis.Services = savedServices;
    if (savedChromeUtils === undefined) delete globalThis.ChromeUtils;
    else globalThis.ChromeUtils = savedChromeUtils;
  }

  resetScoped();
}

reset();
console.log(`\nhistory_places: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
