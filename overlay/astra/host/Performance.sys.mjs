/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Host API Performance module (v1). This is the live driver for the tab
// sleeping settings, not a second copy of them:
//
//   `performance.sleep`     master switch (`browser.tabs.unloadOnLowMemory`)
//   `performance.after`     idle delay (`browser.tabs.min_inactive_duration_before_unload`)
//   `performance.memory`    resource policy: balanced / save-memory / keep-ready
//   `performance.exceptions` sites that must never sleep, one per line
//
// Firefox's own TabUnloader only acts under memory pressure and reads its
// pref at module load, so a Settings change never reached the behaviour. The
// driver below reads the settings on every tick (and runs a tick immediately
// when one changes), so a new delay applies at once.
//
// The pure policy mirrors `crates/astra-core/src/sleeping.rs`
// (`should_sleep`, `effective_timeout_ms`, `select_for_sleep`); the contract
// test walks both implementations' cases. Effects go through the Host API's
// own `Tabs.discard` / `Tabs.wakeup`, which the content binding mirrors onto
// `gBrowser.discardBrowser` / tab restore. A tab the engine refuses to
// discard is put back to awake in the model, so the projection never claims
// a page is sleeping while it still holds its content process.
//
// Privacy: a private window's tabs are never auto-slept (no state is written
// and the rail hides the list). Media and call tabs, pinned/essential tabs,
// DevTools, an extension-marked tab, an open sign-in/failure card and the
// selected tab are excluded; a page-registered beforeunload handler is not
// (D-10).
//
// Teardown: one interval, one event subscription and one `unload` listener,
// all released by `stop()` (and by the test reset). Nothing grows per tick.

import { addEventListener } from "./Events.sys.mjs";
import {
  Tabs,
  UNLOAD_PICTURE_TOKEN,
  __applyExternalUpdate,
  __cancelAutomaticUnloads,
  __sleepState,
  __unloadAttempt,
} from "./Tabs.sys.mjs";
import { Settings } from "./Settings.sys.mjs";
import {
  capturePicture,
  clearPictureCaptureError,
  pictureCaptureError,
  pictureStats,
} from "./TabPictures.sys.mjs";
import { settleState } from "./TabUnload.sys.mjs";
import { __windowIdFor } from "./Windows.sys.mjs";
import {
  exclusionReason,
  selectForUnload,
  tabState,
} from "./TabPolicy.sys.mjs";

export { exclusionReason, selectForUnload, tabState } from "./TabPolicy.sys.mjs";

/** `crates/astra-core/src/sleeping.rs`. */
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/** Most recently active tabs that never sleep (Rust `DEFAULT_KEEP_WARM_COUNT`). */
export const DEFAULT_KEEP_WARM_COUNT = 6;

/** The values `performance.after` stores, in minutes. */
export const AFTER_MINUTES = Object.freeze({ 5: 300000, 15: 900000, 30: 1800000, 60: 3600000 });

/** How often the driver looks at the tabs. */
const TICK_MS = 30_000;

/** A batch cap per tick so one pass does not discard everything. */
const TICK_BATCH = 4;

/** Memory pressure names from the Rust policy. */
export const MEMORY_PRESSURE = Object.freeze({
  balanced: "none",
  "save-memory": "moderate",
  "keep-ready": "keep-ready",
});

/** How often the usage sampler reads the process tree while a surface is open. */
export const SAMPLE_INTERVAL_MS = 2_000;

/** Samples kept in memory; older ones are dropped so the readout stays bounded. */
export const MAX_SAMPLE_HISTORY = 30;

/** A sample older than this stops influencing sleep pressure, so a failed
 *  refresh cannot keep a stale critical reading in force. */
export const SAMPLE_MAX_AGE_MS = 3 * SAMPLE_INTERVAL_MS;

/** A subscription that is not renewed by a read expires, so a surface that
 *  disappears before receiving its handle cannot leave an orphan sampler. */
export const SAMPLE_LEASE_MS = 5 * SAMPLE_INTERVAL_MS;

/** Measured content memory that raises sleep pressure, in bytes. */
export const MODERATE_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
export const CRITICAL_MEMORY_BYTES = 4 * 1024 * 1024 * 1024;

const TOP_LEVEL_FRAME_WEIGHT = 2;
const SUBFRAME_WEIGHT = 1;

/** Process types a tab can own. Extension, GPU, utility and the browser
 *  process are deliberately absent: they are not a tab's content. */
const CONTENT_PROCESS_TYPES = new Set([
  "web",
  "webIsolated",
  "webServiceWorker",
  "file",
  "privilegedabout",
  "privilegedmozilla",
  "withCoopCoep",
]);

let sampleIntervalMs = SAMPLE_INTERVAL_MS;
let procInfoProvider = defaultProcInfo;
let tabsProvider = collectBrowserTabs;
let cpuCountProvider = defaultCpuCount;
const instanceId =
  typeof crypto?.randomUUID === "function"
    ? crypto.randomUUID()
    : `perf-${Math.random().toString(36).slice(2)}`;
const sampler = {
  timer: null,
  subscriptions: new Map(),
  generation: 0,
  lastRequest: 0,
  inFlight: null,
  failure: null,
  latest: null,
  previous: null,
  history: [],
};

function defaultProcInfo() {
  return ChromeUtils.requestProcInfo();
}

function defaultCpuCount() {
  try {
    return Math.max(1, Number(globalThis.window?.navigator?.hardwareConcurrency) || 1);
  } catch {
    return 1;
  }
}

/** Flatten a `ProcInfo` tree into the content processes a tab can own. */
export function contentProcesses(procInfo) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    const type = String(node.type ?? "");
    if (CONTENT_PROCESS_TYPES.has(type)) {
      out.push({
        pid: Number(node.pid),
        type,
        origin: String(node.origin ?? ""),
        memory: Math.max(0, Number(node.memory) || 0),
        cpu_time: Math.max(0, Number(node.cpuTime) || 0),
      });
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(procInfo);
  return out;
}

/** The GPU process, reported beside the per-tab rows rather than attributed. */
export function gpuProcess(procInfo) {
  let found = null;
  const walk = (node) => {
    if (!node) return;
    if (String(node.type ?? "") === "gpu") {
      found = {
        pid: Number(node.pid),
        memory: Math.max(0, Number(node.memory) || 0),
        cpu_time: Math.max(0, Number(node.cpuTime) || 0),
      };
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(procInfo);
  return found;
}

/** Map each tab's browsing-context frames onto the process ids they use. */
export function tabFrames(rootBrowsingContext) {
  const frames = [];
  const walk = (context) => {
    if (!context) return;
    const pid = Number(context.currentWindowGlobal?.osPid);
    if (Number.isFinite(pid) && pid > 0) {
      frames.push({ pid, weight: context === rootBrowsingContext ? TOP_LEVEL_FRAME_WEIGHT : SUBFRAME_WEIGHT });
    }
    for (const child of context.children ?? []) walk(child);
  };
  walk(rootBrowsingContext);
  return frames;
}

function processCpu(process, previous, elapsed, cpuCount) {
  const prev = previous?.byPid?.get(process.pid);
  if (!prev || elapsed <= 0) return 0;
  const deltaNs = Math.max(0, process.cpu_time - prev.cpu_time);
  return deltaNs / 1e6 / (elapsed * cpuCount);
}

/** Attribute each content process's memory and CPU to the tabs sharing it,
 *  weighted by top-level and subframe count. Pure: the test feeds the tree. */
export function attributeProcesses({
  processes = [],
  gpu = null,
  tabs = [],
  previous = null,
  nowMs = 0,
  cpuCount = 1,
} = {}) {
  const cores = Math.max(1, Number(cpuCount) || 1);
  const elapsed = previous ? Math.max(0, nowMs - previous.at) : 0;
  const byPid = new Map();
  for (const process of processes) {
    byPid.set(process.pid, {
      memory: process.memory,
      cpu: processCpu(process, previous, elapsed, cores),
    });
  }

  const weightByPid = new Map();
  for (const tab of tabs) {
    for (const frame of tab.frames ?? []) {
      weightByPid.set(frame.pid, (weightByPid.get(frame.pid) ?? 0) + frame.weight);
    }
  }

  const rows = tabs.map((tab) => {
    let memory = 0;
    let cpu = 0;
    let measured = false;
    for (const frame of tab.frames ?? []) {
      const total = weightByPid.get(frame.pid);
      const process = byPid.get(frame.pid);
      if (!total || !process) continue;
      measured = true;
      const share = frame.weight / total;
      memory += process.memory * share;
      cpu += process.cpu * share;
    }
    const isPrivate = tab.private === true;
    return {
      astra_tab_id: tab.astra_tab_id,
      title: isPrivate ? "" : tab.title,
      url: isPrivate ? "" : tab.url,
      private: isPrivate,
      memory_bytes: Math.round(memory),
      cpu,
      measured,
    };
  });

  let gpuRow = null;
  if (gpu) {
    const prev = previous?.gpu;
    const gpuCpu =
      prev && elapsed > 0
        ? Math.max(0, gpu.cpu_time - prev.cpu_time) / 1e6 / (elapsed * cores)
        : 0;
    gpuRow = { memory_bytes: Math.round(gpu.memory), cpu: gpuCpu };
  }

  return {
    sampled_at: nowMs,
    cpu_count: cores,
    total_content_bytes: processes.reduce((sum, process) => sum + process.memory, 0),
    tabs: rows,
    gpu: gpuRow,
  };
}

export function collectBrowserTabs() {
  const win = globalThis.window;
  const gb = win?.gBrowser ?? win?.top?.gBrowser;
  if (!gb || !gb.tabs) return [];
  let privateUtils = null;
  try {
    privateUtils = ChromeUtils.importESModule(
      "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
    ).PrivateBrowsingUtils;
  } catch {
    privateUtils = null;
  }
  const tabs = [];
  for (const tab of gb.tabs) {
    const browser = tab.linkedBrowser;
    if (!browser) continue;
    // Fail closed: if the build cannot classify the browser, treat it as
    // private so its title and URL never cross the host boundary.
    let isPrivate = true;
    try {
      if (typeof privateUtils?.isBrowserPrivate === "function") {
        isPrivate = privateUtils.isBrowserPrivate(browser) === true;
      }
    } catch {
      isPrivate = true;
    }
    tabs.push({
      astra_tab_id: String(tab.getAttribute("astra-tab-id") ?? ""),
      title: String(tab.label || browser.contentTitle || ""),
      url: String(browser.currentURI?.spec ?? ""),
      private: isPrivate,
      frames: tabFrames(browser.browsingContext),
    });
  }
  return tabs;
}

/** Read one process snapshot and attribute it to the current window's tabs.
 *  A request that completes after the sampler was released or restarted is
 *  computed but never committed, so it cannot repopulate a closed readout or
 *  leak into a newer run. */
export async function sampleOnce(nowMs = clock()) {
  const generation = sampler.generation;
  const request = sampler.lastRequest + 1;
  sampler.lastRequest = request;
  const info = await procInfoProvider();
  const processes = contentProcesses(info);
  const gpu = gpuProcess(info);
  const sample = attributeProcesses({
    processes,
    gpu,
    tabs: tabsProvider(),
    previous: sampler.previous,
    nowMs,
    cpuCount: cpuCountProvider(),
  });
  if (generation !== sampler.generation || request !== sampler.lastRequest) {
    return sample;
  }
  sampler.previous = {
    at: nowMs,
    byPid: new Map(processes.map((process) => [process.pid, { cpu_time: process.cpu_time }])),
    gpu: gpu ? { cpu_time: gpu.cpu_time } : null,
  };
  sampler.failure = null;
  sampler.latest = sample;
  sampler.history.push(sample);
  if (sampler.history.length > MAX_SAMPLE_HISTORY) {
    sampler.history.splice(0, sampler.history.length - MAX_SAMPLE_HISTORY);
  }
  publishPressure(sample);
  return sample;
}

/** The timer path: one process read at a time. A read slower than the cadence
 *  is allowed to finish instead of being superseded by the next tick. */
async function samplingTick() {
  if (sampler.inFlight !== null) return null;
  const token = {};
  sampler.inFlight = token;
  try {
    return await sampleOnce();
  } catch {
    sampler.failure = "process_read_failed";
    return null;
  } finally {
    if (sampler.inFlight === token) sampler.inFlight = null;
  }
}

const PRESSURE_RANK = Object.freeze({ none: 0, moderate: 1, critical: 2 });

function servicesObject() {
  try {
    return globalThis.window?.Services ?? globalThis.Services ?? null;
  } catch {
    return null;
  }
}

function publishPressure(sample) {
  const services = servicesObject();
  if (!services) return;
  try {
    services.astraPerformancePressure = {
      owner: instanceId,
      bytes: sample.total_content_bytes,
      expires_at: sample.sampled_at + SAMPLE_MAX_AGE_MS,
    };
  } catch {
    // A frozen Services object; the local sample still serves this window.
  }
}

function clearSharedPressure() {
  const services = servicesObject();
  if (!services) return;
  try {
    if (services.astraPerformancePressure?.owner === instanceId) {
      delete services.astraPerformancePressure;
    }
  } catch {
    // Already gone.
  }
}

function sharedPressureBytes(nowMs) {
  const services = servicesObject();
  if (!services) return null;
  try {
    const record = services.astraPerformancePressure;
    if (record && Number.isFinite(record.expires_at) && record.expires_at > nowMs) {
      return Math.max(0, Number(record.bytes) || 0);
    }
  } catch {
    return null;
  }
  return null;
}

/** Sleep pressure the latest measured content memory implies. A reading is
 *  valid only while a surface is sampling and the sample is recent. A sampler
 *  in another window publishes its total through `Services`, so the single
 *  process-wide sleep driver reads the same measured input. */
export function measuredPressure(sample = sampler.latest, nowMs = clock()) {
  reclaimExpired();
  let bytes = null;
  if (
    sample &&
    sampler.timer !== null &&
    Number.isFinite(sample.sampled_at) &&
    nowMs - sample.sampled_at <= SAMPLE_MAX_AGE_MS
  ) {
    bytes = sample.total_content_bytes;
  } else {
    bytes = sharedPressureBytes(nowMs);
  }
  if (bytes === null) return "none";
  if (bytes >= CRITICAL_MEMORY_BYTES) return "critical";
  if (bytes >= MODERATE_MEMORY_BYTES) return "moderate";
  return "none";
}

function strongerPressure(a, b) {
  return (PRESSURE_RANK[a] ?? 0) >= (PRESSURE_RANK[b] ?? 0) ? a : b;
}

/** Drop subscriptions whose surface stopped renewing them. */
function reclaimExpired() {
  if (sampler.subscriptions.size === 0) return;
  const now = clock();
  for (const [token, expires] of sampler.subscriptions) {
    if (now >= expires) sampler.subscriptions.delete(token);
  }
  if (sampler.subscriptions.size === 0) releaseSampler();
}

function releaseSampler() {
  if (sampler.timer !== null) {
    clearInterval(sampler.timer);
    sampler.timer = null;
  }
  sampler.generation += 1;
  clearSharedPressure();
  sampler.subscriptions.clear();
  sampler.failure = null;
  sampler.latest = null;
  sampler.previous = null;
  sampler.history = [];
}

function startSampling() {
  reclaimExpired();
  const subscription = crypto.randomUUID();
  sampler.subscriptions.set(subscription, clock() + SAMPLE_LEASE_MS);
  if (sampler.timer === null) {
    sampler.timer = setInterval(() => {
      reclaimExpired();
      if (sampler.timer !== null) void samplingTick();
    }, Math.max(100, sampleIntervalMs));
    void samplingTick();
  }
  return {
    running: true,
    subscribers: sampler.subscriptions.size,
    subscription,
  };
}

function stopSampling({ subscription } = {}) {
  reclaimExpired();
  if (typeof subscription !== "string" || !sampler.subscriptions.delete(subscription)) {
    return { running: sampler.timer !== null, subscribers: sampler.subscriptions.size, released: false };
  }
  if (sampler.subscriptions.size === 0) releaseSampler();
  return { running: sampler.timer !== null, subscribers: sampler.subscriptions.size, released: true };
}

function usageSnapshot({ subscription } = {}) {
  reclaimExpired();
  if (typeof subscription === "string" && sampler.subscriptions.has(subscription)) {
    sampler.subscriptions.set(subscription, clock() + SAMPLE_LEASE_MS);
  }
  const latest = sampler.latest;
  return {
    running: sampler.timer !== null,
    failure: sampler.failure,
    sampled_at: latest?.sampled_at ?? null,
    cpu_count: latest?.cpu_count ?? 1,
    total_content_bytes: latest?.total_content_bytes ?? 0,
    pressure: measuredPressure(latest),
    tabs: latest?.tabs ?? [],
    gpu: latest?.gpu ?? null,
    history_length: sampler.history.length,
  };
}

/** Effective idle timeout under pressure (Rust `effective_timeout_ms`).
 *  A negative delay reads as 0, so the rounded half cannot differ between the
 *  two mirrors (Rust truncates, JS `Math.floor` does not). */
export function effectiveTimeoutMs(idleMs, pressure = "none") {
  const base = Math.max(0, idleMs);
  if (pressure === "moderate") return Math.floor(base / 2) + (base % 2);
  if (pressure === "critical") return 0;
  return base;
}

/** Pure policy: should this tab sleep at `nowMs`? (Rust `should_sleep`). */
export function shouldSleep(tab, nowMs, config, pressure = "none") {
  const reason = exclusionReason(tab);
  if (reason !== null) return { sleep: false, reason };
  const idle = Math.max(0, nowMs - tab.last_active_ms);
  if (idle >= effectiveTimeoutMs(config.idle_timeout_ms, pressure)) {
    return { sleep: true, reason: "idle" };
  }
  return { sleep: false, reason: "recently-active" };
}

/** Oldest-first candidates, capped (Rust `select_for_sleep`).
 *
 * The `keep_warm_count` most recently active non-excluded tabs are dropped
 * after the exclusions and before the idle/pressure test, so they never sleep
 * whatever their idle age. Ranking ties go to the lower id. The window never
 * protects more tabs than exist: a population at or under the window sleeps
 * nothing, so a small set keeps every tab warm. */
export function selectForSleep(tabs, nowMs, config, pressure = "none", maxCount = Number.MAX_SAFE_INTEGER) {
  const eligible = tabs.filter((tab) => exclusionReason(tab) === null);
  const requested = config.keep_warm_count ?? DEFAULT_KEEP_WARM_COUNT;
  const keepWarmCount = Math.min(
    Number.isFinite(requested) ? Math.max(0, requested) : DEFAULT_KEEP_WARM_COUNT,
    Math.max(0, eligible.length),
  );
  const warm = new Set(
    [...eligible]
      .sort((a, b) => b.last_active_ms - a.last_active_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, keepWarmCount)
      .map((tab) => tab.id),
  );
  return eligible
    .filter((tab) => !warm.has(tab.id))
    .filter((tab) => shouldSleep(tab, nowMs, config, pressure).sleep)
    .sort((a, b) => a.last_active_ms - b.last_active_ms)
    .slice(0, Math.max(0, maxCount));
}

/** A site entry the exception list can carry: host, URL or `www.` variant. */
export function exceptionSite(entry) {
  const text = String(entry ?? "").trim().toLowerCase();
  if (text === "") return "";
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    let host = url.hostname.replace(/\.$/u, "");
    if (host.startsWith("www.")) host = host.slice(4);
    return host;
  } catch {
    return "";
  }
}

/** The exception list, normalised and de-duplicated. */
export function parseExceptions(value) {
  const seen = new Set();
  for (const entry of String(value ?? "").split("\n")) {
    const site = exceptionSite(entry);
    if (site !== "") seen.add(site);
  }
  return [...seen];
}

/** True when `url`'s host is the exception or a subdomain of it. */
export function isExcepted(url, exceptions) {
  let host = "";
  try {
    host = new URL(String(url)).hostname.toLowerCase().replace(/\.$/u, "");
  } catch {
    return false;
  }
  if (host === "") return false;
  const site = host.startsWith("www.") ? host.slice(4) : host;
  return exceptions.some((entry) => site === entry || site.endsWith(`.${entry}`));
}

/** The policy the host should apply right now, read from the real settings. */
export function readPolicy(setting = (key, fallback) => Settings.current(key) ?? fallback) {
  const enabled = String(setting("performance.sleep", "true")) !== "false";
  const after = String(setting("performance.after", "5"));
  const memory = String(setting("performance.memory", "balanced"));
  const pressure = MEMORY_PRESSURE[memory] ?? "none";
  const exceptions = parseExceptions(setting("performance.exceptions", ""));
  const configured = pressure === "keep-ready" ? "none" : pressure;
  const measured = measuredPressure();
  return {
    enabled,
    idleMs: AFTER_MINUTES[after] ?? DEFAULT_IDLE_TIMEOUT_MS,
    keep_warm_count: DEFAULT_KEEP_WARM_COUNT,
    // The measured content footprint and the person's resource preference
    // both raise pressure; the stronger one wins.
    pressure: strongerPressure(configured, measured),
    measured_pressure: measured,
    // "keep-ready" means do not unload in the background at all.
    background: pressure !== "keep-ready",
    exceptions,
    batch: TICK_BATCH,
    tickMs: TICK_MS,
  };
}

// === Live binding =========================================================

let timer = null;
let unsubscribe = null;
let unloadBound = false;
let autoRetry = null;
let ticking = false;
let tickToken = 0;
let driverGeneration = 0;
let lastTickAt = 0;
let lastSlept = [];
let captureFailures = 0;
const captureInFlight = new Set();
const CAPTURE_CONCURRENCY = 2;
let started = false;
let clock = () => Date.now();
let resolveBrowserOverride = null;

/** The window's `gBrowser`, or null outside a chrome shell. */
export function nativeBrowser() {
  if (resolveBrowserOverride) return resolveBrowserOverride();
  try {
    const win = globalThis.window;
    if (win?.gBrowser && typeof win.gBrowser.discardBrowser === "function") {
      return win.gBrowser;
    }
    if (win?.top?.gBrowser && typeof win.top.gBrowser.discardBrowser === "function") {
      return win.top.gBrowser;
    }
  } catch {
    // A torn-down window.
  }
  return null;
}

/** The chrome window that owns this Host API instance, or null. */
function nativeWindow() {
  try {
    const win = globalThis.window;
    if (win?.gBrowser) return win;
    if (win?.top?.gBrowser) return win.top;
  } catch {
    // A torn-down window.
  }
  return null;
}

/** Native tab per model id, keyed by the attribute the content binding writes. */
function nativeTabs(gb) {
  const map = new Map();
  try {
    for (const tab of gb.tabs) {
      const id = tab.getAttribute("astra-tab-id");
      if (id) map.set(id, tab);
    }
  } catch {
    // A browser that is shutting down.
  }
  return map;
}

/** Add the native facts the model does not keep (audio, DevTools, unload). */
export function enrich(tab, native) {
  let audible = false;
  let devtools = false;
  let unsaved = false;
  let pinned = tab.pinned === true;
  if (native) {
    try {
      // `audible` is the policy's media exemption (Rust `TabState::audible` is
      // never auto-slept) and covers every way a person may still be consuming
      // the tab: sound, Picture-in-Picture, a media session that is actually
      // playing, and a live WebRTC call.
      const context = native.linkedBrowser?.browsingContext;
      // The same session `Content.sys.mjs:587` reads. A paused or finished
      // session is not activity: nothing is going on, so the tab may sleep
      // (D-12).
      const controller = context?.mediaController;
      const mediaActive = controller?.isActive === true && controller.isPlaying === true;
      // The same signal TabUnloader's `usingWebRTC` reads (`TabUnloader.sys.mjs:87`).
      // It returns false once the call disconnects, so a dead call protects
      // nothing (D-12).
      const inCall = context?.currentWindowGlobal?.hasActivePeerConnections?.() === true;
      // A muted autoplay ad is neither a session nor a call, so it stays
      // discardable (D-7); `audioPlaybackActive` is deliberately not used.
      audible =
        native.hasAttribute("soundplaying") ||
        native.hasAttribute("pictureinpicture") ||
        mediaActive ||
        inCall;
      devtools = native.getAttribute("devtools-opened") === "true";
      // Session state (URL, scroll, form data) is restored from the tab
      // snapshot, so a page-registered beforeunload handler is not a reason to
      // keep a background tab resident (D-10). An extension marking the tab
      // non-discardable (autoDiscardable=false) and the attention flag still
      // are.
      unsaved =
        native.hasAttribute("undiscardable") ||
        native.undiscardable === true ||
        native.hasAttribute("attention");
      pinned = pinned || native.pinned === true;
    } catch {
      // A native tab mid-teardown.
    }
    try {
      // DevTools state lives in gDevTools, not on the tab element.
      const gDevTools = globalThis.window?.gDevTools ?? globalThis.gDevTools;
      if (!devtools && typeof gDevTools?.getToolboxForTab === "function") {
        devtools = !!gDevTools.getToolboxForTab(native);
      }
    } catch {
      // No DevTools integration in this build/window.
    }
  }
  return {
    ...tab,
    audible,
    devtools_open: devtools,
    pinned,
    // An open sign-in card or a failed page is unsaved work from the person's
    // point of view; keep the content process alive.
    unsaved: unsaved || tab.has_page_request === true,
  };
}

/** Turn off the retired engine unloader only when its value is an inherited
 *  default. An upgraded profile's explicit choice stays as a fallback for
 *  windows this process-wide driver does not cover. */
export function retireNativeUnloader(prefs = (globalThis.window?.Services ?? globalThis.Services)?.prefs) {
  try {
    if (!prefs?.getBoolPref) return;
    if (prefs.prefHasUserValue?.("browser.tabs.unloadOnLowMemory") === true) return;
    if (prefs.getBoolPref("browser.tabs.unloadOnLowMemory", false) === true) {
      if (prefs.prefHasUserValue("astra.settings.performance.sleep") !== true) {
        prefs.setStringPref("astra.settings.performance.sleep", "true");
      }
      prefs.setBoolPref("browser.tabs.unloadOnLowMemory", false);
    }
  } catch {
    // A frozen or absent pref store keeps the engine's own default.
  }
}

/** Wait for this attempt's asynchronous prepare step to settle. */
async function settleNativeUnload(native, attempt) {
  if (!native || attempt === undefined) return "settled";
  const end = Date.now() + 1000;
  while (true) {
    let pending = null;
    try {
      pending = native.getAttribute("astra-unload-pending");
    } catch {
      return "settled";
    }
    const state = settleState(pending, attempt, Date.now() >= end);
    if (state !== "wait") return state;
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
}

function scheduled() {
  if (timer !== null) return;
  const policy = readPolicy();
  retireNativeUnloader();
  if (!policy.enabled || !policy.background) return;
  timer = setInterval(() => {
    void Performance.tick();
  }, policy.tickMs);
}

function unscheduled() {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function onHostEvent(event) {
  if (event.type !== "preference_changed") return;
  const key = String(event.data?.key ?? "");
  const value = String(event.data?.value ?? "");
  if (key === "performance.sleep") {
    if (value === "false") {
      __cancelAutomaticUnloads();
      unscheduled();
    } else if (value === "true") {
      scheduled();
      void Performance.tick();
    }
    return;
  }
  // A policy change applies now rather than at the next interval: the driver
  // reads the pref on every tick, and a change wakes one. A resource-policy
  // change can also re-enable background unload after "keep-ready".
  if (key === "performance.memory") {
    if (readPolicy().background) scheduled();
    else unscheduled();
    void Performance.tick();
    return;
  }
  if (key === "performance.after" || key === "performance.exceptions") {
    if (key === "performance.exceptions") __cancelAutomaticUnloads();
    void Performance.tick();
  }
}

/** One sleep pass. Returns `{ considered, slept, unavailable }`. */
async function runTick(nowMs) {
  const policy = readPolicy();
  const generation = driverGeneration;
  retireNativeUnloader();
  if (!policy.enabled || !policy.background) {
    return { considered: 0, slept: [], unavailable: false };
  }
  const gb = nativeBrowser();
  if (!gb) {
    return { considered: 0, slept: [], unavailable: true };
  }
  const natives = nativeTabs(gb);
  const states = __sleepState()
    .filter((tab) => natives.has(tab.id))
    .filter((tab) => !tab.private)
    .filter((tab) => /^https?:/iu.test(tab.url ?? ""))
    .filter((tab) => !isExcepted(tab.url, policy.exceptions))
    .map((tab) => enrich(tab, natives.get(tab.id)))
    .filter((tab) => tab.unsaved !== true)
    .map((tab) => tabState(tab));
  const candidates = selectForSleep(
    states,
    nowMs,
    { idle_timeout_ms: policy.idleMs, keep_warm_count: policy.keep_warm_count },
    policy.pressure,
    policy.batch,
  );
  const slept = [];
  for (const candidate of candidates) {
    const native = natives.get(candidate.id);
    // Capture before the content browser is dropped: after the unload there is
    // no page to draw, and the row and preview have only this picture.
    const chromeWindow = native?.ownerDocument?.defaultView ?? globalThis.window;
    const browser = native
      ? (typeof gb.getBrowserForTab === "function" ? gb.getBrowserForTab(native) : native.linkedBrowser)
      : null;
    const alreadyCapturing = captureInFlight.has(candidate.id);
    const canCapture =
      !alreadyCapturing && captureInFlight.size < CAPTURE_CONCURRENCY;
    if (canCapture) captureInFlight.add(candidate.id);
    const documentId = browser?.browsingContext?.currentWindowGlobal?.innerWindowId ?? 0;
    const picture = canCapture
      ? await capturePicture(chromeWindow, browser, {
          onSettled: () => captureInFlight.delete(candidate.id),
          onTimeout: () => captureInFlight.delete(candidate.id),
        })
      : null;
    if (picture === null) captureFailures += 1;
    if (generation !== driverGeneration) {
      return { considered: states.length, slept, unavailable: true };
    }
    const livePolicy = readPolicy();
    if (!livePolicy.enabled || !livePolicy.background) continue;
    // A thumbnail is not instant. Re-read the tab afterwards: a selection,
    // a navigation or media starting in between must cancel the attempt.
    const current = __sleepState().find((tab) => tab.id === candidate.id);
    const fresh = current ? enrich(current, native) : null;
    if (
      !fresh ||
      fresh.active === true ||
      fresh.discarded === true ||
      fresh.unsaved === true ||
      fresh.last_active_ms !== candidate.last_active_ms ||
      fresh.url !== candidate.url ||
      (browser?.browsingContext?.currentWindowGlobal?.innerWindowId ?? 0) !== documentId ||
      !shouldSleep(
        tabState(fresh),
        nowMs,
        { idle_timeout_ms: livePolicy.idleMs, keep_warm_count: livePolicy.keep_warm_count },
        livePolicy.pressure,
      ).sleep
    ) {
      continue;
    }
    if (isExcepted(fresh.url, livePolicy.exceptions)) continue;
    // Keep-warm membership can change during the capture: recompute the live
    // candidate set and require this tab to still be outside the warm window.
    const liveStates = __sleepState()
      .filter((tab) => natives.has(tab.id))
      .filter((tab) => !tab.private)
      .filter((tab) => /^https?:/iu.test(tab.url ?? ""))
      .filter((tab) => !isExcepted(tab.url, livePolicy.exceptions))
      .map((tab) => enrich(tab, natives.get(tab.id)))
      .filter((tab) => tab.unsaved !== true)
      .map((tab) => tabState(tab));
    const stillCandidate = selectForSleep(
      liveStates,
      nowMs,
      { idle_timeout_ms: livePolicy.idleMs, keep_warm_count: livePolicy.keep_warm_count },
      livePolicy.pressure,
      Number.MAX_SAFE_INTEGER,
    ).some((tab) => tab.id === candidate.id);
    if (!stillCandidate) continue;
    const before = await Tabs.unload({
      astra_tab_id: candidate.id,
      picture,
      token: UNLOAD_PICTURE_TOKEN,
      expected_url: candidate.url,
      automatic: true,
    });
    if (!before || before.accepted !== true) continue;
    const settled = await settleNativeUnload(native, before.attempt);
    if (generation !== driverGeneration) {
      return { considered: states.length, slept, unavailable: true };
    }
    // A wake, navigation or repeat request replaced this attempt; it owns the
    // tab now and must not be reported as slept here.
    if (__unloadAttempt(candidate.id) !== before.attempt) continue;
    if (settled === "pending") {
      // Content still owns the preparation: leave the sleeping state alone and
      // let its terminal update decide.
      continue;
    }
    let applied = true;
    try {
      applied = !native || native.hasAttribute("discarded");
    } catch {
      applied = false;
    }
    if (!applied) {
      // The engine refused the discard (an audio stream, a local tab). The
      // projection must not keep saying "sleeping".
      __applyExternalUpdate(candidate.id, { discarded: false });
      continue;
    }
    slept.push(candidate.id);
  }
  lastTickAt = nowMs;
  lastSlept = slept;
  return { considered: states.length, slept, unavailable: false };
}

/**
 * One Host action: unload every eligible tab in a Space. The pure decision is
 * `selectForUnload`; this method supplies native facts, checks the window that
 * owns the browser, and applies the discard. Ineligible tabs are reported with
 * their reason and are never touched.
 */
async function unloadGroup({ space_id = null, window_id = "" } = {}) {
  window_id = window_id ?? "";
  const gb = nativeBrowser();
  const result = {
    scope: { space_id, window_id: "" },
    considered: 0,
    unloaded: [],
    kept: [],
    unavailable: false,
  };
  if (!gb) {
    result.unavailable = true;
    return result;
  }
  const natives = nativeTabs(gb);
  const model = __sleepState();
  const modelWindows = new Set();
  for (const id of natives.keys()) {
    const tab = model.find((candidate) => candidate.id === id);
    if (tab?.window_id) modelWindows.add(tab.window_id);
  }
  // Ownership is the resolved browser's window, not the caller's claim. Only
  // when the browser's own tabs name one window is that the owner.
  const ambient =
    __windowIdFor(nativeWindow()) || (modelWindows.size === 1 ? [...modelWindows][0] : "");
  result.scope.window_id = ambient;
  if (ambient === "" || (window_id !== "" && window_id !== ambient)) {
    result.unavailable = true;
    return result;
  }
  const owner = ambient;
  const states = model
    .filter((tab) => natives.has(tab.id))
    .filter((tab) => tab.window_id === owner)
    .map((tab) => enrich(tab, natives.get(tab.id)))
    .map((tab) => tabState(tab));
  result.considered = states.filter(
    (tab) => space_id !== null && space_id !== "" && tab.space_id === space_id,
  ).length;
  const decision = selectForUnload(states, { space_id });
  result.kept = decision.kept;
  for (const id of decision.unload) {
    // A discard is awaited, so a later tab can move, close or gain an Astra
    // exclusion before its turn. Re-read the policy for every id instead of
    // treating the batch-start snapshot as permission.
    const current = __sleepState().find((tab) => tab.id === id);
    const native = current ? nativeTabs(gb).get(id) : null;
    if (
      !current ||
      !native ||
      (owner !== "" && current.window_id !== owner) ||
      current.space_id !== space_id
    ) {
      result.kept.push({ id, reason: "moved_out_of_scope" });
      continue;
    }
    const reason = exclusionReason(tabState(enrich(current, native)));
    if (reason !== null) {
      result.kept.push({ id, reason });
      continue;
    }
    const before = await Tabs.discard({ astra_tab_id: id });
    if (!before || before.accepted !== true) {
      result.kept.push({ id, reason: "engine_refused" });
      continue;
    }
    if (before.pending === true) {
      const settled = await settleNativeUnload(native, before.attempt);
      if (settled === "pending") {
        result.kept.push({ id, reason: "pending" });
        continue;
      }
    }
    if (__unloadAttempt(id) !== before.attempt) {
      result.kept.push({ id, reason: "superseded" });
      continue;
    }
    const after = __sleepState().find((tab) => tab.id === id);
    if (!after) {
      result.kept.push({ id, reason: "closed" });
      continue;
    }
    // Content's own listener is the native outcome: it clears the model flag
    // when the engine refuses. The native marker is read from the live element
    // now, not the batch-start one, so a replaced browser is still checked.
    let applied = after.discarded === true;
    if (!applied) {
      const liveNative = nativeTabs(gb).get(id);
      try {
        applied = liveNative?.hasAttribute("discarded") === true;
      } catch {
        applied = false;
      }
    }
    if (!applied) {
      __applyExternalUpdate(id, { discarded: false });
      result.kept.push({ id, reason: "engine_refused" });
      continue;
    }
    result.unloaded.push(id);
  }
  return result;
}

export const Performance = {
  /**
   * Start the background driver. Safe to call twice; the first window wins
   * (the shell publishes one Host API for every chrome document).
   */
  start({ browser = null, now = null, tickMs = null } = {}) {
    if (typeof now === "function") clock = now;
    if (typeof browser === "function") resolveBrowserOverride = browser;
    if (started) {
      if (tickMs !== null) {
        unscheduled();
        const cadence = Math.max(1000, Number(tickMs) || TICK_MS);
        timer = setInterval(() => void Performance.tick(), cadence);
      }
      return true;
    }
    if (!nativeBrowser()) return false;
    // One driver per process: the shell and the app frame share `Services`.
    try {
      const services = globalThis.window?.Services ?? globalThis.Services;
      if (services) {
        if (services.astraPerformanceDriver === true) return false;
        services.astraPerformanceDriver = true;
      }
    } catch {
      // A frozen Services object; the timer guard below still bounds us.
    }
    started = true;
    driverGeneration += 1;
    unsubscribe = addEventListener(onHostEvent);
    if (tickMs !== null) {
      const cadence = Math.max(1000, Number(tickMs) || TICK_MS);
      timer = setInterval(() => void Performance.tick(), cadence);
    } else {
      scheduled();
    }
    try {
      const win = globalThis.window;
      if (win?.addEventListener && !unloadBound) {
        win.addEventListener("unload", () => Performance.stop(), { once: true });
        unloadBound = true;
      }
    } catch {
      // No window (a contract test).
    }
    return true;
  },

  /** One pass at `nowMs`; used by the interval, the setting listener and probes. */
  async tick(nowMs = clock()) {
    if (ticking) return { considered: 0, slept: [], unavailable: false, busy: true };
    ticking = true;
    const token = ++tickToken;
    try {
      return await runTick(nowMs);
    } catch {
      return { considered: 0, slept: [], unavailable: true };
    } finally {
      if (tickToken === token) ticking = false;
    }
  },

  /** Begin sampling for one surface. Safe to call twice; one interval serves
   *  every subscription and stops when the last one releases it. */
  startSampling() {
    return startSampling();
  },

  /** Release the subscription this surface received. An unknown or missing
   *  handle releases nothing, so one surface cannot clear another's readout. */
  stopSampling({ subscription } = {}) {
    return stopSampling({ subscription });
  },

  /** The latest measured per-tab usage. Passing the surface's handle renews
   *  its lease; a surface that stops reading is reclaimed by the sampler. */
  usage({ subscription } = {}) {
    return usageSnapshot({ subscription });
  },

  /** Sampler lifetime and bounded-history size, for the probe and diagnostics. */
  samplingStatus() {
    reclaimExpired();
    return {
      running: sampler.timer !== null,
      failure: sampler.failure,
      subscribers: sampler.subscriptions.size,
      history_length: sampler.history.length,
      sampled_at: sampler.latest?.sampled_at ?? null,
    };
  },

  /** One group-unload action over a Space. */
  async unloadGroup(scope = {}) {
    return unloadGroup(scope);
  },

  /** Release the interval, the listener and the process-wide guard. */
  stop() {
    unscheduled();
    releaseSampler();
    if (autoRetry !== null) {
      clearInterval(autoRetry);
      autoRetry = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    if (started) {
      try {
        const services = globalThis.window?.Services ?? globalThis.Services;
        if (services) delete services.astraPerformanceDriver;
      } catch {
        // Already gone.
      }
    }
    started = false;
    ticking = false;
    driverGeneration += 1;
    tickToken += 1;
    lastTickAt = 0;
    lastSlept = [];
    captureFailures = 0;
    clearPictureCaptureError();
  },

  /** Diagnostics for the live probe: what the driver last did. */
  status() {
    return {
      running: timer !== null,
      started,
      last_tick_at: lastTickAt || null,
      slept: [...lastSlept],
      pictures: { ...pictureStats(), capture_failures: captureFailures },
      picture_error: pictureCaptureError(),
      policy: readPolicy(),
      sampling: this.samplingStatus(),
    };
  },
};

/** True when another chrome document already owns the process driver. */
function driverOwned() {
  try {
    const services = globalThis.window?.Services ?? globalThis.Services;
    return services?.astraPerformanceDriver === true;
  } catch {
    return false;
  }
}

/**
 * The driver starts with the chrome shell. The window's `gBrowser` may not
 * exist yet at import time, so retry briefly; outside a chrome window (Node
 * contract tests, a plain tab) nothing is scheduled.
 */
function autoStart() {
  if (typeof globalThis.window === "undefined") return;
  if (driverOwned()) return;
  if (Performance.start()) return;
  let tries = 0;
  autoRetry = setInterval(() => {
    tries += 1;
    // `gBrowser` can arrive late behind a first-paint gate or a restored
    // window. Keep trying for two minutes instead of twenty seconds; one
    // timer, cleared on the first success.
    if (driverOwned() || Performance.start() || tries >= 120) {
      clearInterval(autoRetry);
      autoRetry = null;
    }
  }, 1000);
}

autoStart();

/** Test seam: stand in for the window's `gBrowser`. */
export function __setBrowserForTests(fn) {
  resolveBrowserOverride = typeof fn === "function" ? fn : null;
}

/** Test seam: the clock the interval reads. */
export function __setClockForTests(fn) {
  clock = typeof fn === "function" ? fn : () => Date.now();
}

/** Test seam: the process tree the sampler reads. */
export function __setProcInfoForTests(fn) {
  procInfoProvider = typeof fn === "function" ? fn : defaultProcInfo;
}

/** Test seam: the window's tabs, already reduced to ids and frame pids. */
export function __setTabsForTests(fn) {
  tabsProvider = typeof fn === "function" ? fn : collectBrowserTabs;
}

/** Test seam: the CPU core count used to normalise the CPU fraction. */
export function __setCpuCountForTests(value) {
  cpuCountProvider = () => Math.max(1, Number(value) || 1);
}

/** Test seam: the sampler cadence. */
export function __setSampleIntervalForTests(ms) {
  sampleIntervalMs = Math.max(100, Number(ms) || SAMPLE_INTERVAL_MS);
}

/** Test-only teardown. */
export function __resetPerformanceForTests() {
  Performance.stop();
  releaseSampler();
  resolveBrowserOverride = null;
  clock = () => Date.now();
  sampleIntervalMs = SAMPLE_INTERVAL_MS;
  procInfoProvider = defaultProcInfo;
  tabsProvider = collectBrowserTabs;
  cpuCountProvider = defaultCpuCount;
}
