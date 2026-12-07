#!/usr/bin/env node
// Per-tab CPU and memory attribution contract.
//
//   - content processes map to the tabs that own their frames, weighted by
//     top-level and subframe count
//   - extension processes are excluded and the GPU process is reported apart
//   - a tab that moves keeps its id and follows its new process
//   - the sampler history is bounded and start/stop releases every sample
//   - measured content memory raises the sleeping policy's pressure input
//
// Usage: node tests/contract/performance_attribution.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, passed, failed } from "./lib/harness.mjs";

const hostModule = (name) => import(pathToFileURL(path.join(HOST, name)).href);
const Perf = await hostModule("Performance.sys.mjs");

const {
  Performance,
  contentProcesses,
  gpuProcess,
  attributeProcesses,
  collectBrowserTabs,
  measuredPressure,
  readPolicy,
  MAX_SAMPLE_HISTORY,
  MODERATE_MEMORY_BYTES,
  CRITICAL_MEMORY_BYTES,
  SAMPLE_MAX_AGE_MS,
  SAMPLE_LEASE_MS,
  __setProcInfoForTests,
  __setTabsForTests,
  __setCpuCountForTests,
  __setSampleIntervalForTests,
  __setClockForTests,
  __resetPerformanceForTests,
} = Perf;

const MB = 1024 * 1024;
const GB = 1024 * MB;

function tree({ videoCpu = 0, idleCpu = 0, videoMemory = 300 * MB, idleMemory = 100 * MB } = {}) {
  return {
    pid: 1,
    type: "browser",
    memory: 100 * MB,
    cpuTime: 0,
    children: [
      { pid: 100, type: "web", origin: "https://video.example", memory: videoMemory, cpuTime: videoCpu, children: [] },
      { pid: 101, type: "web", origin: "https://idle.example", memory: idleMemory, cpuTime: idleCpu, children: [] },
      { pid: 102, type: "extension", origin: "moz-extension://abc", memory: 50 * MB, cpuTime: 0, children: [] },
      { pid: 103, type: "gpu", origin: "", memory: 80 * MB, cpuTime: 0, children: [] },
    ],
  };
}

function tabs() {
  return [
    { astra_tab_id: "tab-video", title: "Video", url: "https://video.example/", private: false, frames: [{ pid: 100, weight: 2 }] },
    { astra_tab_id: "tab-idle", title: "Idle", url: "https://idle.example/", private: false, frames: [{ pid: 101, weight: 2 }] },
    { astra_tab_id: "tab-extension", title: "Extension page", url: "moz-extension://abc/page.html", private: false, frames: [{ pid: 102, weight: 2 }] },
  ];
}

__resetPerformanceForTests();
__setCpuCountForTests(4);

// === Process selection ==================================================
{
  const info = tree();
  const processes = contentProcesses(info);
  check("only content processes are kept", processes.map((p) => p.pid).join(",") === "100,101");
  check("the extension process is excluded", processes.some((p) => p.pid === 102) === false);
  check("the GPU process is reported separately", gpuProcess(info)?.pid === 103);

  const sample = attributeProcesses({
    processes,
    gpu: gpuProcess(info),
    tabs: tabs(),
    nowMs: 1000,
    cpuCount: 4,
  });
  const video = sample.tabs.find((tab) => tab.astra_tab_id === "tab-video");
  const idle = sample.tabs.find((tab) => tab.astra_tab_id === "tab-idle");
  const extension = sample.tabs.find((tab) => tab.astra_tab_id === "tab-extension");
  check("the video tab owns its process memory", video?.memory_bytes === 300 * MB && video.measured === true, video);
  check("the idle tab owns its process memory", idle?.memory_bytes === 100 * MB && idle.measured === true, idle);
  check("the extension tab is not attributed", extension?.measured === false && extension.memory_bytes === 0, extension);
  check("the GPU row is not a tab", sample.gpu?.memory_bytes === 80 * MB && sample.gpu.cpu === 0, sample.gpu);
  check(
    "total content memory counts content processes only",
    sample.total_content_bytes === 400 * MB,
    sample.total_content_bytes,
  );
}

// === Private rows carry no title or URL across the wire =================
{
  const sample = attributeProcesses({
    processes: contentProcesses(tree()),
    tabs: [
      {
        astra_tab_id: "tab-private",
        title: "Secret title",
        url: "https://secret.example/private",
        private: true,
        frames: [{ pid: 100, weight: 2 }],
      },
    ],
    nowMs: 1000,
    cpuCount: 4,
  });
  check("a private row redacts its title", sample.tabs[0]?.title === "", sample.tabs[0]);
  check("a private row redacts its URL", sample.tabs[0]?.url === "", sample.tabs[0]);
  check("the private flag remains for the label", sample.tabs[0]?.private === true, sample.tabs[0]);
}

// === Browser resolution and fail-closed privacy classification ==========
{
  const fakeTab = (id) => ({
    getAttribute: () => id,
    label: "Tab",
    linkedBrowser: {
      contentTitle: "Tab",
      currentURI: { spec: "https://tab.example/" },
      browsingContext: { currentWindowGlobal: { osPid: 100 }, children: [] },
    },
  });
  const originalWindow = globalThis.window;
  const originalChromeUtils = globalThis.ChromeUtils;
  try {
    globalThis.ChromeUtils = {
      importESModule() {
        throw new Error("privacy utils unavailable");
      },
    };
    globalThis.window = { gBrowser: { tabs: [fakeTab("tab-a")] } };
    const unclassified = collectBrowserTabs();
    check(
      "a browser it cannot classify is treated as private",
      unclassified[0]?.private === true,
      unclassified[0],
    );

    globalThis.ChromeUtils = {
      importESModule: () => ({
        PrivateBrowsingUtils: { isBrowserPrivate: () => false },
      }),
    };
    const publicTab = collectBrowserTabs();
    check(
      "a classified public tab stays public",
      publicTab[0]?.private === false,
      publicTab[0],
    );

    globalThis.window = {
      gBrowser: null,
      top: { gBrowser: { tabs: [fakeTab("tab-top")] } },
    };
    const topTabs = collectBrowserTabs();
    check(
      "the top window's gBrowser supplies the tab rows",
      topTabs.length === 1 && topTabs[0]?.astra_tab_id === "tab-top",
      topTabs,
    );
  } finally {
    globalThis.window = originalWindow;
    globalThis.ChromeUtils = originalChromeUtils;
  }
}

// === Shared process weighting ===========================================
{
  const info = {
    pid: 1,
    type: "browser",
    children: [
      { pid: 200, type: "web", memory: 400 * MB, cpuTime: 0, children: [] },
      { pid: 201, type: "web", memory: 50 * MB, cpuTime: 0, children: [] },
    ],
  };
  const sample = attributeProcesses({
    processes: contentProcesses(info),
    tabs: [
      { astra_tab_id: "a", title: "A", url: "", private: false, frames: [{ pid: 200, weight: 2 }] },
      {
        astra_tab_id: "b",
        title: "B",
        url: "",
        private: false,
        frames: [{ pid: 200, weight: 1 }, { pid: 201, weight: 2 }],
      },
    ],
    nowMs: 1000,
    cpuCount: 1,
  });
  const a = sample.tabs.find((tab) => tab.astra_tab_id === "a");
  const b = sample.tabs.find((tab) => tab.astra_tab_id === "b");
  const shared = 400 * MB;
  const own = 50 * MB;
  check(
    "a shared process is split by unequal frame weight",
    Math.abs(a.memory_bytes - (shared * 2) / 3) <= 1,
    a,
  );
  check(
    "a tab also counts its own subframe process",
    Math.abs(b.memory_bytes - (shared / 3 + own)) <= 1,
    b,
  );
}

// === CPU follows the process, not the tab label =========================
{
  const first = attributeProcesses({
    processes: contentProcesses(tree({ videoCpu: 0, idleCpu: 0 })),
    tabs: tabs(),
    nowMs: 1000,
    cpuCount: 4,
  });
  const second = attributeProcesses({
    processes: contentProcesses(tree({ videoCpu: 1_000_000_000, idleCpu: 100_000_000 })),
    tabs: tabs(),
    previous: { at: 1000, byPid: new Map([[100, { cpu_time: 0 }], [101, { cpu_time: 0 }]]) },
    nowMs: 2000,
    cpuCount: 4,
  });
  const videoFirst = first.tabs.find((tab) => tab.astra_tab_id === "tab-video");
  const video = second.tabs.find((tab) => tab.astra_tab_id === "tab-video");
  const idle = second.tabs.find((tab) => tab.astra_tab_id === "tab-idle");
  check("the first sample has no CPU slope", videoFirst?.cpu === 0, videoFirst);
  check("the busy tab consumes materially more CPU", video.cpu > idle.cpu * 3, { video: video.cpu, idle: idle.cpu });
  check("CPU is a fraction of total capacity", video.cpu === 0.25 && idle.cpu === 0.025, { video: video.cpu, idle: idle.cpu });
}

// === A tab that moves keeps its id and follows its process ==============
{
  let moved = false;
  __setTabsForTests(() => [
    {
      astra_tab_id: "tab-video",
      title: "Video",
      url: "https://video.example/",
      private: false,
      frames: [{ pid: moved ? 300 : 100, weight: 2 }],
    },
  ]);
  __setProcInfoForTests(() => ({
    pid: 1,
    type: "browser",
    children: [
      { pid: 100, type: "web", memory: 100 * MB, cpuTime: 0, children: [] },
      { pid: 300, type: "web", memory: 500 * MB, cpuTime: 0, children: [] },
    ],
  }));

  const before = await Perf.sampleOnce(1000);
  moved = true;
  const after = await Perf.sampleOnce(2000);
  check("the moved tab keeps its id", after.tabs[0]?.astra_tab_id === "tab-video", after.tabs);
  check(
    "the moved tab is measured against its new process",
    after.tabs[0]?.memory_bytes === 500 * MB && before.tabs[0]?.memory_bytes === 100 * MB,
    { before: before.tabs[0], after: after.tabs[0] },
  );
}

// === Bounded history ====================================================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => []);
  __setProcInfoForTests(() => tree());
  for (let i = 0; i < MAX_SAMPLE_HISTORY + 10; i += 1) {
    await Perf.sampleOnce(1000 + i * 1000);
  }
  check(
    `history stops at ${MAX_SAMPLE_HISTORY} samples`,
    Performance.samplingStatus().history_length === MAX_SAMPLE_HISTORY,
    Performance.samplingStatus(),
  );
}

// === Start/stop releases every sample ===================================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => tabs());
  __setProcInfoForTests(() => tree());
  __setSampleIntervalForTests(100);
  const started = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 20));
  check(
    "start reports the subscription",
    started.running === true && Performance.samplingStatus().subscribers === 1,
    started,
  );
  check("a sample exists while the surface is open", Performance.usage().tabs.length === 3);
  const stopped = Performance.stopSampling({ subscription: started.subscription });
  check(
    "stop clears the sampler",
    stopped.running === false && Performance.samplingStatus().history_length === 0,
    stopped,
  );
  check("stop releases the tab rows", Performance.usage().tabs.length === 0);
  check(
    "an unknown subscription releases nothing",
    Performance.stopSampling({ subscription: "missing-token" }).released === false,
  );
  check(
    "a duplicate stop does not consume another subscription",
    Performance.stopSampling({ subscription: started.subscription }).released === false,
  );
}

// === Orphaned subscriptions expire ======================================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => []);
  __setProcInfoForTests(() => tree());
  __setSampleIntervalForTests(60_000);
  let leaseNow = 1_000_000;
  __setClockForTests(() => leaseNow);
  const session = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 10));

  leaseNow += SAMPLE_LEASE_MS - 100;
  Performance.usage({ subscription: session.subscription });
  leaseNow += SAMPLE_LEASE_MS - 100;
  check(
    "a renewed lease keeps the sampler open",
    Performance.samplingStatus().running === true,
    Performance.samplingStatus(),
  );

  leaseNow += SAMPLE_LEASE_MS + 1;
  check(
    "an orphaned subscription is reclaimed",
    Performance.samplingStatus().running === false &&
      Performance.samplingStatus().subscribers === 0,
    Performance.samplingStatus(),
  );
  check("reclaiming an orphan releases its rows", Performance.usage().tabs.length === 0);
}

// === A superseded request never replaces the newer reading ==============
{
  __resetPerformanceForTests();
  __setTabsForTests(() => tabs());
  let releaseFirst = null;
  const first = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let calls = 0;
  __setProcInfoForTests(() => {
    calls += 1;
    return calls === 1 ? first : Promise.resolve(tree({ videoMemory: 500 * MB }));
  });
  const slow = Perf.sampleOnce(1000);
  const fast = Perf.sampleOnce(2000);
  await fast;
  releaseFirst(tree({ videoMemory: 300 * MB }));
  const superseded = await slow;
  check("the superseded request is still computed", superseded.tabs[0]?.memory_bytes === 300 * MB);
  check(
    "the newer request is the committed reading",
    Performance.usage().tabs[0]?.memory_bytes === 500 * MB,
    Performance.usage().tabs[0],
  );
}

// === A slow read is not overlapped by the timer ==========================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => []);
  __setSampleIntervalForTests(100);
  let calls = 0;
  let release = null;
  __setProcInfoForTests(() => {
    calls += 1;
    return calls === 1
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve(tree());
  });
  const session = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 250));
  check("the timer waits for the pending read", calls === 1, calls);
  release(tree());
  await new Promise((resolve) => setTimeout(resolve, 150));
  check("sampling resumes after the slow read", calls >= 2, calls);
  Performance.stopSampling({ subscription: session.subscription });
}

// === A restart preserves the one-read concurrency limit =================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => []);
  __setSampleIntervalForTests(100);
  let calls = 0;
  let release = null;
  __setProcInfoForTests(() => {
    calls += 1;
    return calls === 1
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve(tree());
  });
  const first = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 20));
  Performance.stopSampling({ subscription: first.subscription });
  const second = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 250));
  check(
    "a restart does not start a second read while the first is pending",
    calls === 1,
    calls,
  );
  release(tree());
  await new Promise((resolve) => setTimeout(resolve, 150));
  check(
    "the restarted sampler resumes after the pending read settles",
    calls >= 2,
    calls,
  );
  Performance.stopSampling({ subscription: second.subscription });
}

// === A failed process read is reported and cleared ======================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => []);
  __setSampleIntervalForTests(100);
  __setProcInfoForTests(() => Promise.reject(new Error("probe failed")));
  const session = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const failed = Performance.usage();
  check("a failed read is reported", failed.failure === "process_read_failed", failed);
  check("the failure stays out of the tab rows", failed.tabs.length === 0, failed);

  __setProcInfoForTests(() => Promise.resolve(tree()));
  await new Promise((resolve) => setTimeout(resolve, 150));
  check("a later successful read clears the failure", Performance.usage().failure === null);
  Performance.stopSampling({ subscription: session.subscription });
}

// === Measured pressure feeds the sleeping policy ========================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => []);
  __setSampleIntervalForTests(60_000);
  let now = 1_000_000;
  __setClockForTests(() => now);
  const read = (_key, fallback) => fallback;

  __setProcInfoForTests(() => tree({ videoMemory: 300 * MB, idleMemory: 100 * MB }));
  const session = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 20));
  check("small content memory keeps pressure at none", readPolicy(read).pressure === "none");
  check("the measured level is reported", readPolicy(read).measured_pressure === "none");

  __setProcInfoForTests(() => tree({ videoMemory: MODERATE_MEMORY_BYTES, idleMemory: 100 * MB }));
  now += 1000;
  await Perf.sampleOnce(now);
  check("measured memory reaches moderate pressure", readPolicy(read).pressure === "moderate");
  check("the measured level names moderate", measuredPressure() === "moderate");

  __setProcInfoForTests(() => tree({ videoMemory: CRITICAL_MEMORY_BYTES, idleMemory: 100 * MB }));
  now += 1000;
  await Perf.sampleOnce(now);
  check("measured memory reaches critical pressure", readPolicy(read).pressure === "critical");
  check("the measured level names critical", measuredPressure() === "critical");

  now += SAMPLE_MAX_AGE_MS + 1;
  check(
    "a stale measured sample stops governing pressure",
    readPolicy(read).pressure === "none",
    readPolicy(read),
  );

  Performance.stopSampling({ subscription: session.subscription });
  check("stopping the sampler drops measured pressure", readPolicy(read).pressure === "none");

  __setProcInfoForTests(() => tree({ videoMemory: CRITICAL_MEMORY_BYTES, idleMemory: 100 * MB }));
  await Perf.sampleOnce(now);
  check(
    "a measured sample without an open sampler does not raise pressure",
    readPolicy(read).pressure === "none",
  );
}

// === A measurement from another window feeds the process driver =========
{
  __resetPerformanceForTests();
  const originalServices = globalThis.Services;
  const now = 2_000_000;
  __setClockForTests(() => now);
  globalThis.Services = {
    astraPerformancePressure: {
      owner: "other-window",
      bytes: MODERATE_MEMORY_BYTES,
      expires_at: now + 1000,
    },
  };
  check(
    "another window's fresh measurement supplies pressure",
    readPolicy((_key, fallback) => fallback).pressure === "moderate",
  );
  check(
    "the shared measurement is reported as measured",
    readPolicy((_key, fallback) => fallback).measured_pressure === "moderate",
  );
  globalThis.Services.astraPerformancePressure.expires_at = now;
  check(
    "an expired shared measurement does not supply pressure",
    readPolicy((_key, fallback) => fallback).pressure === "none",
  );
  globalThis.Services = originalServices;
}

// === A slow read does not reset the shared pressure lifetime ============
{
  __resetPerformanceForTests();
  __setTabsForTests(() => []);
  __setSampleIntervalForTests(60_000);
  const originalServices = globalThis.Services;
  globalThis.Services = {};
  const sessionStart = 3_000_000;
  let now = sessionStart;
  __setClockForTests(() => now);
  let release = null;
  __setProcInfoForTests(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const session = Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 10));
  now += SAMPLE_MAX_AGE_MS + 1;
  release(tree({ videoMemory: CRITICAL_MEMORY_BYTES, idleMemory: 100 * MB }));
  await new Promise((resolve) => setTimeout(resolve, 20));

  check(
    "a slow read does not publish a fresh pressure lifetime",
    globalThis.Services.astraPerformancePressure?.expires_at ===
      sessionStart + SAMPLE_MAX_AGE_MS,
    globalThis.Services.astraPerformancePressure,
  );
  check(
    "the policy ignores the stale shared measurement",
    measuredPressure() === "none" && readPolicy((_key, fallback) => fallback).pressure === "none",
  );

  Performance.stopSampling({ subscription: session.subscription });
  globalThis.Services = originalServices;
}

// === A late completion cannot repopulate a released sampler =============
{
  __resetPerformanceForTests();
  __setTabsForTests(() => tabs());
  let release = null;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  __setProcInfoForTests(() => pending);
  const late = Perf.sampleOnce(1000);
  Performance.stop();
  release(tree());
  const resolved = await late;
  check("a late sample is still computed", resolved.tabs.length === 3);
  check("a late sample does not repopulate usage", Performance.usage().tabs.length === 0);
  check(
    "a late sample does not raise pressure",
    readPolicy((_key, fallback) => fallback).pressure === "none",
  );
  check(
    "a late sample does not enter history",
    Performance.samplingStatus().history_length === 0,
  );
}

// === Window teardown releases the sampler ==============================
{
  __resetPerformanceForTests();
  __setTabsForTests(() => tabs());
  __setProcInfoForTests(() => tree());
  __setSampleIntervalForTests(100);
  Performance.startSampling();
  await new Promise((resolve) => setTimeout(resolve, 20));
  Performance.stop();
  check("window teardown stops the sampler", Performance.samplingStatus().running === false);
  check("window teardown drops the rows", Performance.usage().tabs.length === 0);
}

__resetPerformanceForTests();

console.log(`\nperformance attribution: ${failed === 0 ? "PASS" : "FAIL"} (${passed} checks, ${failed} failed)`);
process.exit(failed === 0 ? 0 : 1);
