import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_EXPANDED_WIDTH,
  SIDEBAR_MODE_KEY,
  SIDEBAR_STATE_KEY,
  parseSidebarState,
  serializeSidebarState,
} from "$session/sidebar-store";

const ipc = vi.hoisted(() => {
  const values = new Map<string, string | null>();
  const writes: [string, string][] = [];
  const widths: [number | null, boolean, number | null][] = [];
  const hidden: boolean[] = [];
  return { values, writes, widths, hidden };
});

vi.mock("$shared/ipc/bindings", async () => {
  const { mockBindings } = await import("$shared/testing/bindings");
  return mockBindings({
    sidebarSetWidth: async (width: number | null, travel: boolean, revision: number | null) => {
      ipc.widths.push([width, travel, revision]);
    },
    sidebarSetHidden: async (value: boolean) => {
      ipc.hidden.push(value);
    },
    settingGet: async (key: string) => ipc.values.get(key) ?? null,
    settingSet: async (key: string, value: string) => {
      ipc.writes.push([key, value]);
      return { operation_id: null, accepted: true };
    },
  });
});

async function load() {
  vi.resetModules();
  return import("$session/sidebar-mode.svelte");
}

const record = (key: string) => {
  const write = ipc.writes.filter(([name]) => name === key).at(-1);
  return write ? write[1] : null;
};

beforeEach(() => {
  ipc.values.clear();
  ipc.writes.length = 0;
  ipc.widths.length = 0;
  ipc.hidden.length = 0;
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
});

describe("the sidebar's own stored model", () => {
  it("restores a put-away column at the width it was left", async () => {
    ipc.values.set(
      SIDEBAR_STATE_KEY,
      serializeSidebarState({ shape: "card", mode: "hidden", width: 331 }),
    );
    const sidebar = await load();
    await sidebar.init();

    expect(sidebar.sidebarMode()).toBe("hidden");
    expect(sidebar.expanded()).toBe(331);
    expect(ipc.hidden.at(-1)).toBe(true);
    expect(ipc.widths.at(-1)?.[0]).toBe(331);
  });

  it("restores a full column at the width it was left", async () => {
    ipc.values.set(
      SIDEBAR_STATE_KEY,
      serializeSidebarState({ shape: "column", mode: "default", width: 402 }),
    );
    const sidebar = await load();
    await sidebar.init();

    expect(sidebar.sidebarMode()).toBe("default");
    expect(sidebar.expanded()).toBe(402);
    expect(ipc.hidden.at(-1)).toBe(false);
  });

  it("falls back to the default when a stored shape no longer fits the model", async () => {
    ipc.values.set(
      SIDEBAR_STATE_KEY,
      JSON.stringify({ version: 1, shape: "card", mode: "default", width: 402 }),
    );
    ipc.values.set(SIDEBAR_MODE_KEY, "hidden");
    const sidebar = await load();
    await sidebar.init();

    expect(sidebar.sidebarMode()).toBe("default");
    expect(sidebar.expanded()).toBe(260);
    expect(ipc.hidden.at(-1)).toBe(false);
  });

  it("keeps a pre-record shape so an upgrade does not forget the column", async () => {
    ipc.values.set(SIDEBAR_MODE_KEY, "compact");
    const sidebar = await load();
    await sidebar.init();

    expect(sidebar.sidebarMode()).toBe("hidden");
  });

  it("writes the record and the mode the Settings page edits on every settle", async () => {
    const sidebar = await load();
    await sidebar.init();

    sidebar.applyDragWidth(333);
    expect(parseSidebarState(record(SIDEBAR_STATE_KEY))).toEqual({
      shape: "column",
      mode: "default",
      width: 333,
    });
    expect(record(SIDEBAR_MODE_KEY)).toBe("default");

    sidebar.setMode("hidden");
    expect(parseSidebarState(record(SIDEBAR_STATE_KEY))).toEqual({
      shape: "card",
      mode: "hidden",
      width: 333,
    });
    expect(record(SIDEBAR_MODE_KEY)).toBe("hidden");
  });

  it("keeps the committed width inside the designed bounds", async () => {
    const sidebar = await load();
    await sidebar.init();

    sidebar.applyDragWidth(MAX_EXPANDED_WIDTH + 200);
    expect(parseSidebarState(record(SIDEBAR_STATE_KEY))?.width).toBe(MAX_EXPANDED_WIDTH);
  });
});
