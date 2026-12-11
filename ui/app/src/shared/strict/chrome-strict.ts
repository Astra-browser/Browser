/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Debug-only chrome instrument. The module is imported only by a bundle built
// with `VITE_ASTRA_STRICT=1`, and it arms itself only when the process
// environment carries `ASTRA_STRICT=1`. The release bundle carries neither,
// and `tests/contract/strict_absence.mjs` plus the stage audit prove it.
//
// It measures the chrome document's own frames and Host API calls, prints a
// console summary and writes a JSON report to the profile temp directory.
// Nothing leaves the machine, and a private window records nothing: the
// instrument does not arm there at all.

import type { Bridge } from "@astra/bridge";
import { STRICT_BUDGET, isOverBudget } from "./budget.js";
import type { BlockingEvent, FrameSample } from "./budget.js";
import {
  buildReport,
  formatReport,
  makeBlockingLog,
  makeCommandLog,
  makeFrameLog,
  makeLongTaskLog,
  startFrameSampler,
  wrapInvoke,
} from "./runtime.js";
import type { LongTaskEntry, StrictReport } from "./runtime.js";

const PREFIX = "[astra-strict]";
const PRINT_INTERVAL_MS = 2000;

export interface StrictHandle {
  readonly report: () => Promise<StrictReport>;
  readonly stop: () => void;
}

function chromeWindows(): readonly Window[] {
  const list: Window[] = [window];
  try {
    if (window.parent && window.parent !== window) list.push(window.parent);
  } catch {
    // A parent that refuses the read leaves this document's own globals.
  }
  return list;
}

function strictEnvFlag(): boolean {
  for (const win of chromeWindows()) {
    try {
      if (win.Services?.env?.get("ASTRA_STRICT") === "1") return true;
    } catch {
      // No environment object in this document.
    }
  }
  return false;
}

type PrivacyState = "private" | "public" | "unknown";

function privacyState(): PrivacyState {
  for (const win of chromeWindows()) {
    try {
      if (win.document.documentElement.getAttribute("privatebrowsingmode") === "temporary")
        return "private";
    } catch {
      // No document to read in this scope.
    }
  }
  try {
    const pbu = globalThis.ChromeUtils?.importESModule(
      "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
    )?.PrivateBrowsingUtils;
    const result = pbu?.isWindowPrivate(window.parent ?? window);
    if (result === true) return "private";
    if (result === false) return "public";
  } catch {
    // A failed lookup is not a positive public answer.
  }
  return "unknown";
}

function chromeIo(): {
  pathUtils: { join: (...parts: string[]) => string; tmpDir?: string; profileDir?: string };
  ioUtils: {
    writeUTF8?: (path: string, text: string) => Promise<number>;
    write?: (path: string, data: Uint8Array) => Promise<number>;
  };
} | null {
  for (const win of chromeWindows()) {
    const pathUtils = win.PathUtils;
    const ioUtils = win.IOUtils;
    if (pathUtils && ioUtils) return { pathUtils, ioUtils };
  }
  return null;
}

export function startChromeStrict(bridge: Bridge): StrictHandle | null {
  if (!strictEnvFlag()) return null;
  const privacy = privacyState();
  if (privacy !== "public") {
    console.warn(
      PREFIX,
      privacy === "private"
        ? "disabled in a private window; nothing is recorded"
        : "disabled: window privacy could not be determined; nothing is recorded",
    );
    return null;
  }

  const budget = STRICT_BUDGET;
  const frames = makeFrameLog(budget);
  const commands = makeCommandLog(budget);
  const blocking = makeBlockingLog(budget);
  const longTasks = makeLongTaskLog(budget);

  let lastCommand: { name: string; caller: string | null; at: number } | null = null;
  let lastPrint = 0;
  let longTasksSupported = false;
  let observer: PerformanceObserver | null = null;
  let stopped = false;

  const now = (): number => performance.now();

  const noteBlocking = (event: BlockingEvent): void => {
    blocking.push(event);
    if (now() - lastPrint >= PRINT_INTERVAL_MS) printSummary();
  };

  const recordCommand = (name: string, durationMs: number, caller: string | null): void => {
    const at = now();
    commands.push({ name, durationMs, caller, at });
    lastCommand = { name, caller, at };
    if (isOverBudget(durationMs, budget.commandMs)) {
      noteBlocking({
        at,
        kind: "command",
        durationMs,
        budgetMs: budget.commandMs,
        command: name,
        caller,
      });
    }
  };

  const instrumented = wrapInvoke(
    bridge.invoke.bind(bridge),
    recordCommand,
    undefined,
    undefined,
    () => !stopped,
  );
  const originalInvoke = bridge.invoke;
  bridge.invoke = instrumented;

  const clock = {
    now,
    requestFrame: (callback: (at: number) => void): number => requestAnimationFrame(callback),
    cancelFrame: (handle: number): void => cancelAnimationFrame(handle),
    defer: (callback: () => void): number => window.setTimeout(callback, 0),
    cancelDefer: (handle: number): void => window.clearTimeout(handle),
  };

  const sampler = startFrameSampler(clock, (sample: FrameSample) => {
    frames.push(sample);
    if (!isOverBudget(sample.busyMs, budget.frameMs)) return;
    const recent = lastCommand && sample.at - lastCommand.at <= 250 ? lastCommand : null;
    noteBlocking({
      at: sample.at,
      kind: "frame",
      durationMs: sample.busyMs,
      budgetMs: budget.frameMs,
      command: recent?.name ?? null,
      caller: recent?.caller ?? null,
    });
  });

  if (
    typeof PerformanceObserver !== "undefined" &&
    Array.isArray(PerformanceObserver.supportedEntryTypes) &&
    PerformanceObserver.supportedEntryTypes.includes("longtask")
  ) {
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const sample: LongTaskEntry = { durationMs: entry.duration };
          longTasks.push(sample);
          noteBlocking({
            at: entry.startTime,
            kind: "longtask",
            durationMs: entry.duration,
            budgetMs: budget.frameMs,
            command: null,
            caller: null,
          });
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      longTasksSupported = true;
    } catch {
      observer = null;
      longTasksSupported = false;
    }
  }

  function makeReport(dumpPath: string | null): StrictReport {
    return buildReport({
      mode: bridge.mode,
      privateWindow: false,
      frames: frames.values,
      commands: commands.values,
      blocking: blocking.values,
      longTasks: longTasks.values,
      longTasksSupported,
      droppedFrames: frames.dropped,
      droppedCommands: commands.dropped,
      droppedBlocking: blocking.dropped,
      droppedLongTasks: longTasks.dropped,
      dumpPath,
    });
  }

  function printSummary(): void {
    lastPrint = now();
    for (const line of formatReport(makeReport(null))) console.warn(PREFIX, line);
  }

  async function dumpJson(): Promise<StrictReport> {
    const chrome = chromeIo();
    if (!chrome) return makeReport(null);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = chrome.pathUtils.tmpDir ?? chrome.pathUtils.profileDir;
    if (!dir) return makeReport(null);
    const path = chrome.pathUtils.join(dir, `astra-strict-${stamp}.json`);
    const snapshot = makeReport(path);
    const text = JSON.stringify(snapshot, null, 2);
    try {
      if (chrome.ioUtils.writeUTF8) await chrome.ioUtils.writeUTF8(path, text);
      else if (chrome.ioUtils.write)
        await chrome.ioUtils.write(path, new TextEncoder().encode(text));
      else return { ...snapshot, dumpPath: null };
      return snapshot;
    } catch {
      return { ...snapshot, dumpPath: null };
    }
  }

  async function report(): Promise<StrictReport> {
    const built = await dumpJson();
    for (const line of formatReport(built)) console.warn(PREFIX, line);
    return built;
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    sampler.stop();
    observer?.disconnect();
    observer = null;
    window.removeEventListener("pagehide", onPageHide);
    bridge.invoke = originalInvoke;
    try {
      delete window.__astraStrict;
    } catch {
      // A locked-down global keeps the single ticket; the page is leaving.
    }
  }

  function onPageHide(): void {
    printSummary();
    stop();
  }

  window.addEventListener("pagehide", onPageHide);
  window.__astraStrict = { report, summary: printSummary, stop };

  console.warn(
    PREFIX,
    `armed (budget ${budget.frameMs} ms frame, ${budget.commandMs} ms command,` +
      ` ${budget.allocationCount} records)`,
  );

  return { report, stop };
}
