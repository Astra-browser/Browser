#!/usr/bin/env node
// P2-T07 contract test: History mirror into Places (U-06), stub level.
//
// Imports overlay/astra/host/History.sys.mjs by path (its only import is the
// envelope, which imports nothing; no engine internals) and asserts the
// protocol in
// overlay/astra/host/schemas/history.json plus the visited/unvisited styling
// behavior on a local fixture page, modelled at stub level: the mirror's
// visited-set drives a :visited/:link style resolver with the engine UA
// colors (visited purple vs unvisited blue). The live-browser half
// (tests/contract/history_mirror.py) proves the same behavior against the
// real Places store.
//
// Usage: node tests/contract/history_mirror.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { strict as assert } from "node:assert";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, passed, failed } from "./lib/harness.mjs";

const mod = await import(pathToFileURL(path.join(HOST, "History.sys.mjs")).href);
const { History, __setHistoryEventSink, __setHistoryBackend, __resetHistoryForTests } = mod;
const { HistoryCall, __setHistoryCallBackend } = await import(
  pathToFileURL(path.join(HOST, "HistoryCall.sys.mjs")).href
);

__resetHistoryForTests();
const events = [];
__setHistoryEventSink((type, data) => events.push({ type, data }));

const VISITED_URL = "http://127.0.0.1:9/fixture/visited.html";
const CONTROL_URL = "http://127.0.0.1:9/fixture/control.html";

// --- visit: echo + envelope ---
{
  const res = await History.visit({
    request_id: "h-1",
    url: VISITED_URL,
    title: "Visited Fixture",
    visit_time: 1762060000000,
  });
  check("visit echoes request_id", res.request_id === "h-1");
  check("visit carries host_api_version", res.host_api_version === 1);
  check("visit reports mirrored:true", res.mirrored === true);
  check("visit normalizes url", res.url === new URL(VISITED_URL).href);
  check("visit echoes visit_time ms", res.visit_time === 1762060000000);
  check("visit emits history.visited", events.some(
    (e) => e.type === "history.visited" && e.data.url === new URL(VISITED_URL).href,
  ));
}

// --- isVisited reflects the mirror ---
{
  const v = await History.isVisited({ request_id: "h-2", url: VISITED_URL });
  check("isVisited echoes request_id", v.request_id === "h-2");
  check("visited URL reads visited", v.visited === true);
  const c = await History.isVisited({ request_id: "h-3", url: CONTROL_URL });
  check("unvisited URL reads unvisited", c.visited === false);
}

// --- default visit_time means now ---
{
  const before = Date.now();
  const res = await History.visit({ request_id: "h-4", url: "http://127.0.0.1:9/now.html" });
  check("omitted visit_time defaults to now",
    res.mirrored === true && res.visit_time >= before && res.visit_time <= Date.now());
}

// --- errors + mirror policy M-1 ---
{
  const e1 = await History.visit({ request_id: "h-5", url: "" });
  check("empty url is invalid_url", !!e1.error && e1.error.code === "invalid_url");
  const e2 = await History.visit({ request_id: "h-6", url: "about:blank" });
  check("about:blank skipped not failed",
    e2.mirrored === false && !e2.error && typeof e2.reason === "string");
  const e3 = await History.isVisited({ request_id: "h-7", url: "about:blank" });
  check("about:blank reads unvisited", e3.visited === false && !e3.error);
  const v = await History.isVisited({ request_id: "h-8", url: "" });
  check("empty url isVisited is invalid_url", !!v.error && v.error.code === "invalid_url");
}

// --- title update on revisit ---
{
  await History.visit({ request_id: "h-9", url: VISITED_URL, title: "New Title" });
  check("revisit keeps visited state",
    (await History.isVisited({ url: VISITED_URL })).visited === true);
}

// --- fixture page: :visited styling behavior at stub level ---
// The engine UA sheet renders :link blue and :visited purple; the ONLY
// input to that selector is mirror state. This resolver models it.
const UA_LINK = "rgb(0, 0, 238)";
const UA_VISITED = "rgb(128, 0, 128)";
async function linkColor(url) {
  const r = await History.isVisited({ url });
  return r.visited ? UA_VISITED : UA_LINK;
}
{
  const visitedColor = await linkColor(VISITED_URL);
  const controlColor = await linkColor(CONTROL_URL);
  check("visited link gets :visited color", visitedColor === UA_VISITED);
  check("unvisited link keeps :link color", controlColor === UA_LINK);
}

// --- clear mirrors a core wipe ---
{
  const res = await History.clear({ request_id: "h-10" });
  check("clear echoes request_id", res.request_id === "h-10");
  check("clear reports cleared:true", res.cleared === true);
  check("clear emits history.cleared", events.some((e) => e.type === "history.cleared"));
  const v = await History.isVisited({ request_id: "h-11", url: VISITED_URL });
  check("visited URL reads unvisited after clear", v.visited === false);
  check("visited link loses :visited color after clear",
    (await linkColor(VISITED_URL)) === UA_LINK);
}

// --- parity: the mirror and the paged Places read see one visit store -------
// D-63 commit 1 keeps the mirror as the writer and proves the read path
// against it. Both modules are pointed at one store that models Places:
// pages with titled visits and a container (`userContextId`) per visit.
function makeSharedPlaces() {
  const pages = new Map(); // url -> { url, title, visits: [{ id, date, container }] }
  let nextId = 1;
  function insert({ url, title, visits }) {
    let page = pages.get(url);
    if (!page) {
      page = { url, title: "", visits: [] };
      pages.set(url, page);
    }
    if (typeof title === "string" && title !== "") page.title = title;
    for (const visit of visits) {
      page.visits.push({
        id: nextId++,
        date: visit.date instanceof Date ? visit.date.getTime() : Number(visit.date),
        container: Number.isSafeInteger(visit.userContextId) ? visit.userContextId : 0,
      });
    }
    return { url, title: page.title, visits: page.visits.map((v) => ({ date: v.date })) };
  }
  return {
    pages,
    insert,
    addVisit({ url, title = "", date, container = 0 }) {
      return insert({ url, title, visits: [{ date, userContextId: container }] });
    },
    async fetch(url) {
      const page = pages.get(url);
      return page
        ? { url, title: page.title, visits: page.visits.map((v) => ({ date: v.date })) }
        : null;
    },
    async clear() {
      pages.clear();
    },
    async list({ beginTime, before, limit, search, container }) {
      const rows = [];
      for (const page of pages.values()) {
        for (const visit of page.visits) {
          if (visit.date < beginTime) continue;
          if (container !== null && container !== undefined && visit.container !== container) continue;
          if (before && visit.id >= before) continue;
          if (search) {
            const needle = search.toLowerCase();
            if (!page.url.toLowerCase().includes(needle) && !page.title.toLowerCase().includes(needle)) continue;
          }
          rows.push({
            id: String(visit.id),
            url: page.url,
            title: page.title,
            visited_at: Math.floor(visit.date / 1000),
          });
        }
      }
      rows.sort((a, b) => Number(b.id) - Number(a.id));
      return rows.slice(0, limit);
    },
  };
}

{
  const store = makeSharedPlaces();
  const resetMirror = __setHistoryBackend(store);
  const resetRead = __setHistoryCallBackend(store);
  const T1 = 1762060000000;
  const T2 = T1 + 1000;
  const page = (overrides = {}) => ({
    kind: "page",
    query: "",
    range: "everything",
    before: null,
    limit: 100,
    ...overrides,
  });

  await History.visit({ request_id: "p-1", url: VISITED_URL, title: "Visited Fixture", visit_time: T1 });
  await History.visit({ request_id: "p-2", url: VISITED_URL, title: "New Title", visit_time: T2 });
  await History.visit({ request_id: "p-3", url: CONTROL_URL, title: "Control", visit_time: T2 + 1000 });

  const read = await HistoryCall.call({ profile: "default", container: 0, call: page() });
  check("the read path returns the mirror's rows",
    read.visits.length === 3 &&
    read.visits.filter((visit) => visit.url === new URL(VISITED_URL).href).length === 2 &&
    read.visits.some((visit) => visit.url === new URL(CONTROL_URL).href));
  check("the read path keeps newest-first order",
    read.visits.map((visit) => Number(visit.id)).join(",") === "3,2,1");
  check("the read path carries the page title",
    read.visits.every((visit) => visit.title === (visit.url === new URL(CONTROL_URL).href ? "Control" : "New Title")));
  check("the read path carries unix seconds",
    read.visits.find((visit) => visit.id === "1")?.visited_at === String(Math.floor(T1 / 1000)));
  check("every read row is the wire shape",
    read.visits.every((visit) =>
      typeof visit.id === "string" &&
      typeof visit.url === "string" &&
      typeof visit.title === "string" &&
      typeof visit.visited_at === "string" &&
      visit.icon === null));

  const fetched = await History.isVisited({ request_id: "p-4", url: VISITED_URL });
  check("the mirror still reports the visited URL", fetched.visited === true);
  check("visited styling follows the same store", (await linkColor(VISITED_URL)) === UA_VISITED);
  check("the read path lists every URL the styling calls visited",
    (await History.isVisited({ url: CONTROL_URL })).visited === true &&
    read.visits.some((visit) => visit.url === new URL(CONTROL_URL).href));

  // Same-second visits: the visit-id cursor, not the timestamp, makes the walk
  // exact.
  const SAME = T2 + 60_000;
  await History.visit({ request_id: "p-5", url: "https://127.0.0.1:9/same.html", title: "Same", visit_time: SAME });
  await History.visit({ request_id: "p-6", url: "https://127.0.0.1:9/same2.html", title: "Same 2", visit_time: SAME });
  const walked = [];
  let cursor = null;
  for (let i = 0; i < 10; i += 1) {
    const step = await HistoryCall.call({ profile: "default", container: 0, call: page({ limit: 2, before: cursor }) });
    walked.push(...step.visits.map((visit) => visit.id));
    if (step.next === null) break;
    cursor = step.next;
  }
  check("same-second visits are each reached once", new Set(walked).size === 5 && walked.length === 5);
  check("same-second visits never repeat", walked.join(",") === "5,4,3,2,1");

  // A sibling space's visit is a different container: it is not in this
  // space's rows, while :visited styling (which is Places-wide) still holds.
  store.addVisit({ url: "https://two.example/help", title: "Help", date: T2 + 120_000, container: 2 });
  const spaceRead = await HistoryCall.call({ profile: "default", container: 0, call: page() });
  check("another container's visit is not in this space",
    !spaceRead.visits.some((visit) => visit.url === "https://two.example/help"));
  const other = await HistoryCall.call({ profile: "default", container: 2, call: page() });
  check("that visit belongs to its own container",
    other.visits.length === 1 && other.visits[0].url === "https://two.example/help");
  check("styling stays Places-wide, not container-scoped",
    (await History.isVisited({ url: "https://two.example/help" })).visited === true);

  await History.clear({ request_id: "p-7" });
  const cleared = await HistoryCall.call({ profile: "default", container: 0, call: page() });
  check("a mirrored clear empties the read path", cleared.visits.length === 0 && cleared.next === null);
  check("a mirrored clear also drops the visited styling",
    (await linkColor(VISITED_URL)) === UA_LINK);

  resetRead();
  resetMirror();
}

// --- schema validates ---
{
  const schema = JSON.parse(
    (await import("node:fs")).readFileSync(
      path.join(HOST, "schemas", "history.json"), "utf8",
    ),
  );
  check("schema defines visit", !!schema.properties.visit);
  check("schema defines clear", !!schema.properties.clear);
  check("schema defines isVisited", !!schema.properties.isVisited);
  check("visit requires url", schema.properties.visit.required.includes("url"));
  check(
    "schema $id is the resource URL",
    schema.$id === "resource://astra/host/schemas/history.json",
  );
}

console.log(`\nhistory_mirror: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
