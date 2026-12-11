import { expect, test } from "vitest";
import { PICTURE_LIMIT, pictureAdmitted } from "../lib/tab-picture";

test("only the first eight rows may render a page picture", () => {
  expect(PICTURE_LIMIT).toBe(8);
  const admitted = Array.from({ length: 9 }, (_value, index) => pictureAdmitted(index));
  expect(admitted.slice(0, 8).every(Boolean)).toBe(true);
  expect(admitted[8]).toBe(false);
});

test("a negative or fractional index is not admitted", () => {
  expect(pictureAdmitted(-1)).toBe(false);
  expect(pictureAdmitted(1.5)).toBe(false);
});
