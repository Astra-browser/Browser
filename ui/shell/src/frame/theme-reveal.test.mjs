import { test } from "node:test";
import assert from "node:assert/strict";
import { createThemeReveal } from "./theme-reveal.js";

function fixture() {
  const pending = [],
    layers = [],
    listeners = new Set();
  const root = { appendChild: (layer) => layers.push(layer) };
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    DOMRect: class {},
    matchMedia: () => ({ matches: false }),
    setTimeout,
    clearTimeout,
    addEventListener: () => listeners.add("resize"),
    removeEventListener: () => listeners.delete("resize"),
    browsingContext: {
      currentWindowGlobal: {
        drawSnapshot: () => new Promise((resolve) => pending.push(resolve)),
      },
    },
    document: {
      createElementNS: () => ({
        width: 0,
        height: 0,
        style: {},
        getContext: () => ({ drawImage() {} }),
        setAttribute() {},
        remove() {
          this.removed = true;
        },
        animate() {
          return { finished: new Promise(() => {}), cancel() {} };
        },
      }),
    },
  };
  const bitmap = () => ({
    width: 1200,
    height: 800,
    closed: false,
    close() {
      this.closed = true;
    },
  });
  return {
    win,
    root,
    pending,
    layers,
    listeners,
    bitmap,
    reveal: createThemeReveal(win, root),
  };
}

test("a superseded capture is closed and cannot overwrite the latest theme", async () => {
  const f = fixture(),
    first = f.reveal.prepare(20, 700, false),
    second = f.reveal.prepare(20, 700, false);
  const old = f.bitmap();
  f.pending[0](old);
  assert.equal(await first, false);
  assert.equal(old.closed, true);
  assert.equal(f.layers.length, 0);
  const current = f.bitmap();
  f.pending[1](current);
  assert.equal(await second, true);
  assert.equal(current.closed, true);
  assert.equal(f.layers.length, 1);
  f.reveal.dispose();
  assert.equal(f.layers[0].removed, true);
  assert.equal(f.listeners.size, 0);
});

test("reduced motion performs no capture and owns no resize listener", async () => {
  const f = fixture();
  assert.equal(await f.reveal.prepare(10, 10, true), true);
  assert.equal(f.pending.length, 0);
  assert.equal(f.listeners.size, 0);
  f.reveal.dispose();
});

test("window teardown rejects a late snapshot and frees its pixels", async () => {
  const f = fixture(),
    request = f.reveal.prepare(10, 10, false);
  f.reveal.dispose();
  const bitmap = f.bitmap();
  f.pending[0](bitmap);
  assert.equal(await request, false);
  assert.equal(bitmap.closed, true);
  assert.equal(f.layers.length, 0);
});
