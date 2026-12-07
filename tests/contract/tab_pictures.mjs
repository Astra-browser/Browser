#!/usr/bin/env node
// Tab-picture contract: the unload path stores a bounded reduced picture, the
// projection carries it only while the tab is unloaded, and every release path
// (wake, close, navigation, private refusal) drops it.
//
// Usage: node tests/contract/tab_pictures.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, passed, failed } from "./lib/harness.mjs";

const hostModule = (name) => import(pathToFileURL(path.join(HOST, name)).href);
const {
  CAPTURE_DEADLINE_MS,
  DECODED_PICTURE_CAP,
  ENCODED_PICTURE_CAP,
  PICTURE_MAX_HEIGHT,
  PICTURE_MAX_WIDTH,
  PICTURE_QUALITY,
  PICTURE_SCALE,
  capturePicture,
  createPictureStore,
  pictureCaptureError,
  picturePixels,
  pictures,
  withDeadline,
} = await hostModule("TabPictures.sys.mjs");
const TabsMod = await hostModule("Tabs.sys.mjs");
const { Tabs, UNLOAD_PICTURE_TOKEN } = TabsMod;
const { settleState, unloadStep } = await hostModule("TabUnload.sys.mjs");
const { confirmedPicture } = await hostModule("Peek.sys.mjs");
const { __resetEventsForTests, eventsSince } = await hostModule("Events.sys.mjs");
const { Navigation } = await hostModule("Navigation.sys.mjs");

const PICTURE = (tag) => `data:image/jpeg;base64,${tag}`;

// === Size plan ==========================================================
{
  const wide = picturePixels(1920, 1080);
  check("a wide page is captured at a quarter scale", wide.width === Math.round(1920 * PICTURE_SCALE));
  check("the picture width never passes the cap", wide.width <= PICTURE_MAX_WIDTH);
  check("the picture keeps the page aspect", wide.height === Math.round(wide.width * (1080 / 1920)));
  check("the picture height never passes the cap", wide.height <= PICTURE_MAX_HEIGHT);
  const huge = picturePixels(8000, 6000);
  check("a huge page is clamped to the width cap", huge.width === PICTURE_MAX_WIDTH);
  check("a huge page is clamped to the height cap", huge.height <= PICTURE_MAX_HEIGHT);
  const tiny = picturePixels(0, 0);
  check("a missing size still plans a valid canvas", tiny.width >= 1 && tiny.height >= 1);
  check("the quality is the reduced JPEG setting", PICTURE_QUALITY === 0.7);
}

// === Bounded store ======================================================
{
  const store = createPictureStore({ encoded_cap: 4, decoded_cap: 2, byte_cap: 1024 });
  for (let index = 0; index < 10; index += 1) {
    store.put(`tab-${index}`, PICTURE(`p${index}`));
  }
  check("the encoded set is capped", store.stats().encoded === 4);
  check("the eviction counter records capped pictures", store.stats().evicted === 6);
  check("the newest picture survives eviction", store.get("tab-9") === PICTURE("p9"));
  check("the oldest picture was evicted", store.get("tab-5") === null);

  store.markDecoded("tab-9");
  store.markDecoded("tab-8");
  check("decoded pictures are tracked", store.stats().decoded === 2);
  store.markDecoded("tab-7");
  check("the decoded set is smaller and capped", store.stats().decoded === 2);
  check("an evicted decoded picture keeps its encoded copy", store.get("tab-7") === PICTURE("p7"));

  const tiny = createPictureStore({ encoded_cap: 8, decoded_cap: 8, byte_cap: 40 });
  tiny.put("a", PICTURE("aaaaaaaaaa"));
  tiny.put("b", PICTURE("bbbbbbbbbb"));
  check("the byte cap evicts whole pictures", tiny.stats().encoded_bytes <= 40);
  check("an over-size picture never stays", tiny.get("a") === null || tiny.get("b") === null);

  check("a non-image string is refused", tiny.put("c", "https://example/") === false);
  check("an empty id is refused", tiny.put("", PICTURE("x")) === false);
  tiny.clear();
  check("clear releases every picture", tiny.stats().encoded === 0 && tiny.stats().decoded === 0);
}

// === Capture deadline ===================================================
{
  const value = await withDeadline(Promise.resolve("ok"), 100);
  check("a fast capture returns its picture", value === "ok");

  const started = Date.now();
  const token = { cancelled: false };
  const expired = await withDeadline(new Promise(() => {}), 20, token);
  const elapsed = Date.now() - started;
  check("a hung capture resolves null at the deadline", expired === null);
  check("the deadline cancels late capture work", token.cancelled === true);
  check("the deadline is what ended the wait", elapsed < 1000 && elapsed >= 15);
  check("the default deadline is bounded", CAPTURE_DEADLINE_MS > 0 && CAPTURE_DEADLINE_MS <= 5000);
  const rejected = await withDeadline(Promise.reject(new Error("gone")), 100);
  check("a rejected capture resolves null", rejected === null);
}

// === Live capture shape (fake window/engine) =============================
{
  const canvas = {
    width: 0,
    height: 0,
    toDataURL: (type, quality) => {
      rendered = { width: canvas.width, height: canvas.height };
      return `data:${type};base64,q${quality}`;
    },
  };
  let rendered = null;
  const win = {
    document: { createElementNS: () => canvas },
    ChromeUtils: {
      importESModule: () => ({
        PageThumbs: { captureTabPreviewThumbnail: async () => true },
      }),
    },
  };
  let asked = 0;
  const browser = {
    browsingContext: {
      currentWindowGlobal: {
        getActor: () => ({
          sendQuery: async () => {
            asked += 1;
            return { width: 1920, height: 1080 };
          },
        }),
      },
    },
  };
  const picture = await capturePicture(win, browser);
  check("capture asks the engine for the page size", asked === 1);
  check("capture returns a JPEG data URL", picture === "data:image/jpeg;base64,q0.7");
  check("capture left the canvas at the planned size", rendered?.width === PICTURE_MAX_WIDTH);
  check("capture released the canvas after encoding", canvas.width === 0 && canvas.height === 0);

  check("no window means no picture", (await capturePicture(null, browser)) === null);
  const noGlobal = {
    browsingContext: { currentWindowGlobal: null },
    currentURI: { spec: "https://secret.example/?token=abc" },
  };
  check(
    "a location-free capture failure keeps no page URL",
    (await capturePicture(win, noGlobal)) === null &&
      !/secret|token|https?:/u.test(pictureCaptureError()) &&
      pictureCaptureError() === "no_live_page",
    pictureCaptureError(),
  );
  let released = 0;
  check(
    "a preflight miss releases in-flight ownership",
    (await capturePicture(null, browser, { onSettled: () => (released += 1) })) === null &&
      released === 1,
  );
  check("no live page means no picture", (await capturePicture(win, {})) === null);
}

// === Unload -> projection -> wake =======================================
{
  TabsMod.__resetTabsForTests();
  const created = await Tabs.create({ request_id: "p1", url: "https://picture.example/" });
  const id = created.astra_tab_id;
  const encoded = PICTURE("picture-one");
  const unloaded = await Tabs.unload({ request_id: "p2", astra_tab_id: id, picture: encoded, token: UNLOAD_PICTURE_TOKEN });
  check("unload admits", unloaded.accepted === true && unloaded.discarded === true);
  check("unload reports the picture it kept", unloaded.picture === true);
  check("unload is pending until native preparation settles",
    unloaded.pending === true && unloaded.unloaded === false);
  check("the tab keeps its URL", TabsMod.__tabsState().tabs.get(id).url === "https://picture.example/");
  check("the picture is stored while pending", pictures.get(id) === encoded);
  const pendingRow = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("a pending unload is not shown as sleeping",
    (pendingRow?.availability ?? null) === null && (pendingRow?.picture ?? null) === null);
  TabsMod.__applyExternalUpdate(id, { discarded: true });
  const row = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("the projection marks the tab sleeping", row?.availability?.state === "sleeping");
  check("the projection carries the picture", row?.picture === encoded);

  await Tabs.wakeup({ request_id: "p3", astra_tab_id: id });
  check("wake releases the picture", pictures.get(id) === null);
  const awake = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === id);
  check("a woken tab carries no picture", (awake?.picture ?? null) === null);

  TabsMod.__resetTabsForTests();
}

// === Select, close, navigation and privacy all release ==================
{
  TabsMod.__resetTabsForTests();
  const first = await Tabs.create({ request_id: "q1", url: "https://select.example/" });
  await Tabs.unload({ request_id: "q2", astra_tab_id: first.astra_tab_id, picture: PICTURE("select"), token: UNLOAD_PICTURE_TOKEN });
  await Tabs.select({ request_id: "q3", astra_tab_id: first.astra_tab_id });
  check("selecting a sleeping tab releases its picture", pictures.get(first.astra_tab_id) === null);

  const second = await Tabs.create({ request_id: "q4", url: "https://close.example/" });
  await Tabs.unload({ request_id: "q5", astra_tab_id: second.astra_tab_id, picture: PICTURE("close"), token: UNLOAD_PICTURE_TOKEN });
  await Tabs.close({ request_id: "q6", astra_tab_id: second.astra_tab_id });
  check("closing an unloaded tab releases its picture", pictures.get(second.astra_tab_id) === null);

  const third = await Tabs.create({ request_id: "q7", url: "https://nav.example/" });
  await Tabs.unload({ request_id: "q8", astra_tab_id: third.astra_tab_id, picture: PICTURE("nav"), token: UNLOAD_PICTURE_TOKEN });
  TabsMod.__applyExternalUpdate(third.astra_tab_id, { url: "https://nav.example/next" });
  check("a navigation releases the old picture", pictures.get(third.astra_tab_id) === null);

  const fourth = await Tabs.create({ request_id: "q9", url: "https://refused.example/" });
  await Tabs.unload({ request_id: "q10", astra_tab_id: fourth.astra_tab_id, picture: PICTURE("refused"), token: UNLOAD_PICTURE_TOKEN });
  TabsMod.__applyExternalUpdate(fourth.astra_tab_id, { discarded: false });
  check("an engine refusal releases the picture", pictures.get(fourth.astra_tab_id) === null);
}

// === The unload decision is a checkable state machine ====================
{
  const base = { hasPrepare: true, prepared: true, attemptMatches: true, sameTab: true, discarded: true };
  check("a prepared, current attempt discards", unloadStep(base) === "discard");
  check("missing preparation is refused",
    unloadStep({ ...base, hasPrepare: false }) === "refuse");
  check("a rejected preparation is refused",
    unloadStep({ ...base, prepared: false }) === "refuse");
  check("a superseded attempt is cancelled",
    unloadStep({ ...base, attemptMatches: true, sameTab: false }) === "cancel");
  check("a woken tab is cancelled",
    unloadStep({ ...base, discarded: false }) === "cancel");
  check("a replaced attempt is cancelled",
    unloadStep({ ...base, attemptMatches: false }) === "cancel");
  check("a settled marker with a superseded attempt is settled",
    settleState("6", 5, true) === "settled");
  check("a matching marker keeps waiting", settleState("5", 5, false) === "wait");
  check("a matching marker past the wait is still pending",
    settleState("5", 5, true) === "pending");
}

// === A Peek only reads a confirmed, settled tab picture ==================
{
  pictures.put("tab-peek", PICTURE("peek"), { window_id: "win-1" });
  const settled = { discarded: true, unload_pending: false };
  check("a settled tab resolves its picture by tab id",
    confirmedPicture(settled, "tab-peek") === PICTURE("peek"));
  check("a peek id is not a tab id",
    confirmedPicture(settled, "peek-1") === null);
  check("a pending unload exposes no picture",
    confirmedPicture({ discarded: true, unload_pending: true }, "tab-peek") === null);
  check("a woken tab exposes no picture",
    confirmedPicture({ discarded: false, unload_pending: false }, "tab-peek") === null);
  pictures.delete("tab-peek");
}

// === Turning automatic sleep off cancels admitted work ===================
{
  TabsMod.__resetTabsForTests();
  const auto = await Tabs.create({ request_id: "auto1", url: "https://auto.example/" });
  await Tabs.unload({
    request_id: "auto2",
    astra_tab_id: auto.astra_tab_id,
    picture: PICTURE("auto"),
    token: UNLOAD_PICTURE_TOKEN,
    expected_url: "https://auto.example/",
    automatic: true,
  });
  const beforeAttempt = TabsMod.__unloadAttempt(auto.astra_tab_id);
  check("an automatic pending unload is cancelled",
    TabsMod.__cancelAutomaticUnloads() === 1);
  check("the cancelled tab is awake",
    TabsMod.__tabsState().tabs.get(auto.astra_tab_id).discarded === false &&
      TabsMod.__tabsState().tabs.get(auto.astra_tab_id).unload_pending === false);
  check("the cancelled attempt is invalidated",
    TabsMod.__unloadAttempt(auto.astra_tab_id) !== beforeAttempt);
  check("the cancelled picture is released", pictures.get(auto.astra_tab_id) === null);

  const manual = await Tabs.create({ request_id: "man1", url: "https://manual.example/" });
  await Tabs.unload({
    request_id: "man2",
    astra_tab_id: manual.astra_tab_id,
    picture: PICTURE("manual"),
    token: UNLOAD_PICTURE_TOKEN,
    expected_url: "https://manual.example/",
  });
  check("a manual pending unload survives the automatic cancel",
    TabsMod.__cancelAutomaticUnloads() === 0 &&
      TabsMod.__tabsState().tabs.get(manual.astra_tab_id).discarded === true);
}

// === A space move invalidates the old document's picture =================
{
  TabsMod.__resetTabsForTests();
  await Tabs.createSpace({ request_id: "sp1", name: "Other", activate: false });
  const created = await Tabs.create({ request_id: "sp2", url: "https://move.example/" });
  const id = created.astra_tab_id;
  await Tabs.unload({
    request_id: "sp3",
    astra_tab_id: id,
    picture: PICTURE("move"),
    token: UNLOAD_PICTURE_TOKEN,
    expected_url: "https://move.example/",
  });
  TabsMod.__applyExternalUpdate(id, { discarded: true });
  const moved = await Tabs.moveTabToSpace({ request_id: "sp4", tab: id, space: "space-2" });
  check("the tab moved to the other space", moved.accepted === true);
  check("a moved tab drops the old picture", pictures.get(id) === null);
  check("a moved tab is no longer sleeping",
    TabsMod.__tabsState().tabs.get(id).discarded === false);
}

// === The wire cannot inject pixels, and a stale attempt is refused =======
{
  TabsMod.__resetTabsForTests();
  const created = await Tabs.create({ request_id: "s1", url: "https://wire.example/" });
  const id = created.astra_tab_id;
  const injected = await Tabs.discard({
    request_id: "s2",
    astra_tab_id: id,
    picture: PICTURE("injected"),
  });
  check("the discard route ignores a supplied picture", injected.accepted === true);
  check("a route-supplied picture is not stored", pictures.get(id) === null);

  await Tabs.wakeup({ request_id: "s2a", astra_tab_id: id });
  await Tabs.unload({
    request_id: "s2b",
    astra_tab_id: id,
    picture: PICTURE("kept"),
    token: UNLOAD_PICTURE_TOKEN,
    expected_url: "https://wire.example/",
  });
  const keptAttempt = TabsMod.__unloadAttempt(id);
  await Tabs.discard({ request_id: "s2c", astra_tab_id: id, picture: PICTURE("other") });
  check("a repeat discard keeps the stored picture", pictures.get(id) === PICTURE("kept"));
  check("a repeat discard does not supersede the attempt",
    TabsMod.__unloadAttempt(id) === keptAttempt);

  await Tabs.wakeup({ request_id: "s3", astra_tab_id: id });
  const noToken = await Tabs.unload({
    request_id: "s4",
    astra_tab_id: id,
    picture: PICTURE("no-token"),
  });
  check("unload without the host token keeps no pixels", noToken.accepted === true &&
    pictures.get(id) === null);

  await Tabs.wakeup({ request_id: "s5", astra_tab_id: id });
  const stale = await Tabs.unload({
    request_id: "s6",
    astra_tab_id: id,
    picture: PICTURE("stale"),
    token: UNLOAD_PICTURE_TOKEN,
    expected_url: "https://wire.example/elsewhere",
  });
  check("an unload for a replaced document is refused", stale.error?.code === "stale_unload");
  check("a refused stale unload stores nothing", pictures.get(id) === null);
  check("a refused stale unload stays awake",
    TabsMod.__tabsState().tabs.get(id).discarded === false);
}

// === Shared navigation and event replay release the pixels ===============
{
  TabsMod.__resetTabsForTests();
  const created = await Tabs.create({ request_id: "u1", url: "https://nav2.example/" });
  const id = created.astra_tab_id;
  await Tabs.unload({
    request_id: "u2",
    astra_tab_id: id,
    picture: PICTURE("nav-two"),
    token: UNLOAD_PICTURE_TOKEN,
    expected_url: "https://nav2.example/",
  });
  const attempt = TabsMod.__unloadAttempt(id);
  await Navigation.loadURL({ request_id: "u3", astra_tab_id: id, url: "https://nav2.example/next" });
  check("the shared navigation commit releases the picture", pictures.get(id) === null);
  check("navigation cancels the pending unload",
    TabsMod.__unloadAttempt(id) !== attempt &&
      TabsMod.__tabsState().tabs.get(id).discarded === false);

  __resetEventsForTests();
  await Tabs.create({ request_id: "u4", url: "https://replay.example/" });
  const replayTab = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.url === "https://replay.example/");
  await Tabs.unload({
    request_id: "u5",
    astra_tab_id: replayTab.id,
    picture: PICTURE("replay"),
    token: UNLOAD_PICTURE_TOKEN,
    expected_url: "https://replay.example/",
  });
  TabsMod.__applyExternalUpdate(replayTab.id, { discarded: true });
  const replayed = eventsSince(0).events.filter((event) => event.type === "items-changed");
  const retained = replayed
    .flatMap((event) => event.data.tabs ?? [])
    .filter((tab) => tab.id === replayTab.id);
  check("the replay buffer keeps no page pixels",
    retained.length > 0 && retained.every((tab) => tab.picture == null),
    `retained=${retained.length}`);
  const live = TabsMod.__itemsSnapshot().tabs.find((tab) => tab.id === replayTab.id);
  check("the current projection still carries the picture", live?.picture === PICTURE("replay"));
}

// === A private tab never records a picture ==============================
{
  TabsMod.__resetTabsForTests();
  const created = await Tabs.create({ request_id: "r1", url: "https://private.example/" });
  TabsMod.__markPrivate(created.astra_tab_id, true);
  const refused = await Tabs.unload({
    request_id: "r2",
    astra_tab_id: created.astra_tab_id,
    picture: PICTURE("secret"), token: UNLOAD_PICTURE_TOKEN,
  });
  check("a private tab refuses unload", refused.error?.code === "private_tab");
  check("a private tab keeps no picture", pictures.get(created.astra_tab_id) === null);
  check("a private tab stays awake", TabsMod.__tabsState().tabs.get(created.astra_tab_id).discarded === false);
}

// === 200 open/unload/close cycles stay bounded ==========================
{
  TabsMod.__resetTabsForTests();
  let peak = 0;
  for (let index = 0; index < 200; index += 1) {
    const created = await Tabs.create({
      request_id: `cycle-${index}`,
      url: `https://cycle.example/${index}`,
    });
    await Tabs.unload({
      request_id: `cycle-u-${index}`,
      astra_tab_id: created.astra_tab_id,
      picture: PICTURE(`cycle-${index}`),
      token: UNLOAD_PICTURE_TOKEN,
    });
    peak = Math.max(peak, pictures.stats().encoded);
    await Tabs.close({ request_id: `cycle-c-${index}`, astra_tab_id: created.astra_tab_id });
  }
  check("200 cycles never grow the store past one live picture", peak <= 1);
  check("200 cycles leave no encoded picture behind", pictures.stats().encoded === 0);
  check("200 cycles leave no decoded picture behind", pictures.stats().decoded === 0);
  check("the encoded cap is a real bound", ENCODED_PICTURE_CAP >= 8 && DECODED_PICTURE_CAP <= ENCODED_PICTURE_CAP);
}

TabsMod.__resetTabsForTests();
console.log(`\ntab_pictures: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
