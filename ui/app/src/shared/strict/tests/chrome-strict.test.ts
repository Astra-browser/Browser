/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Bridge } from "@astra/bridge";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startChromeStrict } from "../chrome-strict.js";

interface FakeIo {
  writeUTF8: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
}

function fakeWindow(
  marker: string | null,
  privateBrowsingUtils: ((win: unknown) => boolean) | null,
) {
  const io: FakeIo = {
    writeUTF8: vi.fn(async () => 1),
    write: vi.fn(async () => 1),
  };
  const win: Record<string, unknown> = {
    document: {
      documentElement: {
        getAttribute: (name: string) => (name === "privatebrowsingmode" ? marker : null),
      },
    },
    Services: { env: { get: (name: string) => (name === "ASTRA_STRICT" ? "1" : null) } },
    PathUtils: { join: (...parts: string[]) => parts.join("/"), tmpDir: "/tmp" },
    IOUtils: io,
    setTimeout: (callback: () => void) => {
      callback();
      return 1;
    },
    clearTimeout: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  win.parent = win;
  const frameSpy = vi.fn(() => 1);
  const observerSpy = vi.fn();
  vi.stubGlobal("window", win);
  vi.stubGlobal("requestAnimationFrame", frameSpy);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      static supportedEntryTypes: string[] = ["longtask"];
      constructor() {
        observerSpy();
      }
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal("ChromeUtils", {
    importESModule: () =>
      privateBrowsingUtils ? { PrivateBrowsingUtils: { isWindowPrivate: privateBrowsingUtils } } : {},
  });
  return { io, frameSpy, observerSpy };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("strict private-window detection", () => {
  it("does not arm and writes no file when PrivateBrowsingUtils reports private", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { io, frameSpy, observerSpy } = fakeWindow(null, (win) => win !== null);
    const bridge = new Bridge({ mode: "mock" });
    const originalInvoke = bridge.invoke;
    const handle = startChromeStrict(bridge);
    expect(handle).toBeNull();
    expect(bridge.invoke).toBe(originalInvoke);
    expect(frameSpy).not.toHaveBeenCalled();
    expect(observerSpy).not.toHaveBeenCalled();
    expect(io.writeUTF8).not.toHaveBeenCalled();
    expect(io.write).not.toHaveBeenCalled();
  });

  it("writes the report for a non-private window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { io, frameSpy, observerSpy } = fakeWindow(null, () => false);
    const bridge = new Bridge({ mode: "mock" });
    const originalInvoke = bridge.invoke;
    const handle = startChromeStrict(bridge);
    expect(handle).not.toBeNull();
    expect(bridge.invoke).not.toBe(originalInvoke);
    expect(frameSpy).toHaveBeenCalled();
    expect(observerSpy).toHaveBeenCalledTimes(1);

    const report = await handle?.report();
    expect(report?.privateWindow).toBe(false);
    expect(report?.dumpPath).toMatch(/astra-strict-.*\.json$/);
    expect(io.writeUTF8).toHaveBeenCalledTimes(1);
    const [path, text] = io.writeUTF8.mock.calls[0] as [string, string];
    expect(path).toMatch(/astra-strict-.*\.json$/);
    expect(JSON.parse(text).privateWindow).toBe(false);
    handle?.stop();
    expect(bridge.invoke).toBe(originalInvoke);
  });

  it("keeps the marker check as the first private signal", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { io } = fakeWindow("temporary", () => false);
    const handle = startChromeStrict(new Bridge({ mode: "mock" }));
    expect(handle).toBeNull();
    expect(io.writeUTF8).not.toHaveBeenCalled();
  });

  it("does not arm when privacy cannot be determined", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { io, frameSpy, observerSpy } = fakeWindow(null, null);
    const bridge = new Bridge({ mode: "mock" });
    const originalInvoke = bridge.invoke;
    const handle = startChromeStrict(bridge);
    expect(handle).toBeNull();
    expect(bridge.invoke).toBe(originalInvoke);
    expect(frameSpy).not.toHaveBeenCalled();
    expect(observerSpy).not.toHaveBeenCalled();
    expect(io.writeUTF8).not.toHaveBeenCalled();
  });

  it("does not arm when the privacy lookup throws", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { io } = fakeWindow(null, () => {
      throw new Error("privacy lookup failed");
    });
    const handle = startChromeStrict(new Bridge({ mode: "mock" }));
    expect(handle).toBeNull();
    expect(io.writeUTF8).not.toHaveBeenCalled();
  });

  it("returns the snapshot written before a delayed write completes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { io } = fakeWindow(null, () => false);
    const control: { release: (() => void) | null } = { release: null };
    io.writeUTF8.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          control.release = () => resolve(1);
        }),
    );
    const bridge = new Bridge({ mode: "mock" });
    const handle = startChromeStrict(bridge);
    expect(handle).not.toBeNull();

    const pending = handle?.report();
    await bridge.invoke("late_command");
    expect(io.writeUTF8).toHaveBeenCalledTimes(1);
    control.release?.();
    const report = await pending;
    const text = io.writeUTF8.mock.calls[0]?.[1] as string;
    const written = JSON.parse(text) as { retained: { commands: number } };
    expect(report?.retained.commands).toBe(0);
    expect(written.retained.commands).toBe(0);
    handle?.stop();
  });

  it("returns the same snapshot with no dump path when the write fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { io } = fakeWindow(null, () => false);
    io.writeUTF8.mockRejectedValue(new Error("disk full"));
    const handle = startChromeStrict(new Bridge({ mode: "mock" }));
    expect(handle).not.toBeNull();

    const report = await handle?.report();
    expect(report?.dumpPath).toBeNull();
    expect(report?.retained.commands).toBe(0);
    expect(io.writeUTF8).toHaveBeenCalledTimes(1);
    expect(io.write).not.toHaveBeenCalled();
    handle?.stop();
  });
});
