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

function fakeWindow(marker: string | null, privateBrowsingUtils: (win: unknown) => boolean) {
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
  vi.stubGlobal("window", win);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      static supportedEntryTypes: string[] = [];
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal("ChromeUtils", {
    importESModule: () => ({ PrivateBrowsingUtils: { isWindowPrivate: privateBrowsingUtils } }),
  });
  return io;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("strict private-window detection", () => {
  it("uses PrivateBrowsingUtils when the markers are absent and writes no file", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const io = fakeWindow(null, (win) => win !== null);
    const handle = startChromeStrict(new Bridge({ mode: "mock" }));
    expect(handle).not.toBeNull();

    const report = await handle?.report();
    expect(report?.privateWindow).toBe(true);
    expect(report?.dumpPath).toBeNull();
    expect(io.writeUTF8).not.toHaveBeenCalled();
    expect(io.write).not.toHaveBeenCalled();
    handle?.stop();
  });

  it("writes the report for a non-private window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const io = fakeWindow(null, () => false);
    const handle = startChromeStrict(new Bridge({ mode: "mock" }));
    expect(handle).not.toBeNull();

    const report = await handle?.report();
    expect(report?.privateWindow).toBe(false);
    expect(report?.dumpPath).toMatch(/astra-strict-.*\.json$/);
    expect(io.writeUTF8).toHaveBeenCalledTimes(1);
    const [path, text] = io.writeUTF8.mock.calls[0] as [string, string];
    expect(path).toMatch(/astra-strict-.*\.json$/);
    expect(JSON.parse(text).privateWindow).toBe(false);
    handle?.stop();
  });

  it("keeps the marker check as the first private signal", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const io = fakeWindow("temporary", () => false);
    const handle = startChromeStrict(new Bridge({ mode: "mock" }));
    const report = await handle?.report();
    expect(report?.privateWindow).toBe(true);
    expect(io.writeUTF8).not.toHaveBeenCalled();
    handle?.stop();
  });
});
