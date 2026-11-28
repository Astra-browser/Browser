import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPANDED_WIDTH,
  DEFAULT_SIDEBAR_STATE,
  MAX_EXPANDED_WIDTH,
  MIN_EXPANDED_WIDTH,
  SIDEBAR_STATE_VERSION,
  legacySidebarMode,
  parseSidebarState,
  serializeSidebarState,
  shapeOfMode,
  type SidebarState,
} from "$session/sidebar-store";

const column = (width: number): SidebarState => ({ shape: "column", mode: "default", width });
const card = (width: number): SidebarState => ({ shape: "card", mode: "hidden", width });

const encoded = (value: unknown) => JSON.stringify(value);

describe("the persisted sidebar record", () => {
  it("round-trips a shape, its mode and its width", () => {
    for (const state of [column(260), column(MAX_EXPANDED_WIDTH), card(MIN_EXPANDED_WIDTH)]) {
      expect(parseSidebarState(serializeSidebarState(state))).toEqual(state);
    }
  });

  it("keeps the default record inside the model", () => {
    expect(DEFAULT_SIDEBAR_STATE).toEqual(column(DEFAULT_EXPANDED_WIDTH));
    expect(parseSidebarState(serializeSidebarState(DEFAULT_SIDEBAR_STATE))).toEqual(
      DEFAULT_SIDEBAR_STATE,
    );
  });

  it("maps every mode to the shape the current model renders", () => {
    expect(shapeOfMode("default")).toBe("column");
    expect(shapeOfMode("hidden")).toBe("card");
    expect(shapeOfMode("compact")).toBe("card");
  });

  it("rejects a card kept in a window that opens as a full column", () => {
    const stale = encoded({
      version: SIDEBAR_STATE_VERSION,
      shape: "card",
      mode: "default",
      width: 320,
    });
    expect(parseSidebarState(stale)).toBeNull();
  });

  it("rejects a version, a field or a shape the model does not have", () => {
    const base = { version: SIDEBAR_STATE_VERSION, shape: "column", mode: "default", width: 300 };
    const broken: unknown[] = [
      { ...base, version: 2 },
      { ...base, version: "1" },
      { ...base, shape: "rail" },
      { ...base, mode: "floating" },
      { ...base, mode: undefined },
      { ...base, width: undefined },
      { ...base, width: "300" },
      { ...base, width: Number.NaN },
      { ...base, width: MAX_EXPANDED_WIDTH + 1 },
      { ...base, width: MIN_EXPANDED_WIDTH - 1 },
      { ...base, width: 300.5 },
      [base],
      null,
      "not a record",
    ];
    for (const value of broken) expect(parseSidebarState(encoded(value))).toBeNull();
  });

  it("rejects absent or unparseable storage instead of guessing", () => {
    for (const raw of [null, "", "{", "[]", "true", '"column"']) {
      expect(parseSidebarState(raw)).toBeNull();
    }
  });

  it("reads only the mode values an earlier build could have written", () => {
    expect(legacySidebarMode("default")).toBe("default");
    expect(legacySidebarMode("hidden")).toBe("hidden");
    expect(legacySidebarMode("compact")).toBe("compact");
    for (const raw of [null, "", "collapsed", "DEFAULT"]) {
      expect(legacySidebarMode(raw)).toBeNull();
    }
  });
});
