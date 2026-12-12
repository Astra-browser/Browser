import { afterEach, expect, test } from "vitest";
import * as selection from "../tab-selection.svelte";

afterEach(() => selection.follow(null, null, []));

test("ordinary projection updates keep an explicit multi-selection", () => {
  selection.follow("a", "home", ["a", "b"]);
  selection.selectAll(["a", "b"]);
  selection.follow("a", "home", ["a", "b", "c"]);
  expect(selection.ids()).toEqual(["a", "b"]);
});

test("a newly active tab cannot reload the previous selection", () => {
  selection.follow("a", "home", ["a", "b"]);
  selection.selectAll(["a", "b"]);
  selection.follow("c", "home", ["a", "b", "c"]);
  expect(selection.ids()).toEqual([]);
});

test("space switches clear selection and closed rows are pruned", () => {
  selection.follow("a", "home", ["a", "b"]);
  selection.selectAll(["a", "b"]);
  selection.follow("a", "home", ["a"]);
  expect(selection.ids()).toEqual(["a"]);
  selection.follow("a", "work", ["a"]);
  expect(selection.ids()).toEqual([]);
});
