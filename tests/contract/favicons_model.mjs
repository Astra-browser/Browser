#!/usr/bin/env node
// Favicons contract: the host turns a stored favicon into the one raster form
// the chrome UI accepts (32x32 RGBA, base64) and announces it as
// `favicons-changed`; the tab model carries only the reference.
//
// The live Places backend is exercised in the shell; here the seam is the
// injectable backend, so the pure pipeline can be tested without an image
// decoder or a database.
//
// Usage: node tests/contract/favicons_model.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, UI, check, passed, failed } from "./lib/harness.mjs";

const {
  Favicons,
  originOf,
  revisionOf,
  encodeRgba,
  __setFaviconBackend,
  __setFaviconEventSink,
  __resetFaviconsForTests,
  __fetchIconSource,
  SOURCE_CLOSED,
} = await import(pathToFileURL(path.join(HOST, "Favicons.sys.mjs")).href);
const TabsMod = await import(pathToFileURL(path.join(HOST, "Tabs.sys.mjs")).href);
const NavMod = await import(pathToFileURL(path.join(HOST, "Navigation.sys.mjs")).href);

const SIDE = 32;
const RASTER_LENGTH = SIDE * SIDE * 4;
const BASE64_LENGTH = Math.ceil(RASTER_LENGTH / 3) * 4;
const URL = "https://astra.example/docs/page?q=1";

/** A deterministic RGBA buffer: enough variety to tell two icons apart. */
function raster(seed = 0) {
  const bytes = new Uint8ClampedArray(RASTER_LENGTH);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (index * 31 + seed * 97) % 256;
  }
  return bytes;
}

// === Pure helpers ==========================================================
{
  check("an https origin drops the path", originOf("https://astra.example/a/b?c") === "https://astra.example");
  check("a non-default port stays in the origin", originOf("https://astra.example:8443/a") === "https://astra.example:8443");
  check("a default port is normalised away", originOf("https://astra.example:443/a") === "https://astra.example");
  check("http is its own origin", originOf("http://astra.example:80/a") === "http://astra.example");
  check("an unparseable address has no origin", originOf("not a url") === "");
  check("a non-http origin is not a site", originOf("about:blank") === "");

  check("the same pixels hash the same", revisionOf(raster(1)) === revisionOf(raster(1)));
  check("different pixels hash differently", revisionOf(raster(1)) !== revisionOf(raster(2)));
  check("a revision is short hex", /^[0-9a-f]{16}$/u.test(revisionOf(raster(0))));
  check("base64 matches the UI's expected length", encodeRgba(raster(0)).length === BASE64_LENGTH);
  check("base64 round-trips the bytes", Buffer.from(encodeRgba(raster(3)), "base64").equals(Buffer.from(raster(3))));
}

// === No backend (the Node default): nothing is invented ====================
{
  __resetFaviconsForTests();
  check("no store resolves no icon", (await Favicons.resolve({ url: URL, doc: {} })) === null);
  check("no store refreshes nothing", (await Favicons.refresh({ url: URL, doc: {} })) === null);
  check("a missing document resolves no icon", (await Favicons.resolve({ url: URL })) === null);
}

// === A resolved icon: reference, raster, event =============================
const emitted = [];
__setFaviconEventSink((view) => emitted.push(view));
const reset = __setFaviconBackend({ raster: async () => raster(1) });

{
  const resolved = await Favicons.resolve({ url: URL, doc: {} });
  check("a stored icon resolves", !!resolved);
  check("the entry names the page origin", resolved.entry.origin === "https://astra.example");
  check("the entry carries a revision", /^[0-9a-f]{16}$/u.test(resolved.entry.revision));
  check("the entry carries exactly 32x32 RGBA", Buffer.from(resolved.entry.rgba, "base64").length === RASTER_LENGTH);
  check("the view targets chrome", resolved.surface === "chrome");
  check("the view names the default profile", resolved.profile_id === "default");

  const ref = await Favicons.refresh({ url: URL, doc: {} });
  check("refresh answers the tab's IconRef", ref.origin === resolved.entry.origin && ref.revision === resolved.entry.revision);
  check("refresh announced one event", emitted.length === 1);
  check("the event is a FaviconsView", emitted[0].surface === "chrome" && emitted[0].profile_id === "default" && Array.isArray(emitted[0].entries));
  check("the event carries one entry", emitted[0].entries.length === 1);
  check("the event entry has the wire shape", typeof emitted[0].entries[0].origin === "string" && typeof emitted[0].entries[0].revision === "string" && typeof emitted[0].entries[0].rgba === "string" && emitted[0].entries[0].rgba.length === BASE64_LENGTH);

  const again = await Favicons.resolve({ url: URL, doc: {} });
  check("the same pixels yield the same revision", again.entry.revision === resolved.entry.revision);
}

// === Raster validation ====================================================
{
  const bad = __setFaviconBackend({ raster: async () => new Uint8ClampedArray(16) });
  check("a short raster is refused", (await Favicons.resolve({ url: URL, doc: {} })) === null);
  bad();

  const throwing = __setFaviconBackend({
    raster: async () => {
      throw new Error("decode failed");
    },
  });
  check("a failing decoder answers null, not a throw", (await Favicons.resolve({ url: URL, doc: {} })) === null);
  throwing();

  const none = __setFaviconBackend({ raster: async () => null });
  check("no stored icon answers null", (await Favicons.resolve({ url: URL, doc: {} })) === null);
  none();
}

// === Publishing is defensive ==============================================
{
  emitted.length = 0;
  check("an empty view is not published", Favicons.publish(null) === false);
  check("a view without a raster is not published", Favicons.publish({ entry: { origin: "https://x.example" } }) === false);
  check("nothing reached the sink", emitted.length === 0);
}

// === The tab model carries the reference, not the pixels ==================
{
  TabsMod.__resetTabsForTests();
  await TabsMod.Tabs.create({ request_id: "f-1", url: URL });
  const id = (await TabsMod.Tabs.list({ request_id: "f-2" })).tabs[0].astra_tab_id;

  TabsMod.__applyExternalUpdate(id, { icon: { origin: "https://astra.example", revision: "0123456789abcdef" } });
  let view = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("the projection carries the icon ref", view.icon?.origin === "https://astra.example" && view.icon?.revision === "0123456789abcdef");

  TabsMod.__applyExternalUpdate(id, { icon: { origin: "", revision: "x" } });
  view = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("a malformed ref is ignored", view.icon?.origin === "https://astra.example");

  // A different origin is a different site: the old mark must not survive.
  TabsMod.__applyExternalUpdate(id, { url: "https://other.example/landing" });
  view = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("a navigation to another origin clears the icon", view.icon === null);

  TabsMod.__applyExternalUpdate(id, { icon: { origin: "https://other.example", revision: "fedcba9876543210" } });
  TabsMod.__applyExternalUpdate(id, { url: "https://other.example/next" });
  view = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("a same-origin navigation keeps the icon", view.icon?.revision === "fedcba9876543210");

  // Navigation.commit writes `tab.url` itself (a typed address), bypassing the
  // external-update path: the projection still must not keep a foreign mark.
  await NavMod.Navigation.loadURL({
    request_id: "f-4",
    astra_tab_id: id,
    url: "https://elsewhere.example/page",
  });
  view = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("a typed navigation to another origin projects no icon", view.icon === null);

  TabsMod.__applyExternalUpdate(id, { icon: null });
  view = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("an explicit null clears the icon", view.icon === null);

  const fresh = await TabsMod.Tabs.create({ request_id: "f-3", url: "https://blank.example/" });
  const freshView = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === fresh.astra_tab_id);
  check("a tab with no icon projects null", freshView.icon === null);
}

// === A hostile page body is bounded while it is consumed (F-031) ==================
{
  const LIMIT = 512 * 1024;
  const TOTAL = 8 * 1024 * 1024;
  const CHUNK = 64 * 1024;
  let produced = 0;
  let cancelled = false;
  let parsed = null;
  let textCalls = 0;

  const body = new ReadableStream({
    pull(controller) {
      if (produced >= TOTAL) {
        controller.close();
        return;
      }
      const size = Math.min(CHUNK, TOTAL - produced);
      produced += size;
      controller.enqueue(new Uint8Array(size).fill(0x41));
    },
    cancel() {
      cancelled = true;
    },
  });

  const win = {
    fetch: async (url) => {
      if (url.endsWith("/favicon.ico")) {
        return { ok: false };
      }
      return {
        ok: true,
        headers: { get: () => "text/html" },
        body,
        text: async () => {
          textCalls += 1;
          return "A".repeat(TOTAL);
        },
      };
    },
    URL: globalThis.URL,
    DOMParser: class {
      parseFromString(text) {
        parsed = text;
        return { querySelectorAll: () => [] };
      }
    },
    FileReader: class {},
  };

  const source = await __fetchIconSource(
    { defaultView: win },
    "https://hostile.example/page",
  );
  check("a hostile page yields no icon", source === null);
  check("the page body is streamed, never buffered whole", textCalls === 0);
  check("the page text stops at the HTML budget", parsed !== null && parsed.length <= LIMIT);
  check("the rest of the page body is cancelled", cancelled === true);
  check("the whole decoded body is never pulled", produced < TOTAL, `produced ${produced}`);
}

// === A page read that stalls is stopped by the request deadline (F-031) ===========
{
  let armedMs = null;
  let cleared = false;
  let aborted = false;
  let onAbort = null;

  class FakeAbortController {
    constructor() {
      this.signal = {
        addEventListener: (_type, fn) => {
          onAbort = fn;
        },
        get aborted() {
          return aborted;
        },
      };
    }
    abort() {
      aborted = true;
      if (onAbort) onAbort();
    }
  }

  const win = {
    fetch: async (url, options) => {
      if (url.endsWith("/favicon.ico")) {
        return { ok: false };
      }
      return {
        ok: true,
        headers: { get: () => "text/html" },
        body: {
          getReader() {
            return {
              read() {
                return new Promise((_resolve, reject) => {
                  const fail = () => reject(new Error("aborted"));
                  if (options.signal.aborted) {
                    fail();
                    return;
                  }
                  options.signal.addEventListener("abort", fail);
                });
              },
              cancel: async () => {},
            };
          },
        },
      };
    },
    setTimeout: (fn, ms) => {
      armedMs = ms;
      globalThis.setTimeout(fn, 0);
      return 1;
    },
    clearTimeout: () => {
      cleared = true;
    },
    AbortController: FakeAbortController,
    URL: globalThis.URL,
    DOMParser: class {},
    FileReader: class {},
  };

  const source = await __fetchIconSource(
    { defaultView: win },
    "https://stall.example/page",
  );
  check("a stalled page read returns no icon", source === null);
  check("the page read arms the 10 s deadline", armedMs === 10_000);
  check("the deadline aborts the request", aborted === true);
  check("the deadline timer is cleared", cleared === true);
}

// === A normal page still parses through the bounded read ==================
{
  const page = '<html><head><link rel="icon" href="/tiny.png"></head></html>';
  const parsed = [];
  const win = {
    fetch: async (url) => {
      if (url.endsWith("/favicon.ico") || url.endsWith("/tiny.png")) {
        return { ok: false };
      }
      return {
        ok: true,
        headers: { get: () => "text/html" },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(page));
            controller.close();
          },
        }),
      };
    },
    URL: globalThis.URL,
    DOMParser: class {
      parseFromString(text) {
        parsed.push(text);
        return {
          querySelectorAll: () => [
            {
              getAttribute(name) {
                return name === "rel" ? "icon" : name === "href" ? "/tiny.png" : null;
              },
            },
          ],
        };
      }
    },
    FileReader: class {},
  };

  await __fetchIconSource({ defaultView: win }, "https://small.example/page");
  check("a small page is parsed intact", parsed.length === 1 && parsed[0] === page);
}

// === A hostile page cannot multiply icon reads (F-032) ===================
// The scanner measured 1000 declared icons causing 1000 full 1.1 MiB downloads
// (1.1 GB of wire and working set). The module owns one cumulative budget and
// one candidate limit per page; these numbers are the contract, so widening
// either one fails here.
{
  const ICON_BYTE_LIMIT = 1_000_000;
  const ICON_TOTAL_BUDGET = 2_000_000;
  const ICON_CANDIDATE_LIMIT = 8;
  const CHUNK = 16 * 1024;

  const hostilePage = (hrefs) =>
    `<html><head>${hrefs.map((href) => `<link rel="icon" href="${href}">`).join("")}</head></html>`;

  /** A window whose icon responses stream `size` bytes of junk. */
  const hostileWindow = (pageHtml, size) => {
    const stats = { fetches: 0, iconFetches: 0, produced: 0, cancelled: 0 };
    const win = {
      fetch: async (url) => {
        stats.fetches += 1;
        if (url.endsWith("/favicon.ico")) {
          return { ok: false };
        }
        if (url === "https://hostile.example/page") {
          return {
            ok: true,
            headers: { get: () => "text/html; charset=utf-8" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(pageHtml));
                controller.close();
              },
            }),
          };
        }
        stats.iconFetches += 1;
        return {
          ok: true,
          headers: { get: () => "image/png" },
          async blob() {
            stats.produced += size;
            return { size };
          },
          body: {
            getReader() {
              let given = 0;
              return {
                async read() {
                  if (given >= size) {
                    return { done: true, value: undefined };
                  }
                  const length = Math.min(CHUNK, size - given);
                  given += length;
                  stats.produced += length;
                  return { done: false, value: new Uint8Array(length) };
                },
                async cancel() {
                  stats.cancelled += 1;
                },
              };
            },
          },
        };
      },
      URL: globalThis.URL,
      DOMParser: class {
        parseFromString() {
          return {
            querySelectorAll: () => {
              const hrefs = [...pageHtml.matchAll(/href="([^"]+)"/gu)].map(
                (match) => match[1],
              );
              return hrefs.map((href) => ({
                getAttribute(name) {
                  return name === "rel" ? "icon" : name === "href" ? href : null;
                },
              }));
            },
          };
        }
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };
    return { win, stats };
  };

  // A page that declares a thousand icons is capped even when no candidate
  // returns a body, so the byte budget cannot mask the candidate limit.
  {
    const hrefs = Array.from({ length: 1000 }, (_, index) => `/declared-${index}.png`);
    const stats = { iconFetches: 0 };
    const win = {
      fetch: async (url) => {
        if (url.endsWith("/favicon.ico")) {
          return { ok: false };
        }
        if (url === "https://many.example/page") {
          return {
            ok: true,
            headers: { get: () => "text/html" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    hrefs.map((href) => `<link rel="icon" href="${href}">`).join(""),
                  ),
                );
                controller.close();
              },
            }),
          };
        }
        stats.iconFetches += 1;
        return { ok: true, headers: { get: () => "text/html" } };
      },
      URL: globalThis.URL,
      DOMParser: class {
        parseFromString() {
          return {
            querySelectorAll: () =>
              hrefs.map((href) => ({
                getAttribute(name) {
                  return name === "rel" ? "icon" : name === "href" ? href : null;
                },
              })),
          };
        }
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };

    await __fetchIconSource({ defaultView: win }, "https://many.example/page");
    check(
      "F-032: exactly eight candidates are attempted when none is readable",
      stats.iconFetches === ICON_CANDIDATE_LIMIT,
      `iconFetches ${stats.iconFetches}`,
    );
  }

  {
    const hrefs = Array.from({ length: 1000 }, (_, index) => `/icon-${index}.png`);
    const { win, stats } = hostileWindow(hostilePage(hrefs), 1_100_000);
    const source = await __fetchIconSource(
      { defaultView: win },
      "https://hostile.example/page",
    );
    check("F-032: a hostile page yields no icon", source === null);
    check(
      "F-032: at most eight declared candidates are attempted",
      stats.iconFetches <= ICON_CANDIDATE_LIMIT,
      `iconFetches ${stats.iconFetches}`,
    );
    check(
      "F-032: no more than page plus candidates is fetched",
      stats.fetches <= 2 + ICON_CANDIDATE_LIMIT,
      `fetches ${stats.fetches}`,
    );
    check(
      "F-032: candidate reads stop inside the cumulative budget",
      stats.produced <= ICON_TOTAL_BUDGET + 2 * CHUNK,
      `produced ${stats.produced}`,
    );
    check("F-032: an overflowing icon body is cancelled", stats.cancelled > 0);
  }

  {
    const hrefs = Array.from({ length: 1000 }, () => "/same.png");
    const { win, stats } = hostileWindow(hostilePage(hrefs), 4_000_000);
    await __fetchIconSource({ defaultView: win }, "https://hostile.example/page");
    check(
      "F-032: one repeated href is fetched once",
      stats.iconFetches === 1,
      `iconFetches ${stats.iconFetches}`,
    );
  }

  {
    const { win, stats } = hostileWindow(
      hostilePage(["/huge.png"]),
      5_000_000,
    );
    const source = await __fetchIconSource(
      { defaultView: win },
      "https://hostile.example/page",
    );
    check("F-032: an icon over the per-icon limit is refused", source === null);
    check(
      "F-032: an oversized icon is never pulled whole",
      stats.produced <= ICON_BYTE_LIMIT + 2 * CHUNK,
      `produced ${stats.produced}`,
    );
  }

  // The base rejected only a blob larger than 1,000,000, so a body that ends
  // exactly at the cap is a valid icon and must stay accepted.
  {
    const at = hostileWindow(hostilePage(["/exact.png"]), ICON_BYTE_LIMIT);
    const source = await __fetchIconSource(
      { defaultView: at.win },
      "https://hostile.example/page",
    );
    check("F-032: an icon ending exactly at the byte limit is accepted", typeof source === "string");

    const over = hostileWindow(hostilePage(["/over.png"]), ICON_BYTE_LIMIT + 1);
    const refused = await __fetchIconSource(
      { defaultView: over.win },
      "https://hostile.example/page",
    );
    check("F-032: one byte past the limit is refused", refused === null);
  }

  // A body that throws mid-stream still spends the bytes it delivered, or a
  // hostile stream could refill the budget for free.
  {
    const CHUNK_BYTES = 400_000;
    const stats = { fetches: 0, produced: 0 };
    const win = {
      fetch: async (url) => {
        stats.fetches += 1;
        if (url.endsWith("/favicon.ico")) {
          return { ok: false };
        }
        if (url === "https://throwing.example/page") {
          return {
            ok: true,
            headers: { get: () => "text/html" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    Array.from({ length: 50 }, (_, index) => `<link rel="icon" href="/t-${index}.png">`).join(""),
                  ),
                );
                controller.close();
              },
            }),
          };
        }
        return {
          ok: true,
          headers: { get: () => "image/png" },
          body: {
            getReader() {
              let given = 0;
              return {
                async read() {
                  if (given === 0) {
                    given += CHUNK_BYTES;
                    stats.produced += CHUNK_BYTES;
                    return { done: false, value: new Uint8Array(CHUNK_BYTES) };
                  }
                  throw new Error("stream reset");
                },
                async cancel() {},
              };
            },
          },
        };
      },
      URL: globalThis.URL,
      DOMParser: class {
        parseFromString() {
          return {
            querySelectorAll: () =>
              Array.from({ length: 50 }, (_, index) => ({
                getAttribute(name) {
                  return name === "rel" ? "icon" : name === "href" ? `/t-${index}.png` : null;
                },
              })),
          };
        }
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };

    await __fetchIconSource({ defaultView: win }, "https://throwing.example/page");
    check(
      "F-032: a throwing body is charged against the budget",
      stats.produced <= ICON_TOTAL_BUDGET,
      `produced ${stats.produced}`,
    );
    check(
      "F-032: no candidate is fetched once the budget is spent",
      stats.fetches <= 2 + Math.ceil(ICON_TOTAL_BUDGET / CHUNK_BYTES),
      `fetches ${stats.fetches}`,
    );
  }

  // The window closing between candidates ends the job.
  {
    const state = { closed: false, iconFetches: 0 };
    const win = {
      get closed() {
        return state.closed;
      },
      fetch: async (url) => {
        if (url.endsWith("/favicon.ico")) {
          return { ok: false };
        }
        if (url === "https://leaving.example/page") {
          state.closed = true;
          return {
            ok: true,
            headers: { get: () => "text/html" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('<link rel="icon" href="/a.png"><link rel="icon" href="/b.png">'),
                );
                controller.close();
              },
            }),
          };
        }
        state.iconFetches += 1;
        return { ok: true, headers: { get: () => "image/png" }, body: null };
      },
      URL: globalThis.URL,
      DOMParser: class {
        parseFromString() {
          return {
            querySelectorAll: () => [
              {
                getAttribute(name) {
                  return name === "rel" ? "icon" : name === "href" ? "/a.png" : null;
                },
              },
            ],
          };
        }
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };

    const source = await __fetchIconSource({ defaultView: win }, "https://leaving.example/page");
    check(
      "F-032: a closed window reports a closed source, not a miss",
      source === SOURCE_CLOSED,
    );
    check("F-032: a closed window fetches no candidate", state.iconFetches === 0);
  }

  // The window can close while the last candidate is in flight; its rejection
  // must still be a closure, not a cacheable miss.
  {
    const state = { closed: false };
    const win = {
      get closed() {
        return state.closed;
      },
      fetch: async (url) => {
        if (url.endsWith("/favicon.ico")) {
          return { ok: false };
        }
        if (url === "https://late.example/page") {
          return {
            ok: true,
            headers: { get: () => "text/html" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('<link rel="icon" href="/late.png">'),
                );
                controller.close();
              },
            }),
          };
        }
        state.closed = true;
        return { ok: false };
      },
      URL: globalThis.URL,
      DOMParser: class {
        parseFromString() {
          return {
            querySelectorAll: () => [
              {
                getAttribute(name) {
                  return name === "rel" ? "icon" : name === "href" ? "/late.png" : null;
                },
              },
            ],
          };
        }
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };

    const source = await __fetchIconSource({ defaultView: win }, "https://late.example/page");
    check(
      "F-032: a window closing on the last candidate is still a closure",
      source === SOURCE_CLOSED,
    );
  }
}

// === An acceptable icon still decodes through the bounded read ============
{
  const icon = new Uint8Array(300);
  for (let index = 0; index < icon.length; index += 1) {
    icon[index] = index % 251;
  }
  const page =
    '<html><head><link rel="icon" href="/small.png"></head></html>';
  const win = {
    fetch: async (url) => {
      if (url.endsWith("/favicon.ico")) {
        return { ok: false };
      }
      if (url === "https://small.example/page") {
        return {
          ok: true,
          headers: { get: () => "text/html; charset=utf-8" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(page));
              controller.close();
            },
          }),
        };
      }
      return {
        ok: true,
        headers: { get: () => "image/png; charset=binary" },
        async blob() {
          return { size: icon.length, type: "image/png" };
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(icon);
            controller.close();
          },
        }),
      };
    },
    URL: globalThis.URL,
    FileReader: class {
      readAsDataURL() {
        this.result = `data:image/png;base64,${Buffer.from(icon).toString("base64")}`;
        queueMicrotask(() => this.onload());
      }
    },
    DOMParser: class {
      parseFromString() {
        return {
          querySelectorAll: () => [
            {
              getAttribute(name) {
                return name === "rel" ? "icon" : name === "href" ? "/small.png" : null;
              },
            },
          ],
        };
      }
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  const source = await __fetchIconSource(
    { defaultView: win },
    "https://small.example/page",
  );
  check("F-032: a small declared icon is accepted", typeof source === "string");
  check(
    "F-032: the accepted icon is a typed data URL",
    typeof source === "string" && source.startsWith("data:image/png;base64,"),
  );
  check(
    "F-032: the accepted icon round-trips the response bytes",
    typeof source === "string" &&
      Buffer.from(source.slice("data:image/png;base64,".length), "base64").equals(Buffer.from(icon)),
  );
}

// === A body that cannot be streamed is refused, not buffered ==============
{
  let blobCalls = 0;
  const page = '<html><head><link rel="icon" href="/opaque.png"></head></html>';
  const win = {
    fetch: async (url) => {
      if (url.endsWith("/favicon.ico")) {
        return { ok: false };
      }
      if (url === "https://opaque.example/page") {
        return {
          ok: true,
          headers: { get: () => "text/html" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(page));
              controller.close();
            },
          }),
        };
      }
      return {
        ok: true,
        headers: { get: () => "image/png" },
        async blob() {
          blobCalls += 1;
          return { size: 16 };
        },
      };
    },
    URL: globalThis.URL,
    DOMParser: class {
      parseFromString() {
        return {
          querySelectorAll: () => [
            {
              getAttribute(name) {
                return name === "rel" ? "icon" : name === "href" ? "/opaque.png" : null;
              },
            },
          ],
        };
      }
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  const source = await __fetchIconSource(
    { defaultView: win },
    "https://opaque.example/page",
  );
  check("F-032: an unbounded icon body is refused", source === null);
  check("F-032: the icon is never buffered as a blob", blobCalls === 0);
}

// === F-030: a fallback request carries no space identity ===================
// The fallback fetches from the chrome window, whose origin attributes are the
// default space's. With credentials "include" a page visited in an isolated
// space is fetched with the default container's cookies, so the site can tie
// the isolated visit to that identity. A favicon needs no cookie, so every
// fallback request has to reach the wire anonymous.
{
  const DEFAULT_COOKIE = "sid=default-space";
  const requests = [];

  /** A chrome window whose fetch attaches the default space's cookie unless the
   *  request is anonymous, and a referrer unless the request suppresses it. */
  const win = {
    fetch: async (url, options = {}) => {
      requests.push({
        url,
        cookie: options.credentials === "omit" ? null : DEFAULT_COOKIE,
        referrer: options.referrerPolicy === "no-referrer" ? "" : "chrome://astra/",
      });
      if (url.endsWith("/favicon.ico")) {
        return { ok: false };
      }
      if (url === "https://isolated.example/page") {
        return {
          ok: true,
          headers: { get: () => "text/html" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('<link rel="icon" href="/space-icon.png">'),
              );
              controller.close();
            },
          }),
        };
      }
      return {
        ok: true,
        headers: { get: () => "image/png" },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(300));
            controller.close();
          },
        }),
      };
    },
    URL: globalThis.URL,
    DOMParser: class {
      parseFromString() {
        return {
          querySelectorAll: () => [
            {
              getAttribute(name) {
                return name === "rel" ? "icon" : name === "href" ? "/space-icon.png" : null;
              },
            },
          ],
        };
      }
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  const source = await __fetchIconSource(
    { defaultView: win },
    "https://isolated.example/page",
  );
  check("F-030: the isolated page still resolves its icon", typeof source === "string");
  check(
    "F-030: the conventional icon, the page and the declared icon are all requested",
    requests.length === 3,
    `requests ${requests.length}`,
  );
  check(
    "F-030: no fallback request carries a cookie",
    requests.every((request) => request.cookie === null),
    `cookies sent to ${requests.filter((request) => request.cookie !== null).map((request) => request.url).join(", ")}`,
  );
  check(
    "F-030: no fallback request carries a referrer",
    requests.every((request) => request.referrer === ""),
    `referrer sent to ${requests.filter((request) => request.referrer !== "").map((request) => request.url).join(", ")}`,
  );
}

reset();
__resetFaviconsForTests();
console.log(`\nfavicons_model: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
