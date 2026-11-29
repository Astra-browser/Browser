"""Shared readiness wait for live probes (#39).

A probe that boots the dev build and then reads the app frame is racing the
app's startup. Under a loaded serial run the frame mounts later than any fixed
sleep, so a check reads an empty row list or an unlaid-out deck and the same
probe passes minutes later in an isolated run.

Inject `PRELUDE` into an async script and poll instead of sleeping:

    const doc = await __astraReady();              // frame booted, root drawn
    await __astraReadyRows(doc, ".browse-tab", 2); // the rows about to be read
    await __astraSettled(() => widths());          // a layout value, twice

Every wait has a bounded timeout and throws on exhaustion, so a probe still
fails when the surface never arrives: readiness is not a longer sleep.
"""

PRELUDE = r"""
const __astraSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function __astraPoll(ms, fn) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) { /* not ready yet */ }
    await __astraSleep(100);
  }
  return null;
}

async function __astraReady(ms = 90000) {
  const frame = await __astraPoll(ms, () => {
    const shell = document.querySelector(".astra-frame");
    const booted = shell?.getAttribute("data-app-booted") === "true";
    const found = document.querySelector("iframe[data-astra-app-frame]");
    return booted && found ? found : null;
  });
  if (!frame) return null;
  return __astraPoll(ms, () => {
    const doc = frame.contentDocument;
    return doc && doc.querySelector("#root")?.children.length ? doc : null;
  });
}

async function __astraReadyRow(doc, selector, ms = 60000) {
  const row = await __astraPoll(ms, () => doc?.querySelector(selector));
  if (!row) throw new Error("readiness timeout: row " + selector);
  return row;
}

async function __astraReadyRows(doc, selector, count, ms = 60000) {
  const rows = await __astraPoll(ms, () => {
    const found = [...(doc?.querySelectorAll(selector) ?? [])];
    return found.length >= count ? found : null;
  });
  if (!rows) throw new Error("readiness timeout: " + count + " x " + selector);
  return rows;
}

async function __astraReadyDeck(ms = 60000) {
  const rect = await __astraPoll(ms, () => {
    const deck = document.getElementById("tabbrowser-tabbox");
    if (!deck) return null;
    const box = deck.getBoundingClientRect();
    return box.width > 200 && box.height > 200 ? box : null;
  });
  if (!rect) throw new Error("readiness timeout: the native deck never laid out");
  return rect;
}

async function __astraSettled(fn, ms = 30000) {
  let previous = null;
  const value = await __astraPoll(ms, () => {
    const next = JSON.stringify(fn());
    const settled = previous !== null && next === previous && next !== "null";
    previous = next;
    return settled ? JSON.parse(next) : null;
  });
  if (value === null) throw new Error("readiness timeout: value never settled");
  return value;
}
"""


def script(body):
    """An async-script body with the readiness prelude in front of it."""
    return PRELUDE + body
