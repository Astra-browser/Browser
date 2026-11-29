#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Live proof for the native surfaces lane.

Launches the packaged dev build, opens real pages, and drives the same Host
API the app calls: native split view create/resize/replace/leave/restore,
peek capture of a real page, per-space history and extension reads,
cross-space cloning, and a light/dark measurement of the app frame.

Usage: python3 tools/marionette-probe/native-surfaces-probe.py <profile> <outdir>
Exit 0 on PASS, 1 on FAIL. The browser is closed before exit.
"""

import base64
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
import astra_env  # noqa: E402
import astra_ready  # noqa: E402

HOST, PORT = "127.0.0.1", 2828
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FIREFOX = astra_env.BINARY


class Marionette:
    def __init__(self, port):
        self.sock = socket.create_connection((HOST, port), timeout=180)
        self.f = self.sock.makefile("rb")
        self._id = 0
        self._read()

    def _read(self):
        data = b""
        while b":" not in data:
            chunk = self.f.read(1)
            if not chunk:
                raise EOFError("server closed")
            data += chunk
        length = int(data.split(b":")[0])
        rest = data.split(b":", 1)[1]
        while len(rest) < length:
            chunk = self.f.read(length - len(rest))
            if not chunk:
                raise EOFError("server closed mid-message")
            rest += chunk
        return json.loads(rest.decode())

    def cmd(self, method, params=None):
        self._id += 1
        payload = json.dumps([0, self._id, method, params or {}]).encode()
        self.sock.sendall(str(len(payload)).encode() + b":" + payload)
        while True:
            msg = self._read()
            if isinstance(msg, list) and len(msg) == 4 and msg[1] == self._id:
                if msg[2]:
                    raise RuntimeError(f"{method} -> {msg[2]}: {json.dumps(msg[3])[:800]}")
                return msg[3]

    def async_script(self, script, args=None, timeout=90):
        # The socket must outlive the script limit: readiness waits inside the
        # script spend their own bounded allowance, and a shorter socket timeout
        # would cut a slow run short before that allowance is used.
        self.sock.settimeout(timeout + 60)
        self.cmd("WebDriver:SetTimeouts", {"script": timeout * 1000})
        reply = self.cmd("WebDriver:ExecuteAsyncScript", {"script": script, "args": args or []})
        return reply.get("value")


SPLIT_SCRIPT = r"""
const done = arguments[arguments.length - 1];
(async () => {
  const out = { steps: [] };
  const host = window.__astraHost;
  out.hostKeys = host ? Object.keys(host).sort() : null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Suppressed native surfaces. Captured before anything else runs, so the
  // rows describe startup, not a later gesture that legitimately initialises
  // a surface. CSS hiding is not proof: both signals below are live state.
  out.nativeSurfaces = (() => {
    const observes = (topic, target) => {
      try {
        const enumerator = Services.obs.enumerateObservers(topic);
        while (enumerator.hasMoreElements()) {
          let wrapped = null;
          try {
            wrapped = enumerator.getNext().wrappedJSObject;
          } catch (e) {
            continue;
          }
          if (wrapped === target) {
            return true;
          }
        }
      } catch (e) {}
      return false;
    };
    const controller = typeof SidebarController !== "undefined" ? SidebarController : null;
    const aiWindow = (() => {
      try {
        return ChromeUtils.importESModule(
          "moz-src:///browser/components/aiwindow/ui/modules/AIWindow.sys.mjs"
        ).AIWindow;
      } catch (e) {
        return null;
      }
    })();
    const box = document.getElementById("ai-window-box");
    return {
      sidebar: {
        exists: !!controller,
        initialized: controller?.initialized === true,
        state: !!controller?._state,
        revampComponentsLoaded: controller?.revampComponentsLoaded === true,
        defined: ["sidebar-main", "sidebar-panel-header"].filter(
          (name) => !!customElements.get(name)
        ),
        observerState: {
          fullscreen: !!controller?._fullscreenObserver,
          locales: !!controller?._localesObserverAdded,
          tabstrip: !!controller?._tabstripOrientationObserverAdded,
          aiWindow: !!controller?._aiWindowObserverAdded,
          windowRestored: !!controller?._windowRestoredObserverAdded,
          density: !!window.gUIDensity?._sidebarStateObserver,
        },
        stateFlags: {
          box: !!controller?._box,
          openPopups: !!controller?._openPopups,
        },
        observes: {
          locales: !!controller && observes("intl:app-locales-changed", controller),
          tabstrip: !!controller && observes("tabstrip-orientation-change", controller),
          aiWindowState: !!controller && observes("ai-window-state-changed", controller),
          windowRestored: !!controller &&
            observes("sessionstore-single-window-restored", controller),
        },
      },
      ai: {
        exists: !!aiWindow,
        initialized: aiWindow?._initialized === true,
        windowState: !!aiWindow?._windowStates?.has(window),
        tabStateManager: !!aiWindow?._aiWindowTabStateManagers?.has(window),
        browserMounted: !!document.getElementById("ai-window-browser"),
        stackChildren: box?.querySelector(".ai-window-browser-stack")?.children.length ?? null,
        widgets: !!aiWindow &&
          (aiWindow._switcherWidgetCreated === true ||
            aiWindow._monitorWidgetCreated === true ||
            aiWindow._groupTabsWidgetCreated === true),
        aiWindowMenu: !!aiWindow?._aiWindowMenu,
        chatStoreDefined: !!aiWindow &&
          !!Object.getOwnPropertyDescriptor(aiWindow, "chatStore"),
        rootAiAttributes: ["hide-ai-sidebar", "aiwindow-immersive-view", "aiwindow-first-run"]
          .filter((name) => document.documentElement.hasAttribute(name)),
        observes: {
          tabstrip: !!aiWindow && observes("tabstrip-orientation-change", aiWindow),
          region: !!aiWindow && observes("browser-region-updated", aiWindow),
        },
      },
    };
  })();
  const attempt = async (name, fn) => {
    try { out[name] = await fn(); out.steps.push(name + ":ok"); }
    catch (e) { out[name] = { error: String(e && e.message || e) }; out.steps.push(name + ":error"); }
  };
  try {
    await host.Tabs.bootstrap({ request_id: "probe-boot" });
    // Readiness, not a fixed sleep: every row below reads the app frame and
    // the native deck, and a loaded serial run lays both out later (#39).
    const appDoc = await __astraReady();
    if (!appDoc) throw new Error("timeout: app frame never booted");
    const tabFor = (id) =>
      [...gBrowser.tabs].find((t) => t.getAttribute("astra-tab-id") === id) ?? null;
    const tabLoaded = (id) => {
      const tab = tabFor(id);
      if (!tab || tab.getAttribute("busy") === "true") return null;
      try {
        const spec = tab.linkedBrowser?.currentURI?.spec ?? "";
        return spec && spec !== "about:blank" ? tab : null;
      } catch (e) {
        return null;
      }
    };
    const waitTab = async (id, ms = 90000) => {
      const tab = await __astraPoll(ms, () => tabLoaded(id));
      if (!tab) throw new Error("timeout: page never loaded for " + id);
      return tab;
    };
    let list = await host.Tabs.list({ request_id: "probe-list" });
    const first = list.tabs[0];
    await host.Navigation.loadURL({ request_id: "probe-a", astra_tab_id: first.astra_tab_id,
      url: "https://en.wikipedia.org/wiki/Firefox" });
    await waitTab(first.astra_tab_id);
    const made = await host.Tabs.create({ request_id: "probe-b", url: "https://developer.mozilla.org/en-US/" });
    const secondId = made.astra_tab_id;
    await host.Tabs.select({ request_id: "probe-bs", astra_tab_id: secondId });
    await waitTab(secondId);
    // Back to the first tab: the split's source is the pane in front.
    await host.Tabs.select({ request_id: "probe-as", astra_tab_id: first.astra_tab_id });
    await sleep(600);
    const before = await host.SplitView.state({ request_id: "probe-state0" });
    out.before = before;
    const appFrame = appDoc.defaultView;
    await __astraReadyDeck();
    out.invokeSeam = typeof appFrame?.__astraInvoke === "function";
    out.routeOpen = appFrame
      ? await appFrame.__astraInvoke("tabs_split", { other: secondId })
      : null;
    out.open = out.routeOpen ?? await host.SplitView.open({ request_id: "probe-open",
      source: first.astra_tab_id, other: secondId, placement: "right" });
    await sleep(1200);
    out.after = await host.SplitView.state({ request_id: "probe-state1" });
    await sleep(700);
    out.uiSplit = (() => {
      const f = document.querySelector("iframe[data-astra-app-frame]");
      return f?.contentDocument?.querySelectorAll(".split-group").length ?? 0;
    })();
    out.uiSplitSection = (() => {
      const d = document.querySelector("iframe[data-astra-app-frame]")?.contentDocument;
      return {
        head: d?.querySelectorAll(".split-group-head").length ?? 0,
        members: d?.querySelectorAll(".split-group-members .browse-tab").length ?? 0,
        separator: d?.querySelectorAll(".tab-list-separator").length ?? 0,
      };
    })();
    // Selecting a pane in the sidebar must keep every split browser active.
    await host.Tabs.select({ request_id: "probe-pane-select", astra_tab_id: secondId });
    out.splitActive = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      out.splitActive = (() => {
        const sv = gBrowser.selectedTab.splitview;
        return sv ? sv.tabs.map((t) => t.linkedBrowser.docShellIsActive === true) : [];
      })();
      if (out.splitActive.every(Boolean)) break;
      await sleep(250);
    }
    await host.Tabs.select({ request_id: "probe-pane-back", astra_tab_id: first.astra_tab_id });
    await sleep(300);
    out.native = (() => {
      const sv = gBrowser.selectedTab.splitview;
      if (!sv) return null;
      return {
        panes: sv.tabs.length,
        urls: sv.tabs.map((t) => { try { return t.linkedBrowser.currentURI.spec; } catch (e) { return ""; } }),
        panels: sv.panels.map((p) => p.getBoundingClientRect().width),
      };
    })();
    // A background tab has not loaded its page yet. Splitting it must load it,
    // not show a blank pane.
    const bg = await host.Tabs.create({
      request_id: "probe-bg",
      url: "https://www.iana.org/",
      background: true,
    });
    await sleep(500);
    out.bgSplit = await host.SplitView.open({ request_id: "probe-bg-split", other: bg.astra_tab_id });
    out.bgPaneUrls = [];
    for (let attempt = 0; attempt < 60; attempt += 1) {
      out.bgPaneUrls = (() => {
        const sv = gBrowser.selectedTab.splitview;
        return sv ? sv.tabs.map((t) => { try { return t.linkedBrowser.currentURI.spec; } catch (e) { return ""; } }) : [];
      })();
      if (out.bgPaneUrls.some((u) => u.includes("iana.org"))) break;
      await sleep(250);
    }
    out.bgLeave = await host.SplitView.leave({ request_id: "probe-bg-leave", id: bg.astra_tab_id });
    out.bgLeaveState = await host.SplitView.state({ request_id: "probe-state-bg-l" });
    // S12: detaching a pane leaves that tab as the ordinary tab in front, so
    // the two panes that stay are a parked split. The rows below describe the
    // surviving split, so bring it back in front first.
    out.bgReselect = await host.Tabs.select({ request_id: "probe-bg-back", astra_tab_id: first.astra_tab_id });
    await sleep(600);
    out.bgBackState = await host.SplitView.state({ request_id: "probe-state-bg-b" });
    out.ratio = await host.SplitView.ratio({ request_id: "probe-ratio", ratio: 0.36 });
    // The panes can only take their shares once the deck has width; a ratio
    // read against an unlaid-out deck left both panes at the 140 px minimum.
    out.widths = await __astraSettled(() => {
      const sv = gBrowser.selectedTab.splitview;
      return sv ? sv.panels.map((p) => Math.round(p.getBoundingClientRect().width)) : null;
    });
    out.peek = appFrame
      ? await appFrame.__astraInvoke("peek_open", { tab_id: first.astra_tab_id, source: "probe" })
      : await host.Peek.open({ request_id: "probe-peek", tab_id: first.astra_tab_id, source: "probe" });
    out.peekList = appFrame
      ? await appFrame.__astraInvoke("peek_list", {})
      : await host.Peek.list({ request_id: "probe-peek-list" });
    await sleep(400);
    out.uiPeek = (() => {
      const f = document.querySelector("iframe[data-astra-app-frame]");
      return f?.contentDocument?.querySelectorAll(".peek-window").length ?? 0;
    })();
    out.peekOverlay = (() => {
      const f = document.querySelector("iframe[data-astra-app-frame]");
      const card = f?.contentDocument?.querySelector(".peek-window");
      const frame = document.querySelector(".astra-frame");
      if (!f || !card) return null;
      const box = card.getBoundingClientRect();
      const outer = f.getBoundingClientRect();
      const top = document.elementFromPoint(
        outer.left + box.left + box.width / 2,
        outer.top + box.top + box.height / 2,
      );
      let over = false;
      try {
        over = top === f || top?.ownerDocument === f.contentDocument;
      } catch (e) {
        over = false;
      }
      return {
        open: frame?.dataset?.astraPeekOpen ?? null,
        clip: getComputedStyle(f).clipPath,
        over,
      };
    })();
    out.peekClose = appFrame
      ? await appFrame.__astraInvoke("peek_close", { id: out.peek.id })
      : null;
    out.peekAfterClose = appFrame
      ? await appFrame.__astraInvoke("peek_list", {})
      : null;
    out.history = await host.SpaceHistory.status({ request_id: "probe-hist" });
    out.extensions = await host.SpaceExtensions.list({ request_id: "probe-ext" });

    // Replace the right pane with a bookmarked address without closing the
    // tab that was there.
    out.replace = await host.SplitView.replace({ request_id: "probe-replace",
      pane: secondId, url: "https://iana.org/" });
    await sleep(1800);
    out.afterReplace = await host.SplitView.state({ request_id: "probe-state-r" });
    const replacedId = (out.afterReplace.members || []).find((id) => id !== first.astra_tab_id);
    out.saved = await host.SplitView.bookmarkSave({ request_id: "probe-save", name: "Probe split" });
    for (let attempt = 0; attempt < 8 && out.saved?.error; attempt += 1) {
      await sleep(1000);
      out.saved = await host.SplitView.bookmarkSave({ request_id: "probe-save", name: "Probe split" });
    }
    out.arrangements = await host.SplitView.bookmarkList({ request_id: "probe-list2" });
    out.leave = await host.SplitView.leave({ request_id: "probe-leave", id: replacedId });
    out.afterLeave = await host.SplitView.state({ request_id: "probe-state-l" });
    out.afterLeaveTabs = (await host.Tabs.list({ request_id: "probe-list-l" })).tabs.map((t) => t.astra_tab_id);
    await host.SplitView.unsplit({ request_id: "probe-unsplit-l" });

    // Drag-to-edge: a third tab dropped on the left edge becomes a pane.
    const third = await host.Tabs.create({ request_id: "probe-c", url: "https://iana.org/?pane=3" });
    await host.Tabs.select({ request_id: "probe-cs", astra_tab_id: third.astra_tab_id });
    await sleep(1800);
    await host.Tabs.select({ request_id: "probe-fs", astra_tab_id: first.astra_tab_id });
    out.drop = await host.SplitView.drop({ request_id: "probe-drop", id: third.astra_tab_id, x: 4, y: 320 });
    await sleep(600);
    out.afterDrop = await host.SplitView.state({ request_id: "probe-state-d" });
    // A third pane is the product cap; a fourth request must not create one.
    out.thirdPane = await host.SplitView.openUrl({ request_id: "probe-p3",
      url: "https://iana.org/?pane=4", mode: "split", placement: "right" });
    await sleep(3000);
    out.fourthPane = await host.SplitView.openUrl({ request_id: "probe-p4",
      url: "https://iana.org/?pane=5", mode: "split", placement: "right" });
    await sleep(2500);
    out.three = await host.SplitView.state({ request_id: "probe-state-3" });
    out.threeNative = (() => {
      const sv = gBrowser.selectedTab.splitview;
      return sv ? sv.tabs.length : 0;
    })();
    out.resizers = document.querySelectorAll(".astra-pane-resizer").length;
    out.resizerHits = [...document.querySelectorAll(".astra-pane-resizer")].map((r) => {
      const b = r.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return {
        rect: [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)],
        tag: hit?.tagName ?? null,
        cls: typeof hit?.className === "string" ? hit.className : null,
      };
    });
    out.paneDrag = (() => {
      const sv = gBrowser.selectedTab.splitview;
      const handles = document.querySelectorAll(".astra-pane-resizer");
      if (!sv || handles.length < 2) return null;
      const panels = sv.panels;
      const before = panels.map((p) => Math.round(p.getBoundingClientRect().width));
      const handle = handles[1];
      const box = handle.getBoundingClientRect();
      const x = box.left + box.width / 2;
      handle.dispatchEvent(new PointerEvent("pointerdown", {
        bubbles: true, pointerId: 1, button: 0, clientX: x, clientY: box.top + 20,
      }));
      // The last pane is at the 140 px minimum, so the pair can only grow the
      // right pane: drag left, not right.
      handle.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true, pointerId: 1, button: 0, clientX: x - 70, clientY: box.top + 20,
      }));
      handle.dispatchEvent(new PointerEvent("pointerup", {
        bubbles: true, pointerId: 1, button: 0, clientX: x - 70, clientY: box.top + 20,
      }));
      // The pointer path is also exercised; the keyboard nudge makes the
      // boundary's own index deterministic when a synthetic drag is not
      // trusted by the engine's pointer capture.
      handle.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, cancelable: true, key: "ArrowLeft",
      }));
      const after = panels.map((p) => Math.round(p.getBoundingClientRect().width));
      return {
        before,
        after,
      };
    })();
    out.savedThree = await host.SplitView.bookmarkSave({ request_id: "probe-save4", name: "Probe three" });
    for (let attempt = 0; attempt < 10 && out.savedThree?.error; attempt += 1) {
      await sleep(1200);
      out.savedThree = await host.SplitView.bookmarkSave({ request_id: "probe-save4", name: "Probe three" });
    }
    await host.SplitView.unsplit({ request_id: "probe-unsplit4" });
    out.restored = out.savedThree?.arrangement
      ? await host.SplitView.bookmarkRestore({ request_id: "probe-restore", id: out.savedThree.arrangement.id })
      : null;
    await sleep(900);
    out.restoredState = await host.SplitView.state({ request_id: "probe-state-restored" });
    await host.SplitView.unsplit({ request_id: "probe-unsplit5" });

    // Native group: two ordinary tabs, then the group list and projection.
    await host.Tabs.select({ request_id: "probe-g1", astra_tab_id: first.astra_tab_id });
    out.group = await host.TabGroups.create({ request_id: "probe-group", id: secondId, label: "Probe" });
    out.groups = await host.TabGroups.list({ request_id: "probe-groups" });
    out.groupDom = [...gBrowser.tabContainer.children].map((n) => `${n.tagName}:${n.id || ""}`);
    out.groupFlags = [...gBrowser.tabContainer.children].map((n) => {
      try { return gBrowser.isTabGroup(n) === true; } catch (e) { return String(e); }
    });
    out.groupProjection = (await host.Tabs.list({ request_id: "probe-glist" })).tabs
      .filter((t) => t.group)
      .map((t) => ({ id: t.id, group: t.group.label }));
    await sleep(500);
    out.uiGroup = (() => {
      const f = document.querySelector("iframe[data-astra-app-frame]");
      return f?.contentDocument?.querySelectorAll(".tab-group-head").length ?? 0;
    })();

    out.unsplit = await host.SplitView.unsplit({ request_id: "probe-unsplit" });
    out.finalState = await host.SplitView.state({ request_id: "probe-state2" });
    await host.Tabs.createSpace({ request_id: "probe-space", name: "Probe" });
    // The new space is active; the source tab remains in the first space.
    out.clone = await host.SpaceClone.clone({ request_id: "probe-clone",
      tab: first.astra_tab_id, space: "space-1", background: true, include_history: false });
    // History isolation: a visit made now belongs to space 2 only; the
    // Wikipedia visit made at the start belongs to space 1 only.
    const spaceTabs = (await host.Tabs.list({ request_id: "probe-slist" })).tabs;
    const frontNow = spaceTabs.find((t) => t.selected) ?? spaceTabs[spaceTabs.length - 1];
    out.frontNow = frontNow ? { id: frontNow.astra_tab_id, space: frontNow.space_id, url: frontNow.url } : null;
    if (frontNow) {
      out.navReply = await host.Navigation.loadURL({ request_id: "probe-h2", astra_tab_id: frontNow.astra_tab_id,
        url: "https://www.iana.org/help/example-domains" });
      await waitTab(frontNow.astra_tab_id);
      out.afterNav = await host.Tabs.get({ request_id: "probe-get2", astra_tab_id: frontNow.astra_tab_id });
    }
    // A visit reaches the store after the page loads. Reading the list once on
    // a timer reported an empty space while the visit was still being written.
    const historyWith = async (space, needle) => {
      const request = { space_id: space, limit: 50 };
      const reply = await __astraPoll(60000, async () => {
        const rows = await host.SpaceHistory.list({ request_id: "probe-hist-wait", ...request });
        return (rows?.visits ?? []).some((v) => String(v.url ?? "").includes(needle)) ? rows : null;
      });
      return reply ?? (await host.SpaceHistory.list({ request_id: "probe-hist-last", ...request }));
    };
    out.histSpace1 = await historyWith("space-1", "wikipedia.org");
    out.histSpace2 = await historyWith("space-2", "help/example-domains");
    out.histStatus2 = await host.SpaceHistory.status({ request_id: "probe-hs2", space_id: "space-2" });
    out.histAll = await host.SpaceHistory.list({ request_id: "probe-hall", space_id: "space-1", limit: 50, show_other: true });
    out.lightTheme = (() => {
      const f = document.querySelector("iframe[data-astra-app-frame]");
      return f?.contentDocument?.documentElement?.dataset?.theme ?? null;
    })();
    await host.Settings.set({ request_id: "probe-dark", key: "appearance", value: "dark" });
    await sleep(900);
    out.darkTheme = (() => {
      const f = document.querySelector("iframe[data-astra-app-frame]");
      return f?.contentDocument?.documentElement?.dataset?.theme ?? null;
    })();
    await host.Settings.set({ request_id: "probe-light", key: "appearance", value: "light" });
    out.normalWindowId = (await host.Windows.list({ request_id: "probe-wins" })).focused_window_id;

    // Print: the Astra page menu reaches the engine's preview for the tab in
    // front. The preview is a platform surface anchored over the page area (no
    // Firefox window or browser menu), and the same page must save as a usable
    // PDF through the engine's print pipeline.
    out.print = await (async () => {
      const result = { menuLabel: null, dialogs: 0, overStage: false };
      const windowTracker = () => {
        try {
          return ChromeUtils.importESModule(
            "resource:///modules/BrowserWindowTracker.sys.mjs"
          ).BrowserWindowTracker;
        } catch (e) {
          return null;
        }
      };
      const dialogCount = () => {
        try {
          return gBrowser.getTabDialogBox(gBrowser.selectedBrowser)
            .getTabDialogManager()._dialogs;
        } catch (e) {
          return [];
        }
      };
      result.windowsBefore = windowTracker()?.orderedWindows.length ?? -1;
      const historyPref = () => {
        try {
          return Services.prefs.getStringPref("astra.history.spaces.v1", "[]");
        } catch (e) {
          return null;
        }
      };
      result.historyBefore = await (async () => {
        // The pref mirrors the store after a debounce. The visit made just
        // above reached the store already, so wait for it to reach the pref;
        // otherwise this row compares print against a history that is still
        // being written and reports a change the print never made.
        const settled = await __astraPoll(30000, () => {
          const value = historyPref() ?? "";
          return value.includes("help/example-domains") ? value : null;
        });
        return settled ?? historyPref();
      })();
      const before = dialogCount().length;
      const appDoc = appFrame?.document;
      const button = appDoc?.querySelector("button.page-print");
      button?.click();
      await sleep(250);
      const rows = [...(appDoc?.querySelectorAll(".shell-menu-item .shell-menu-label") ?? [])];
      result.menuLabel = rows[0]?.textContent?.trim() ?? null;
      if (rows[0]) rows[0].click();
      let dialogs = dialogCount();
      for (let i = 0; i < 20 && dialogs.length <= before; i += 1) {
        await sleep(200);
        dialogs = dialogCount();
      }
      result.dialogs = dialogs.length - before;
      const opened = dialogs[dialogs.length - 1] ?? null;
      const tabbox = document.getElementById("tabbrowser-tabbox");
      result.overStage = !!(opened?._overlay && tabbox?.contains(opened._overlay));
      result.windowsAfter = windowTracker()?.orderedWindows.length ?? -1;
      try { opened?.close(); } catch (e) { result.closeError = String(e); }
      await sleep(400);
      const pdfPath = PathUtils.join(PathUtils.tempDir, `astra-print-probe-${Date.now()}.pdf`);
      try {
        const settings = PrintUtils.getPrintSettings(PrintUtils.SAVE_TO_PDF_PRINTER);
        settings.printerName = PrintUtils.SAVE_TO_PDF_PRINTER;
        settings.outputDestination = Ci.nsIPrintSettings.kOutputDestinationFile;
        // Windows resolves SAVE_TO_PDF_PRINTER only when the output format is
        // PDF; without this, nsDeviceContextSpecWin falls through to a real
        // printer lookup and throws NS_ERROR_GFX_PRINTER_NAME_NOT_FOUND.
        settings.outputFormat = Ci.nsIPrintSettings.kOutputFormatPDF;
        settings.toFileName = pdfPath;
        settings.printSilent = true;
        await gBrowser.selectedBrowser.browsingContext.print(settings);
        result.pdfBytes = (await IOUtils.stat(pdfPath)).size;
        const head = await IOUtils.read(pdfPath, { maxBytes: 4 });
        result.pdfHeader = String.fromCharCode(...head);
        try { await IOUtils.remove(pdfPath); } catch (e) {}
      } catch (e) {
        result.pdfError = String(e && e.message || e);
      }
      result.historyAfter = await __astraSettled(() => historyPref(), 30000);
      return result;
    })();

    // Private window: every new surface must refuse persistence.
    const privateWin = OpenBrowserWindow({ private: true });
    await sleep(9000);
    const pHost = privateWin?.__astraHost ?? null;
    out.privateHost = !!pHost;
    if (pHost) {
      out.privatePeek = await pHost.Peek.open({
        url: "https://en.wikipedia.org/wiki/Private_probe",
        source: "probe",
      });
      out.privateHistory = await pHost.SpaceHistory.note({
        url: "https://private.example/secret",
        space_id: "space-1",
      });
      out.privateAssign = await pHost.SpaceExtensions.assign({
        space_id: "space-1",
        id: "private-probe@example",
        enabled: true,
      });
      out.privateClone = await pHost.SpaceClone.clone({
        tab: (await pHost.Tabs.list({ request_id: "probe-pl" })).tabs[0]?.astra_tab_id,
        space: "space-1",
      });
    }
    let historyPref = "[]";
    let peekPref = "[]";
    try { historyPref = Services.prefs.getStringPref("astra.history.spaces.v1", "[]"); } catch (e) {}
    try { peekPref = Services.prefs.getStringPref("astra.peek.session.v1", "[]"); } catch (e) {}
    out.privateLeakedHistory = historyPref.includes("private.example");
    out.privateLeakedPeek =
      peekPref.includes("Private_probe") || peekPref.includes("private.example");
    if (out.normalWindowId) {
      out.normalPeek = await host.Peek.list({ window_id: out.normalWindowId });
    }
    try { privateWin?.close(); } catch (e) {}

    // Entry-point proof. Every suppressed entry point is called and the
    // knock-on state captured. Each row records why it exists; a failing row
    // is evidence that the gate is not structural, not a probe defect.
    out.entryPoints = await (async () => {
      const rows = {};
      const importModule = (uri) => {
        try {
          return ChromeUtils.importESModule(uri);
        } catch (e) {
          return { __error: String(e && e.message || e) };
        }
      };
      const visible = (el) => {
        if (!el) {
          return false;
        }
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };
      const sidebarSnap = () => {
        const c = window.SidebarController;
        let ui = null;
        try {
          ui = c ? c.getUIState() : null;
        } catch (e) {
          ui = "throw:" + String(e && e.message || e);
        }
        return {
          initialized: c?.initialized === true,
          state: !!c?._state,
          sidebarMainDefined: !!customElements.get("sidebar-main"),
          densityObserver: !!window.gUIDensity?._sidebarStateObserver,
          observers: {
            fullscreen: !!c?._fullscreenObserver,
            locales: !!c?._localesObserverAdded,
            tabstrip: !!c?._tabstripOrientationObserverAdded,
            aiWindow: !!c?._aiWindowObserverAdded,
            windowRestored: !!c?._windowRestoredObserverAdded,
          },
          getUIState: ui,
          containerVisible: visible(document.getElementById("sidebar-container")),
          boxVisible: visible(document.getElementById("sidebar-box")),
        };
      };
      const c = window.SidebarController;
      const sidebarRow = async (name, why, fn) => {
        let reply = null;
        let error = null;
        try {
          reply = await fn();
        } catch (e) {
          error = String(e && e.message || e);
        }
        rows[name] = {
          why,
          reply: reply === undefined ? null : reply,
          error,
          after: sidebarSnap(),
        };
      };

      await sidebarRow(
        "sidebar.init",
        "SidebarController.init must not run from any caller",
        () => c.init()
      );
      await sidebarRow(
        "sidebar.show",
        "panel switching and menus call show()",
        () => c.show("viewBookmarksSidebar")
      );
      await sidebarRow(
        "sidebar.showInitially",
        "startup restore calls showInitially()",
        () => c.showInitially("viewHistorySidebar")
      );
      await sidebarRow(
        "sidebar.toggle",
        "toolbar and menu toggles call toggle()",
        () => c.toggle("viewTabsSidebar")
      );
      await sidebarRow(
        "sidebar.handleToolbarButtonClick",
        "the toolbar sidebar button dispatches here",
        () => c.handleToolbarButtonClick()
      );
      await sidebarRow(
        "sidebar.startDelayedLoad",
        "the sessionstore startup category used to call this",
        () => c.startDelayedLoad()
      );

      // A real extension with sidebar_action and open_at_install: installing
      // it drives ext-sidebarAction.build(), which calls show().
      const extensionID = "probe-sidebar@astra.test";
      let install = null;
      try {
        const { AddonManager } = ChromeUtils.importESModule(
          "resource://gre/modules/AddonManager.sys.mjs"
        );
        await AddonManager.readyPromise;
        const { FileUtils } = ChromeUtils.importESModule(
          "resource://gre/modules/FileUtils.sys.mjs"
        );
        const addon = await AddonManager.installTemporaryAddon(
          new FileUtils.File(arguments[0])
        );
        install = addon ? addon.id : null;
      } catch (e) {
        install = "error:" + String(e && e.message || e);
      }
      await sleep(1500);
      rows["sidebar.extensionSidebarAction"] = {
        why: "an extension sidebar_action install/open must not build the native sidebar",
        install,
        after: sidebarSnap(),
      };
      await sidebarRow(
        "sidebar.extensionOpen",
        "ext-sidebarAction.open() calls show() with the addon id",
        () => c.show(extensionID)
      );
      await sidebarRow(
        "sidebar.genaiChatSidebar",
        "GenAI opens its chat with show(viewGenaiChatSidebar)",
        () => c.show("viewGenaiChatSidebar")
      );
      await sidebarRow(
        "sidebar.syncTabsSidebar",
        "the synced-tabs entry point calls show(viewTabsSidebar)",
        () => c.show("viewTabsSidebar")
      );

      const GenAI = importModule("moz-src:///browser/components/genai/GenAI.sys.mjs").GenAI;
      const LinkPreview = importModule(
        "moz-src:///browser/components/genai/LinkPreview.sys.mjs"
      ).LinkPreview;
      const { AutoTabGroupingSuggestions } = importModule(
        "moz-src:///browser/components/aiwindow/ui/modules/AutoTabGroupingSuggestions.sys.mjs"
      );
      const { AIWindow } = importModule(
        "moz-src:///browser/components/aiwindow/ui/modules/AIWindow.sys.mjs"
      );
      const { createEngine } = importModule(
        "chrome://global/content/ml/EngineProcess.sys.mjs"
      );
      const { MLEngineParent } = importModule(
        "moz-src:///toolkit/components/ml/actors/MLEngineParent.sys.mjs"
      );
      const { TranslationsParent } = importModule(
        "resource://gre/actors/TranslationsParent.sys.mjs"
      );

      let err = null;
      try {
        GenAI.init();
      } catch (e) {
        err = String(e && e.message || e);
      }
      rows["ai.genAIInit"] = {
        why: "GenAI.init must not register menus, listeners, pref observers or Glean",
        error: err,
        after: { initialized: GenAI?._initialized === true },
      };

      err = null;
      try {
        LinkPreview.init(window);
      } catch (e) {
        err = String(e && e.message || e);
      }
      rows["ai.linkPreviewInit"] = {
        why: "LinkPreview.init must not add per-window listeners, pref observers or Glean",
        error: err,
        after: {
          windowState: LinkPreview?._windowStates?.has(window) === true,
          cardDefined: !!customElements.get("link-preview-card"),
        },
      };

      // The preload is pref-gated; turn it on so the guard, not the pref,
      // is what this row proves. The inner download is not awaited.
      const PRELOAD_PREF = "browser.smartwindow.autoTabGrouping.preloadModels";
      let hadPref = false;
      let oldPref = false;
      try {
        hadPref = Services.prefs.prefHasUserValue(PRELOAD_PREF);
        oldPref = Services.prefs.getBoolPref(PRELOAD_PREF, false);
      } catch (e) {}
      err = null;
      let preloadPromiseSet = false;
      try {
        Services.prefs.setBoolPref(PRELOAD_PREF, true);
        AutoTabGroupingSuggestions.preloadModels();
        preloadPromiseSet = !!AutoTabGroupingSuggestions?._preloadPromise;
      } catch (e) {
        err = String(e && e.message || e);
      } finally {
        try {
          if (hadPref) {
            Services.prefs.setBoolPref(PRELOAD_PREF, oldPref);
          } else {
            Services.prefs.clearUserPref(PRELOAD_PREF);
          }
        } catch (e) {}
      }
      rows["ai.autoTabGroupingPreload"] = {
        why: "preloadModels must not reach the model hub while the pref is on",
        error: err,
        after: { preloadPromiseSet },
      };

      // #24/D-69: ask for a grouping suggestion itself. Only the ML guard is a
      // refusal; any other error (a missing method, a broken call) is a defect
      // the row must fail on, and a proposal here is an AI grouping surface.
      const ML_REFUSAL = "ML engines are not available in Astra.";
      const httpTabs = [...gBrowser.tabs].filter((tab) => {
        const uri = tab.linkedBrowser?.currentURI;
        return uri && (uri.schemeIs("http") || uri.schemeIs("https"));
      });
      const groupShape = () =>
        [...gBrowser.tabs].map((tab, index) => `${index}:${tab.group?.id ?? ""}`).join("|");
      const shapeBefore = groupShape();
      const windowCount = () => windowTracker()?.orderedWindows.length ?? -1;
      const aiRootAttributes = () =>
        ["hide-ai-sidebar", "aiwindow-immersive-view", "aiwindow-first-run"]
          .filter((name) => document.documentElement.hasAttribute(name))
          .join(",");
      const windowsBefore = windowCount();
      const attributesBefore = aiRootAttributes();
      let proposals = null;
      let suggestError = null;
      let suggestCause = null;
      let suggestTimedOut = false;
      try {
        proposals = await Promise.race([
          AutoTabGroupingSuggestions.buildProposals(httpTabs, []),
          new Promise((resolve) => {
            setTimeout(() => {
              suggestTimedOut = true;
              resolve(null);
            }, 30000);
          }),
        ]);
      } catch (e) {
        suggestError = String(e && e.message || e);
        suggestCause = String(e && e.cause && e.cause.message || "");
      }
      rows["ai.autoTabGroupingSuggest"] = {
        why: "a grouping suggestion must be refused by the ML guard and open no surface",
        candidates: httpTabs.length,
        proposals: Array.isArray(proposals) ? proposals.length : null,
        error: suggestError,
        cause: suggestCause,
        refused: [suggestError, suggestCause].includes(ML_REFUSAL),
        timedOut: suggestTimedOut,
        after: {
          groupsUnchanged: groupShape() === shapeBefore,
          groupMenuOpen: [...document.querySelectorAll("tabgroup-menu")].some(
            (menu) => menu.open === true
          ),
          windowDelta: windowCount() - windowsBefore,
          aiAttributesBefore: attributesBefore,
          aiAttributes: aiRootAttributes(),
        },
      };

      err = null;
      const abort = new AbortController();
      const abortTimer = setTimeout(() => abort.abort(), 150);
      try {
        await createEngine(
          {
            engineId: "probe-missing-engine",
            modelId: "probe-missing-model",
            featureId: "probe-missing-feature",
          },
          null,
          abort.signal
        );
      } catch (e) {
        err = String(e && e.message || e);
      } finally {
        clearTimeout(abortTimer);
      }
      rows["ai.engineProcessCreateEngine"] = {
        why: "createEngine must refuse before an engine process or model fetch",
        error: err,
      };

      err = null;
      try {
        await MLEngineParent.prototype.getEngine.call(
          { notificationsCallback: null },
          { pipelineOptions: { engineId: "" }, abortSignal: null }
        );
      } catch (e) {
        err = String(e && e.message || e);
      }
      rows["ai.mlEngineParentGetEngine"] = {
        why: "getEngine must refuse before acquiring an engine",
        error: err,
      };

      const obsCount = (topic) => {
        let count = 0;
        try {
          const enumerator = Services.obs.enumerateObservers(topic);
          while (enumerator.hasMoreElements()) {
            enumerator.getNext();
            count += 1;
          }
        } catch (e) {}
        return count;
      };
      const topics = ["intl:app-locales-changed", "translations:pref-changed"];
      const beforeObs = Object.fromEntries(topics.map((t) => [t, obsCount(t)]));
      err = null;
      try {
        TranslationsParent.ensurePrefObservers();
      } catch (e) {
        err = String(e && e.message || e);
      }
      const afterObs = Object.fromEntries(topics.map((t) => [t, obsCount(t)]));
      rows["ai.translationsEnsurePrefObservers"] = {
        why: "ensurePrefObservers must not register translations pref observers",
        error: err,
        after: {
          delta: Object.fromEntries(
            topics.map((t) => [t, afterObs[t] - beforeObs[t]])
          ),
          counts: afterObs,
        },
      };

      err = null;
      try {
        TranslationsParent.prototype.actorCreated.call({
          browsingContext: gBrowser.selectedBrowser.browsingContext,
        });
      } catch (e) {
        err = String(e && e.message || e);
      }
      rows["ai.translationsActorCreated"] = {
        why: "actorCreated must return before touching actor state",
        error: err,
      };

      err = null;
      try {
        AIWindow.init(window);
      } catch (e) {
        err = String(e && e.message || e);
      }
      rows["ai.aiWindowInit"] = {
        why: "AIWindow.init keeps its pref gate and must not build the surface",
        error: err,
        after: { windowState: AIWindow?._windowStates?.has(window) === true },
      };

      return rows;
    })();
    done(JSON.stringify(out));
  } catch (e) {
    done(JSON.stringify({
      fatal: String(e && e.message || e),
      stack: String(e && e.stack || ""),
      steps: out.steps,
      hostKeys: out.hostKeys,
      partial: out,
    }));
  }
})();
"""


def check(results, name, cond, detail=""):
    ok = bool(cond)
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if detail else ""), flush=True)
    return ok


def main():
    # The full suite calls a probe with no positional args; unit runs pass an
    # explicit profile and output directory.
    profile = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="astra-native-")
    outdir = sys.argv[2] if len(sys.argv) > 2 else tempfile.mkdtemp(prefix="astra-native-out-")
    os.makedirs(outdir, exist_ok=True)
    # A real temporary extension: sidebar_action plus open_at_install is what
    # ext-sidebarAction.build() turns into SidebarController.show(id).
    ext_dir = os.path.join(outdir, "probe-sidebar-ext")
    os.makedirs(ext_dir, exist_ok=True)
    with open(os.path.join(ext_dir, "manifest.json"), "w") as f:
        json.dump({
            "manifest_version": 2,
            "name": "Astra probe sidebar",
            "version": "1.0",
            "browser_specific_settings": {"gecko": {"id": "probe-sidebar@astra.test"}},
            "sidebar_action": {
                "default_title": "Astra probe",
                "default_panel": "panel.html",
                "open_at_install": True,
            },
        }, f, indent=2)
    with open(os.path.join(ext_dir, "panel.html"), "w") as f:
        f.write("<!doctype html><meta charset=utf-8><title>probe</title><p>probe</p>\n")
    subprocess.run(["rm", "-rf", profile], check=True)
    os.makedirs(profile, exist_ok=True)
    errlog = open(os.path.join(outdir, "stderr.log"), "wb")
    proc = subprocess.Popen(
        [os.path.abspath(FIREFOX), "-profile", os.path.abspath(profile),
         "-no-remote", "-remote-allow-system-access", "--marionette", "about:blank"],
        cwd=astra_env.BIN_DIR,
        stdout=errlog, stderr=subprocess.STDOUT)
    print(f"launched pid={proc.pid}", flush=True)
    m = None
    for _ in range(90):
        try:
            m = Marionette(PORT)
            break
        except Exception:
            time.sleep(1)
    if m is None:
        print("MARIONETTE-NEVER-CAME-UP", flush=True)
        proc.terminate()
        return 1
    try:
        m.cmd("WebDriver:NewSession", {"capabilities": {}})
        m.cmd("Marionette:SetContext", {"value": "chrome"})
        time.sleep(18)
        raw = m.async_script(astra_ready.PRELUDE + SPLIT_SCRIPT,
                             [os.path.abspath(ext_dir)], timeout=420)
        results = json.loads(raw) if isinstance(raw, str) else raw
        with open(os.path.join(outdir, "native-surfaces.json"), "w") as f:
            json.dump(results, f, indent=2)
        print("RESULT " + json.dumps(results)[:4000], flush=True)
        set_theme = r"""
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            await window.__astraHost.Settings.set({ request_id: "shot", key: "appearance", value: arguments[0] });
            await new Promise((r) => setTimeout(r, 900));
            done("ok");
          } catch (e) { done(String(e)); }
        })();
        """
        for theme in ("light", "dark", "light"):
            try:
                m.async_script(set_theme, [theme], timeout=20)
                shot = m.cmd("WebDriver:TakeScreenshot", {})
                name = "dark.png" if theme == "dark" else "light.png"
                with open(os.path.join(outdir, name), "wb") as f:
                    f.write(base64.b64decode(shot["value"]))
            except Exception as e:
                print(f"screenshot {theme}: {e}", flush=True)
        checks = []
        checks.append(check(results, "app host is reachable", "fatal" not in results, results.get("fatal", "")))
        surfaces = results.get("nativeSurfaces") or {}
        sidebar = surfaces.get("sidebar") or {}
        ai = surfaces.get("ai") or {}
        checks.append(check(
            results,
            "the native sidebar does not initialise at startup",
            sidebar.get("exists") is True
            and sidebar.get("initialized") is False
            and sidebar.get("state") is False
            and sidebar.get("revampComponentsLoaded") is False
            and sidebar.get("defined") == []
            and not any((sidebar.get("stateFlags") or {}).values()),
            json.dumps(sidebar)[:600]))
        sidebar_observer_state = sidebar.get("observerState") or {}
        sidebar_observes = sidebar.get("observes") or {}
        checks.append(check(
            results,
            "the native sidebar registers no observer at startup",
            not any(sidebar_observer_state.values()) and not any(sidebar_observes.values()),
            json.dumps({"state": sidebar_observer_state, "observes": sidebar_observes})[:600]))
        checks.append(check(
            results,
            "the native AI surface does not initialise at startup",
            ai.get("exists") is True
            and ai.get("initialized") is False
            and ai.get("windowState") is False
            and ai.get("tabStateManager") is False
            and ai.get("browserMounted") is False
            and ai.get("stackChildren") == 0
            and ai.get("widgets") is False
            and ai.get("aiWindowMenu") is False
            and ai.get("chatStoreDefined") is False
            and ai.get("rootAiAttributes") == [],
            json.dumps(ai)[:600]))
        ai_observes = ai.get("observes") or {}
        checks.append(check(
            results,
            "the native AI surface registers no observer at startup",
            not any(ai_observes.values()),
            json.dumps(ai_observes)))
        checks.append(check(results, "the live route table is reachable", results.get("invokeSeam") is True))
        checks.append(check(results, "split opens natively", results.get("open", {}).get("split") is True,
                            json.dumps(results.get("open"))[:300]))
        checks.append(check(results, "native split owns two panes",
                            (results.get("native") or {}).get("panes") == 2,
                            json.dumps(results.get("native"))[:400]))
        checks.append(check(results, "pane content is two real pages",
                            len([u for u in (results.get("native") or {}).get("urls", []) if u.startswith("http")]) == 2,
                            json.dumps((results.get("native") or {}).get("urls"))[:400]))
        widths = results.get("widths") or []
        checks.append(check(results, "a detached pane is the tab in front",
                            (results.get("bgLeave") or {}).get("left") is True
                            and (results.get("bgLeaveState") or {}).get("panes") == 0,
                            json.dumps(results.get("bgLeaveState"))[:300]))
        checks.append(check(results, "the surviving panes stay a parked split",
                            (results.get("bgBackState") or {}).get("panes") == 2,
                            json.dumps(results.get("bgBackState"))[:300]))
        checks.append(check(results, "divider ratio reached the engine",
                            len(widths) == 2 and widths[0] < widths[1],
                            json.dumps(widths)))
        peek = results.get("peek") or {}
        checks.append(check(results, "a background tab loads when split",
                            any("iana.org" in u for u in (results.get("bgPaneUrls") or [])),
                            json.dumps(results.get("bgPaneUrls"))[:300]))
        checks.append(check(results, "peek captured a real page",
                            isinstance((peek.get("peek") or {}).get("image"), str)
                            and len((peek.get("peek") or {}).get("image") or "") > 2000,
                            str(len((peek.get("peek") or {}).get("image") or ""))))
        checks.append(check(results, "peek is listed", len((results.get("peekList") or {}).get("peeks", [])) >= 1))
        checks.append(check(results, "Astra draws the split group", (results.get("uiSplit") or 0) >= 1,
                            str(results.get("uiSplit"))))
        section = results.get("uiSplitSection") or {}
        checks.append(check(results, "the split is a section with a separator",
                            section.get("head") == 1
                            and (section.get("members") or 0) >= 2
                            and section.get("separator") == 1,
                            json.dumps(section)))
        checks.append(check(results, "all split panes stay active",
                            (results.get("splitActive") or []) == [True, True],
                            json.dumps(results.get("splitActive"))))
        checks.append(check(results, "Astra draws the peek window", (results.get("uiPeek") or 0) >= 1,
                            str(results.get("uiPeek"))))
        checks.append(check(results, "closing the peek frees it",
                            len((results.get("peekAfterClose") or {}).get("peeks", [])) == 0,
                            json.dumps(results.get("peekAfterClose"))[:300]))
        peek_overlay = results.get("peekOverlay") or {}
        checks.append(check(results, "the peek is above the page",
                            peek_overlay.get("over") is True
                            and peek_overlay.get("open") == "true"
                            and "inset(" in (peek_overlay.get("clip") or ""),
                            json.dumps(peek_overlay)[:300]))
        hist = results.get("history") or {}
        checks.append(check(results, "history is space-scoped", hist.get("scope") == "space"))
        h1 = (results.get("histSpace1") or {}).get("visits") or []
        h2 = (results.get("histSpace2") or {}).get("visits") or []
        h1_urls = [v.get("url", "") for v in h1]
        h2_urls = [v.get("url", "") for v in h2]
        checks.append(check(results, "space 1 keeps its own visit",
                            any("wikipedia.org" in u for u in h1_urls),
                            json.dumps(h1_urls)))
        checks.append(check(results, "space 1 does not see space 2's visit",
                            not any("help/example-domains" in u for u in h1_urls),
                            json.dumps(h1_urls)))
        checks.append(check(results, "space 2 keeps its own visit",
                            any("help/example-domains" in u for u in h2_urls),
                            json.dumps(h2_urls)))
        checks.append(check(results, "space 2 does not see space 1's visit",
                            not any("wikipedia.org" in u for u in h2_urls),
                            json.dumps(h2_urls)))
        ext = results.get("extensions") or {}
        checks.append(check(results, "extension assignment reads", ext.get("space_id") == "space-1"))
        clone = results.get("clone") or {}
        checks.append(check(results, "cross-space clone is real",
                            clone.get("cloned") is True and clone.get("space_id") == "space-1",
                            json.dumps(clone)[:300]))
        checks.append(check(results, "leave keeps both tabs open",
                            (results.get("leave") or {}).get("left") is True
                            and len(results.get("afterLeaveTabs") or []) >= 2
                            and (results.get("afterLeave") or {}).get("panes") == 0,
                            json.dumps(results.get("afterLeaveTabs"))[:300]))
        checks.append(check(results, "replace keeps the split at two panes",
                            (results.get("afterReplace") or {}).get("panes") == 2,
                            json.dumps(results.get("afterReplace"))[:300]))
        checks.append(check(results, "drag-to-edge opens a pane",
                            (results.get("drop") or {}).get("accepted") is True
                            and (results.get("afterDrop") or {}).get("panes") == 2,
                            json.dumps(results.get("drop"))[:300]))
        checks.append(check(results, "three native panes are live",
                            (results.get("three") or {}).get("panes") == 3
                            and results.get("threeNative") == 3,
                            json.dumps(results.get("three"))[:300]))
        fourth = results.get("fourthPane") or {}
        drag = results.get("paneDrag") or {}
        checks.append(check(results, "every pane boundary has its own resizer",
                            results.get("resizers") == 2,
                            str(results.get("resizers"))))
        checks.append(check(results, "the second divider resizes its own pair",
                            len(drag.get("after") or []) == 3
                            and (drag.get("after") or [])[1:] != (drag.get("before") or [])[1:],
                            json.dumps(drag)[:300]))
        checks.append(check(results, "a fourth pane is refused",
                            fourth.get("split") is False
                            or fourth.get("error", {}).get("code") == "pane_limit",
                            json.dumps(fourth)[:300]))
        checks.append(check(results, "an arrangement restores all three panes",
                            (results.get("restoredState") or {}).get("panes") == 3,
                            json.dumps(results.get("restoredState"))[:300]))
        checks.append(check(results, "a native group is created and projected",
                            (results.get("group") or {}).get("created") is True
                            and len((results.get("groups") or {}).get("groups", [])) >= 1
                            and len(results.get("groupProjection") or []) >= 2
                            and (results.get("uiGroup") or 0) >= 1,
                            json.dumps(results.get("groupProjection"))[:300]))
        checks.append(check(results, "the split is ended after leave/unsplit",
                            (results.get("finalState") or {}).get("panes") == 0,
                            json.dumps(results.get("finalState"))[:300]))
        checks.append(check(results, "arrangement saves", (results.get("saved") or {}).get("saved") is True))
        checks.append(check(results, "arrangement lists", len((results.get("arrangements") or {}).get("arrangements", [])) >= 1))
        checks.append(check(results, "light theme is applied", results.get("lightTheme") == "light",
                            str(results.get("lightTheme"))))
        checks.append(check(results, "dark theme is applied", results.get("darkTheme") == "dark",
                            str(results.get("darkTheme"))))
        pr = results.get("print") or {}
        checks.append(check(
            results,
            "print opens from the Astra menu over the page and writes a usable PDF",
            pr.get("menuLabel") == "Print"
            and (pr.get("dialogs") or 0) >= 1
            and pr.get("overStage") is True
            and pr.get("windowsAfter") == pr.get("windowsBefore")
            and pr.get("historyAfter") == pr.get("historyBefore")
            and (pr.get("pdfBytes") or 0) > 1000
            and pr.get("pdfHeader") == "%PDF",
            json.dumps(pr)[:900]))
        checks.append(check(results, "a private window boots the host", results.get("privateHost") is True))
        checks.append(check(results, "private history is refused",
                            (results.get("privateHistory") or {}).get("error", {}).get("code") == "private_context",
                            json.dumps(results.get("privateHistory"))[:300]))
        checks.append(check(results, "private extension changes are refused",
                            (results.get("privateAssign") or {}).get("error", {}).get("code") == "private_context",
                            json.dumps(results.get("privateAssign"))[:300]))
        checks.append(check(results, "private clones are refused",
                            (results.get("privateClone") or {}).get("error", {}).get("code") == "private_context",
                            json.dumps(results.get("privateClone"))[:300]))
        checks.append(check(results, "private peek is marked private",
                            (results.get("privatePeek") or {}).get("peek", {}).get("private") is True))
        checks.append(check(results, "private history never reaches the pref",
                            results.get("privateLeakedHistory") is False))
        checks.append(check(results, "private peek never reaches the session pref",
                            results.get("privateLeakedPeek") is False))
        checks.append(check(results, "a normal window sees no private peek",
                            not any(
                                (row.get("private") is True)
                                for row in (results.get("normalPeek") or {}).get("peeks", [])
                            )))
        entry = results.get("entryPoints") or {}

        def sidebar_clean(after):
            after = after or {}
            return (
                after.get("initialized") is False
                and after.get("state") is False
                and after.get("sidebarMainDefined") is False
                and after.get("densityObserver") is False
                and not any((after.get("observers") or {}).values())
                and after.get("getUIState") is None
                and after.get("containerVisible") is False
                and after.get("boxVisible") is False
            )

        sidebar_rows = [
            "sidebar.init",
            "sidebar.show",
            "sidebar.showInitially",
            "sidebar.toggle",
            "sidebar.handleToolbarButtonClick",
            "sidebar.startDelayedLoad",
            "sidebar.extensionOpen",
            "sidebar.genaiChatSidebar",
            "sidebar.syncTabsSidebar",
        ]
        for name in sidebar_rows:
            row = entry.get(name) or {}
            checks.append(check(
                results,
                f"{name} leaves the native sidebar inert",
                row.get("error") is None and sidebar_clean(row.get("after")),
                json.dumps({"why": row.get("why"), "error": row.get("error"),
                            "after": row.get("after")})[:700]))
        extension_row = entry.get("sidebar.extensionSidebarAction") or {}
        checks.append(check(
            results,
            "an installed extension sidebar_action opens nothing",
            extension_row.get("install") == "probe-sidebar@astra.test"
            and sidebar_clean(extension_row.get("after")),
            json.dumps(extension_row)[:700]))

        ai_genai = entry.get("ai.genAIInit") or {}
        checks.append(check(
            results, "GenAI.init leaves GenAI uninitialised",
            ai_genai.get("error") is None
            and (ai_genai.get("after") or {}).get("initialized") is False,
            json.dumps(ai_genai)[:700]))
        ai_lp = entry.get("ai.linkPreviewInit") or {}
        checks.append(check(
            results, "LinkPreview.init adds no window state or custom element",
            ai_lp.get("error") is None
            and (ai_lp.get("after") or {}).get("windowState") is False
            and (ai_lp.get("after") or {}).get("cardDefined") is False,
            json.dumps(ai_lp)[:700]))
        ai_preload = entry.get("ai.autoTabGroupingPreload") or {}
        checks.append(check(
            results, "auto-tab-grouping preload never reaches the model hub",
            ai_preload.get("error") is None
            and (ai_preload.get("after") or {}).get("preloadPromiseSet") is False,
            json.dumps(ai_preload)[:700]))
        ai_suggest = entry.get("ai.autoTabGroupingSuggest") or {}
        suggest_after = ai_suggest.get("after") or {}
        checks.append(check(
            results, "a grouping suggestion is refused by the ML guard and opens no surface",
            (ai_suggest.get("candidates") or 0) > 0
            and ai_suggest.get("refused") is True
            and ai_suggest.get("timedOut") is False
            and ai_suggest.get("proposals") is None
            and suggest_after.get("groupsUnchanged") is True
            and suggest_after.get("groupMenuOpen") is False
            and suggest_after.get("windowDelta") == 0
            and suggest_after.get("aiAttributesBefore") == ""
            and suggest_after.get("aiAttributes") == "",
            json.dumps(ai_suggest)[:900]))
        refusal = "ML engines are not available in Astra."
        ai_create = entry.get("ai.engineProcessCreateEngine") or {}
        checks.append(check(
            results, "createEngine refuses before an engine process",
            ai_create.get("error") == refusal, json.dumps(ai_create)[:700]))
        ai_parent = entry.get("ai.mlEngineParentGetEngine") or {}
        checks.append(check(
            results, "MLEngineParent.getEngine refuses before acquiring a model",
            ai_parent.get("error") == refusal, json.dumps(ai_parent)[:700]))
        ai_prefobs = entry.get("ai.translationsEnsurePrefObservers") or {}
        prefobs_delta = (ai_prefobs.get("after") or {}).get("delta") or {}
        checks.append(check(
            results, "translations registers no pref observer",
            ai_prefobs.get("error") is None
            and prefobs_delta.get("intl:app-locales-changed") == 0
            and prefobs_delta.get("translations:pref-changed") == 0
            and (ai_prefobs.get("after") or {}).get("counts", {}).get(
                "translations:pref-changed") == 0,
            json.dumps(ai_prefobs)[:700]))
        ai_actor = entry.get("ai.translationsActorCreated") or {}
        checks.append(check(
            results, "translations actorCreated does not touch actor state",
            ai_actor.get("error") is None, json.dumps(ai_actor)[:700]))
        ai_window = entry.get("ai.aiWindowInit") or {}
        checks.append(check(
            results, "AIWindow.init keeps the pref gate",
            ai_window.get("error") is None
            and (ai_window.get("after") or {}).get("windowState") is False,
            json.dumps(ai_window)[:700]))

        failed = checks.count(False)
        print(f"\nnative surfaces live: {len(checks) - failed}/{len(checks)} passed", flush=True)
        return 0 if failed == 0 else 1
    finally:
        try:
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
        errlog.close()


if __name__ == "__main__":
    sys.exit(main())
