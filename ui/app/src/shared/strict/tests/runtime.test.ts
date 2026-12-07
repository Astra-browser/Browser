/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { STRICT_BUDGET } from "../budget.js";
import {
  buildReport,
  formatReport,
  makeBlockingLog,
  makeCommandLog,
  makeFrameLog,
  makeLongTaskLog,
  recordCaps,
  startFrameSampler,
  wrapInvoke,
} from "../runtime.js";
import type { FrameClock, InvokeFn } from "../runtime.js";

class FakeClock implements FrameClock {
  private time = 0;
  private nextHandle = 1;
  private frames = new Map<number, (at: number) => void>();
  private defers = new Map<number, () => void>();

  now = (): number => this.time;

  requestFrame(callback: (at: number) => void): number {
    const handle = this.nextHandle++;
    this.frames.set(handle, callback);
    return handle;
  }

  cancelFrame(handle: number): void {
    this.frames.delete(handle);
  }

  defer(callback: () => void): number {
    const handle = this.nextHandle++;
    this.defers.set(handle, callback);
    return handle;
  }

  cancelDefer(handle: number): void {
    this.defers.delete(handle);
  }

  advance(ms: number): void {
    this.time += ms;
  }

  fireFrame(at: number): void {
    this.time = at;
    const callbacks = [...this.frames.values()];
    this.frames.clear();
    for (const callback of callbacks) callback(at);
  }

  runDefers(): void {
    const callbacks = [...this.defers.values()];
    this.defers.clear();
    for (const callback of callbacks) callback();
  }
}

describe("frame sampler", () => {
  it("measures the painted frame and schedules the next one", () => {
    const clock = new FakeClock();
    const samples: { at: number; busyMs: number }[] = [];
    const sampler = startFrameSampler(clock, (sample) => samples.push(sample));

    clock.advance(3);
    clock.fireFrame(16);
    clock.advance(5);
    clock.runDefers();

    expect(samples).toEqual([{ at: 16, busyMs: 5 }]);
    clock.advance(2);
    clock.fireFrame(32);
    clock.advance(8);
    clock.runDefers();
    expect(samples.at(-1)).toEqual({ at: 32, busyMs: 8 });

    sampler.stop();
    clock.fireFrame(48);
    clock.runDefers();
    expect(samples).toHaveLength(2);
  });

  it("records nothing once stopped before the deferred task runs", () => {
    const clock = new FakeClock();
    const samples: unknown[] = [];
    const sampler = startFrameSampler(clock, (sample) => samples.push(sample));
    clock.fireFrame(16);
    sampler.stop();
    clock.runDefers();
    expect(samples).toHaveLength(0);
  });
});

describe("Host call wrapper", () => {
  it("times the call and keeps the name, caller and result", async () => {
    const times = [10, 14.5];
    const now = (): number => times.shift() ?? 0;
    const calls: [string, Record<string, unknown>][] = [];
    const invoke: InvokeFn = async (name, args = {}) => {
      calls.push([name, args]);
      return { ok: true } as never;
    };
    const recorded: [string, number, string | null][] = [];
    const wrapped = wrapInvoke(
      invoke,
      (name, duration, caller) => recorded.push([name, duration, caller]),
      now,
      () => "Error\n    at click (chrome://astra/content/app/assets/index.js:1:2)",
    );

    await expect(wrapped("tabs_bootstrap", { x: 1 })).resolves.toEqual({ ok: true });
    expect(calls).toEqual([["tabs_bootstrap", { x: 1 }]]);
    expect(recorded).toEqual([
      ["tabs_bootstrap", 4.5, "click (chrome://astra/content/app/assets/index.js:1:2)"],
    ]);
  });

  it("records a rejected call before the error reaches the caller", async () => {
    const times = [0, 3];
    const now = (): number => times.shift() ?? 0;
    const invoke: InvokeFn = async () => {
      throw new Error("host refused");
    };
    const recorded: [string, number][] = [];
    const wrapped = wrapInvoke(
      invoke,
      (name, duration) => recorded.push([name, duration]),
      now,
      () => undefined,
    );

    await expect(wrapped("page_print")).rejects.toThrow("host refused");
    expect(recorded).toEqual([["page_print", 3]]);
  });

  it("passes empty args when the caller omits them", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const invoke: InvokeFn = async (name, args = {}) => {
      calls.push([name, args]);
      return null as never;
    };
    const wrapped = wrapInvoke(invoke, () => undefined);
    await wrapped("window_close");
    expect(calls).toEqual([["window_close", {}]]);
  });

  it("ignores a completion that settles after the instrument stopped", async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    const pending = new Promise<unknown>((resolve) => {
      deferred.resolve = resolve;
    });
    const invoke: InvokeFn = () => pending as Promise<never>;
    const recorded: string[] = [];
    let active = true;
    const wrapped = wrapInvoke(
      invoke,
      (name) => recorded.push(name),
      () => 0,
      () => undefined,
      () => active,
    );

    const call = wrapped("tabs_bootstrap");
    active = false;
    deferred.resolve?.({ ok: true });
    await expect(call).resolves.toEqual({ ok: true });
    expect(recorded).toEqual([]);
  });
});

describe("report", () => {
  it("budgets all four logs inside the fixed allocation count", () => {
    const caps = recordCaps(STRICT_BUDGET);
    expect(caps.frames + caps.commands + caps.blocking + caps.longTasks).toBe(
      STRICT_BUDGET.allocationCount,
    );

    const frames = makeFrameLog(STRICT_BUDGET);
    const commands = makeCommandLog(STRICT_BUDGET);
    const blocking = makeBlockingLog(STRICT_BUDGET);
    const longTasks = makeLongTaskLog(STRICT_BUDGET);
    for (let index = 0; index < caps.frames + 2; index += 1) {
      frames.push({ at: index, busyMs: 1 });
    }
    for (let index = 0; index < caps.commands + 2; index += 1) {
      commands.push({ name: "tabs_bootstrap", durationMs: 1, caller: null, at: index });
    }
    for (let index = 0; index < caps.blocking + 2; index += 1) {
      blocking.push({
        at: index,
        kind: "frame",
        durationMs: 1,
        budgetMs: 8,
        command: null,
        caller: null,
      });
    }
    for (let index = 0; index < caps.longTasks + 2; index += 1) {
      longTasks.push({ durationMs: 1 });
    }

    expect(frames.size).toBe(caps.frames);
    expect(commands.size).toBe(caps.commands);
    expect(blocking.size).toBe(caps.blocking);
    expect(longTasks.size).toBe(caps.longTasks);
    expect(frames.dropped + commands.dropped + blocking.dropped + longTasks.dropped).toBe(8);
    expect(frames.size + commands.size + blocking.size + longTasks.size).toBe(
      STRICT_BUDGET.allocationCount,
    );
  });

  it("builds a serialisable report with counts, blocking and the budget", () => {
    const report = buildReport({
      mode: "host",
      privateWindow: false,
      frames: [
        { at: 1, busyMs: 2 },
        { at: 2, busyMs: 20 },
      ],
      commands: [{ name: "tabs_bootstrap", durationMs: 30, caller: "click", at: 2 }],
      blocking: [
        {
          at: 2,
          kind: "frame",
          durationMs: 20,
          budgetMs: 8,
          command: "tabs_bootstrap",
          caller: "click",
        },
      ],
      longTasks: [],
      longTasksSupported: false,
      droppedFrames: 4,
      droppedCommands: 1,
      droppedBlocking: 0,
      droppedLongTasks: 0,
      dumpPath: "/tmp/astra-strict.json",
    });

    expect(report.version).toBe(1);
    expect(report.frames.overBudget).toBe(1);
    expect(report.retained).toEqual({
      frames: 2,
      commands: 1,
      droppedFrames: 4,
      droppedCommands: 1,
      droppedBlocking: 0,
      droppedLongTasks: 0,
    });
    expect(report.blocking).toHaveLength(1);
    expect(report.budget.frameMs).toBe(8);
    expect(JSON.parse(JSON.stringify(report)).dumpPath).toBe("/tmp/astra-strict.json");
  });

  it("reports drops from the blocking and long-task logs", () => {
    const caps = recordCaps(STRICT_BUDGET);
    const blocking = makeBlockingLog(STRICT_BUDGET);
    const longTasks = makeLongTaskLog(STRICT_BUDGET);
    for (let index = 0; index < caps.blocking + 1; index += 1) {
      blocking.push({
        at: index,
        kind: "frame",
        durationMs: 1,
        budgetMs: 8,
        command: null,
        caller: null,
      });
    }
    for (let index = 0; index < caps.longTasks + 1; index += 1) {
      longTasks.push({ durationMs: 1 });
    }
    const report = buildReport({
      mode: "host",
      privateWindow: false,
      frames: [],
      commands: [],
      blocking: blocking.values,
      longTasks: longTasks.values,
      longTasksSupported: true,
      droppedFrames: 0,
      droppedCommands: 0,
      droppedBlocking: blocking.dropped,
      droppedLongTasks: longTasks.dropped,
      dumpPath: null,
    });
    expect(report.retained.droppedBlocking).toBe(1);
    expect(report.retained.droppedLongTasks).toBe(1);
  });

  it("formats the summary with frames, blocking and the JSON path", () => {
    const report = buildReport({
      mode: "host",
      privateWindow: false,
      frames: [{ at: 1, busyMs: 20 }],
      commands: [{ name: "tabs_bootstrap", durationMs: 30, caller: "click", at: 1 }],
      blocking: [
        {
          at: 1,
          kind: "frame",
          durationMs: 20,
          budgetMs: 8,
          command: "tabs_bootstrap",
          caller: "click",
        },
      ],
      longTasks: [],
      longTasksSupported: false,
      droppedFrames: 0,
      droppedCommands: 0,
      droppedBlocking: 0,
      droppedLongTasks: 0,
      dumpPath: "/tmp/astra-strict.json",
    });
    const lines = formatReport(report).join("\n");
    expect(lines).toContain("frames 1 over-budget 1");
    expect(lines).toContain("blocking frame 20.0 ms > 8.0 ms tabs_bootstrap at click");
    expect(lines).toContain("command tabs_bootstrap n=1");
    expect(lines).toContain("long tasks unsupported");
    expect(lines).toContain("json /tmp/astra-strict.json");
  });
});
