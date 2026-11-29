#!/usr/bin/env node
// Blocker page-actor contract: what may cross from a page to the parent.
//
// The page controls both how many class/id names a document carries and how
// long one of them is. Firefox 160 only runs the page actor in a web content
// process when it opts in (`safeForUntrustedWebProcess`), so the channel that
// this contract covers is live again: a token the page makes huge must be
// dropped in the child and in the parent, not copied and re-serialized in the
// parent process where an OOM kills every tab.
//
// Usage: node tests/contract/blocker_actor.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, check, passed, failed } from "./lib/harness.mjs";

const ACTORS = path.join(ROOT, "overlay/astra/actors");
const LONG = "x".repeat(100_000);
const NORMAL = "astra-test-ad";

globalThis.JSWindowActorChild = class {};
globalThis.JSWindowActorParent = class {};

const child = await import(
  pathToFileURL(path.join(ACTORS, "AstraBlockerChild.sys.mjs")).href
);
const parentModule = await import(
  pathToFileURL(path.join(ACTORS, "AstraBlockerParent.sys.mjs")).href
);

function element(id, className) {
  return {
    nodeType: 1,
    id,
    shadowRoot: null,
    getAttribute: (name) => (name === "class" ? className : null),
    querySelectorAll: () => [],
  };
}

// 1. The child drops an over-long token while collecting a document.
const observed = child.collectObserved({
  querySelectorAll: () => [
    element("", `${NORMAL} ${LONG}`),
    element(LONG, ""),
  ],
});
check(
  "a document walk keeps the list-shaped token",
  observed.classes.includes(NORMAL),
  JSON.stringify(observed.classes.map((value) => value.length)),
);
check(
  "a document walk drops an over-long class and id",
  !observed.classes.some((value) => value.length > 256) &&
    !observed.ids.some((value) => value.length > 256),
  JSON.stringify({ classes: observed.classes.length, ids: observed.ids.length }),
);

// 2. The same cap applies to a node the page injects later.
const mutated = child.collectMutated([
  { type: "childList", addedNodes: [element("", `${NORMAL} ${LONG}`)] },
  { type: "attributes", target: element(LONG, LONG) },
]);
check(
  "a mutation batch drops an over-long class and id",
  mutated.classes.includes(NORMAL) &&
    !mutated.classes.some((value) => value.length > 256) &&
    mutated.ids.length === 0,
  JSON.stringify({ classes: mutated.classes, ids: mutated.ids.length }),
);

// 3. The parent never trusts the child: it caps length and count again before
//    the engine sees the data, and records what it forwarded.
let forwarded = null;
const service = {
  cosmeticFor(_url, classesJson, idsJson) {
    forwarded = {
      classes: JSON.parse(classesJson),
      ids: JSON.parse(idsJson),
    };
    return JSON.stringify({ selectors: [".astra-test-ad"], script: "" });
  },
};
globalThis.Services = { prefs: { getBoolPref: () => true } };
globalThis.Ci = { nsIAstraBlockerService: "nsIAstraBlockerService" };
globalThis.Cc = {
  "@astra/blocker;1": { getService: () => service },
};

const actor = new parentModule.AstraBlockerParent();
const reply = await actor.receiveMessage({
  name: "astra-blocker-cosmetic",
  data: {
    url: "http://127.0.0.1/",
    classes: [NORMAL, LONG],
    ids: [LONG, "ad-box"],
  },
});
check(
  "the parent forwards only list-shaped class/id tokens",
  forwarded !== null &&
    forwarded.classes.join() === NORMAL &&
    forwarded.ids.join() === "ad-box",
  JSON.stringify(forwarded),
);
check("the parent still answers the selector payload", reply?.selectors?.[0] === ".astra-test-ad");

const many = Array.from({ length: 600 }, (_, index) => `c${index}`);
await actor.receiveMessage({
  name: "astra-blocker-cosmetic",
  data: { url: "http://127.0.0.1/", classes: many, ids: [] },
});
check(
  "the parent keeps one lookup to a bounded number of tokens",
  forwarded.classes.length === 512 && forwarded.classes[0] === "c0",
  String(forwarded.classes.length),
);

// 4. The URL is page-sized too: the child refuses an over-long one and the
//    parent caps its own copy before the engine sees it.
const LONG_URL = `http://127.0.0.1/${"p".repeat(100_000)}`;
check(
  "the child throttles an over-long URL instead of sending it",
  child.urlWithinLimit("http://127.0.0.1/") &&
    child.urlWithinLimit(`http://127.0.0.1/${"p".repeat(8192)}`) === false &&
    child.urlWithinLimit(LONG_URL) === false,
);
let boundedForwarded = null;
const boundedService = {
  cosmeticFor(url) {
    boundedForwarded = url;
    return JSON.stringify({ selectors: [".astra-test-ad"], script: "" });
  },
};
globalThis.Cc = { "@astra/blocker;1": { getService: () => boundedService } };
await actor.receiveMessage({
  name: "astra-blocker-cosmetic",
  data: { url: LONG_URL, classes: [], ids: [] },
});
check(
  "the parent caps the URL it copies and still answers the lookup",
  boundedForwarded !== null && boundedForwarded.length <= 8192,
  String(boundedForwarded === null ? -1 : boundedForwarded.length),
);

// 5. The prefetch path skips the parent, so the process actor checks the
//    scriptlet switch itself: a payload that reached it anyway must not run
//    when the person turned scriptlets off, and must run otherwise.
globalThis.JSProcessActorChild = class {};
const processModule = await import(
  pathToFileURL(path.join(ACTORS, "AstraBlockerProcess.sys.mjs")).href
);

let evaluated = 0;
globalThis.Cu = {
  Sandbox: () => ({}),
  evalInSandbox: () => {
    evaluated += 1;
  },
};

const scriptletPayload = 'setConstant("probeScriptlet", "true")';
const processActor = new processModule.AstraBlockerProcessChild();
const docA = { defaultView: {} };

globalThis.Services = {
  prefs: { getBoolPref: (name, fallback) => (name === "astra.blocker.scriptlets" ? false : fallback) },
};
const off = processActor.inject(docA, scriptletPayload, "http://127.0.0.1/");
check(
  "scriptlets off: the process actor does not run a prefetched script",
  off === false && evaluated === 0,
  `inject=${off} evaluated=${evaluated}`,
);

globalThis.Services = {
  prefs: { getBoolPref: (_name, fallback) => fallback },
};
const on = processActor.inject({ defaultView: {} }, scriptletPayload, "http://127.0.0.1/");
check(
  "scriptlets on: the process actor runs it once in the page realm",
  on === true && evaluated === 1,
  `inject=${on} evaluated=${evaluated}`,
);

console.log(`\nblocker actor contract: ${failed === 0 ? "PASS" : "FAIL"} (${passed} checks, ${failed} failed)`);
process.exit(failed === 0 ? 0 : 1);
