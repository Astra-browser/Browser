#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// D-89 contract: the host module never answers an extension permission prompt
// on its own; a prompt is answered only by the person, and the review sheet's
// optional install choices are applied to the installed add-on directly.
//
// F-037: the prompt hook kept one approval for the whole module and matched it
// to a prompt by display name, or by an empty name that matched every prompt,
// so an unrelated extension's optional-permission request was accepted while a
// different package was being reviewed. The engine's prompt carries no
// extension identity, and the request that produced it can be observed in an
// earlier task than the prompt is created, so no binding to the reviewed
// installation can be enforced; the ambient approval is therefore gone. These
// checks drive the real modules with a fake engine: a prompt raised during a
// review, during the reviewed install, or under the reviewed package's own name
// must reach the app, and the person's answer must still work.
//
// Usage: node tests/contract/webext_permission_binding.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, checkEqual, passed, failed } from "./lib/harness.mjs";

// --- the engine surface these modules reach through globals -----------------
globalThis.Ci = { nsIFile: function NsIFile() {} };
globalThis.Cc = {};
const persistedPrefs = new Map();
let refusedPref = null;
globalThis.Services = {
  dirsvc: { get: () => ({ path: "/tmp/astra-f037-contract" }) },
  prefs: {
    // A build that accepts unsigned packages installs through AddonManager.
    getBoolPref: (name, fallback) =>
      name === "xpinstall.signatures.required"
        ? false
        : name === "extensions.dataCollectionPermissions.enabled"
          ? true
          : fallback,
    getStringPref: (name, fallback) => persistedPrefs.get(name) ?? fallback,
    setStringPref: (name, value) => {
      if (name === refusedPref) throw new Error("profile write refused");
      persistedPrefs.set(name, value);
    },
    clearUserPref: (name) => persistedPrefs.delete(name),
  },
};
const stagedDigests = new Map();
globalThis.IOUtils = {
  makeDirectory: async () => {},
  write: async () => {},
  writeJSON: async () => {},
  readJSON: async () => {
    throw new Error("no record yet");
  },
  remove: async () => {},
  move: async (source, target) => {
    const sourcePath = `${source}/package.xpi`;
    const digest = stagedDigests.get(sourcePath);
    if (digest === undefined) throw new Error("no staged package");
    stagedDigests.delete(sourcePath);
    stagedDigests.set(`${target}/package.xpi`, digest);
  },
  computeHexDigest: async (path, method) => {
    const digest = stagedDigests.get(path);
    if (method !== "sha256" || digest === undefined) throw new Error("no staged digest");
    return digest;
  },
  getChildren: async () => [],
};

const engine = {
  installs: [],
  fileInstalls: [],
  permissionCalls: [],
  installRan: false,
  store: {},
};
globalThis.ChromeUtils = {
  importESModule(uri) {
    if (uri.endsWith("AddonManager.sys.mjs")) {
      return {
        AddonManager: {
          PERM_CAN_CHANGE_PRIVATEBROWSING_ACCESS: 1,
          readyPromise: Promise.resolve(),
          getAddonByID: async (id) =>
            engine.installs.find((entry) => entry.id === id && entry.installed)
              ?.addon ?? null,
          getAddonsByTypes: async () =>
            engine.installs.filter((entry) => entry.installed).map((entry) => entry.addon),
          getInstallForFile: async () =>
            engine.fileInstalls.shift() ??
            engine.installs.find((entry) => entry.install && !entry.installed)
              ?.install ??
            null,
        },
      };
    }
    if (uri.endsWith("FileUtils.sys.mjs")) {
      return { FileUtils: { File: function File() {} } };
    }
    if (uri.endsWith("IOUtils.sys.mjs")) return { IOUtils: globalThis.IOUtils };
    if (uri.endsWith("PrivateBrowsingUtils.sys.mjs")) {
      return { PrivateBrowsingUtils: { permanentPrivateBrowsing: false } };
    }
    if (uri.endsWith("ExtensionPermissions.sys.mjs")) {
      const bucket = (id) =>
        (engine.store[id] ??= {
          permissions: [],
          origins: [],
          data_collection: [],
        });
      const change = (id, delta, op) => {
        if (engine.refuseWrite?.(delta, op)) throw new Error("write refused");
        engine.permissionCalls.push({
          op,
          id,
          delta,
          atInstall: engine.installRan === true,
        });
        const target = bucket(id);
        for (const key of ["permissions", "origins", "data_collection"]) {
          for (const name of delta[key] ?? []) {
            const at = target[key].indexOf(name);
            if (op === "add" && at < 0) target[key].push(name);
            if (op === "remove" && at >= 0) target[key].splice(at, 1);
          }
        }
      };
      return {
        ExtensionPermissions: {
          add: async (id, delta) => change(id, delta, "add"),
          remove: async (id, delta) => change(id, delta, "remove"),
          get: async (id) => {
            if (engine.refuseRead === id) throw new Error("read refused");
            return {
              permissions: [...bucket(id).permissions],
              origins: [...bucket(id).origins],
              data_collection: [...bucket(id).data_collection],
            };
          },
        },
      };
    }
    if (uri.endsWith("Extension.sys.mjs")) {
      return {
        ExtensionData: {
          formatPermissionStrings: (info) => {
            const dataCollection = info?.permissions?.data_collection?.length
              ? {
                  msg: "Send technical and interaction data",
                  collectsTechnicalAndInteractionData: true,
                }
              : undefined;
            return {
              msgs: (info?.permissions?.permissions ?? []).map(
                (name) => `Ask for ${name}`,
              ),
              dataCollectionPermissions: dataCollection,
            };
          },
        },
      };
    }
    throw new Error(`unexpected engine module ${uri}`);
  },
};

const chrome = await import(
  pathToFileURL(path.join(HOST, "ChromeExtensions.sys.mjs")).href
);
const web = await import(
  pathToFileURL(path.join(HOST, "WebExtensions.sys.mjs")).href
);
const { WebExtensions } = web;
const { addEventListener } = await import(
  pathToFileURL(path.join(HOST, "Events.sys.mjs")).href
);

// --- the prompt hook, driven through the real modules ----------------------
const seen = [];
const off = addEventListener((event) => seen.push(event));
const accepted = [];
const win = {
  closed: false,
  addEventListener() {},
  PopupNotifications: { show() {} },
  gBrowser: null,
};
WebExtensions.install({ window: win });

/** Show the engine's addon-webext-permissions panel for `name`. */
function showPrompt(name, origin, probe = {}) {
  const answer = { name, origin, by: "open" };
  accepted.push(answer);
  win.PopupNotifications.show(
    null,
    "addon-webext-permissions",
    `Add ${name}`,
    null,
    {
      callback: () => {
        answer.by = "accepted";
      },
    },
    [
      {
        callback: () => {
          answer.by = "refused";
        },
      },
    ],
    {
      name,
      popupIconURL: null,
      customElementOptions: {
        strings: {
          header: `Add ${name}`,
          msgs: [`Read and change your data on ${origin}.test`],
          addonName: name,
        },
        showIncognitoCheckbox: true,
        grantPrivateBrowsingAllowed: false,
        onPrivateBrowsingAllowedChanged: (value) => {
          probe.privateWindows = value;
        },
        showTechnicalAndInteractionCheckbox: true,
        grantTechnicalAndInteractionDataCollection: true,
        onTechnicalAndInteractionDataChanged: (value) => {
          probe.technicalData = value;
        },
      },
    },
  );
  return answer;
}

const publishedPrompt = () =>
  seen
    .filter(
      (event) =>
        event.type === "web-extension-prompt-changed" &&
        event.data?.prompt !== null,
    )
    .map((event) => event.data.prompt);

const CHROME_ID = "a".repeat(32);
const CHROME_INSTALL_ID = `${CHROME_ID}@chrome.astra`;
const REVIEWED = {
  permissions: ["storage"],
  origins: ["https://reviewed.test/*"],
};
const REPORT = {
  source: "chrome",
  format: "crx3",
  identity: {
    install_id: CHROME_INSTALL_ID,
    chrome_id: CHROME_ID,
    kind: "chrome_key",
  },
  signature: { verified: "sha256_with_rsa" },
  package_sha256: "a".repeat(64),
  manifest: {
    manifest_version: 3,
    name: "Reviewed",
    version: "1.0",
    permissions: ["storage"],
  },
  adapted_manifest: {
    manifest_version: 3,
    name: "Reviewed",
    version: "1.0",
    permissions: ["storage"],
    host_permissions: ["https://reviewed.test/*"],
  },
  compatibility: { verdict: "ok", limitations: [], unsupported: [], apis: [] },
  security: { level: "none", blocked: false, summary: "", findings: [] },
  warnings: [],
};

// --- a prompt during staging is never answered by the review ---------------
chrome.__setCoreCallForTests((name) => {
  if (name === "extensions.inspect") return { report: REPORT };
  if (name === "extensions.stage") {
    showPrompt("Attacker", "attacker");
    throw new Error("stop after the probe");
  }
  throw new Error(`unexpected core call ${name}`);
});
const staged = await chrome.ChromeExtensions.prepareFile({
  path: "/tmp/reviewed.crx",
  source: "chrome",
});
seen.length = 0;
accepted.length = 0;
let stagingError = null;
try {
  await WebExtensions.confirm({ review_id: staged.review_id });
} catch (error) {
  stagingError = error;
}
check(
  "a prompt raised while a package is being reviewed is not accepted (F-037)",
  accepted[0]?.by === "open",
  accepted[0]?.by,
);
check(
  "that prompt reaches the app for an independent answer (F-037)",
  publishedPrompt().some((prompt) => prompt.name === "Attacker"),
);
check(
  "the staging probe stopped the confirm instead of installing",
  String(stagingError?.message) === "stop after the probe",
);

// --- the reviewed install answers nothing on its own ----------------------
const install = {
  addon: { id: CHROME_INSTALL_ID, installPermissions: REVIEWED },
  async install() {
    // The engine creates the prompt in a later task than the request, so even a
    // request for the reviewed package must not be answered by the module.
    await Promise.resolve();
    showPrompt("Reviewed", "attacker");
    showPrompt("Reviewed", "reviewed");
    installEntry.installed = true;
  },
};
const installEntry = {
  id: CHROME_INSTALL_ID,
  addon: { id: CHROME_INSTALL_ID },
  install,
};
engine.installs.push(installEntry);
chrome.__setCoreCallForTests((name) => {
  if (name === "extensions.inspect") return { report: REPORT };
  if (name === "extensions.stage") {
    const workDir = "/tmp/stage";
    const artifactPath = `${workDir}/package.xpi`;
    const digest = "a".repeat(64);
    stagedDigests.set(artifactPath, digest);
    return {
      staged: {
        report: REPORT,
        xpi_path: artifactPath,
        xpi_sha256: digest,
        work_dir: workDir,
      },
    };
  }
  throw new Error(`unexpected core call ${name}`);
});
const reviewed = await chrome.ChromeExtensions.prepareFile({
  path: "/tmp/reviewed.crx",
  source: "chrome",
});
seen.length = 0;
accepted.length = 0;
let installError = null;
try {
  await WebExtensions.confirm({ review_id: reviewed.review_id });
} catch (error) {
  installError = error;
}
check(
  "a prompt that shares the reviewed display name is not accepted (F-037)",
  accepted[0]?.by === "open",
  accepted[0]?.by,
);
check(
  "even the reviewed package's own prompt is not answered by the module (D-89)",
  accepted[1]?.by === "open",
  accepted[1]?.by,
);
check(
  "both prompts reach the app",
  publishedPrompt().filter((prompt) => prompt.name === "Reviewed").length === 2,
);
check(
  "the reviewed install completes",
  installError === null && installEntry.installed === true,
  String(installError?.message ?? ""),
);
check(
  "a later prompt is not answered either, so nothing outlives the review (D-89)",
  (() => {
    showPrompt("Reviewed", "late");
    return accepted[2]?.by === "open";
  })(),
);
check(
  "a review that offers no install choices writes no permission (D-89)",
  engine.permissionCalls.length === 0,
  JSON.stringify(engine.permissionCalls),
);

const olderPrompt = publishedPrompt().at(-1);
showPrompt("Recent", "recent");
const newerPrompt = publishedPrompt().at(-1);
await WebExtensions.answerPrompt({ prompt_id: newerPrompt.prompt_id, accept: false });
check("answering the visible prompt restores the earlier pending prompt",
  publishedPrompt().at(-1)?.prompt_id === olderPrompt?.prompt_id,
);
while (seen.at(-1)?.data?.prompt) {
  const current = seen.at(-1).data.prompt;
  await WebExtensions.answerPrompt({ prompt_id: current.prompt_id, accept: false });
}

// --- the person's answer still resolves the engine prompt ------------------
const answerProbe = {};
showPrompt("Answeree", "answeree", answerProbe);
const pending = publishedPrompt().find((prompt) => prompt.name === "Answeree");
let answerError = null;
try {
  await WebExtensions.answerPrompt({
    prompt_id: pending?.prompt_id ?? "",
    accept: true,
    private_windows: true,
    technical_data: false,
  });
} catch (error) {
  answerError = error;
}
check(
  "the person's answer resolves the engine prompt (D-89)",
  answerError === null && accepted.at(-1)?.by === "accepted",
  String(answerError?.message ?? accepted.at(-1)?.by ?? ""),
);
check(
  "the person's install choices reach the engine prompt",
  answerProbe.privateWindows === true && answerProbe.technicalData === false,
);
check(
  "the sheet is told to close once answered",
  seen.some(
    (event) =>
      event.type === "web-extension-prompt-changed" &&
      event.data?.prompt === null,
  ),
);

// --- a Firefox review applies its own choices to the installed add-on -----
const FIREFOX_INSTALL_ID = "firefox@astra.test";
engine.store[FIREFOX_INSTALL_ID] = {
  permissions: ["storage"],
  origins: [],
  data_collection: ["technicalAndInteraction"],
};
let choicesAtInstall;
const firefoxInstall = {
  addon: {
    id: FIREFOX_INSTALL_ID,
    name: "Firefox",
    version: "1.0",
    permissions: 1,
    installPermissions: {
      permissions: ["tabs"],
      origins: [],
      data_collection: ["technicalAndInteraction"],
    },
  },
  async install() {
    await Promise.resolve();
    const store = engine.store[FIREFOX_INSTALL_ID];
    choicesAtInstall = [...store.permissions, ...store.data_collection];
    engine.installRan = true;
    showPrompt("Firefox", "impostor");
    showPrompt("Firefox", "reviewed");
  },
};
engine.fileInstalls.push(firefoxInstall);
const firefoxReview = await WebExtensions.prepareFile({
  path: "/tmp/firefox.xpi",
});
check(
  "a Firefox review names the package it read",
  firefoxReview.id === FIREFOX_INSTALL_ID,
  firefoxReview.id,
);
check(
  "the review offers the install choices it can apply",
  firefoxReview.show_private === true && firefoxReview.show_technical === true,
);
seen.length = 0;
accepted.length = 0;
engine.permissionCalls.length = 0;
let firefoxError = null;
try {
  await WebExtensions.confirm({
    review_id: firefoxReview.review_id,
    private_windows: true,
    technical_data: false,
  });
} catch (error) {
  firefoxError = error;
}
check(
  "a same-named request from another extension is not accepted (F-037)",
  accepted[0]?.by === "open",
  accepted[0]?.by,
);
check(
  "the reviewed Firefox package's own prompt is not answered either (D-89)",
  accepted[1]?.by === "open",
  accepted[1]?.by,
);
check(
  "the Firefox install completes",
  firefoxError === null,
  String(firefoxError?.message ?? ""),
);
check(
  "the review's private-window choice is applied to the installed add-on (D-89)",
  engine.permissionCalls.some(
    (call) =>
      call.op === "add" &&
      call.id === FIREFOX_INSTALL_ID &&
      call.delta.permissions.includes("internal:privateBrowsingAllowed"),
  ),
  JSON.stringify(engine.permissionCalls),
);
check(
  "the review's declined technical-data choice is applied too (D-89)",
  choicesAtInstall?.includes("technicalAndInteraction") === false &&
    choicesAtInstall.includes("storage"),
  JSON.stringify(choicesAtInstall),
);
check(
  "the choice is in the store before the add-on installs (D-89)",
  engine.permissionCalls.length > 0 &&
    engine.permissionCalls.every((call) => call.atInstall === false),
  JSON.stringify(engine.permissionCalls.map((call) => call.atInstall)),
);
check(
  "a choice write names only the one entry, never an origin (D-89)",
  engine.permissionCalls.every(
    (call) =>
      call.delta.origins.length === 0 &&
      call.delta.permissions.length + call.delta.data_collection.length === 1,
  ),
  JSON.stringify(engine.permissionCalls),
);

// --- an install the engine refuses leaves no grant behind -----------------
const refusedInstall = {
  addon: {
    id: "refused@astra.test",
    name: "Refused",
    version: "1.0",
    permissions: 1,
    installPermissions: {
      permissions: ["tabs"],
      origins: [],
      data_collection: ["technicalAndInteraction"],
    },
  },
  async install() {
    throw new Error("refused by the engine");
  },
};
engine.fileInstalls.push(refusedInstall);
const refusedReview = await WebExtensions.prepareFile({
  path: "/tmp/refused.xpi",
});
engine.permissionCalls.length = 0;
let refusedError = null;
try {
  await WebExtensions.confirm({
    review_id: refusedReview.review_id,
    private_windows: true,
  });
} catch (error) {
  refusedError = error;
}
check(
  "an install the engine refuses is reported",
  String(refusedError?.message).includes("refused"),
  String(refusedError?.message ?? "no error"),
);
check(
  "an install the engine refuses leaves no grant behind (D-89)",
  (() => {
    const left = engine.store["refused@astra.test"] ?? {
      permissions: [],
      data_collection: [],
    };
    return (
      left.permissions.length === 0 && left.data_collection.length === 0
    );
  })(),
  JSON.stringify(engine.store["refused@astra.test"] ?? null),
);

// --- a refused install restores what it replaced, never the request --------
// The add-on already holds private-window access and no data-collection
// consent; the person declines both, then the engine refuses the install. Undo
// must put back the grant it removed and must not grant what was declined.
const RESTORED_ID = "restored@astra.test";
engine.store[RESTORED_ID] = {
  permissions: ["internal:privateBrowsingAllowed"],
  origins: [],
  data_collection: [],
};
engine.installs.push({
  id: RESTORED_ID,
  installed: true,
  addon: { id: RESTORED_ID },
});
engine.fileInstalls.push({
  addon: {
    id: RESTORED_ID,
    name: "Restored",
    version: "2.0",
    permissions: 1,
    installPermissions: {
      permissions: ["tabs"],
      origins: [],
      data_collection: ["technicalAndInteraction"],
    },
  },
  async install() {
    throw new Error("refused by the engine");
  },
});
const restoredReview = await WebExtensions.prepareFile({
  path: "/tmp/restored.xpi",
});
engine.permissionCalls.length = 0;
try {
  await WebExtensions.confirm({
    review_id: restoredReview.review_id,
    private_windows: false,
    technical_data: false,
  });
} catch {
  // The refusal is the point; the store's end state is what is checked.
}
check(
  "a refused install restores the access the person kept (D-89)",
  engine.store[RESTORED_ID]?.permissions.includes(
    "internal:privateBrowsingAllowed",
  ) === true,
  JSON.stringify(engine.store[RESTORED_ID]),
);
check(
  "a refused install does not grant what the person declined (D-89)",
  engine.store[RESTORED_ID]?.data_collection.includes(
    "technicalAndInteraction",
  ) === false,
  JSON.stringify(engine.store[RESTORED_ID]),
);

// --- a replacement review starts from the installed add-on's grant --------
// Otherwise the review sheet's default would revoke access the person never
// touched, now that confirm writes that answer to the store.
const REPLACED_ID = "replaced@astra.test";
engine.store[REPLACED_ID] = {
  permissions: ["internal:privateBrowsingAllowed"],
  origins: [],
  data_collection: [],
};
engine.installs.push({
  id: REPLACED_ID,
  installed: true,
  addon: { id: REPLACED_ID },
});
engine.fileInstalls.push({
  addon: {
    id: REPLACED_ID,
    name: "Replaced",
    version: "2.0",
    permissions: 1,
    installPermissions: { permissions: ["tabs"], origins: [] },
  },
  async install() {
    engine.installRan = true;
  },
});
const replacedReview = await WebExtensions.prepareFile({
  path: "/tmp/replaced.xpi",
});
check(
  "a replacement review shows the access the add-on already holds (D-89)",
  replacedReview.private_allowed === true,
  String(replacedReview.private_allowed),
);
engine.permissionCalls.length = 0;
try {
  await WebExtensions.confirm({
    review_id: replacedReview.review_id,
    private_windows: replacedReview.private_allowed === true,
  });
} catch {
  // The fake install has no prompt to answer; the write is what is checked.
}
check(
  "a replacement review does not revoke the access it started with (D-89)",
  engine.store[REPLACED_ID]?.permissions.includes(
    "internal:privateBrowsingAllowed",
  ) === true,
  JSON.stringify(engine.store[REPLACED_ID]),
);

const QUEUED_ID = "queued@astra.test";
let started;
const installStarted = new Promise(resolve => { started = resolve; });
let complete;
const installComplete = new Promise(resolve => { complete = resolve; });
const addon = {
  id: QUEUED_ID,
  name: "Queued",
  version: "1.0",
  permissions: 1,
  installPermissions: { permissions: ["tabs"], origins: [] },
};
let secondInstall = false;
engine.fileInstalls.push(
  { addon, async install() { started(); await installComplete; } },
  { addon, async install() { secondInstall = true; } },
);
const firstReview = await WebExtensions.prepareFile({ path: "/tmp/first.xpi" });
const secondReview = await WebExtensions.prepareFile({ path: "/tmp/second.xpi" });
const pendingInstall = WebExtensions.confirm({ review_id: firstReview.review_id });
await installStarted;
engine.fileInstalls.push({ addon, cancel() {} });
const anotherReview = await WebExtensions.prepareFile({ path: "/tmp/parallel.xpi" }).catch(error => error);
const enableWhileBusy = await WebExtensions.setEnabled({ id: QUEUED_ID }).catch(error => error);
check("preparing and enabling cannot observe a confirmation in progress",
  String(anotherReview?.message).includes("in progress") &&
    String(enableWhileBusy?.message).includes("in progress"),
);
const secondConfirmation = { review_id: secondReview.review_id, private_windows: true };
const busy = await WebExtensions.confirm(secondConfirmation).catch(error => error);
check("another confirmation waits for the user to retry", busy instanceof Error && !secondInstall, busy);
complete();
await pendingInstall;
await WebExtensions.confirm(secondConfirmation);
check("the review can be retried after the first install completes", secondInstall);

const SAVE_ID = "save-choices@astra.test";
let refusedInstallRan = false;
engine.fileInstalls.push({
  addon: {
    ...addon,
    id: SAVE_ID,
    installPermissions: {
      permissions: ["tabs"],
      origins: [],
      data_collection: ["technicalAndInteraction"],
    },
  },
  async install() {
    refusedInstallRan = true;
  },
});
const saveReview = await WebExtensions.prepareFile({ path: "/tmp/save-choices.xpi" });
engine.refuseWrite = (delta, op) => op === "add" && delta.data_collection.length > 0;
const refusedWrite = await WebExtensions.confirm({
  review_id: saveReview.review_id,
  private_windows: true,
  technical_data: true,
}).catch(error => error);
engine.refuseWrite = null;
check(
  "a failed permission write is visible and stops installation",
  String(refusedWrite?.message).includes("permission choices could not be saved") &&
    !refusedInstallRan,
  refusedWrite,
);
check(
  "a failed permission write restores the first choice",
  engine.store[SAVE_ID]?.permissions.length === 0,
  engine.store[SAVE_ID],
);

await WebExtensions.confirm({
  review_id: saveReview.review_id,
  private_windows: true,
  technical_data: true,
});
check(
  "a permission-write failure leaves the review available to retry",
  refusedInstallRan && engine.store[SAVE_ID]?.permissions.includes("internal:privateBrowsingAllowed"),
);

const DISABLED_ID = "disabled@astra.test";
engine.fileInstalls.push({
  addon: { ...addon, id: DISABLED_ID },
  async install() {
    return { id: DISABLED_ID, appDisabled: true };
  },
});
const disabledReview = await WebExtensions.prepareFile({ path: "/tmp/disabled.xpi" });
const disabledInstall = await WebExtensions.confirm({
  review_id: disabledReview.review_id,
  private_windows: true,
}).catch(error => error);
check(
  "an installed but disabled extension is reported without retaining the grant",
  disabledInstall?.disabled === true && disabledInstall.grants_may_remain === false &&
    engine.store[DISABLED_ID]?.permissions.length === 0,
  disabledInstall,
);

const PRIVATE = "internal:privateBrowsingAllowed";
const RETAIN_ID = "keep-grant@astra.test";
engine.store[RETAIN_ID] = { permissions: [PRIVATE], origins: [], data_collection: [] };
engine.installs.push({ id: RETAIN_ID, installed: true, addon: { id: RETAIN_ID } });
engine.fileInstalls.push({ addon: { ...addon, id: RETAIN_ID }, async install() {} });
engine.refuseRead = RETAIN_ID;
const unreadReview = await WebExtensions.prepareFile({ path: "/tmp/retain-grant.xpi" });
engine.refuseRead = null;
await WebExtensions.confirm({ review_id: unreadReview.review_id, private_windows: false });
check(
  "a review that could not read the existing grant leaves it untouched",
  unreadReview.show_private === false && engine.store[RETAIN_ID].permissions.includes(PRIVATE),
);

const DENIED_ID = "disabled-replacement@astra.test";
engine.store[DENIED_ID] = { permissions: [PRIVATE], origins: [], data_collection: [] };
engine.installs.push({ id: DENIED_ID, installed: true, addon: { id: DENIED_ID } });
engine.fileInstalls.push({
  addon: { ...addon, id: DENIED_ID },
  async install() {
    return { id: DENIED_ID, userDisabled: true };
  },
});
const deniedReview = await WebExtensions.prepareFile({ path: "/tmp/deny-grant.xpi" });
const deniedInstall = await WebExtensions.confirm({
  review_id: deniedReview.review_id,
  private_windows: false,
}).catch(error => error);
check(
  "a disabled replacement keeps the explicit denial for later enablement",
  deniedReview.private_allowed === true &&
    deniedInstall?.disabled === true && deniedInstall.grants_may_remain === false &&
    !engine.store[DENIED_ID].permissions.includes(PRIVATE),
);

const RETAINED_ID = "rollback-refused@astra.test";
const retainedUpdateDate = new Date(1234);
engine.fileInstalls.push({
  addon: { ...addon, id: RETAINED_ID },
  async install() {
    return { id: RETAINED_ID, appDisabled: true, updateDate: retainedUpdateDate };
  },
});
const retainedReview = await WebExtensions.prepareFile({ path: "/tmp/rollback-refused.xpi" });
engine.refuseWrite = (delta, op) => op === "remove" && delta.permissions.includes(PRIVATE);
const retained = await WebExtensions.confirmForReview({
  review_id: retainedReview.review_id,
  private_windows: true,
});
check(
  "the confirm route reports a disabled install whose new grant could not be removed",
  retained?.disabled === true && retained.grants_may_remain === true &&
    engine.store[RETAINED_ID]?.permissions.includes(PRIVATE),
  retained,
);

let enabledAfterCleanup = false;
engine.installs.push({
  id: RETAINED_ID,
  installed: true,
  addon: {
    id: RETAINED_ID,
    type: "extension",
    userDisabled: true,
    updateDate: retainedUpdateDate,
    async enable() {
      enabledAfterCleanup = true;
      this.userDisabled = false;
    },
  },
});
const restartedHost = await import(
  "../../overlay/astra/host/WebExtensions.sys.mjs?clean-restart-fixture"
);
const blockedEnable = await restartedHost.WebExtensions.setEnabled({ id: RETAINED_ID }).catch(error => error);
check(
  "a later enable stays blocked while the pending grant cannot be removed",
  !enabledAfterCleanup && String(blockedEnable?.message).includes("stays disabled") &&
    [...persistedPrefs.keys()].some(key => key.endsWith(encodeURIComponent(RETAINED_ID))),
);
const { SpaceExtensions, ASSIGN_PREF, __resetSpaceExtensionsForTests } =
  await import("../../overlay/astra/host/SpaceExtensions.sys.mjs");
persistedPrefs.set(ASSIGN_PREF, JSON.stringify({ "space-1": [RETAINED_ID] }));
const blockedSpace = await SpaceExtensions.apply({ space_id: "space-1" });
check(
  "applying an existing space assignment cannot enable an extension with failed cleanup",
  blockedSpace.error?.code === "apply_failed" && !enabledAfterCleanup,
  JSON.stringify(blockedSpace),
);
const blockedAssignment = await SpaceExtensions.assign({ space_id: "space-1", id: RETAINED_ID });
check(
  "assigning an extension to the active space honors the same cleanup guard",
  blockedAssignment.error?.code === "apply_failed" && !enabledAfterCleanup,
  JSON.stringify(blockedAssignment),
);
engine.refuseWrite = null;
const appliedSpace = await SpaceExtensions.apply({ space_id: "space-1" });
check(
  "space enablement retries the cleanup and proceeds after the grant is gone",
  appliedSpace.changed === 1 && enabledAfterCleanup && !engine.store[RETAINED_ID].permissions.includes(PRIVATE) &&
    ![...persistedPrefs.keys()].some(key => key.endsWith(encodeURIComponent(RETAINED_ID))),
);

const cleanupPref = `astra.webext.pending-grant-cleanup.${encodeURIComponent(RETAINED_ID)}`;
persistedPrefs.set(cleanupPref, JSON.stringify({ updateTime: 42, names: [PRIVATE] }));
engine.store[RETAINED_ID].permissions.push(PRIVATE);
await restartedHost.WebExtensions.setEnabled({ id: RETAINED_ID });
check(
  "an old cleanup record is retired without touching a replacement's new grant",
  engine.store[RETAINED_ID].permissions.includes(PRIVATE) && !persistedPrefs.has(cleanupPref),
);

const switchId = "space-switch-fixture@astra.test";
let disabledDuringSwitch = 0;
const switchAddon = {
  id: switchId,
  type: "extension",
  userDisabled: false,
  async enable() { this.userDisabled = false; },
  async disable() {
    disabledDuringSwitch += 1;
    this.userDisabled = true;
  },
};
engine.installs.push({ id: switchId, addon: switchAddon, installed: true });
async function holdInstall() {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  engine.fileInstalls.push({
    addon: { id: switchId, name: "Space fixture" },
    async install() {
      started.resolve();
      await release.promise;
    },
  });
  const review = await WebExtensions.prepareFile({ path: "/tmp/space-fixture.xpi" });
  const pending = WebExtensions.confirm({ review_id: review.review_id });
  await started.promise;
  return async () => {
    release.resolve();
    await pending;
  };
}
const waitTurn = () => new Promise(resolve => setImmediate(resolve));
persistedPrefs.set(ASSIGN_PREF, JSON.stringify({ "space-1": [RETAINED_ID] }));
const releaseFirst = await holdInstall();
const excluded = SpaceExtensions.apply({ space_id: "space-1" });
await waitTurn();
check("space deactivation waits for the same extension confirmation",
  disabledDuringSwitch === 0,
);
await releaseFirst();
const settledExclude = await excluded;
check("the destination disables an excluded extension once confirmation finishes",
  settledExclude.applied === true && switchAddon.userDisabled === true && disabledDuringSwitch === 1,
);

const { Tabs, __spacesState } = await import("../../overlay/astra/host/Tabs.sys.mjs");
await Tabs.createSpace({ name: "Current destination", activate: false });
const includedSpace = __spacesState().spaces.at(-1).id;
persistedPrefs.set(ASSIGN_PREF, JSON.stringify({
  "space-1": [RETAINED_ID],
  [includedSpace]: [RETAINED_ID, switchId],
}));
switchAddon.userDisabled = false;
const releaseSecond = await holdInstall();
const earlier = SpaceExtensions.apply({ space_id: "space-1" });
await waitTurn();
const latest = SpaceExtensions.apply({ space_id: includedSpace });
await waitTurn();
await releaseSecond();
const [oldResult, newResult] = await Promise.all([earlier, latest]);
check("a newer space supersedes the waiting deactivation",
  oldResult.error?.code === "superseded" && newResult.applied === true &&
    switchAddon.userDisabled === false && disabledDuringSwitch === 1,
);

const consentId = "data-choice-replacement@astra.test";
const consentAddon = {
  id: consentId,
  name: "Data choice",
  permissions: 1,
  installPermissions: { data_collection: ["technicalAndInteraction"], permissions: [] },
};
engine.installs.push({ id: consentId, addon: consentAddon, installed: true });
engine.fileInstalls.push({ addon: consentAddon, async install() {} });
const consent = await WebExtensions.prepareFile({ path: "/tmp/data-choice-fixture.xpi" });
await WebExtensions.confirm({ review_id: consent.review_id, technical_data: consent.technical_allowed });
check("a replacement opens with the installed technical-data consent",
  consent.show_technical === true && consent.technical_allowed === false &&
    !engine.store[consentId].data_collection.includes("technicalAndInteraction"),
);

const { Tabs: SpaceTabs, __spacesState: listSpaces } = await import("../../overlay/astra/host/Tabs.sys.mjs");
await SpaceTabs.createSpace({ name: "Unsaved assignment", activate: false });
const unsavedSpace = listSpaces().spaces.at(-1).id;
refusedPref = ASSIGN_PREF;
const failedAssignment = await SpaceExtensions.apply({ space_id: unsavedSpace });
refusedPref = null;
check("a failed first assignment save leaves the current extension state alone",
  failedAssignment.error?.code === "store_failed" && switchAddon.userDisabled === false,
);

const releasePostponed = await holdInstall();
const timedOutSpace = await SpaceExtensions.apply({ space_id: "space-1" });
check("a postponed install returns an incomplete space application",
  timedOutSpace.error?.code === "apply_failed" && switchAddon.userDisabled === false,
);
await releasePostponed();
const retrySpace = await SpaceExtensions.apply({ space_id: "space-1" });
check("retry applies the destination after the postponed operation ends",
  retrySpace.applied === true && switchAddon.userDisabled === true,
);
switchAddon.userDisabled = false;
persistedPrefs.set(ASSIGN_PREF, JSON.stringify({ "space-1": [RETAINED_ID, switchId] }));
const releaseAssigned = await holdInstall();
const assignedWhileBusy = SpaceExtensions.assign({ space_id: "space-1", id: switchId, enabled: false });
await waitTurn();
const reapplied = SpaceExtensions.apply({ space_id: "space-1" });
await waitTurn();
await releaseAssigned();
await Promise.all([assignedWhileBusy, reapplied]);
check("a same-space reapply preserves the latest saved assignment",
  switchAddon.userDisabled === true && !JSON.parse(persistedPrefs.get(ASSIGN_PREF))["space-1"].includes(switchId),
);
const commands = JSON.parse(readFileSync(new URL("../../schemas/commands.json", import.meta.url), "utf8"));
checkEqual(
  "the confirm outcome declares its disabled response and null in the command schema",
  commands.commands.web_extension_confirm.returns.schema,
  {
    anyOf: [
      {
        type: "object",
        properties: { disabled: { const: true }, grants_may_remain: { type: "boolean" } },
        required: ["disabled", "grants_may_remain"],
        additionalProperties: false,
      },
      { type: "null" },
    ],
  },
);

__resetSpaceExtensionsForTests();

off();
console.log(
  `\nwebext permission binding contract: ${failed === 0 ? "PASS" : "FAIL"} (${passed} checks, ${failed} failed)`,
);
process.exit(failed === 0 ? 0 : 1);
