#!/usr/bin/env node
// Regression for D-63 commit 2 (#20): history has one write path and one read
// path, and the retired write-through mirror stays gone.
//
// The duplicate `History.sys.mjs` mirrored visits into Places beside the paged
// `HistoryCall` read. It is deleted; a visit is written only through
// `SpaceHistory.noteTabVisit`, which delegates to `HistoryCall`, and the
// History surface reads `history_call -> SpaceHistory -> HistoryCall`.
//
// Usage: node tests/contract/history_single_path.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { readFile, readdir, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { ROOT, HOST, check, passed, failed } from "./lib/harness.mjs";

const text = (rel) => readFile(path.join(ROOT, rel), "utf8");
const exists = async (rel) => {
  try {
    await stat(path.join(ROOT, rel));
    return true;
  } catch {
    return false;
  }
};

// === The duplicate module and its protocol are gone ========================
check("History.sys.mjs is deleted", !(await exists("overlay/astra/host/History.sys.mjs")));
check(
  "the mirror schema is deleted",
  !(await exists("overlay/astra/host/schemas/history.json")),
);
check(
  "the mirror's stub contract is deleted",
  !(await exists("tests/contract/history_mirror.mjs")),
);
check(
  "the mirror's live contract is deleted",
  !(await exists("tests/contract/history_mirror.py")),
);

// === It is not packaged or exported ========================================
const jar = await text("overlay/astra/jar.mn");
check("jar.mn does not package host/History.sys.mjs", !jar.includes("host/History.sys.mjs"));
check("jar.mn does not package schemas/history.json", !jar.includes("schemas/history.json"));

const hostapi = await text("overlay/astra/host/HostAPI.sys.mjs");
check("HostAPI does not import History.sys.mjs", !hostapi.includes('"./History.sys.mjs"'));
check("HostAPI exports no History module", !/^\s*History,\s*$/mu.test(hostapi));
check("HostAPI still exports HistoryCall", /^\s*HistoryCall,\s*$/mu.test(hostapi));
check("HostAPI still exports SpaceHistory", /^\s*SpaceHistory,\s*$/mu.test(hostapi));

// === No host module still points at the deleted file ======================
const modules = (await readdir(HOST, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith(".sys.mjs"))
  .map((entry) => entry.name);
const stale = [];
for (const name of modules) {
  const source = await readFile(path.join(HOST, name), "utf8");
  if (/(?<![A-Za-z])History\.sys\.mjs/u.test(source)) stale.push(name);
}
check("no host module names the deleted mirror", stale.length === 0, stale.join(" "));

// === The shell no longer guards a mirror call ==============================
const shell = await text("ui/shell/src/Shell.svelte");
check('the shell has no moduleName === "History" guard', !shell.includes('moduleName === "History"'));

// === One write path: Content -> SpaceHistory.noteTabVisit -> HistoryCall ===
const content = await text("overlay/astra/host/Content.sys.mjs");
check(
  "Content imports noteTabVisit from SpaceHistory",
  content.includes('from "./SpaceHistory.sys.mjs"') && content.includes("noteTabVisit"),
);
check("Content records commits through noteTabVisit", content.includes("noteTabVisit("));
check("Content never calls History.visit", !/\bHistory\.visit\s*\(/u.test(content));

const space = await text("overlay/astra/host/SpaceHistory.sys.mjs");
check("SpaceHistory imports HistoryCall", space.includes('from "./HistoryCall.sys.mjs"'));
check("SpaceHistory.call delegates non-space kinds to HistoryCall", /HistoryCall\.call\(\{/u.test(space));

// === One read route: history_call -> SpaceHistory ==========================
const manifest = await text("ui/packages/bridge/src/manifest.ts");
check(
  "history_call routes to SpaceHistory",
  /name: "history_call", module: "SpaceHistory"/u.test(manifest),
);
check("no history_visit route remains", !manifest.includes('"history_visit"'));
check("no history_clear route remains", !manifest.includes('"history_clear"'));
check("no history_is_visited route remains", !manifest.includes('"history_is_visited"'));

// === The one path answers a page and a deletion ============================
const { SpaceHistory, __resetSpaceHistoryForTests } = await import(
  pathToFileURL(path.join(HOST, "SpaceHistory.sys.mjs")).href
);
const { __applySpaces } = await import(pathToFileURL(path.join(HOST, "Tabs.sys.mjs")).href);
const { __setHistoryCallBackend } = await import(
  pathToFileURL(path.join(HOST, "HistoryCall.sys.mjs")).href
);

__resetSpaceHistoryForTests();
__applySpaces(
  [
    { id: "space-1", name: "One", profile_id: "default" },
    { id: "space-2", name: "Two", profile_id: "default" },
  ],
  "space-1",
);

const rows = [
  {
    id: "7",
    url: "https://one.example/",
    title: "One",
    visited_at: Math.floor(Date.now() / 1000),
  },
];
const store = {
  async list() {
    return [...rows];
  },
  async forget(urls) {
    return urls.length;
  },
  async clear() {
    return rows.length;
  },
};
const resetBackend = __setHistoryCallBackend(store);
const page = await SpaceHistory.call({
  request_id: "single-1",
  profile: "default",
  call: { kind: "page", query: "", range: "everything", before: null, limit: 50 },
});
check(
  "history_call reads the single space index",
  page.kind === "page" &&
    page.scope === "space" &&
    page.visits.length === 1 &&
    page.visits[0].url === "https://one.example/",
);
const removed = await SpaceHistory.call({
  request_id: "single-2",
  profile: "default",
  call: { kind: "forget", urls: ["https://one.example/"] },
});
check("history_call deletes through the same module", removed.kind === "removed" && removed.count === 1);
resetBackend();
__resetSpaceHistoryForTests();

console.log(`\nhistory_single_path: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
