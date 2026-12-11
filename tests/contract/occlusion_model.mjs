#!/usr/bin/env node
// Occlusion contract: the pure settle step and the per-window binding. A
// covered window is inert only after the settle delay; a reveal is immediate;
// one listener set and one timer are added per window and released together.
//
// Usage: node tests/contract/occlusion_model.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { HOST, ROOT, check, finish } from "./lib/harness.mjs";

const mod = await import(
  pathToFileURL(path.join(HOST, "Occlusion.sys.mjs")).href
);
const {
  OCCLUSION_SETTLE_MS,
  bindOcclusion,
  nextOcclusion,
  restoreFocus,
  windowCovered,
} = mod;

// --- pure settle -----------------------------------------------------------
{
  check("a visible window is never inert", nextOcclusion({}, 0, false).inert === false);
  const first = nextOcclusion({}, 1000, true);
  check("a covered window waits at first", first.inert === false && first.pending === true);
  check("the wait remembers when it started", first.since === 1000);
  const early = nextOcclusion(first, 1000 + OCCLUSION_SETTLE_MS - 1, true);
  check("the window stays awake just before the delay", early.inert === false && early.pending === true);
  const settled = nextOcclusion(first, 1000 + OCCLUSION_SETTLE_MS, true);
  check("the window becomes inert at the delay", settled.inert === true && settled.pending === false);
  check("settled state keeps the start instant", settled.since === 1000);
  const revealed = nextOcclusion(settled, 5000, false);
  check("a reveal is immediate and forgets the timer", revealed.inert === false && revealed.since === null && revealed.pending === false);
  const again = nextOcclusion(revealed, 6000, true);
  check("covering again starts a fresh wait", again.inert === false && again.since === 6000);
  const never = nextOcclusion({ inert: true, since: 0 }, 0, true);
  check("an already inert window needs no timer", never.inert === true && never.pending === false);
}

// --- covered signals -------------------------------------------------------
{
  const visible = { document: { hidden: false }, windowState: 0 };
  const hidden = { document: { hidden: true }, windowState: 0 };
  const minimized = { document: { hidden: false }, windowState: 2 };
  const occluded = {
    document: { hidden: false },
    windowState: 0,
    occlusionState: 2,
    OCCLUSION_STATE_VISIBLE: 1,
  };
  const onScreen = {
    document: { hidden: false },
    windowState: 0,
    occlusionState: 1,
    OCCLUSION_STATE_VISIBLE: 1,
  };
  check("a visible window is on screen", windowCovered(visible) === false);
  check("a hidden document is covered", windowCovered(hidden) === true);
  check("a minimized window is covered", windowCovered(minimized) === true);
  check("an occluded window is covered", windowCovered(occluded) === true);
  check("a visible occlusion state is on screen", windowCovered(onScreen) === false);
  check("a torn-down window reads as visible", windowCovered(null) === false);
}

// A covered window must not become the trigger for an automatic PiP player.
// Firefox only auto-opens one on occlusion when this pref is on; Astra leaves
// it at its shipping false and only enables the tab-switch variant.
{
  const cfg = fs.readFileSync(path.join(ROOT, "overlay", "astra", "mozilla.cfg"), "utf8");
  check(
    "occlusion never enables Firefox's occluded auto-PiP",
    !/enable-when-occluded\.enabled/u.test(cfg),
  );
}

// --- focus restoration ------------------------------------------------
{
  const connected = {
    isConnected: true,
    focused: 0,
    focus() {
      this.focused += 1;
    },
  };
  const disconnected = {
    isConnected: false,
    focused: 0,
    focus() {
      this.focused += 1;
    },
  };
  check("a connected element takes focus back", restoreFocus(connected) === true && connected.focused === 1);
  check(
    "a disconnected element is not focused",
    restoreFocus(disconnected) === false && disconnected.focused === 0,
  );
  check("no element leaves focus alone", restoreFocus(null) === false);
}

// --- binding: one listener set, one timer ---------------------------------
function fakeWindow({ hidden = false } = {}) {
  const listeners = new Map();
  const timers = [];
  const win = {
    hidden,
    now: 0,
    document: { hidden },
    windowState: 0,
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    setTimeout(fn, ms) {
      const entry = { fn, at: win.now + ms };
      timers.push(entry);
      return entry;
    },
    clearTimeout(entry) {
      const index = timers.indexOf(entry);
      if (index >= 0) timers.splice(index, 1);
    },
    listenerCount() {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
    advance(ms) {
      win.now += ms;
      for (const entry of [...timers]) {
        if (entry.at <= win.now) {
          const index = timers.indexOf(entry);
          if (index >= 0) timers.splice(index, 1);
          entry.fn();
        }
      }
    },
    setCovered(covered) {
      win.document.hidden = covered;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
    },
  };
  return { win, timers };
}

{
  const { win, timers } = fakeWindow();
  const applied = [];
  const release = bindOcclusion(win, {
    apply: (_target, inert) => applied.push(inert),
    now: () => win.now,
  });
  check("binding adds one listener per signal", win.listenerCount() === 5 + 1);
  check("a visible window applies nothing", applied.length === 0);

  win.setCovered(true);
  check("covering starts one timer", timers.length === 1);
  check("nothing is applied before the settle", applied.length === 0);
  win.advance(OCCLUSION_SETTLE_MS);
  check("the settle applies inert once", applied.join(",") === "true");
  check("no timer survives the settle", timers.length === 0);

  win.setCovered(false);
  check("a reveal restores immediately", applied.join(",") === "true,false");

  win.setCovered(true);
  const second = bindOcclusion(win, { apply: () => applied.push("duplicate") });
  check("a second mount returns the same binding", second === release);
  check("a second mount adds no listener", win.listenerCount() === 6);
  win.setCovered(false);

  win.setCovered(true);
  check("a fresh cover starts a timer", timers.length === 1);
  release();
  check("release removes every listener", win.listenerCount() === 0);
  check("release clears a pending timer", timers.length === 0);
  win.setCovered(true);
  check("a released binding never applies again", applied.at(-1) === false);
}

{
  const { win } = fakeWindow();
  const applied = [];
  const release = bindOcclusion(win, {
    apply: (_target, inert) => applied.push(inert),
    now: () => win.now,
  });
  win.setCovered(true);
  win.advance(OCCLUSION_SETTLE_MS);
  check("the binding is inert before release", applied.join(",") === "true");
  release();
  check("release restores an inert window", applied.join(",") === "true,false");
}

finish("occlusion_model");
