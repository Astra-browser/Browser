import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-svelte";
import { flushSync } from "svelte";
import "$styles/global.css";
import type { SidebarNodeView } from "$shared/ipc/bindings";
import { emitNativeEvent } from "$shared/testing/native-events";
import { revision, tabFixture } from "$shared/testing/fixtures";
import { installPointerCapture } from "$shared/testing/pointer";
import { tabs } from "$domain/tabs";
import TabList from "../components/TabList.svelte";
import { sidebarTree } from "../lib/sidebar-model";

const native = vi.hoisted(() => ({
  setEssential: vi.fn(async () => ({ accepted: true, operation_id: null })),
  split: vi.fn(async () => ({ accepted: true, operation_id: null })),
}));

const surfaces = vi.hoisted(() => ({
  splitOpen: vi.fn(async () => ({ split: true })),
}));

vi.mock("$shared/ipc/surfaces", async (original) => ({
  ...(await original<typeof import("$shared/ipc/surfaces")>()),
  splitOpen: surfaces.splitOpen,
}));

vi.mock("$shared/ipc/bindings", async () => {
  const { mockBindings } = await import("$shared/testing/bindings");
  return mockBindings({
    tabsBootstrap: async () => {},
    tabsSetEssential: native.setEssential,
    tabsSplit: native.split,
    tabDragOver: async () => undefined,
    tabDrop: async () => ({ accepted: true, operation_id: null }),
  });
});

vi.mock("$domain/operations", () => ({
  settle: async () => ({ outcome: "succeeded" }),
}));

afterEach(() => {
  tabs.dispose();
  native.setEssential.mockClear();
  surfaces.splitOpen.mockClear();
});

// A synthetic pointer has no native capture; without this the drag aborts
// before it sets any state.
let restorePointerCapture = installPointerCapture();
beforeEach(() => {
  restorePointerCapture = installPointerCapture();
});
afterEach(() => restorePointerCapture());

const open = ["a", "b", "c", "d"].map((id) => tabFixture({ id, title: `Tab ${id}` }));

async function list(section: "today" | "pinned" = "today") {
  await page.viewport(400, 400);
  await tabs.init();
  const nodes: SidebarNodeView[] = open.map((tab) => ({
    id: tab.id,
    parent_id: null,
    section,
    kind: { type: "tab", tab_id: tab.id },
  }));
  emitNativeEvent("itemsChanged", {
    projection_revision: revision(Date.now()),
    profile: null,
    spaces: [],
    active_space_id: null,
    nodes,
    tabs: open,
    active: "a",
    split_group: null,
  });
  flushSync();
  const tree = sidebarTree(nodes, open);
  const screen = await render(TabList, {
    entries: tree[section],
    section,
    label: "Open tabs",
    splitting: false,
    onSelect: () => {},
  });
  const row = (id: string) =>
    screen.container.querySelector<HTMLElement>(`.browse-tab[data-astra-tab-id="${id}"]`)!;
  // The sidebar's scroller, whose room past the last row is still the list's.
  screen.container.setAttribute("data-tabs-drop", "");
  screen.container.style.height = "380px";
  return { row, screen };
}

function drag(handle: HTMLElement, to: { x: number; y: number }) {
  const from = handle.getBoundingClientRect();
  const start = { x: from.left + 20, y: from.top + from.height / 2 };
  const init = { bubbles: true, pointerId: 1, button: 0, buttons: 1, isPrimary: true };
  handle.dispatchEvent(
    new PointerEvent("pointerdown", { ...init, clientX: start.x, clientY: start.y }),
  );
  // Below the 9px threshold: a press, not yet a drag.
  handle.dispatchEvent(
    new PointerEvent("pointermove", { ...init, clientX: start.x, clientY: start.y + 8 }),
  );
  // The drag begins at the pointer's position when it crosses the threshold,
  // and measures travel from there: cross it 10px in, then go to the target.
  handle.dispatchEvent(
    new PointerEvent("pointermove", { ...init, clientX: start.x, clientY: start.y + 10 }),
  );
  handle.dispatchEvent(new PointerEvent("pointermove", { ...init, clientX: to.x, clientY: to.y }));
  return { init, handle };
}

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

test("dragging a row down its list opens a slot and drops it there", async () => {
  const { row } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const target = row("c").getBoundingClientRect();
  const { init } = drag(handle, { x: target.left + 20, y: target.bottom - 4 });
  await frame();

  // The row waits in the slot its drop would take, a card of it is with the
  // pointer, and the rows it passed have moved up to make room.
  expect(row("a").hasAttribute("data-lifted")).toBe(true);
  expect(row("a").style.transform).toContain("translateY(");
  expect(row("b").style.transform).toContain("translateY(-");
  expect(row("c").style.transform).toContain("translateY(-");
  expect(row("d").style.transform).toBe("");
  expect(document.querySelector(".drag-card")).not.toBeNull();

  handle.dispatchEvent(
    new PointerEvent("pointerup", {
      ...init,
      clientX: target.left + 20,
      clientY: target.bottom - 4,
    }),
  );
  await expect.poll(() => native.setEssential.mock.calls.length).toBe(1);
  expect(native.setEssential).toHaveBeenCalledWith("a", false, "d");
  expect(native.split).not.toHaveBeenCalled();
});

test("dragging a tab onto the middle of another tab opens both in a split", async () => {
  const { row } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  // The last row does not move during this drag, so its centre is still the
  // row under the pointer at release.
  const target = row("d").getBoundingClientRect();
  const to = { x: target.left + target.width / 2, y: target.top + target.height / 2 };
  const { init } = drag(handle, to);
  await frame();
  handle.dispatchEvent(new PointerEvent("pointerup", { ...init, clientX: to.x, clientY: to.y }));
  await expect.poll(() => surfaces.splitOpen.mock.calls).toEqual([["a", "d"]]);
  expect(native.setEssential).not.toHaveBeenCalled();
});

test("a tab held over another splits with the row it was pointed at, not the lifted one", async () => {
  const { row } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const target = row("d").getBoundingClientRect();
  const to = { x: target.left + target.width / 2, y: target.top + target.height / 2 };
  const { init } = drag(handle, to);
  // Once the slide has finished the lifted row waits in the target's slot and
  // the rows it passed have moved: a hit test of the point names the dragged
  // row itself.
  await expect.poll(() => row("a").getBoundingClientRect().top).toBeGreaterThan(target.top - 1);
  handle.dispatchEvent(new PointerEvent("pointerup", { ...init, clientX: to.x, clientY: to.y }));
  await expect.poll(() => surfaces.splitOpen.mock.calls).toEqual([["a", "d"]]);
  expect(native.setEssential).not.toHaveBeenCalled();
});

test("letting go where it started moves nothing and puts every row back", async () => {
  const { row } = await list();
  const handle = row("b").querySelector<HTMLElement>(".tab-open")!;
  const home = row("b").getBoundingClientRect();
  const { init } = drag(handle, { x: home.left + 20, y: home.top + home.height / 2 + 4 });
  await frame();
  handle.dispatchEvent(
    new PointerEvent("pointerup", { ...init, clientX: home.left + 20, clientY: home.top + 20 }),
  );
  expect(native.setEssential).not.toHaveBeenCalled();
  await expect.poll(() => row("b").hasAttribute("data-lifted")).toBe(false);
  await expect.poll(() => row("b").style.transform).toBe("");
});

test("letting go in the room below the last row drops the tab at the end", async () => {
  const { row, screen } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const room = screen.container.getBoundingClientRect();
  const to = { x: room.left + 40, y: room.bottom - 8 };
  const { init } = drag(handle, to);
  await frame();
  expect(row("b").style.transform).toContain("translateY(-");
  expect(row("d").style.transform).toContain("translateY(-");

  handle.dispatchEvent(new PointerEvent("pointerup", { ...init, clientX: to.x, clientY: to.y }));
  await expect.poll(() => native.setEssential.mock.calls.length).toBe(1);
  expect(native.setEssential).toHaveBeenCalledWith("a", false, null);
});

test("a first move that jumps to the room below the last row still drops at the end", async () => {
  const { row, screen } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const start = handle.getBoundingClientRect();
  const room = screen.container.getBoundingClientRect();
  const to = { x: start.left + 20, y: room.bottom - 8 };
  const init = { bubbles: true, pointerId: 1, button: 0, buttons: 1, isPrimary: true };
  handle.dispatchEvent(
    new PointerEvent("pointerdown", {
      ...init,
      clientX: start.left + 20,
      clientY: start.top + start.height / 2,
    }),
  );
  // One move carries the pointer all the way past the last row. The row keeps
  // the grip it was pressed at, so it lands on the last slot rather than
  // staying where the drag crossed its threshold.
  handle.dispatchEvent(new PointerEvent("pointermove", { ...init, clientX: to.x, clientY: to.y }));
  await frame();
  handle.dispatchEvent(new PointerEvent("pointerup", { ...init, clientX: to.x, clientY: to.y }));
  await expect.poll(() => native.setEssential.mock.calls.length).toBe(1);
  expect(native.setEssential).toHaveBeenCalledWith("a", false, null);
});

test("a move the row never sees still steers the drag past the last row", async () => {
  const { row, screen } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const start = handle.getBoundingClientRect();
  const room = screen.container.getBoundingClientRect();
  const to = { x: start.left + 20, y: room.bottom - 8 };
  const init = { bubbles: true, pointerId: 1, button: 0, buttons: 1, isPrimary: true };
  handle.dispatchEvent(
    new PointerEvent("pointerdown", {
      ...init,
      clientX: start.left + 20,
      clientY: start.top + start.height / 2,
    }),
  );
  handle.dispatchEvent(
    new PointerEvent("pointermove", {
      ...init,
      clientX: start.left + 20,
      clientY: start.top + start.height / 2 + 12,
    }),
  );
  // Past the last row the pointer is off the row; the window still follows it.
  window.dispatchEvent(new PointerEvent("pointermove", { ...init, clientX: to.x, clientY: to.y }));
  await frame();
  window.dispatchEvent(
    new PointerEvent("pointerup", { ...init, buttons: 0, clientX: to.x, clientY: to.y }),
  );
  await expect.poll(() => native.setEssential.mock.calls.length).toBe(1);
  expect(native.setEssential).toHaveBeenCalledWith("a", false, null);
});

test("another pointer neither steers the drag nor ends it", async () => {
  const { row } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const target = row("c").getBoundingClientRect();
  const to = { x: target.left + 20, y: target.bottom - 4 };
  const { init } = drag(handle, to);
  await frame();
  const held = {
    dragged: row("a").style.transform,
    passed: row("b").style.transform,
  };
  expect(held.dragged).toContain("translateY(");

  // A second finger holds the button while moving elsewhere, a pen hovers
  // with no button at all, and the second finger lifts.
  const foreignMove = {
    bubbles: true,
    button: 0,
    clientX: 8,
    clientY: 380,
    isPrimary: false,
  };
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      ...foreignMove,
      pointerId: 2,
      pointerType: "touch",
      buttons: 1,
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      ...foreignMove,
      pointerId: 3,
      pointerType: "pen",
      buttons: 0,
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", {
      ...foreignMove,
      pointerId: 2,
      pointerType: "touch",
      buttons: 0,
    }),
  );
  await frame();

  expect(row("a").style.transform).toBe(held.dragged);
  expect(row("b").style.transform).toBe(held.passed);
  expect(document.querySelector(".drag-card")).not.toBeNull();
  expect(native.setEssential).not.toHaveBeenCalled();

  // The pointer that pressed still lands the drop where it was held.
  handle.dispatchEvent(new PointerEvent("pointerup", { ...init, clientX: to.x, clientY: to.y }));
  await expect.poll(() => native.setEssential.mock.calls.length).toBe(1);
  expect(native.setEssential).toHaveBeenCalledWith("a", false, "d");
});

test("a tab carried out of its list shows a card with its title, and the far half of the last row means after it", async () => {
  const { row } = await list("pinned");
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const last = row("d").getBoundingClientRect();
  const upper = { x: last.left + 40, y: last.top + 4 };
  const { init } = drag(handle, upper);
  await frame();
  const card = document.querySelector<HTMLElement>(".drag-card");
  expect(card?.textContent).toContain("Tab a");
  const held = card!.getBoundingClientRect();
  expect(held.left).toBeGreaterThanOrEqual(0);
  expect(held.top).toBeGreaterThanOrEqual(0);

  handle.dispatchEvent(
    new PointerEvent("pointerup", { ...init, clientX: upper.x, clientY: upper.y }),
  );
  await expect.poll(() => native.setEssential.mock.calls.length).toBe(1);
  expect(native.setEssential).toHaveBeenLastCalledWith("a", false, "d");

  const lower = { x: last.left + 40, y: last.bottom - 4 };
  drag(handle, lower);
  await frame();
  handle.dispatchEvent(
    new PointerEvent("pointerup", { ...init, clientX: lower.x, clientY: lower.y }),
  );
  await expect.poll(() => native.setEssential.mock.calls.length).toBe(2);
  expect(native.setEssential).toHaveBeenLastCalledWith("a", false, null);
});

test("a release the row never sees still drops the card", async () => {
  const { row } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const home = row("a").getBoundingClientRect();
  const { init } = drag(handle, { x: home.left + 20, y: home.top + home.height / 2 });
  await frame();
  expect(document.querySelector(".drag-card")).not.toBeNull();

  // The row the gesture captured can be rebuilt mid-drag, so its release is
  // never delivered there. The window still gets it: no card may survive it.
  window.dispatchEvent(
    new PointerEvent("pointerup", {
      ...init,
      clientX: home.left + 20,
      clientY: home.top + home.height / 2,
    }),
  );
  await expect.poll(() => document.querySelector(".drag-card")).toBeNull();
});

test("a lost capture drops the card with the row", async () => {
  const { row } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const home = row("a").getBoundingClientRect();
  drag(handle, { x: home.left + 20, y: home.top + home.height / 2 });
  await frame();
  expect(document.querySelector(".drag-card")).not.toBeNull();

  handle.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 }));
  await expect.poll(() => document.querySelector(".drag-card")).toBeNull();
});

test("a fresh press clears a card left by a gesture that never ended", async () => {
  const { row } = await list();
  const first = row("a").querySelector<HTMLElement>(".tab-open")!;
  const home = row("a").getBoundingClientRect();
  drag(first, { x: home.left + 20, y: home.top + home.height / 2 });
  await frame();
  expect(document.querySelector(".drag-card")).not.toBeNull();

  // The pointer is pressed again without the previous release ever arriving.
  // That press owns a new gesture; the orphaned card must not follow it.
  const next = row("b").getBoundingClientRect();
  const second = row("b").querySelector<HTMLElement>(".tab-open")!;
  second.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      pointerId: 2,
      button: 0,
      isPrimary: true,
      clientX: next.left + 20,
      clientY: next.top + next.height / 2,
    }),
  );
  await expect.poll(() => document.querySelector(".drag-card")).toBeNull();
});

test("Escape abandons a carry without dropping it", async () => {
  const { row } = await list();
  const handle = row("a").querySelector<HTMLElement>(".tab-open")!;
  const home = row("a").getBoundingClientRect();
  drag(handle, { x: home.left + 20, y: home.top + home.height / 2 });
  await frame();
  expect(document.querySelector(".drag-card")).not.toBeNull();

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.poll(() => document.querySelector(".drag-card")).toBeNull();
  expect(native.setEssential).not.toHaveBeenCalled();
});
