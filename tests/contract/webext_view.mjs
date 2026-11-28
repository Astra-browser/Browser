#!/usr/bin/env node
// P9 contract test: the AddonManager -> WebExtensionView mapping.
//
//   - a running addon maps to enabled/running with its options and site scope
//   - a user-disabled addon maps to off and enabled:false
//   - an app-disabled addon maps to failed
//   - icons, versions, sideloading and pending updates survive
//   - without chrome, list() is an empty array and actions fail (not fake)
//
// Usage: node tests/contract/webext_view.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { HOST, check, passed, failed } from "./lib/harness.mjs";

const { WebExtensions, viewForAddon, addonSidebarOnly } = await import(pathToFileURL(path.join(HOST, "WebExtensions.sys.mjs")).href);
const { addEventListener } = await import(pathToFileURL(path.join(HOST, "Events.sys.mjs")).href);

const running = viewForAddon({
  id: "probe@astra.test",
  name: "Probe",
  version: "1.2.3",
  description: "A probe",
  userDisabled: false,
  appDisabled: false,
  isActive: true,
  iconURL: "moz-extension://x/icon.png",
  optionsURL: "moz-extension://x/options.html",
  foreignInstall: true,
  pendingUpgrade: { version: "1.3.0" },
  userPermissions: { origins: ["https://example.com/*"], permissions: [] },
});
check("the id is the native addon id", running.id === "probe@astra.test");
check("install_id equals the id", running.install_id === running.id);
check("the profile is default", running.profile_id === "default");
check(
  "a running addon is enabled",
  running.enabled === true && running.state === "running",
);
check("the version survives", running.version === "1.2.3");
check("the icon survives", running.icon === "moz-extension://x/icon.png");
check("options are reported", running.has_options === true);
check("a pending update is held", running.held_update === "1.3.0");
check("a foreign install is sideloaded", running.sideloaded === true);
check("site access is detected", running.site_scoped === true);
check("access is all by default", running.access === "all");

const disabled = viewForAddon({
  id: "off@astra.test",
  name: "Off",
  userDisabled: true,
  appDisabled: false,
  isActive: false,
  userPermissions: null,
});
check(
  "a user-disabled addon is off",
  disabled.enabled === false && disabled.state === "off",
);
check("no site access without permissions", disabled.site_scoped === false);
check(
  "site access keeps the list empty",
  Array.isArray(disabled.sites) && disabled.sites.length === 0,
);

const failedAddon = viewForAddon({
  id: "bad@astra.test",
  name: "Bad",
  userDisabled: false,
  appDisabled: true,
  isActive: false,
});
check("an app-disabled addon is failed", failedAddon.state === "failed");
check("a missing addon maps to null", viewForAddon(null) === null);

const listed = await WebExtensions.list();
check(
  "without chrome the list is empty",
  Array.isArray(listed) && listed.length === 0,
);
let refused = false;
try {
  await WebExtensions.setEnabled({ id: "probe@astra.test", enabled: false });
} catch {
  refused = true;
}
check("without chrome an action fails instead of pretending", refused === true);

// --- install prompt bridge (engine panel -> Astra sheet) ------------------
const seen = [];
const off = addEventListener((event) => seen.push(event));
let accepted = false;
let cancelled = false;
let privateChoice = null;
let technicalChoice = null;
const fakeWindow = {
  closed: false,
  addEventListener() {},
  PopupNotifications: { show() {} },
};
check(
  "install hooks a window",
  WebExtensions.install({ window: fakeWindow }) === true,
);
const notification = fakeWindow.PopupNotifications.show(
  null,
  "addon-webext-permissions",
  "Add Probe",
  null,
  { callback: () => (accepted = true) },
  [{ callback: () => (cancelled = true) }],
  {
    name: "Probe",
    popupIconURL: null,
    customElementOptions: {
      strings: {
        header: "Add Probe",
        msgs: ["Read and change your data on probe.test"],
        addonName: "Probe",
      },
      showIncognitoCheckbox: true,
      grantPrivateBrowsingAllowed: false,
      onPrivateBrowsingAllowedChanged: (value) => (privateChoice = value),
      showTechnicalAndInteractionCheckbox: true,
      grantTechnicalAndInteractionDataCollection: true,
      onTechnicalAndInteractionDataChanged: (value) =>
        (technicalChoice = value),
    },
  },
);
check("the native panel is held", typeof notification?.remove === "function");
const promptEvent = seen.find(
  (event) => event.type === "web-extension-prompt-changed",
);
check("the prompt reaches Astra", promptEvent?.data?.prompt?.name === "Probe");
check(
  "its permissions survive",
  promptEvent?.data?.prompt?.messages?.[0] ===
    "Read and change your data on probe.test",
);
check(
  "both optional choices are offered",
  promptEvent?.data?.prompt?.show_private === true &&
    promptEvent?.data?.prompt?.show_technical === true,
);
if (promptEvent?.data?.prompt?.prompt_id) {
  await WebExtensions.answerPrompt({
    prompt_id: promptEvent.data.prompt.prompt_id,
    accept: true,
    private_windows: true,
    technical_data: false,
  });
}
check(
  "accept resolves the engine prompt",
  accepted === true && cancelled === false,
);
check("the private-window choice reaches the engine", privateChoice === true);
check(
  "the technical-data choice reaches the engine",
  technicalChoice === false,
);
check(
  "the sheet is told to close",
  seen.some(
    (event) =>
      event.type === "web-extension-prompt-changed" &&
      event.data?.prompt === null,
  ),
);
WebExtensions.detach({ window: fakeWindow });
check(
  "uninstall restores the native show",
  fakeWindow.PopupNotifications.show !== undefined,
);
off();

// --- the action projection follows AddonManager itself ---------------------
// #53: an extension installed/updated/enabled outside Astra's own calls had a
// live engine action while its row still said it had none, because nothing
// republished the projection.
const actionAddon = {
  id: "sidebar-entry@astra.test",
  name: "Sidebar Entry",
  version: "1.0",
  userDisabled: false,
  appDisabled: false,
  isActive: true,
  hidden: false,
  iconURL: "moz-extension://x/icon.png",
  optionsURL: "",
  pendingUpgrade: null,
  foreignInstall: false,
  userPermissions: null,
};
const sidePanelAddon = {
  ...actionAddon,
  id: "sidebar-only@astra.test",
  name: "Sidebar Only",
};
const manifests = new Map([
  [
    actionAddon.id,
    {
      browser_action: { default_title: "Sidebar Entry" },
      sidebar_action: { default_panel: "panel.html" },
    },
  ],
  [sidePanelAddon.id, { sidebar_action: { default_panel: "panel.html" } }],
]);
const installedAddons = [];
const addonListeners = new Set();
const fakeManager = {
  readyPromise: Promise.resolve(),
  async getAddonsByTypes() {
    return installedAddons.slice();
  },
  async getAddonByID(id) {
    return installedAddons.find((addon) => addon.id === id) ?? null;
  },
  addAddonListener(listener) {
    addonListeners.add(listener);
  },
  removeAddonListener(listener) {
    addonListeners.delete(listener);
  },
};
globalThis.WebExtensionPolicy = {
  getByID: (id) => (manifests.has(id) ? { manifest: manifests.get(id) } : null),
};
globalThis.ChromeUtils = {
  importESModule(url) {
    if (url.includes("AddonManager")) return { AddonManager: fakeManager };
    throw new Error(`not available in this contract test: ${url}`);
  },
};
const tab = { getAttribute: (name) => (name === "astra-tab-id" ? "tab-1" : null) };
const actionWindow = {
  closed: false,
  document: { documentElement: {} },
  gBrowser: { selectedTab: tab },
  gUnifiedExtensions: {
    browserActionFor: (policy) =>
      policy?.manifest?.browser_action
        ? {
            action: {
              getContextData: () => ({ title: "Sidebar Entry", badgeText: "" }),
              isShownForTab: () => true,
            },
          }
        : null,
  },
  addEventListener() {},
};
const projections = [];
const stopProjections = addEventListener((event) => {
  if (event.type === "extension-actions-changed") projections.push(event.data);
});
const latestActions = () =>
  projections.at(-1)?.actions?.map((action) => action.runtime.install_id) ?? [];

check(
  "a sidebar_action plus a browser_action is not sidebar-only",
  addonSidebarOnly({ id: actionAddon.id }) === false,
);
check(
  "a manifest with only sidebar_action is sidebar-only",
  addonSidebarOnly({ id: sidePanelAddon.id }) === true,
);
check(
  "an unknown addon is not classified as sidebar-only",
  addonSidebarOnly({ id: "missing@astra.test" }) === false &&
    addonSidebarOnly(null) === false,
);

WebExtensions.install({ window: actionWindow });
await new Promise((resolve) => setTimeout(resolve, 120));
check(
  "install watches AddonManager exactly once",
  addonListeners.size === 1,
);
check(
  "no action is projected before the extension exists",
  latestActions().length === 0,
);

installedAddons.push(actionAddon, sidePanelAddon);
for (const listener of addonListeners) listener.onInstalled(actionAddon);
await new Promise((resolve) => setTimeout(resolve, 300));
check(
  "an install outside Astra republishes the projection",
  latestActions().includes(actionAddon.id),
);
check(
  "a sidebar-only extension projects no toolbar action",
  !latestActions().includes(sidePanelAddon.id),
);

const listedWithActions = await WebExtensions.list();
const sidePanelView = listedWithActions.find(
  (view) => view.id === sidePanelAddon.id,
);
const actionView = listedWithActions.find((view) => view.id === actionAddon.id);
check(
  "the sidebar-only row is marked so the refusal can be shown",
  sidePanelView?.sidebar_only === true,
);
check(
  "an extension with an action is not marked sidebar-only",
  actionView?.sidebar_only === false,
);
check(
  "sidebar-only is carried through the pure mapper",
  viewForAddon(actionAddon, { sidebarOnly: true }).sidebar_only === true &&
    viewForAddon(actionAddon).sidebar_only === false,
);

WebExtensions.detach({ window: actionWindow });
stopProjections();
check(
  "teardown removes the AddonManager listener",
  addonListeners.size === 0,
);

console.log(
  `\nwebext view contract: ${failed === 0 ? "PASS" : "FAIL"} (${passed} checks, ${failed} failed)`,
);
process.exit(failed === 0 ? 0 : 1);
