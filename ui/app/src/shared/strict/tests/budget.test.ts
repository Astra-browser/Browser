/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import {
  BoundedLog,
  STRICT_BUDGET,
  isOverBudget,
  parseCaller,
  percentile,
  summarizeCommands,
  summarizeFrames,
  summarizeLongTasks,
} from "../budget.js";
import type { CommandSample, FrameSample } from "../budget.js";

describe("strict budget", () => {
  it("keeps the published frame, command and allocation budgets", () => {
    expect(STRICT_BUDGET.frameMs).toBe(8);
    expect(STRICT_BUDGET.commandMs).toBeGreaterThan(STRICT_BUDGET.frameMs);
    expect(STRICT_BUDGET.allocationCount).toBe(1024);
  });

  it("treats exactly the budget as inside it", () => {
    expect(isOverBudget(8, 8)).toBe(false);
    expect(isOverBudget(8.01, 8)).toBe(true);
  });

  it("drops the oldest record at the cap and counts every drop", () => {
    const log = new BoundedLog<number>(3);
    for (const value of [1, 2, 3, 4, 5]) log.push(value);
    expect(log.values).toEqual([3, 4, 5]);
    expect(log.size).toBe(3);
    expect(log.dropped).toBe(2);
    log.clear();
    expect(log.values).toEqual([]);
    expect(log.dropped).toBe(0);
  });

  it("refuses a cap that cannot bound the log", () => {
    expect(() => new BoundedLog<number>(0)).toThrow();
    expect(() => new BoundedLog<number>(1.5)).toThrow();
  });

  it("uses nearest-rank percentiles over a sorted series", () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(percentile([5], 50)).toBe(5);
  });

  it("summarises frames against the frame budget", () => {
    const samples: FrameSample[] = [
      { at: 1, busyMs: 2 },
      { at: 2, busyMs: 8 },
      { at: 3, busyMs: 12 },
      { at: 4, busyMs: 4 },
    ];
    const summary = summarizeFrames(samples, 8);
    expect(summary.count).toBe(4);
    expect(summary.overBudget).toBe(1);
    expect(summary.maxMs).toBe(12);
    expect(summary.totalMs).toBe(26);
    expect(summary.p50Ms).toBe(4);
    expect(summary.p95Ms).toBe(12);
  });

  it("summarises an empty frame series without NaN", () => {
    expect(summarizeFrames([], 8)).toEqual({
      count: 0,
      overBudget: 0,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
      totalMs: 0,
    });
  });

  it("groups commands by name, slowest p95 first", () => {
    const samples: CommandSample[] = [
      { name: "tabs_bootstrap", durationMs: 4, caller: "a", at: 1 },
      { name: "tabs_bootstrap", durationMs: 9, caller: "b", at: 2 },
      { name: "setting_get", durationMs: 2, caller: "c", at: 3 },
    ];
    const stats = summarizeCommands(samples);
    expect(stats.map((stat) => stat.name)).toEqual(["tabs_bootstrap", "setting_get"]);
    const tabs = stats[0];
    expect(tabs?.count).toBe(2);
    expect(tabs?.maxMs).toBe(9);
    expect(tabs?.totalMs).toBe(13);
    expect(tabs?.p95Ms).toBe(9);
    expect(tabs?.slowestCaller).toBe("b");
  });

  it("summarises long tasks and keeps the unsupported flag", () => {
    const summary = summarizeLongTasks([{ durationMs: 40 }, { durationMs: 51 }], true);
    expect(summary).toEqual({ supported: true, count: 2, maxMs: 51, totalMs: 91 });
    expect(summarizeLongTasks([], false)).toEqual({
      supported: false,
      count: 0,
      maxMs: 0,
      totalMs: 0,
    });
  });

  it("names the first caller frame outside the reporter", () => {
    const stack = [
      "Error",
      "    at instrumented (chrome://astra/content/app/assets/chrome-strict-abc.js:1:10)",
      "    at handleClick (chrome://astra/content/app/assets/index-def.js:12:34)",
      "    at random (not a url)",
    ].join("\n");
    expect(parseCaller(stack)).toBe(
      "handleClick (chrome://astra/content/app/assets/index-def.js:12:34)",
    );
    expect(parseCaller(undefined)).toBeNull();
    expect(parseCaller("Error\n    at nothing")).toBeNull();
  });
});
