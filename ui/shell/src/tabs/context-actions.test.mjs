import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  Tabs,
  Commands,
  __resetForTests,
} from "../../../../overlay/astra/host/HostAPI.sys.mjs";
import {
  __closedTabHint,
  __forgetWindow,
  __markPrivate,
} from "../../../../overlay/astra/host/Tabs.sys.mjs";
import { __setReopenForTests } from "../../../../overlay/astra/host/Commands.sys.mjs";
import { runTabContextAction } from "./context-actions.js";

const host = { Tabs, __bindCurrentWindow: () => "win-1" };
const list = async () => (await Tabs.list({ window_id: "win-1" })).tabs;
afterEach(() => __resetForTests());

test("insertion uses the clicked row and never deduplicates a blank tab", async () => {
  const a = (await Tabs.create({ dedupe: false })).astra_tab_id;
  const b = (await Tabs.create({ dedupe: false })).astra_tab_id;
  assert.equal(
    (await runTabContextAction({}, host, "below", a)).accepted,
    true,
  );
  const rows = await list();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].astra_tab_id, a);
  assert.equal(rows[2].astra_tab_id, b);
  assert.equal(
    (await runTabContextAction({}, host, "above", b)).accepted,
    true,
  );
  assert.equal((await list()).at(-1).astra_tab_id, b);
});

test("a tab in another window cannot be targeted", async () => {
  const foreign = (await Tabs.create({ window_id: "win-2" })).astra_tab_id;
  assert.deepEqual(await runTabContextAction({}, host, "unload", foreign), {
    accepted: false,
  });
  assert.equal(
    (await Tabs.get({ astra_tab_id: foreign })).tab.discarded,
    false,
  );
});

test("unloading the active last tab leaves a new selected page", async () => {
  const id = (await Tabs.create({ url: "https://example.com" })).astra_tab_id;
  assert.equal(
    (await runTabContextAction({}, host, "unload", id)).accepted,
    true,
  );
  const rows = await list();
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.astra_tab_id === id).discarded, true);
  assert.notEqual(rows.find((row) => row.selected).astra_tab_id, id);
});

test("duplicate cleanup keeps the source and unrelated URLs", async () => {
  const id = (await Tabs.create({ url: "https://example.com", dedupe: false }))
    .astra_tab_id;
  await Tabs.create({ url: "https://example.com", dedupe: false });
  const other = (
    await Tabs.create({ url: "https://example.org", dedupe: false })
  ).astra_tab_id;
  assert.equal(
    (await runTabContextAction({}, host, "duplicates", id)).accepted,
    true,
  );
  assert.deepEqual(
    (await list()).map((row) => row.astra_tab_id),
    [id, other],
  );
});

test("moving to start preserves each tab's identity", async () => {
  const first = (await Tabs.create({ dedupe: false })).astra_tab_id;
  const last = (await Tabs.create({ dedupe: false })).astra_tab_id;
  assert.equal(
    (await runTabContextAction({}, host, "start", last)).accepted,
    true,
  );
  assert.deepEqual(
    (await list()).map((row) => row.astra_tab_id),
    [last, first],
  );
  assert.equal(
    (await runTabContextAction({}, host, "invalid", first)).accepted,
    false,
  );
});

test("an empty New Tab can reopen even though Gecko retains no entry", async () => {
  __setReopenForTests({
    window: { closed: false },
    store: { getClosedTabCountForWindow: () => 0 },
  });
  const id = (await Tabs.create({ dedupe: false })).astra_tab_id;
  await Tabs.create({ dedupe: false });
  await Tabs.close({ astra_tab_id: id });
  assert.equal(__closedTabHint("win-1").blank, true);
  assert.equal(
    (await Commands.run({ id: "tab.reopen", window_id: "win-1" })).accepted,
    true,
  );
  assert.equal((await list()).length, 2);
  assert.equal(__closedTabHint("win-1"), null);
});

test("private closes retain no hint and window teardown drops normal hints", async () => {
  const id = (await Tabs.create()).astra_tab_id;
  __markPrivate(id, true);
  await Tabs.close({ astra_tab_id: id });
  assert.equal(__closedTabHint("win-1"), null);
  const normal = (await Tabs.create()).astra_tab_id;
  await Tabs.close({ astra_tab_id: normal });
  assert.ok(__closedTabHint("win-1"));
  __forgetWindow("win-1");
  assert.equal(__closedTabHint("win-1"), null);
});
