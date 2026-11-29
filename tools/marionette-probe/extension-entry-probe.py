"""Live probe: an installed extension gets an Astra entry point (#53).

An extension installed through `AddonManager` (a temporary package, a restored
Chrome package, an engine prompt) has a live action in the engine. Astra's
extensions surface must show that action without waiting for a tab event, and
a sidebar-only extension must state the refusal instead of offering a dead
control. The native sidebar stays inert throughout (D-65).

Usage: python tools/marionette-probe/extension-entry-probe.py [outdir]
Exit 0 PASS, 1 FAIL, 2 SKIP (no built binary).
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "tests", "contract"))
import astra_env  # noqa: E402
import load_state as L  # noqa: E402

FIREFOX = astra_env.BINARY
PORT = int(os.environ.get("ASTRA_EXT_ENTRY_PORT", "2915"))
OUT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="astra-ext-entry-"))
os.makedirs(OUT, exist_ok=True)

if not os.path.exists(FIREFOX):
    print("SKIP no built binary at", FIREFOX)
    sys.exit(2)

ACTION_ID = "entry-action@astra.test"
SIDEBAR_ID = "entry-sidebar@astra.test"
REFUSAL = "Sidebar panels are not shown in Astra"

BG = """
browser.browserAction.onClicked.addListener(async () => {
  try { await browser.browserAction.setBadgeText({ text: "A9" }); } catch (e) {}
  try { await browser.sidebarAction.open(); } catch (e) {}
});
"""

RUN = r"""
const done = arguments[arguments.length - 1];
(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = { steps: [] };
  const step = (name, ok, detail) => out.steps.push({ name, ok: ok === true, detail: detail ?? null });
  const inertSidebar = () => {
    const controller = window.SidebarController;
    const box = document.getElementById("sidebar-box");
    const container = document.getElementById("sidebar-container");
    return {
      initialized: controller?.isInitialized === true,
      boxVisible: !!box && box.getBoundingClientRect().width > 0,
      containerHidden: !container || getComputedStyle(container).display === "none",
    };
  };
  const clean = (state) => !state.initialized && !state.boxVisible && state.containerHidden;
  try {
    let host = null;
    for (let i = 0; i < 120; i += 1) {
      host = Services.astraHost;
      if (host?.WebExtensions && host?.Tabs) break;
      await wait(250);
    }
    if (!host?.WebExtensions) { done(JSON.stringify({ error: "no WebExtensions host" })); return; }

    let shellFrame = null;
    let app = null;
    for (let i = 0; i < 200; i += 1) {
      shellFrame = document.querySelector(".astra-frame");
      const inner = document.querySelector("[data-astra-app-frame]");
      if (shellFrame?.getAttribute("data-app-booted") === "true" && inner?.contentDocument) {
        app = inner.contentDocument;
        break;
      }
      await wait(250);
    }
    step("the app frame is booted", !!app && shellFrame.getAttribute("data-app-booted") === "true");
    if (!app) { done(JSON.stringify(out)); return; }
    const baseline = inertSidebar();
    step("the native sidebar starts inert", clean(baseline), baseline);

    // The shared event pump carries every projection the shell emitted.
    const projections = () => (host.eventsSince(0).events ?? [])
      .filter((entry) => entry.type === "extension-actions-changed")
      .map((entry) => entry.data);
    const lastProjection = () => projections().at(-1) ?? null;
    const actionSeen = () => projections().some((view) =>
      (view?.actions ?? []).some((action) => action.runtime.install_id === "__ACTION_ID__"));
    const sidebarProjected = () => projections().some((view) =>
      (view?.actions ?? []).some((action) => action.runtime.install_id === "__SIDEBAR_ID__"));

    const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
    await AddonManager.readyPromise;
    const reported = [];
    const listener = {
      onInstalling: () => reported.push("onInstalling"),
      onInstalled: () => reported.push("onInstalled"),
      onEnabling: () => reported.push("onEnabling"),
      onEnabled: () => reported.push("onEnabled"),
    };
    AddonManager.addAddonListener(listener);
    const installError = async (directory) => {
      try {
        await AddonManager.installTemporaryAddon(new FileUtils.File(directory));
        return null;
      } catch (error) {
        return {
          name: String(error?.name ?? ""),
          message: String(error?.message ?? ""),
          text: String(error),
        };
      }
    };
    // Install through AddonManager, not through Astra's own install/review path:
    // the projection has to follow AddonManager itself.
    const actionInstall = await installError(__ACTION_DIR_JSON__);
    const sidebarInstall = await installError(__SIDEBAR_DIR_JSON__);
    AddonManager.removeAddonListener(listener);
    step("both temporary installs were accepted", actionInstall === null && sidebarInstall === null,
      { action: actionInstall, sidebar: sidebarInstall });
    step("AddonManager reported the installs", reported.length > 0, reported);

    for (let i = 0; i < 80 && !actionSeen(); i += 1) await wait(150);
    let scanState = null;
    try {
      scanState = JSON.parse(host.WebExtensions.__lastActionScan?.() ?? "{}");
    } catch (error) {
      scanState = String(error);
    }
    step("the install republished the action projection",
      actionSeen(), { projections: projections().length, last: lastProjection(),
        scan: scanState });
    step("the sidebar-only extension projects no toolbar action",
      !sidebarProjected(), lastProjection());

    // The manage page lists the addon and is where the row's open control lives.
    const buttons = [...(app?.querySelectorAll(".utility-bar button") ?? [])];
    const extensionsButton = buttons.find((button) =>
      button.getAttribute("title") === "Extensions" || button.getAttribute("aria-label") === "Extensions");
    step("the sidebar exposes Extensions", !!extensionsButton);
    if (!extensionsButton) { done(JSON.stringify(out)); return; }
    extensionsButton.click();
    await wait(500);
    const hub = app?.querySelector("[data-extension-hub]");
    const hubRow = hub?.querySelector('[data-web-extension="__ACTION_ID__"]');
    step("the extension door shows the live action",
      (hubRow?.textContent ?? "").includes("Ready on this page"),
      hubRow?.textContent ?? null);
    const menu = app?.querySelector('.bar-popover[data-open="true"]');
    const manage = [...(menu?.querySelectorAll("button") ?? [])]
      .find((button) => button.textContent?.trim() === "Manage extensions");
    step("the door offers Manage extensions", !!manage);
    if (manage) manage.click();
    await wait(1200);

    let row = null;
    for (let i = 0; i < 40; i += 1) {
      row = app?.querySelector('.library-shell [data-web-extension="__ACTION_ID__"]');
      if (row) break;
      await wait(250);
    }
    step("the installed extension has a manager row", !!row);
    if (extensionsButton) {
      extensionsButton.click();
      await wait(500);
      const parkedHub = app?.querySelector("[data-extension-hub]");
      const parkedRow = parkedHub?.querySelector('[data-web-extension="__ACTION_ID__"]');
      step("the extension door keeps the action while an Astra page is in front",
        (parkedRow?.textContent ?? "").includes("Ready on this page"),
        parkedRow?.textContent ?? null);
      const close = app?.querySelector('.bar-popover[data-open="true"]');
      if (close) close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await wait(250);
    }
    const open = row?.querySelector('[data-row-action="extension"]');
    step("the row offers an Astra action", !!open, open?.getAttribute("data-row-action") ?? null);
    const sidebarRow = app?.querySelector('.library-shell [data-web-extension="__SIDEBAR_ID__"]');
    step("the sidebar-only extension has a manager row", !!sidebarRow);
    const refusal = sidebarRow?.querySelector('[data-extension-refusal="sidebar"]');
    step("the sidebar-only row states the refusal",
      !!refusal && refusal.textContent.includes(__REFUSAL_JSON__),
      refusal?.textContent ?? sidebarRow?.textContent?.slice(0, 200) ?? null);
    step("the sidebar-only row offers no open control",
      !!sidebarRow && !sidebarRow.querySelector('[data-row-action="extension"]'));

    if (open) {
      open.click();
      await wait(900);
      const policy = window.WebExtensionPolicy.getByID("__ACTION_ID__");
      const api = window.gUnifiedExtensions.browserActionFor(policy);
      const badge = api?.action?.getContextData(gBrowser.selectedTab)?.badgeText ?? "";
      step("the extension's own action handler ran", badge === "A9", badge);
    }
    const afterInvoke = inertSidebar();
    step("opening the action never opened the native sidebar", clean(afterInvoke), afterInvoke);

    try {
      await host.WebExtensions.uninstall({ id: "__ACTION_ID__" });
      await host.WebExtensions.uninstall({ id: "__SIDEBAR_ID__" });
      step("the probe extensions were removed", true);
    } catch (error) {
      step("the probe extensions were removed", false, String(error));
    }
    done(JSON.stringify(out));
  } catch (error) {
    done(JSON.stringify({ ...out, error: String(error?.stack ?? error) }));
  }
})()
"""


def make_extension(directory, manifest):
    os.makedirs(directory, exist_ok=True)
    with open(os.path.join(directory, "manifest.json"), "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2)
    with open(os.path.join(directory, "panel.html"), "w", encoding="utf-8") as handle:
        handle.write("<!doctype html><meta charset=utf-8><title>probe</title><p>probe</p>")
    if manifest.get("background"):
        with open(os.path.join(directory, "bg.js"), "w", encoding="utf-8") as handle:
            handle.write(BG)


def main():
    profile = tempfile.mkdtemp(prefix="astra-ext-entry-profile-")
    action_dir = os.path.join(OUT, "entry-action")
    sidebar_dir = os.path.join(OUT, "entry-sidebar")
    make_extension(action_dir, {
        "manifest_version": 2,
        "name": "Entry Action Probe",
        "version": "1.0",
        "browser_specific_settings": {"gecko": {"id": ACTION_ID}},
        "browser_action": {"default_title": "Entry Action Probe"},
        "sidebar_action": {
            "default_title": "Entry Action Probe",
            "default_panel": "panel.html",
            "open_at_install": False,
        },
        "background": {"scripts": ["bg.js"]},
    })
    make_extension(sidebar_dir, {
        "manifest_version": 2,
        "name": "Entry Sidebar Only",
        "version": "1.0",
        "browser_specific_settings": {"gecko": {"id": SIDEBAR_ID}},
        "sidebar_action": {
            "default_title": "Entry Sidebar Only",
            "default_panel": "panel.html",
            "open_at_install": False,
        },
    })
    with open(os.path.join(profile, "user.js"), "w", encoding="utf-8") as prefs:
        prefs.write(
            'user_pref("marionette.port", %d);\n'
            'user_pref("astra.onboarding.force", "skip");\n'
            'user_pref("browser.shell.checkDefaultBrowser", false);\n'
            'user_pref("extensions.autoDisableScopes", 0);\n'
            'user_pref("extensions.enabledScopes", 15);\n' % PORT
        )
    log = open(os.path.join(OUT, "browser.log"), "wb")
    process = subprocess.Popen(
        [FIREFOX, "-profile", profile, "-no-remote", "-remote-allow-system-access",
         "--marionette", "about:blank"],
        cwd=os.path.dirname(FIREFOX), stdout=log, stderr=subprocess.STDOUT,
    )
    out = {}
    try:
        session = L.Marionette(PORT, timeout=120)
        session.sock.settimeout(300)
        session.cmd("WebDriver:NewSession", {"capabilities": {}})
        session.cmd("WebDriver:SetTimeouts", {"script": 240000, "implicit": 0, "pageLoad": 120000})
        session.cmd("Marionette:SetContext", {"value": "chrome"})
        time.sleep(4)
        script = (RUN
                  .replace("__ACTION_DIR_JSON__", json.dumps(action_dir))
                  .replace("__SIDEBAR_DIR_JSON__", json.dumps(sidebar_dir))
                  .replace("__REFUSAL_JSON__", json.dumps(REFUSAL))
                  .replace("__ACTION_ID__", ACTION_ID)
                  .replace("__SIDEBAR_ID__", SIDEBAR_ID))
        out = json.loads(session.execute_async(script))
    finally:
        try:
            if "session" in locals():
                session.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
        except Exception:
            pass
        try:
            process.wait(timeout=15)
        except Exception:
            process.kill()
        log.close()
        shutil.rmtree(profile, ignore_errors=True)

    steps = out.get("steps") or []
    with open(os.path.join(OUT, "result.json"), "w", encoding="utf-8") as handle:
        json.dump(out, handle, indent=2)
    for entry in steps:
        print(("PASS " if entry.get("ok") else "FAIL ") + entry.get("name", "")
              + ((" :: " + json.dumps(entry.get("detail"))[:400]) if entry.get("detail") is not None else ""))
    if out.get("error"):
        print("ERROR " + str(out["error"])[:1500])
    passed = sum(1 for entry in steps if entry.get("ok"))
    print("\nextension entry: %d passed, %d failed" % (passed, len(steps) - passed))
    if out.get("error") or not steps:
        return 1
    return 0 if passed == len(steps) else 1


if __name__ == "__main__":
    sys.exit(main())
