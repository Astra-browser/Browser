#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// D-89 contract: an extension permission prompt is answered only by the exact
// installation the person reviewed, named by the engine's own identity.
//
// F-037: the prompt hook used to keep one approval for the whole module and
// match it by display name, or by an empty name that matched every prompt, so
// any extension's optional-permission request was accepted while a different
// package was being reviewed. These checks drive the real modules with a fake
// engine: a prompt that is not the reviewed installation's own must reach the
// app, and the reviewed installation's prompt must still be answered with the
// choices the review collected.
//
// Usage: node tests/contract/webext_permission_binding.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, passed, failed } from "./lib/harness.mjs";

// --- the engine surface these modules reach through globals -----------------
globalThis.Ci = { nsIFile: function NsIFile() {} };
globalThis.Cc = {};
globalThis.Services = {
  dirsvc: { get: () => ({ path: "/tmp/astra-f037-contract" }) },
  prefs: {
    // A build that accepts unsigned packages installs through AddonManager, so
    // the install prompt path is the one under test.
    getBoolPref: (name, fallback) =>
      name === "xpinstall.signatures.required" ? false : fallback,
    getStringPref: (name, fallback) => fallback,
    setStringPref: () => {},
  },
};
globalThis.IOUtils = {
  makeDirectory: async () => {},
  write: async () => {},
  writeJSON: async () => {},
  readJSON: async () => {
    throw new Error("no record yet");
  },
  remove: async () => {},
  move: async () => {},
  getChildren: async () => [],
};

const engine = {
  installs: [],
  fileInstalls: [],
};
globalThis.ChromeUtils = {
  importESModule(uri) {
    if (uri.endsWith("AddonManager.sys.mjs")) {
      return {
        AddonManager: {
          PERM_CAN_CHANGE_PRIVATEBROWSING_ACCESS: 1,
          readyPromise: Promise.resolve(),
          getAddonByID: async (id) =>
            engine.installs.find((entry) => entry.id === id && entry.installed)?.addon ??
            null,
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
    if (uri.endsWith("Extension.sys.mjs")) {
      return {
        ExtensionData: {
          formatPermissionStrings: (info) => ({
            msgs: (info?.permissions?.permissions ?? []).map(
              (name) => `Ask for ${name}`,
            ),
          }),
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
// Before D-89 the module exposed no binding rule at all, so the checks below
// fail on that tree instead of aborting the suite.
const binding = (approval, request) =>
  typeof web.approvalCoversRequest === "function"
    ? web.approvalCoversRequest(approval, request)
    : "not implemented";
const noteWebExtensionRequest =
  typeof web.noteWebExtensionRequest === "function"
    ? web.noteWebExtensionRequest
    : () => {};
const { addEventListener } = await import(
  pathToFileURL(path.join(HOST, "Events.sys.mjs")).href
);

// --- the pure rule ---------------------------------------------------------
const set = (permissions = [], origins = [], data_collection = []) => ({
  permissions: [...permissions].sort(),
  origins: [...origins].sort(),
  data_collection: [...data_collection].sort(),
});
const approval = (id, permissions) => ({ id, permissions, choices: {} });
const request = (id, permissions) => ({ id, permissions });

check(
  "an approval answers the exact installation it was armed for (D-89)",
  binding(
    approval("reviewed@astra.test", set(["storage"], ["https://a.test/*"])),
    request("reviewed@astra.test", set(["storage"], ["https://a.test/*"])),
  ) === true,
);
check(
  "an approval does not answer another extension with the same display name (F-037)",
  binding(
    approval("reviewed@astra.test", set(["storage"])),
    request("attacker@astra.test", set(["storage"])),
  ) === false,
);
check(
  "an approval without an id answers nothing (F-037)",
  binding(
    approval("", set(["storage"])),
    request("", set(["storage"])),
  ) === false,
);
check(
  "an approval does not answer a request with no observation (F-037)",
  binding(
    approval("reviewed@astra.test", set(["storage"])),
    null,
  ) === false,
);
check(
  "an approval does not answer a wider permission set (F-037)",
  binding(
    approval("reviewed@astra.test", set(["storage"])),
    request("reviewed@astra.test", set(["storage", "tabs"])),
  ) === false,
);
check(
  "an approval does not answer a different origin (F-037)",
  binding(
    approval("reviewed@astra.test", set([], ["https://a.test/*"])),
    request("reviewed@astra.test", set([], ["https://b.test/*"])),
  ) === false,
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
        showTechnicalAndInteractionCheckbox: false,
        grantTechnicalAndInteractionDataCollection: true,
        onTechnicalAndInteractionDataChanged: () => {},
      },
    },
  );
  return answer;
}

const CHROME_ID = "a".repeat(32);
const CHROME_INSTALL_ID = `${CHROME_ID}@chrome.astra`;
const REVIEWED = {
  permissions: ["storage"],
  origins: ["https://reviewed.test/*"],
};
const REPORT = {
  source: "chrome",
  format: "crx3",
  identity: { install_id: CHROME_INSTALL_ID, chrome_id: CHROME_ID, kind: "chrome_key" },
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
  seen.some(
    (event) =>
      event.type === "web-extension-prompt-changed" &&
      event.data?.prompt?.name === "Attacker",
  ),
);
check(
  "the staging probe stopped the confirm instead of installing",
  String(stagingError?.message) === "stop after the probe",
);

// --- the reviewed installation answers only its own prompt ----------------
const installProbe = {};
const install = {
  addon: { id: CHROME_INSTALL_ID, installPermissions: REVIEWED },
  async install() {
    noteWebExtensionRequest({
      wrappedJSObject: {
        browser: null,
        name: "Attacker",
        id: "attacker@astra.test",
        permissions: { permissions: ["tabs"], origins: [] },
      },
    });
    showPrompt("Reviewed", "attacker");
    noteWebExtensionRequest({
      wrappedJSObject: {
        info: {
          addon: { id: CHROME_INSTALL_ID, installPermissions: REVIEWED },
          permissions: REVIEWED,
        },
        target: null,
      },
    });
    showPrompt("Reviewed", "reviewed", installProbe);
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
    return {
      staged: {
        report: REPORT,
        xpi_path: "/tmp/reviewed.xpi",
        xpi_sha256: "a".repeat(64),
        work_dir: "/tmp/stage",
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
  await WebExtensions.confirm({
    review_id: reviewed.review_id,
    private_windows: true,
    technical_data: false,
  });
} catch (error) {
  installError = error;
}
const impostor = accepted[0];
const own = accepted[1];
check(
  "an unrelated extension with the reviewed display name is not accepted (F-037)",
  impostor?.by === "open",
  impostor?.by,
);
check(
  "the reviewed installation's own prompt is answered silently (D-89)",
  own?.by === "accepted",
  own?.by,
);
check(
  "the review's private-window choice reaches the engine (D-89)",
  installProbe.privateWindows === true,
);
check(
  "the reviewed install completes",
  installError === null && installEntry.installed === true,
  String(installError?.message ?? ""),
);
check(
  "the reviewed approval is spent, not reused (D-89)",
  (() => {
    showPrompt("Reviewed", "late");
    return accepted[2]?.by === "open";
  })(),
);

// --- an observation from an earlier task is not reused --------------------
noteWebExtensionRequest({
  wrappedJSObject: {
    info: {
      addon: { id: CHROME_INSTALL_ID, installPermissions: REVIEWED },
      permissions: REVIEWED,
    },
    target: null,
  },
});
await Promise.resolve();
showPrompt("Reviewed", "stale");
check(
  "an observation from an earlier task cannot answer a later prompt (F-037)",
  accepted[3]?.by === "open",
  accepted[3]?.by,
);

// --- a Firefox review arms the package, never its name --------------------
const FIREFOX_INSTALL_ID = "firefox@astra.test";
const firefoxInstall = {
  addon: {
    id: FIREFOX_INSTALL_ID,
    name: "Firefox",
    version: "1.0",
    installPermissions: { permissions: ["tabs"], origins: [] },
  },
  async install() {
    noteWebExtensionRequest({
      wrappedJSObject: {
        browser: null,
        name: "Firefox",
        id: "impostor@astra.test",
        permissions: { permissions: ["tabs"], origins: [] },
      },
    });
    showPrompt("Firefox", "impostor");
    noteWebExtensionRequest({
      wrappedJSObject: {
        info: {
          addon: {
            id: FIREFOX_INSTALL_ID,
            installPermissions: { permissions: ["tabs"], origins: [] },
          },
          permissions: { permissions: ["tabs"], origins: [] },
        },
        target: null,
      },
    });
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
seen.length = 0;
accepted.length = 0;
let firefoxError = null;
try {
  await WebExtensions.confirm({ review_id: firefoxReview.review_id });
} catch (error) {
  firefoxError = error;
}
check(
  "a same-named request from another extension is not accepted (F-037)",
  accepted[0]?.by === "open",
  accepted[0]?.by,
);
check(
  "the reviewed Firefox package's own prompt is answered (D-89)",
  accepted[1]?.by === "accepted",
  accepted[1]?.by,
);
check(
  "the Firefox install completes",
  firefoxError === null,
  String(firefoxError?.message ?? ""),
);

off();
console.log(
  `\nwebext permission binding contract: ${failed === 0 ? "PASS" : "FAIL"} (${passed} checks, ${failed} failed)`,
);
process.exit(failed === 0 ? 0 : 1);
