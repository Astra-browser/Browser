/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Budgets and bounded records for the debug-only chrome instrument
// (`ASTRA_STRICT=1`). Everything here is pure so the maths is unit-tested
// without a browser; `chrome-strict.ts` owns the globals.

export interface StrictBudget {
  /** Main-thread busy budget for one chrome frame. */
  readonly frameMs: number;
  /** A Host API call slower than this is reported by name. */
  readonly commandMs: number;
  /** Fixed record capacity; the instrument never allocates past it. */
  readonly allocationCount: number;
}

export const STRICT_BUDGET: StrictBudget = {
  frameMs: 8,
  commandMs: 16,
  allocationCount: 1024,
};

export interface FrameSample {
  readonly at: number;
  readonly busyMs: number;
}

export interface CommandSample {
  readonly name: string;
  readonly durationMs: number;
  readonly caller: string | null;
  readonly at: number;
}

export interface CommandStat {
  readonly name: string;
  readonly count: number;
  readonly totalMs: number;
  readonly maxMs: number;
  readonly p95Ms: number;
  readonly slowestCaller: string | null;
}

export interface BlockingEvent {
  readonly at: number;
  readonly kind: "frame" | "command" | "longtask";
  readonly durationMs: number;
  readonly budgetMs: number;
  readonly command: string | null;
  readonly caller: string | null;
}

export interface FrameSummary {
  readonly count: number;
  readonly overBudget: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly totalMs: number;
}

export interface LongTaskSummary {
  readonly supported: boolean;
  readonly count: number;
  readonly maxMs: number;
  readonly totalMs: number;
}

/** Keep at most `limit` records; drop the oldest and count the drops. */
export class BoundedLog<T> {
  private readonly items: T[] = [];
  private droppedCount = 0;

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("BoundedLog limit must be a positive integer");
    }
  }

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.limit) {
      this.items.shift();
      this.droppedCount += 1;
    }
  }

  get size(): number {
    return this.items.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  get values(): readonly T[] {
    return this.items;
  }

  clear(): void {
    this.items.length = 0;
    this.droppedCount = 0;
  }
}

/** Nearest-rank percentile over a sorted ascending series. */
export function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedValues.length) - 1;
  const index = Math.min(sortedValues.length - 1, Math.max(0, rank));
  return sortedValues[index] ?? 0;
}

export function isOverBudget(durationMs: number, budgetMs: number): boolean {
  return durationMs > budgetMs;
}

export function summarizeFrames(samples: readonly FrameSample[], budgetMs: number): FrameSummary {
  if (samples.length === 0) {
    return { count: 0, overBudget: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, totalMs: 0 };
  }
  const durations = samples.map((sample) => sample.busyMs).sort((a, b) => a - b);
  let totalMs = 0;
  let overBudget = 0;
  for (const value of durations) {
    totalMs += value;
    if (isOverBudget(value, budgetMs)) overBudget += 1;
  }
  return {
    count: durations.length,
    overBudget,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    maxMs: durations[durations.length - 1] ?? 0,
    totalMs,
  };
}

export function summarizeCommands(samples: readonly CommandSample[]): readonly CommandStat[] {
  const grouped = new Map<string, CommandSample[]>();
  for (const sample of samples) {
    const group = grouped.get(sample.name);
    if (group) group.push(sample);
    else grouped.set(sample.name, [sample]);
  }
  const stats: CommandStat[] = [];
  for (const [name, group] of grouped) {
    const durations = group.map((sample) => sample.durationMs).sort((a, b) => a - b);
    const slowest = group.reduce((winner, sample) =>
      sample.durationMs > winner.durationMs ? sample : winner,
    );
    stats.push({
      name,
      count: group.length,
      totalMs: durations.reduce((sum, value) => sum + value, 0),
      maxMs: durations[durations.length - 1] ?? 0,
      p95Ms: percentile(durations, 95),
      slowestCaller: slowest.caller,
    });
  }
  return stats.sort((a, b) => b.p95Ms - a.p95Ms);
}

export function summarizeLongTasks(
  samples: readonly { readonly durationMs: number }[],
  supported: boolean,
): LongTaskSummary {
  let maxMs = 0;
  let totalMs = 0;
  for (const sample of samples) {
    maxMs = Math.max(maxMs, sample.durationMs);
    totalMs += sample.durationMs;
  }
  return { supported, count: samples.length, maxMs, totalMs };
}

/**
 * The first stack frame outside the strict reporter itself. A stack names a
 * file and, when the bundle keeps names, a function; that is the attribution
 * a slow call or a blocked frame carries.
 */
export function parseCaller(stack: string | undefined): string | null {
  if (!stack) return null;
  for (const line of stack.split("\n")) {
    const frame = line.trim();
    if (!frame || frame.startsWith("Error")) continue;
    if (frame.includes("chrome-strict")) continue;
    if (!/(?:chrome|resource|file|https?):\/\//.test(frame)) continue;
    return frame.replace(/^at\s+/, "").slice(0, 240);
  }
  return null;
}
