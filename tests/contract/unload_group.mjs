#!/usr/bin/env node
// Group unload contract: one pure decision over a Space or folder, applied by
// the host through the same per-tab discard path. Ineligible tabs are left
// untouched and named in the result.
//
// Usage: node tests/contract/unload_group.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { ROOT, HOST, check, finish } from "./lib/harness.mjs";
import { loadManifest } from "./lib/manifest.mjs";

const hostModule = (name) => import(pathToFileURL(path.join(HOST, name)).href);
const Policy = await hostModule("TabPolicy.sys.mjs");
const Events = await hostModule("Events.sys.mjs");
const TabsMod = await hostModule("Tabs.sys.mjs");
const PerfMod = await hostModule("Performance.sys.mjs");
const { selectForUnload, exclusionReason } = Policy;
const { Tabs } = TabsMod;
const { Performance, __setBrowserForTests, __resetPerformanceForTests } = PerfMod;

// --- pure decision ---------------------------------------------------------
{
  const tabs = [
    { id: "a", space_id: "s1", folder_id: "f1", active: false },
    { id: "b", space_id: "s1", folder_id: "f1", active: true },
    { id: "c", space_id: "s1", folder_id: "f1", audible: true },
    { id: "d", space_id: "s1", folder_id: "f1", pinned: true },
    { id: "e", space_id: "s1", folder_id: "f1", devtools_open: true },
    { id: "f", space_id: "s1", folder_id: "f1", discarded: true },
    { id: "g", space_id: "s1", folder_id: null, active: false },
    { id: "h", space_id: "s2", folder_id: null, active: false },
  ];
  const space = selectForUnload(tabs, { space_id: "s1" });
  check("a Space decision takes every eligible tab", space.unload.join(",") === "a,g");
  check(
    "a Space decision names each exclusion",
    space.kept.map((entry) => `${entry.id}:${entry.reason}`).join(",") ===
      "b:active,c:audible,d:pinned,e:devtools,f:already-discarded",
  );
  check("tabs outside the Space are not part of the decision", !space.unload.includes("h"));
  const folder = selectForUnload(tabs, { folder_id: "f1" });
  check("a folder decision takes only that folder's eligible tabs", folder.unload.join(",") === "a");
  check("a folder decision leaves a sibling root tab alone", !folder.unload.includes("g"));
  check("an empty scope unloads nothing", selectForUnload(tabs, {}).unload.length === 0);
  check("no scope reports nothing kept", selectForUnload(tabs, {}).kept.length === 0);
  check("the exclusion order is the sleeping policy's", exclusionReason({ active: true, discarded: true }) === "active");
}

// --- manifest + host surface ----------------------------------------------
{
  const { COMMAND_MANIFEST } = await loadManifest();
  const route = COMMAND_MANIFEST.find((entry) => entry.name === "tabs_unload_scope");
  check("tabs_unload_scope is routed", route?.state === "routed");
  check("tabs_unload_scope reaches Performance.unloadGroup", route?.module === "Performance" && route?.method === "unloadGroup");
  check("the host exposes one group action", typeof Performance.unloadGroup === "function");
  const surfaces = fs.readFileSync(
    path.join(ROOT, "ui", "app", "src", "shared", "ipc", "surfaces.ts"),
    "utf8",
  );
  const menu = fs.readFileSync(
    path.join(ROOT, "ui", "app", "src", "app", "browser", "tab-menu.ts"),
    "utf8",
  );
  check("the typed caller names the route", surfaces.includes('"tabs_unload_scope"'));
  check("the tab menu calls the one group action", menu.includes("unloadGroup("));
}

// --- host applies the decision --------------------------------------------
const natives = new Map();
const refused = new Set();
function nativeFor(id) {
  const tab = {
    id,
    discarded: false,
    pinned: false,
    attrs: new Set(),
    getAttribute(name) {
      if (name === "astra-tab-id") return id;
      return tab.attrs.has(name) ? "true" : null;
    },
    hasAttribute(name) {
      if (name === "discarded") return tab.discarded;
      return tab.attrs.has(name);
    },
    linkedBrowser: {},
  };
  natives.set(id, tab);
  return tab;
}
function browser(tabs) {
  return {
    tabs,
    discardBrowser(tab) {
      if (refused.has(tab.id)) return false;
      tab.discarded = true;
      return true;
    },
  };
}
const stopContent = Events.addEventListener((event) => {
  const native = natives.get(event.data?.astra_tab_id);
  if (!native) return;
  if (event.type === "tab.discarded" && !refused.has(native.id)) native.discarded = true;
  if (event.type === "tab.restored") native.discarded = false;
});

async function addTab(url, { selected = false } = {}) {
  const created = await Tabs.create({ url, background: !selected });
  return created.astra_tab_id;
}

{
  TabsMod.__resetTabsForTests();
  __resetPerformanceForTests();
  natives.clear();
  refused.clear();
  const active = await addTab("https://front.example/", { selected: true });
  const one = await addTab("https://one.example/");
  const two = await addTab("https://two.example/");
  const loud = await addTab("https://audio.example/");
  const kept = await addTab("https://kept.example/");
  const other = await addTab("https://other.example/");
  const state = TabsMod.__tabsState().tabs;
  for (const id of [active, one, two, loud, kept]) {
    state.get(id).space_id = "space-a";
    state.get(id).folder_id = id === one || id === two ? "folder-a" : null;
  }
  state.get(other).space_id = "space-b";
  await Tabs.pin({ astra_tab_id: kept });
  const all = [active, one, two, loud, kept, other].map(nativeFor);
  natives.get(loud).attrs.add("soundplaying");
  __setBrowserForTests(() => browser(all));

  const result = await Performance.unloadGroup({ space_id: "space-a" });
  check("the Space action considered every tab in scope", result.considered === 5);
  check("the Space action unloaded both eligible tabs in one pass", result.unloaded.join(",") === `${one},${two}`);
  check(
    "the Space action never touched the active, audible, pinned or other-space tabs",
    [active, loud, kept, other].every((id) => state.get(id).discarded === false),
  );
  check(
    "the Space action names each kept tab",
    result.kept.map((entry) => `${entry.id}:${entry.reason}`).sort().join(",") ===
      [active, kept, loud].map((id) => `${id}:${id === active ? "active" : id === kept ? "pinned" : "audible"}`).sort().join(","),
  );
  check("the result has no unavailable flag", result.unavailable === false);

  const folder = await Performance.unloadGroup({ folder_id: "folder-a" });
  check("the folder action takes only the folder's tabs", folder.unloaded.length === 0);
  check(
    "the folder action names already-discarded tabs",
    folder.kept.some((entry) => entry.id === one && entry.reason === "already-discarded"),
  );
}

{
  TabsMod.__resetTabsForTests();
  __resetPerformanceForTests();
  natives.clear();
  refused.clear();
  const active = await addTab("https://front.example/", { selected: true });
  const stubborn = await addTab("https://stubborn.example/");
  const state = TabsMod.__tabsState().tabs;
  for (const id of [active, stubborn]) state.get(id).space_id = "space-a";
  refused.add(stubborn);
  __setBrowserForTests(() => browser([active, stubborn].map(nativeFor)));
  const result = await Performance.unloadGroup({ space_id: "space-a" });
  check("an engine refusal is not counted as unloaded", result.unloaded.length === 0);
  check(
    "an engine refusal is named and left awake in the model",
    result.kept.some((entry) => entry.id === stubborn && entry.reason === "engine_refused") &&
      state.get(stubborn).discarded === false,
  );
}

{
  TabsMod.__resetTabsForTests();
  __resetPerformanceForTests();
  __setBrowserForTests(() => null);
  const result = await Performance.unloadGroup({ space_id: "space-a" });
  check("a window without a browser reports unavailable", result.unavailable === true && result.unloaded.length === 0);
}

stopContent();
finish("unload_group");
