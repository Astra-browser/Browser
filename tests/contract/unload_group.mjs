#!/usr/bin/env node
// Group unload contract: one pure decision over a Space, applied by the host
// through the same per-tab discard path. Ineligible tabs are left untouched
// and named in the result.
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
    { id: "a", space_id: "s1", active: false },
    { id: "b", space_id: "s1", active: true },
    { id: "c", space_id: "s1", audible: true },
    { id: "d", space_id: "s1", pinned: true },
    { id: "e", space_id: "s1", devtools_open: true },
    { id: "f", space_id: "s1", discarded: true },
    { id: "g", space_id: "s1", unsaved: true, active: false },
    { id: "h", space_id: "s2", active: false },
  ];
  const space = selectForUnload(tabs, { space_id: "s1" });
  check("a Space decision takes every eligible tab", space.unload.join(",") === "a");
  check(
    "a Space decision names each exclusion",
    space.kept.map((entry) => `${entry.id}:${entry.reason}`).join(",") ===
      "b:active,c:audible,d:pinned,e:devtools,f:already-discarded,g:unsaved",
  );
  check("tabs outside the Space are not part of the decision", !space.unload.includes("h"));
  check("an empty scope unloads nothing", selectForUnload(tabs, {}).unload.length === 0);
  check("no scope reports nothing kept", selectForUnload(tabs, {}).kept.length === 0);
  check("the exclusion order is the sleeping policy's", exclusionReason({ active: true, discarded: true }) === "active");
  check("an unsaved tab is excluded after DevTools", exclusionReason({ devtools_open: true, unsaved: true }) === "devtools");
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
  if (event.type === "tab.discarded") {
    if (refused.has(native.id)) TabsMod.__applyExternalUpdate(native.id, { discarded: false });
    else native.discarded = true;
  }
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
  const pending = await addTab("https://pending.example/");
  const other = await addTab("https://other.example/");
  const state = TabsMod.__tabsState().tabs;
  for (const id of [active, one, two, loud, kept, pending]) {
    state.get(id).space_id = "space-a";
  }
  state.get(other).space_id = "space-b";
  await Tabs.pin({ astra_tab_id: kept });
  const all = [active, one, two, loud, kept, pending, other].map(nativeFor);
  natives.get(loud).attrs.add("soundplaying");
  natives.get(pending).attrs.add("attention");
  __setBrowserForTests(() => browser(all));

  const result = await Performance.unloadGroup({ space_id: "space-a", window_id: "win-1" });
  check("the Space action considered every tab in scope", result.considered === 6);
  check("the Space action unloaded both eligible tabs in one pass", result.unloaded.join(",") === `${one},${two}`);
  check(
    "the Space action never touched the active, audible, pinned, unsaved or other-space tabs",
    [active, loud, kept, pending, other].every((id) => state.get(id).discarded === false),
  );
  check(
    "the Space action names each kept tab",
    result.kept.map((entry) => `${entry.id}:${entry.reason}`).sort().join(",") ===
      [active, kept, loud, pending].map((id) => `${id}:${id === active ? "active" : id === kept ? "pinned" : id === loud ? "audible" : "unsaved"}`).sort().join(","),
  );
  check("the result has no unavailable flag", result.unavailable === false);
  check(
    "the result names the window that owns the action",
    result.scope.window_id === "win-1",
  );

  const foreign = await Performance.unloadGroup({ space_id: "space-a", window_id: "win-2" });
  check("a foreign window id considers no tab", foreign.considered === 0 && foreign.unloaded.length === 0);
  check(
    "a foreign window id leaves every tab as it was",
    [active, loud, kept, pending].every((id) => state.get(id).discarded === false) &&
      state.get(one).discarded === true &&
      state.get(two).discarded === true,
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
  natives.clear();
  refused.clear();
  const active = await addTab("https://front.example/", { selected: true });
  const idle = await addTab("https://idle.example/");
  const other = await addTab("https://other.example/");
  const state = TabsMod.__tabsState().tabs;
  for (const id of [active, idle, other]) state.get(id).space_id = "space-a";
  const win = { gBrowser: browser([active, idle, other].map(nativeFor)) };
  natives.get(other).attrs.add("attention");
  const priorWindow = globalThis.window;
  const priorServices = globalThis.Services;
  globalThis.window = win;
  globalThis.Services = {
    astraWindows: {
      windows: new Map([
        ["win-1", { window_id: "win-1", focused: true, fullscreen: false, private: false, title: "Astra" }],
      ]),
      native: new Map([["win-1", win]]),
      ids: new WeakMap([[win, "win-1"]]),
      next: 2,
      focused: "win-1",
    },
  };
  try {
    const nulled = await Performance.unloadGroup({ space_id: "space-a", window_id: null });
    check(
      "a null window id reads as omitted",
      nulled.unavailable === false && nulled.scope.window_id === "win-1",
    );
    check("a null window id still unloads the eligible tab", nulled.unloaded.includes(idle));
    const foreign = await Performance.unloadGroup({ space_id: "space-a", window_id: "win-2" });
    check(
      "an explicit foreign window id is refused",
      foreign.unavailable === true && foreign.unloaded.length === 0,
    );
    check("the foreign window left its tab awake", state.get(other).discarded === false);
  } finally {
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
    if (priorServices === undefined) delete globalThis.Services;
    else globalThis.Services = priorServices;
  }
}

{
  TabsMod.__resetTabsForTests();
  __resetPerformanceForTests();
  natives.clear();
  refused.clear();
  const first = await addTab("https://first.example/", { selected: true });
  const protectedTab = await addTab("https://protected.example/");
  const lateProtected = await addTab("https://late-protected.example/");
  const moved = await addTab("https://moved.example/");
  const state = TabsMod.__tabsState().tabs;
  for (const id of [first, protectedTab, lateProtected, moved]) state.get(id).space_id = "space-a";
  __setBrowserForTests(() => browser([first, protectedTab, lateProtected, moved].map(nativeFor)));
  const stop = Events.addEventListener((event) => {
    if (event.type !== "tab.discarded" || event.data?.astra_tab_id !== protectedTab) return;
    natives.get(lateProtected).attrs.add("attention");
    state.get(moved).space_id = "space-b";
  });
  const result = await Performance.unloadGroup({ space_id: "space-a", window_id: "win-1" });
  stop();
  check("the batch unloads the tab that was eligible at its turn", result.unloaded.join(",") === protectedTab);
  check(
    "a tab that gained an exclusion during the batch is kept with that reason",
    result.kept.some((entry) => entry.id === lateProtected && entry.reason === "unsaved"),
  );
  check(
    "a tab moved out of the Space during the batch is kept",
    result.kept.some((entry) => entry.id === moved && entry.reason === "moved_out_of_scope"),
  );
  check("both late exclusions are left awake", state.get(lateProtected).discarded === false && state.get(moved).discarded === false);
}

{
  TabsMod.__resetTabsForTests();
  __resetPerformanceForTests();
  natives.clear();
  refused.clear();
  const active = await addTab("https://front.example/", { selected: true });
  const idle = await addTab("https://idle.example/");
  TabsMod.__tabsState().tabs.get(idle).space_id = "space-a";
  const idleElement = nativeFor(idle);
  const tabs = [nativeFor(active), idleElement];
  const gb = browser(tabs);
  __setBrowserForTests(() => gb);
  // Content discards the initial element, then the tab is rebound under the
  // same Astra ID. The batch must report the discard, not compare the old
  // element's marker after the replacement.
  let nativeDiscarded = false;
  const stop = Events.addEventListener((event) => {
    if (event.type !== "tab.discarded" || event.data?.astra_tab_id !== idle) return;
    nativeDiscarded = idleElement.discarded === true;
    const replacement = {
      id: idle,
      discarded: true,
      getAttribute: (name) => (name === "astra-tab-id" ? idle : null),
      hasAttribute: (name) => name === "discarded",
      linkedBrowser: {},
    };
    tabs[tabs.indexOf(idleElement)] = replacement;
  });
  const result = await Performance.unloadGroup({ space_id: "space-a", window_id: "win-1" });
  stop();
  check("the native discard ran before the element was replaced", nativeDiscarded);
  check("a native replacement that Content discarded is not a refusal", result.unloaded.includes(idle));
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
