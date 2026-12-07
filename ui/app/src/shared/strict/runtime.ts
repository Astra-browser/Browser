/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pure timing wrappers and the report shape for `chrome-strict.ts`. No
// globals here; tests drive the clock, the frame scheduler and the injected
// invoke directly.

import {
  BoundedLog,
  STRICT_BUDGET,
  parseCaller,
  summarizeCommands,
  summarizeFrames,
  summarizeLongTasks,
} from "./budget.js";
import type {
  BlockingEvent,
  CommandSample,
  FrameSample,
  StrictBudget,
  LongTaskSummary,
} from "./budget.js";

export type InvokeFn = <T = unknown>(name: string, args?: Record<string, unknown>) => Promise<T>;

/** Time one Host API call and hand the name, duration and caller to `record`. */
export function wrapInvoke(
  invoke: InvokeFn,
  record: (name: string, durationMs: number, caller: string | null) => void,
  now: () => number = () => performance.now(),
  captureStack: () => string | undefined = () => new Error().stack,
  isActive: () => boolean = () => true,
): InvokeFn {
  return async <T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const started = now();
    const caller = parseCaller(captureStack());
    try {
      return await invoke<T>(name, args);
    } finally {
      if (isActive()) record(name, now() - started, caller);
    }
  };
}

export interface FrameClock {
  now(): number;
  requestFrame(callback: (at: number) => void): number;
  cancelFrame(handle: number): void;
  defer(callback: () => void): number;
  cancelDefer(handle: number): void;
}

/**
 * Sample one frame per animation frame. The busy time is elapsed time from the
 * frame callback to the deferred `setTimeout(0)` callback, so it includes this
 * document's script, style, layout and paint work and any other task or
 * main-thread wait that runs before the timer. It never sleeps or delays a
 * frame.
 */
export function startFrameSampler(
  clock: FrameClock,
  onSample: (sample: FrameSample) => void,
): { stop: () => void } {
  let stopped = false;
  let frameHandle = 0;
  let deferHandle = 0;

  const onFrame = (at: number): void => {
    if (stopped) return;
    const started = clock.now();
    deferHandle = clock.defer(() => {
      if (stopped) return;
      onSample({ at, busyMs: clock.now() - started });
    });
    frameHandle = clock.requestFrame(onFrame);
  };

  frameHandle = clock.requestFrame(onFrame);
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clock.cancelFrame(frameHandle);
      clock.cancelDefer(deferHandle);
    },
  };
}

export interface LongTaskEntry {
  readonly durationMs: number;
}

export interface StrictReport {
  readonly version: 1;
  readonly generatedAt: string;
  readonly mode: string;
  readonly privateWindow: boolean;
  readonly budget: StrictBudget;
  readonly retained: {
    readonly frames: number;
    readonly commands: number;
    readonly droppedFrames: number;
    readonly droppedCommands: number;
    readonly droppedBlocking: number;
    readonly droppedLongTasks: number;
  };
  readonly frames: ReturnType<typeof summarizeFrames>;
  readonly commands: ReturnType<typeof summarizeCommands>;
  readonly blocking: readonly BlockingEvent[];
  readonly longTasks: LongTaskSummary;
  readonly dumpPath: string | null;
}

export interface ReportInput {
  readonly mode: string;
  readonly privateWindow: boolean;
  readonly frames: readonly FrameSample[];
  readonly commands: readonly CommandSample[];
  readonly blocking: readonly BlockingEvent[];
  readonly longTasks: readonly LongTaskEntry[];
  readonly longTasksSupported: boolean;
  readonly droppedFrames: number;
  readonly droppedCommands: number;
  readonly droppedBlocking: number;
  readonly droppedLongTasks: number;
  readonly dumpPath: string | null;
}

export function buildReport(input: ReportInput): StrictReport {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    mode: input.mode,
    privateWindow: input.privateWindow,
    budget: STRICT_BUDGET,
    retained: {
      frames: input.frames.length,
      commands: input.commands.length,
      droppedFrames: input.droppedFrames,
      droppedCommands: input.droppedCommands,
      droppedBlocking: input.droppedBlocking,
      droppedLongTasks: input.droppedLongTasks,
    },
    frames: summarizeFrames(input.frames, STRICT_BUDGET.frameMs),
    commands: summarizeCommands(input.commands),
    blocking: input.blocking.slice(-32),
    longTasks: summarizeLongTasks(input.longTasks, input.longTasksSupported),
    dumpPath: input.dumpPath,
  };
}

function formatMs(value: number): string {
  return `${value.toFixed(1)} ms`;
}

/** Console lines; `chrome-strict.ts` prefixes each with `[astra-strict]`. */
export function formatReport(report: StrictReport): readonly string[] {
  const lines: string[] = [];
  lines.push(
    `frames ${report.frames.count} over-budget ${report.frames.overBudget}` +
      ` p50 ${formatMs(report.frames.p50Ms)} p95 ${formatMs(report.frames.p95Ms)}` +
      ` max ${formatMs(report.frames.maxMs)} (budget ${formatMs(STRICT_BUDGET.frameMs)})`,
  );
  for (const event of report.blocking) {
    const at = event.command ? ` ${event.command}` : "";
    const caller = event.caller ? ` at ${event.caller}` : "";
    lines.push(
      `blocking ${event.kind} ${formatMs(event.durationMs)} > ${formatMs(event.budgetMs)}` +
        `${at}${caller}`,
    );
  }
  for (const command of report.commands.slice(0, 8)) {
    const caller = command.slowestCaller ? ` slowest ${command.slowestCaller}` : "";
    lines.push(
      `command ${command.name} n=${command.count} p95 ${formatMs(command.p95Ms)}` +
        ` max ${formatMs(command.maxMs)}${caller}`,
    );
  }
  lines.push(
    report.longTasks.supported
      ? `long tasks ${report.longTasks.count} max ${formatMs(report.longTasks.maxMs)}`
      : "long tasks unsupported by this engine",
  );
  lines.push(`json ${report.dumpPath ?? "not written (private window or chrome IO unavailable)"}`);
  return lines;
}

/** Refresh the log caps from one budget without over-allocating. */
export function recordCaps(budget: StrictBudget): {
  frames: number;
  commands: number;
  blocking: number;
  longTasks: number;
} {
  const commands = Math.max(1, Math.floor(budget.allocationCount / 4));
  const blocking = Math.max(1, Math.floor(budget.allocationCount / 16));
  const longTasks = Math.max(1, Math.floor(budget.allocationCount / 16));
  return {
    frames: Math.max(1, budget.allocationCount - commands - blocking - longTasks),
    commands,
    blocking,
    longTasks,
  };
}

export function makeFrameLog(budget: StrictBudget): BoundedLog<FrameSample> {
  return new BoundedLog<FrameSample>(recordCaps(budget).frames);
}

export function makeCommandLog(budget: StrictBudget): BoundedLog<CommandSample> {
  return new BoundedLog<CommandSample>(recordCaps(budget).commands);
}

export function makeBlockingLog(budget: StrictBudget): BoundedLog<BlockingEvent> {
  return new BoundedLog<BlockingEvent>(recordCaps(budget).blocking);
}

export function makeLongTaskLog(budget: StrictBudget): BoundedLog<LongTaskEntry> {
  return new BoundedLog<LongTaskEntry>(recordCaps(budget).longTasks);
}
