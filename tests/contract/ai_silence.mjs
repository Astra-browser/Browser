#!/usr/bin/env node
// AI-silence contract (D-65, #28, #31). The engine AI entry points are
// suppressed by ASTRA-0022, and the live proof is the native-surfaces probe.
// This suite keeps both halves from shrinking: every guarded entry point keeps
// its guard as the first statement, and every gap-closing probe row stays
// registered. It runs without a browser, so it is part of the contract gate.
//
// Usage: node tests/contract/ai_silence.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import fs from "node:fs";
import path from "node:path";
import { ROOT, check, finish } from "./lib/harness.mjs";

const PATCH_PATH = path.join(
  ROOT,
  "patches",
  "ASTRA-0022-astra-inert-native-surfaces.patch",
);
const PROBE_PATH = path.join(
  ROOT,
  "tools",
  "marionette-probe",
  "native-surfaces-probe.py",
);

const patch = fs.readFileSync(PATCH_PATH, "utf8").replace(/\r\n/g, "\n");
const probe = fs.readFileSync(PROBE_PATH, "utf8").replace(/\r\n/g, "\n");

const added = patch
  .split("\n")
  .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
const removed = patch
  .split("\n")
  .filter((line) => line.startsWith("-") && !line.startsWith("---"));

function section(file) {
  const marker = `diff --git a/${file} b/${file}`;
  const start = patch.indexOf(marker);
  if (start < 0) {
    return "";
  }
  const next = patch.indexOf("\ndiff --git ", start + marker.length);
  return patch.slice(start, next < 0 ? undefined : next);
}

// The guard must be the first thing the function does. Lines between the
// signature and the guard may only be comments, braces, guard keywords or a
// continued parameter list. Context lines count as executable too: if an
// unchanged statement sits before the guard, the guard is not first. The
// side-effect search starts at the function, not at the guard, so a statement
// that stayed in context cannot hide in front of it.
function guardBefore(file, signature, guard, sideEffect = "") {
  const body = section(file);
  if (!body) {
    return false;
  }
  const sig = body.indexOf(signature);
  if (sig < 0) {
    return false;
  }
  let sigEnd = sig + signature.length;
  if (!signature.trimEnd().endsWith("{")) {
    const close = body.indexOf(") {", sig);
    if (close < 0) {
      return false;
    }
    sigEnd = close + 3;
  }
  const guardAt = body.indexOf(guard, sigEnd);
  if (guardAt < 0) {
    return false;
  }
  const between = body.slice(sigEnd, guardAt);
  const workBeforeGuard = between.split("\n").some((line) => {
    if (line[0] !== " " && line[0] !== "+") {
      return false;
    }
    const code = line.slice(1).trim();
    if (code === "") {
      return false;
    }
    if (/^(\/\/|\/\*|\*|\*\/)/.test(code)) {
      return false;
    }
    if (/^(if|else|\})/.test(code)) {
      return false;
    }
    return !code.endsWith(",");
  });
  if (workBeforeGuard) {
    return false;
  }
  if (!sideEffect) {
    return true;
  }
  const effectAt = body.indexOf(sideEffect, sigEnd);
  return effectAt < 0 || effectAt > guardAt;
}

check("the patch exists and carries ASTRA-0022", patch.includes("Patch-Id: ASTRA-0022"));
check(
  "the patch names AIWindow as an upstream file",
  patch.includes("browser/components/aiwindow/ui/modules/AIWindow.sys.mjs"),
);

const guards = [
  "GENAI_SUPPRESSED",
  "LINK_PREVIEW_SUPPRESSED",
  "AUTO_TAB_GROUPING_PRELOAD_SUPPRESSED",
  "NATIVE_SIDEBAR_SUPPRESSED",
  "ML_ENGINE_SUPPRESSED",
  "TRANSLATIONS_SUPPRESSED",
  "AIWINDOW_SUPPRESSED",
];
for (const name of guards) {
  check(
    `${name} is declared`,
    added.some((line) => new RegExp(`const ${name} = true;`).test(line)),
  );
}

const entryPoints = [
  [
    "browser/components/genai/GenAI.sys.mjs",
    "  init() {",
    "if (GENAI_SUPPRESSED)",
    "this._initialized = true;",
  ],
  [
    "browser/components/genai/LinkPreview.sys.mjs",
    "  init(win) {",
    "if (LINK_PREVIEW_SUPPRESSED)",
    "lazy.collapsed;",
  ],
  [
    "browser/components/aiwindow/ui/modules/AutoTabGroupingSuggestions.sys.mjs",
    "  preloadModels() {",
    "AUTO_TAB_GROUPING_PRELOAD_SUPPRESSED ||",
    "this._preloadPromise = this._preloadModels();",
  ],
  [
    "toolkit/components/ml/actors/MLEngineParent.sys.mjs",
    "async getEngine({ pipelineOptions, notificationsCallback, abortSignal }) {",
    "if (ML_ENGINE_SUPPRESSED)",
    "this.notificationsCallback = notificationsCallback;",
  ],
  [
    "toolkit/components/ml/content/EngineProcess.sys.mjs",
    "export async function createEngine(",
    "if (ML_ENGINE_SUPPRESSED)",
    "const pipelineOptions = new PipelineOptions(options);",
  ],
  [
    "toolkit/components/translations/actors/TranslationsParent.sys.mjs",
    "  actorCreated() {",
    "if (TRANSLATIONS_SUPPRESSED)",
    "const browser = this.browsingContext?.top?.embedderElement;",
  ],
  [
    "toolkit/components/translations/actors/TranslationsParent.sys.mjs",
    "  static ensurePrefObservers() {",
    "if (TRANSLATIONS_SUPPRESSED)",
    "if (TranslationsParent.#observingPrefs) {",
  ],
  [
    "toolkit/components/translations/actors/TranslationsParent.sys.mjs",
    "  static onLocationChange(_window, _locationURI, webProgress, _flags) {",
    "if (TRANSLATIONS_SUPPRESSED)",
    "if (!TranslationsParent.AIFeature.isEnabled) {",
  ],
];
for (const [file, signature, guard, effect] of entryPoints) {
  check(
    `${path.basename(file)}: ${signature.trim()} refuses before its first side effect`,
    guardBefore(file, signature, guard, effect),
  );
}

check(
  "AIWindow.isAvailable is structurally false",
  added.some(
    (line) =>
      line.slice(1).trim() ===
      "return !AIWINDOW_SUPPRESSED && this.isAllowed && !this.isBlocked;",
  ),
);
check(
  "AIWindow.init refuses before creating window state",
  guardBefore(
    "browser/components/aiwindow/ui/modules/AIWindow.sys.mjs",
    "  init(win) {",
    "if (!this.isAvailable)",
    "this._windowStates.set(win, {});",
  ),
);
check(
  "AIWindow.launchWindow refuses before recording launch telemetry",
  guardBefore(
    "browser/components/aiwindow/ui/modules/AIWindow.sys.mjs",
    "  async launchWindow(browser, openNewWindow = false, trigger = \"other\") {",
    "if (AIWINDOW_SUPPRESSED)",
    "this.recordLaunchCommandTelemetry(trigger, openNewWindow);",
  ),
);
check(
  "AIWindow.toggleAIWindow refuses before touching the root",
  guardBefore(
    "browser/components/aiwindow/ui/modules/AIWindow.sys.mjs",
    "  toggleAIWindow(win, isTogglingToAIWindow, trigger) {",
    "if (AIWINDOW_SUPPRESSED)",
    "let isActive = this.isAIWindowActive(win);",
  ),
);
check(
  "AIWindow.onFirstWindowReady refuses before the startup launch",
  guardBefore(
    "browser/components/aiwindow/ui/modules/AIWindow.sys.mjs",
    "  async onFirstWindowReady(win) {",
    "if (AIWINDOW_SUPPRESSED)",
    "!this.shouldOpenAsSmartWindow() ||",
  ),
);

check(
  "the sidebar startup categories stay removed",
  removed.some((line) => line.includes("SidebarController.init")) &&
    removed.some((line) => line.includes("SidebarController.startDelayedLoad")) &&
    !added.some((line) => line.includes("SidebarController.init")) &&
    !added.some((line) => line.includes("SidebarController.startDelayedLoad")),
);
check(
  "SidebarController resolves promiseInitialized at load",
  added.some((line) => line.includes("SidebarController._initDeferred.resolve();")),
);

const sidebarGuards = [
  "  init() {",
  "  uninit() {",
  "  getUIState() {",
  "  async updateUIState(state = {}) {",
  "  async toggleRevampSidebar(newValue) {",
  "  async startDelayedLoad() {",
  "  toggle(commandID = this.lastOpenedId, triggerNode) {",
  "  async handleToolbarButtonClick() {",
  "  updateToolbarButton(toolbarButton = this.toolbarButton) {",
  "  async show(commandID, triggerNode) {",
  "  async showInitially(commandID) {",
];
for (const signature of sidebarGuards) {
  check(
    `native sidebar ${signature.trim()} refuses first`,
    guardBefore(
      "browser/components/sidebar/browser-sidebar.js",
      signature,
      "NATIVE_SIDEBAR_SUPPRESSED",
    ),
  );
}

const probeRows = [
  "ai.autoTabGroupingPreload",
  "ai.engineProcessCreateEngine",
  "ai.mlEngineParentGetEngine",
  "ai.translationsEnsurePrefObservers",
  "ai.translationsOnLocationChange",
  "ai.translationsActorCreated",
  "ai.aiWindowInit",
  "ai.sideEffects",
  "ai.inventory",
];
for (const row of probeRows) {
  check(`the probe still carries the ${row} row`, probe.includes(`"${row}"`));
}

const probeEvidence = [
  ["it forces availability before judging the preload row", "preloadAvailable = AutoTabGroupingSuggestions.isAvailable === true"],
  ["it counts inference processes", "ChromeUtils.getAllDOMProcesses()"],
  ["it observes model-hub requests", '"http-on-modify-request"'],
  ["it reads Glean values instead of inferring them", "metric.testGetValue()"],
  ["it snapshots AI store files", "const aiStoreFiles = async"],
  ["it restores every forced pref", "Services.prefs.clearUserPref(name)"],
  ["it checks translations observer identity", "wrapped === target"],
  ["it calls a real engine id so the old path would fetch", '"smart-tab-topic-engine"'],
  ["it forces the AIWindow prefs on to prove the guard", '["browser.smartwindow.isDefaultWindow", true]'],
];
for (const [why, token] of probeEvidence) {
  check(`the probe proves silence because ${why}`, probe.includes(token));
}

const probeAssertions = [
  "auto-tab-grouping preload never reaches the model hub with availability on",
  "translations onLocationChange returns before the browser lookup",
  "AIWindow stays structurally silent with its prefs on",
  "no AI path starts an inference process or fetches a model",
  "no AI path records Glean telemetry",
  "no AI path opens a store file",
  "every AI module is accounted for exactly once and none is reachable",
];
for (const label of probeAssertions) {
  check(`the probe asserts: ${label}`, probe.includes(label));
}

check(
  "the probe publishes build evidence with the run",
  probe.includes("native-surfaces.json"),
);

finish("ai_silence");
