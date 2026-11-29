import { describe, expect, it } from "vitest";
import { slotFor, type Band } from "../reorder";

/** Eight rows of 28px starting at y=100, the shape the sidebar draws. */
const rows = (count = 8, top = 100, height = 28): Band[] =>
  Array.from({ length: count }, (_unused, index) => ({ top: top + index * height, height }));

describe("slotFor", () => {
  it("keeps the row where the pointer holds it while it moves down the list", () => {
    const bands = rows();
    // Grabbed at its centre and dropped on the middle of row 4 (index 3).
    expect(slotFor(bands, 0, bands[3]!.top + 14, 14)).toBe(3);
  });

  it("means the last slot when the pointer rests below the last row", () => {
    const bands = rows();
    const last = bands[bands.length - 1]!;
    expect(slotFor(bands, 0, last.top + last.height + 24, 14)).toBe(7);
  });

  it("still means the last slot when the first move jumped straight there", () => {
    // The press is the grip; a coarse first move must not eat the travel.
    const bands = rows();
    const last = bands[bands.length - 1]!;
    const press = bands[0]!.top + 14;
    expect(slotFor(bands, 0, last.top + last.height + 24, press - bands[0]!.top)).toBe(7);
  });

  it("means the last slot when the rows differ by a fraction of a pixel", () => {
    // The live sidebar draws its first row at 27.6px among 28px rows; the
    // row resting on the last slot must still count it.
    const bands = rows();
    bands[0] = { top: 181.0, height: 27.6 };
    bands[bands.length - 1] = { top: 390.8, height: 28.0 };
    expect(slotFor(bands, 0, 442.8, 14.2)).toBe(7);
  });

  it("never passes the first slot when the pointer is above the list", () => {
    const bands = rows();
    expect(slotFor(bands, 0, bands[0]!.top - 300, 14)).toBe(0);
  });

  it("holds a row grabbed at its bottom edge to the same slots", () => {
    const bands = rows();
    expect(slotFor(bands, 0, bands[2]!.top + 28, 28)).toBe(2);
  });
});
