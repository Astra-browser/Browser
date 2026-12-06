#!/usr/bin/env node
// P3-T05 contract test: Host API Containers module â€” spaces/profiles
// isolation on contextual identities (spike S-02, U-07).
//
// Imports the chrome module by file path (pure logic, no Firefox internals)
// and asserts:
//   - every call echoes `request_id` + `host_api_version: 1`
//   - failures return `{ request_id, host_api_version, error }`
//   - CRUD: create/get/list/update/remove with cookieStoreId shape
//     `firefox-container-N` and distinct userContextIds per space
//   - ISOLATION: cookies + localStorage written through a tab bound to
//     space A are invisible from a tab bound to space B (and vice versa)
//   - remove wipes the container's data (cookies/localStorage gone) and
//     unbinds its tabs; clearData wipes without deleting the identity
//   - ephemeral identities (agent sessions) round-trip and wipe on remove
//   - tab binding rejects unknown containers; storage on unbound tabs fails
//   - schema file parses and matches the module surface
//
// Stub-level proof: no built binary exists in this lane, so the module
// partitions stub storage per userContextId the same way the engine
// partitions real storage per originAttributes.userContextId (verified in
// S-02 against the pinned ESR source). Live follow-up: re-run the same
// property with real cookies/localStorage via geckodriver once the P3
// binary exists (red-cookie-in-A / read-in-B scenario in S-02 Â§5).
//
// Usage: node tests/contract/containers_isolation.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { strict as assert } from "node:assert";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, passed, failed } from "./lib/harness.mjs";

const HostAPI = await import(pathToFileURL(path.join(HOST, "HostAPI.sys.mjs")).href);
const { Containers, __userContextIdFor, __resetContainersForTests, releaseSpaceContext, userContextForSpace } = await import(pathToFileURL(path.join(HOST, "Containers.sys.mjs")).href);
const { Tabs, __spacesState, __tabsState } = await import(pathToFileURL(path.join(HOST, "Tabs.sys.mjs")).href);

function checkEnv(name, res, rid) {
  check(`${name} echoes request_id`, res.request_id === rid);
  check(`${name} carries host_api_version 1`, res.host_api_version === 1);
}

function checkErr(name, res, rid, code) {
  checkEnv(name, res, rid);
  check(`${name} errors ${code}`, !!res.error && res.error.code === code);
}

function reset() {
  HostAPI.__resetForTests();
  __resetContainersForTests();
}

reset();

// === Envelope + create validation ===
{
  const bad = await Containers.create({ request_id: "c-0", name: "   " });
  checkErr("create blank name", bad, "c-0", "invalid_name");

  const badColor = await Containers.create({ request_id: "c-0b", name: "Work", color: "" });
  checkErr("create blank color", badColor, "c-0b", "invalid_color");

  const work = await Containers.create({
    request_id: "c-1",
    name: "Work",
    color: "blue",
    icon: "briefcase",
  });
  checkEnv("create work", work, "c-1");
  check("cookieStoreId shape firefox-container-N", /^firefox-container-\d+$/.test(work.container.cookieStoreId));
  check("first identity gets userContextId 1", work.container.userContextId === 1);
  check("not ephemeral by default", work.container.ephemeral === false);
  check(
    "helper exposes numeric id for live tab binding",
    __userContextIdFor(work.container.cookieStoreId) === 1,
  );

  const personal = await Containers.create({
    request_id: "c-2",
    name: "Personal",
    color: "green",
    icon: "fingerprint",
  });
  checkEnv("create personal", personal, "c-2");
  check("distinct cookieStoreIds per space", personal.container.cookieStoreId !== work.container.cookieStoreId);
  check("distinct userContextIds per space", personal.container.userContextId !== work.container.userContextId);

  const listed = await Containers.list({ request_id: "c-3" });
  checkEnv("list", listed, "c-3");
  check("list holds both spaces", listed.containers.length === 2);

  const got = await Containers.get({ request_id: "c-4", cookieStoreId: work.container.cookieStoreId });
  checkEnv("get", got, "c-4");
  check("get returns the space identity", got.container.name === "Work");
  checkErr(
    "get unknown",
    await Containers.get({ request_id: "c-5", cookieStoreId: "firefox-container-999" }),
    "c-5",
    "no_such_container",
  );
}

// === Update keeps the storage partition (same userContextId) ===
{
  const listed = await Containers.list({ request_id: "u-0" });
  const id = listed.containers[0].cookieStoreId;
  const upd = await Containers.update({ request_id: "u-1", cookieStoreId: id, name: "Work 2", color: "red" });
  checkEnv("update", upd, "u-1");
  check("update renames", upd.container.name === "Work 2");
  check("update keeps cookieStoreId", upd.container.cookieStoreId === id);
  checkErr(
    "update blank value",
    await Containers.update({ request_id: "u-2", cookieStoreId: id, name: " " }),
    "u-2",
    "invalid_value",
  );
  checkErr(
    "update unknown",
    await Containers.update({ request_id: "u-3", cookieStoreId: "firefox-container-999", name: "X" }),
    "u-3",
    "no_such_container",
  );
}

// === Tab binding ===
{
  const listed = await Containers.list({ request_id: "b-0" });
  const [workId, personalId] = listed.containers.map((c) => c.cookieStoreId);
  const b1 = await Containers.bindTab({ request_id: "b-1", astra_tab_id: "tab-a1", cookieStoreId: workId });
  checkEnv("bindTab work", b1, "b-1");
  const b2 = await Containers.bindTab({ request_id: "b-2", astra_tab_id: "tab-b1", cookieStoreId: personalId });
  checkEnv("bindTab personal", b2, "b-2");
  const cf = await Containers.containerForTab({ request_id: "b-3", astra_tab_id: "tab-a1" });
  checkEnv("containerForTab", cf, "b-3");
  check("containerForTab returns bound identity", cf.cookieStoreId === workId);
  const none = await Containers.containerForTab({ request_id: "b-4", astra_tab_id: "tab-ghost" });
  check("unbound tab maps to null", none.cookieStoreId === null);
  checkErr(
    "bindTab unknown container",
    await Containers.bindTab({ request_id: "b-5", astra_tab_id: "tab-x", cookieStoreId: "firefox-container-999" }),
    "b-5",
    "no_such_container",
  );
  checkErr(
    "bindTab blank tab id",
    await Containers.bindTab({ request_id: "b-6", astra_tab_id: "", cookieStoreId: workId }),
    "b-6",
    "invalid_tab",
  );
  checkErr(
    "storage on unbound tab",
    await Containers.setCookie({ request_id: "b-7", astra_tab_id: "tab-ghost", name: "s", value: "1" }),
    "b-7",
    "tab_not_bound",
  );
  // Rebind moves the tab to the other partition.
  const rb = await Containers.bindTab({ request_id: "b-8", astra_tab_id: "tab-a1", cookieStoreId: personalId });
  checkEnv("rebind", rb, "b-8");
  const cf2 = await Containers.containerForTab({ request_id: "b-9", astra_tab_id: "tab-a1" });
  check("rebind sticks", cf2.cookieStoreId === personalId);
  // Restore: tab-a1 belongs to the Work space for the isolation section.
  await Containers.bindTab({ request_id: "b-10", astra_tab_id: "tab-a1", cookieStoreId: workId });
}

// === ISOLATION: cookies + localStorage not shared across spaces ===
// tab-a1/tab-a2 bound to Work, tab-b1 bound to Personal.
{
  await Containers.bindTab({ request_id: "i-0", astra_tab_id: "tab-a2", cookieStoreId:
    (await Containers.list({ request_id: "i-0b" })).containers[0].cookieStoreId });

  await Containers.setCookie({ request_id: "i-1", astra_tab_id: "tab-a1", name: "session", value: "work-secret" });
  await Containers.setLocalItem({ request_id: "i-2", astra_tab_id: "tab-a1", key: "theme", value: "work-dark" });

  const bCookies = await Containers.getCookies({ request_id: "i-3", astra_tab_id: "tab-b1" });
  checkEnv("personal reads cookies", bCookies, "i-3");
  check("personal sees no work cookie", !("session" in bCookies.cookies));
  const bLocal = await Containers.getLocalItem({ request_id: "i-4", astra_tab_id: "tab-b1", key: "theme" });
  check("personal sees no work localStorage", bLocal.value === null);

  // Same-space tabs DO share (one jar per container).
  await Containers.setCookie({ request_id: "i-5", astra_tab_id: "tab-b1", name: "session", value: "personal-secret" });
  const aCookies = await Containers.getCookies({ request_id: "i-6", astra_tab_id: "tab-a1" });
  check("work cookie intact after personal write", aCookies.cookies.session === "work-secret");
  const aLocal = await Containers.getLocalItem({ request_id: "i-7", astra_tab_id: "tab-a2", key: "theme" });
  check("same-space tabs share localStorage", aLocal.value === "work-dark");
  const bCookies2 = await Containers.getCookies({ request_id: "i-8", astra_tab_id: "tab-b1" });
  check("personal cookie intact", bCookies2.cookies.session === "personal-secret");
  check(
    "partitions differ (no cross-read either direction)",
    JSON.stringify(aCookies.cookies) !== JSON.stringify(bCookies2.cookies),
  );
}

// === clearData wipes one space only ===
{
  const listed = await Containers.list({ request_id: "d-0" });
  const workId = listed.containers[0].cookieStoreId;
  const cl = await Containers.clearData({ request_id: "d-1", cookieStoreId: workId });
  checkEnv("clearData", cl, "d-1");
  check("clearData reports cleared", cl.cleared === true);
  const after = await Containers.getCookies({ request_id: "d-2", astra_tab_id: "tab-a1" });
  check("work cookies wiped", Object.keys(after.cookies).length === 0);
  const afterLocal = await Containers.getLocalItem({ request_id: "d-3", astra_tab_id: "tab-a1", key: "theme" });
  check("work localStorage wiped", afterLocal.value === null);
  const kept = await Containers.getCookies({ request_id: "d-4", astra_tab_id: "tab-b1" });
  check("sibling space untouched by clearData", kept.cookies.session === "personal-secret");
  checkErr(
    "clearData unknown",
    await Containers.clearData({ request_id: "d-5", cookieStoreId: "firefox-container-999" }),
    "d-5",
    "no_such_container",
  );
}

// === remove wipes data + unbinds tabs; ephemeral agent sessions ===
{
  const listed = await Containers.list({ request_id: "r-0" });
  const workId = listed.containers[0].cookieStoreId;
  await Containers.setCookie({ request_id: "r-1", astra_tab_id: "tab-a1", name: "k", value: "v" });
  const rem = await Containers.remove({ request_id: "r-2", cookieStoreId: workId });
  checkEnv("remove", rem, "r-2");
  check("remove wipes by default", rem.forgetData === true);
  check("remove unbinds tabs", rem.unbound_tabs.includes("tab-a1"));
  const cf = await Containers.containerForTab({ request_id: "r-3", astra_tab_id: "tab-a1" });
  check("removed binding gone", cf.cookieStoreId === null);
  checkErr(
    "storage on removed binding",
    await Containers.getCookies({ request_id: "r-4", astra_tab_id: "tab-a1" }),
    "r-4",
    "tab_not_bound",
  );
  const kept = await Containers.getCookies({ request_id: "r-5", astra_tab_id: "tab-b1" });
  check("sibling data survives remove", kept.cookies.session === "personal-secret");
  checkErr(
    "remove unknown",
    await Containers.remove({ request_id: "r-6", cookieStoreId: workId }),
    "r-6",
    "no_such_container",
  );

  // Ephemeral agent-session container: create â†’ use â†’ remove wipes.
  const eph = await Containers.create({ request_id: "r-7", name: "agent-run-7", ephemeral: true });
  checkEnv("create ephemeral", eph, "r-7");
  check("ephemeral flagged", eph.container.ephemeral === true);
  await Containers.bindTab({ request_id: "r-8", astra_tab_id: "tab-agent", cookieStoreId: eph.container.cookieStoreId });
  await Containers.setLocalItem({ request_id: "r-9", astra_tab_id: "tab-agent", key: "token", value: "abc" });
  const erem = await Containers.remove({ request_id: "r-10", cookieStoreId: eph.container.cookieStoreId });
  check("ephemeral remove wipes", erem.forgetData === true && erem.unbound_tabs.includes("tab-agent"));

  // forgetData: false keeps jars (rename-then-recreate flow).
  const k = await Containers.create({ request_id: "r-11", name: "Keep" });
  await Containers.bindTab({ request_id: "r-12", astra_tab_id: "tab-k", cookieStoreId: k.container.cookieStoreId });
  await Containers.setCookie({ request_id: "r-13", astra_tab_id: "tab-k", name: "k", value: "v" });
  const krem = await Containers.remove({ request_id: "r-14", cookieStoreId: k.container.cookieStoreId, forgetData: false });
  check("forgetData false keeps data flag", krem.forgetData === false);
  // Re-created identity reuses the numeric id sequence, so this asserts the
  // flag path only; data retention across re-mint is a live-service concern.
}

// === Events emitted ===
{
  reset();
  const seen = [];
  const { addEventListener } = HostAPI;
  addEventListener((ev) => seen.push([ev.type, ev.data.cookieStoreId]));
  const c = await Containers.create({ request_id: "e-1", name: "Ev" });
  await Containers.remove({ request_id: "e-2", cookieStoreId: c.container.cookieStoreId });
  check("container.created emitted", seen.some(([t, id]) => t === "container.created" && id === c.container.cookieStoreId));
  check("container.removed emitted", seen.some(([t, id]) => t === "container.removed" && id === c.container.cookieStoreId));
  void assert;
}

// === Cold-cache deletion erases the persisted identity (F-028) ===
// The live identity store outlives the process while `_spaceContexts` is
// per-process. A space deleted before its container is opened in the new
// process must still have its identity and site data erased, and a space that
// reuses the id must never inherit the old store.
{
  reset();
  const cleared = [];
  let servicesFailFlags = 0;
  let servicesDelayMs = 0;
  const identities = new Map();
  let nextId = 1;
  const service = {
    _failLookup: false,
    _failRemove: false,
    seed(userContextId, name) {
      identities.set(userContextId, {
        userContextId,
        name,
        color: "blue",
        icon: "circle",
        public: true,
      });
      nextId = Math.max(nextId, userContextId + 1);
      return userContextId;
    },
    getPublicIdentities() {
      if (service._failLookup) throw new Error("identity store unreadable");
      return [...identities.values()].map((identity) => ({ ...identity }));
    },
    getPublicIdentityFromId(userContextId) {
      const identity = identities.get(userContextId);
      return identity ? { ...identity } : null;
    },
    create(name, icon, color) {
      const userContextId = nextId++;
      identities.set(userContextId, {
        userContextId,
        name,
        icon,
        color,
        public: true,
      });
      return { ...identities.get(userContextId) };
    },
    remove(userContextId) {
      if (service._failRemove) throw new Error("remove failed");
      if (!identities.has(userContextId)) return false;
      const name = identities.get(userContextId).name;
      globalThis.Services.clearData.deleteDataFromOriginAttributesPattern({
        userContextId,
      });
      identities.delete(userContextId);
      if (service._respawnName) {
        const id = nextId++;
        identities.set(id, {
          userContextId: id,
          name: service._respawnName,
          color: "blue",
          icon: "circle",
          public: true,
        });
      }
      return true;
    },
  };
  const previousChromeUtils = globalThis.ChromeUtils;
  const previousServices = globalThis.Services;
  globalThis.ChromeUtils = {
    importESModule: () => ({ ContextualIdentityService: service }),
  };
  globalThis.Services = {
    clearData: {
      deleteDataFromOriginAttributesPattern: (pattern, callback) => {
        cleared.push(pattern);
        if (servicesDelayMs > 0) {
          setTimeout(() => callback?.onDataDeleted(servicesFailFlags), servicesDelayMs);
        } else {
          callback?.onDataDeleted(servicesFailFlags);
        }
      },
    },
  };

  try {
    // A restored space still adopts the identity the last process persisted.
    service.seed(3, "Astra space-7");
    check(
      "restored space adopts its persisted identity",
      userContextForSpace("space-7") === 3,
    );

    // Restart: the model cache is empty, the identity store is not.
    reset();
    check(
      "cold-cache delete erases the persisted identity",
      (await releaseSpaceContext("space-7")) === true,
    );
    check("cold-cache delete removed the identity row", !identities.has(3));
    check(
      "cold-cache delete erased the identity's site data",
      cleared.some((pattern) => pattern.userContextId === 3),
    );

    // Reusing the space id mints a fresh store, never the retained one.
    const reused = userContextForSpace("space-7");
    check("reused space id gets a new userContextId", reused === 4);
    check(
      "reused space id no longer resolves to the deleted identity",
      identities.has(reused) && identities.get(reused).name === "Astra space-7",
    );

    // Nothing persisted for this space: nothing to erase, and no false alarm.
    reset();
    check(
      "delete of a space that never held a container succeeds",
      (await releaseSpaceContext("space-9")) === true,
    );

    // A store that cannot be read is never reported as a clean deletion.
    reset();
    service._failLookup = true;
    check(
      "delete fails when the identity store cannot be read",
      (await releaseSpaceContext("space-9")) === false,
    );
    service._failLookup = false;

    // `remove` failing must not fake success while the identity survives, and
    // the site data is erased regardless.
    reset();
    service.seed(11, "Astra space-11");
    service._failRemove = true;
    check(
      "delete fails when the identity survives removal",
      (await releaseSpaceContext("space-11")) === false,
    );
    check("a failed removal still erases site data", cleared.some((pattern) => pattern.userContextId === 11));
    check("a failed removal leaves the identity for a retry", identities.has(11));
    service._failRemove = false;

    // Erasure is confirmed through the engine callback: a failed cleaner is a
    // failed deletion, the identity row stays for a retry, and the retry
    // completes the erase instead of losing the number.
    reset();
    service.seed(30, "Astra space-30");
    servicesFailFlags = 1;
    check(
      "delete fails when the engine reports a failed cleaner",
      (await releaseSpaceContext("space-30")) === false,
    );
    check(
      "a failed erasure keeps the durable identity for a retry",
      identities.has(30),
    );
    servicesFailFlags = 0;
    check(
      "retry after a failed erasure succeeds",
      (await releaseSpaceContext("space-30")) === true,
    );
    check("retry removes the identity", !identities.has(30));

    // A load that mints a replacement identity while the release awaits must
    // not be reported as a successful deletion.
    reset();
    service.seed(40, "Astra space-40");
    service._respawnName = "Astra space-40";
    check(
      "release fails when a load mints a replacement identity",
      (await releaseSpaceContext("space-40")) === false,
    );
    service._respawnName = null;

    // The space deletion itself must refuse when the erase cannot be
    // confirmed, rather than reporting success to the caller.
    reset();
    await Tabs.createSpace({ request_id: "gate-create", name: "Gate" });
    const gateSpace = __spacesState().spaces.find((entry) => entry.name === "Gate");
    check("gate fixture space exists", !!gateSpace);
    servicesFailFlags = 1;
    const refused = await Tabs.deleteSpace({ request_id: "gate-refused", space: gateSpace.id });
    check("space deletion refuses a failed erase", refused.accepted === false);
    check(
      "refused deletion keeps the space",
      __spacesState().spaces.some((entry) => entry.id === gateSpace.id),
    );
    check(
      "refused deletion closes the space's tabs before the erase",
      [...__tabsState().tabs.values()].every(
        (tab) => tab.space_id !== gateSpace.id,
      ),
    );
    servicesFailFlags = 0;
    const allowed = await Tabs.deleteSpace({ request_id: "gate-allowed", space: gateSpace.id });
    check("space deletion succeeds once the erase is confirmed", allowed.accepted === true);

    // Two deletions racing over the profile's last two spaces must not empty
    // it, and the refused space must keep its own tab: the guard runs under the
    // same lock as the tab close and the erase.
    await Tabs.createSpace({ request_id: "race-a", name: "Race A" });
    await Tabs.createSpace({ request_id: "race-b", name: "Race B" });
    const race = __spacesState().spaces.filter((entry) =>
      entry.name.startsWith("Race "),
    );
    check("race fixture has two spaces", race.length === 2);
    check(
      "race fixture tabs exist",
      race.every((space) =>
        [...__tabsState().tabs.values()].some(
          (tab) => tab.space_id === space.id,
        ),
      ),
    );
    await Tabs.deleteSpace({ request_id: "race-default", space: "space-1" });
    const raceResults = await Promise.all([
      Tabs.deleteSpace({ request_id: "race-1", space: race[0].id }),
      Tabs.deleteSpace({ request_id: "race-2", space: race[1].id }),
    ]);
    check(
      "one racing deletion is accepted",
      raceResults.filter((result) => result.accepted === true).length === 1,
    );
    const keptIndex = raceResults.findIndex(
      (result) => result.accepted !== true,
    );
    check(
      "the refused space keeps its tab",
      keptIndex >= 0 &&
        [...__tabsState().tabs.values()].some(
          (tab) => tab.space_id === race[keptIndex].id,
        ),
    );
    check(
      "the profile still owns a space after the race",
      __spacesState().spaces.some(
        (entry) => entry.profile_id === race[0].profile_id,
      ),
    );

    // A tab created while the deletion awaits must be refused: otherwise it
    // outlives the space and can repopulate the store after the erase.
    await Tabs.createSpace({ request_id: "late-a", name: "Late" });
    const lateSpace = __spacesState().spaces.find(
      (entry) => entry.name === "Late",
    );
    check("late space is active", __spacesState().active_space_id === lateSpace.id);
    service.seed(90, `Astra ${lateSpace.id}`);
    const pendingDelete = Tabs.deleteSpace({
      request_id: "late-delete",
      space: lateSpace.id,
    });
    servicesDelayMs = 200;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const lateTab = await Tabs.create({
      request_id: "late-tab",
      url: "about:blank",
    });
    const lateResult = await pendingDelete;
    servicesDelayMs = 0;
    check(
      "a tab created during the delete is refused",
      lateTab.error?.code === "space_deleting",
    );
    check("the deleting space is still deleted", lateResult.accepted === true);
    check(
      "no tab outlives the deleted space",
      [...__tabsState().tabs.values()].every(
        (tab) => tab.space_id !== lateSpace.id,
      ),
    );

    // A stale cache entry whose identity was re-minted to another space must
    // not erase that space's data: the durable identity wins over the cache.
    reset();
    service.seed(20, "Astra space-20");
    check(
      "cached space resolves to its seeded identity",
      userContextForSpace("space-20") === 20,
    );
    identities.delete(20);
    service.seed(20, "Astra space-21");
    const beforeStale = cleared.length;
    await releaseSpaceContext("space-20");
    check(
      "stale cache never erases another space's context",
      identities.has(20) &&
        !cleared
          .slice(beforeStale)
          .some((pattern) => pattern.userContextId === 20),
    );

    // Without the engine's identity service the space's durable container is
    // the deterministic numeric context its tabs use; a cold cache must erase
    // that too, or the number's cookie store survives the deletion.
    globalThis.ChromeUtils = undefined;
    reset();
    const beforeFallback = cleared.length;
    check(
      "numeric-fallback delete succeeds with a cold cache",
      (await releaseSpaceContext("space-4")) === true,
    );
    check(
      "numeric-fallback delete erases the space's context",
      cleared
        .slice(beforeFallback)
        .some((pattern) => pattern.userContextId === 3),
    );
    reset();
    const beforeFallbackCached = cleared.length;
    check(
      "numeric-fallback delete with a warm cache succeeds",
      userContextForSpace("space-4") === 3 &&
        (await releaseSpaceContext("space-4")) === true,
    );
    check(
      "numeric-fallback delete erased the warm context",
      cleared
        .slice(beforeFallbackCached)
        .some((pattern) => pattern.userContextId === 3),
    );
  } finally {
    globalThis.ChromeUtils = previousChromeUtils;
    globalThis.Services = previousServices;
    reset();
  }
}

// === The live identity module is reachable on the pinned engine ===
{
  // Firefox 160 moved ContextualIdentityService to MOZ_SRC_FILES; the old
  // resource path stopped existing there and the host silently fell back to
  // the numeric mapping, so a space stopped being a real container.
  const source = await (await import("node:fs/promises")).readFile(
    path.join(HOST, "Containers.sys.mjs"),
    "utf8",
  );
  check(
    "Containers imports ContextualIdentityService from the 160 source module",
    source.includes(
      "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
    ),
  );
  check(
    "Containers no longer names the removed resource path",
    !source.includes("resource://gre/modules/ContextualIdentityService.sys.mjs"),
  );
}

// === Schema file parses and matches the module surface ===
{
  reset();
  const schemaText = await (await import("node:fs/promises")).readFile(
    path.join(HOST, "schemas", "containers.json"),
    "utf8",
  );
  const schema = JSON.parse(schemaText);
  check("schema id is host containers schema", schema.$id === "resource://astra/host/schemas/containers.json");
  for (const fn of ["create", "get", "list", "update", "remove", "bindTab", "containerForTab", "clearData", "setCookie", "getCookies", "setLocalItem", "getLocalItem"]) {
    check(`schema documents Containers.${fn}`, !!schema.properties[fn]);
    check(`Containers.${fn} is a function`, typeof Containers[fn] === "function");
  }
  check(
    "schema Container requires cookieStoreId shape",
    schema.properties.Container.properties.cookieStoreId.pattern === "^firefox-container-[0-9]+$",
  );
}

console.log(`containers contract: ${failed ? "FAIL" : `PASS (${passed} checks)`}`);
if (failed) {
  process.exitCode = 1;
}
