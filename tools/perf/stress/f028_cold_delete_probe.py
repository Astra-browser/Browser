#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""F-028 probe: a deleted space's container store does not survive a restart.

Boot 1 creates a space, opens a real tab in its container and lets the site set
a cookie, then quits with no tab left in the space. Boot 2 (same profile, fresh
process = cold runtime cache) deletes the space through the real
`Tabs.deleteSpace` path and checks the cookie store is gone, then resolves the
reused space id the way a replacement space would and checks it inherits
nothing. Exit 0 only when every check holds.
"""
import http.server
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

import astra_env  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
BIN = astra_env.BINARY
PORT = int(os.environ.get("ASTRA_F028_PORT", "2873"))
COOKIE = "retained-container-secret"
sys.path.insert(0, os.path.join(ROOT, "tests", "contract"))
import load_state as L  # noqa: E402

PAGE = (
    "<!doctype html><html><head><title>f028</title></head><body>"
    "<script>document.title = 'F028COOKIE:' + document.cookie;</script>"
    "</body></html>"
)

WRITER_PAGE = (
    "<!doctype html><html><head><title>f028</title></head><body>"
    "<script>setInterval(() => { document.cookie = 'racep=1; Max-Age=3600; Path=/'; }, 5);"
    "document.title = 'WRITER:' + document.cookie;</script>"
    "</body></html>"
)

LATE_PAGE = (
    "<!doctype html><html><head><title>f028</title></head><body>"
    "<script>document.cookie = 'latep=1; Max-Age=3600; Path=/';"
    "document.title = 'LATE:' + document.cookie;</script>"
    "</body></html>"
)

BOOT1 = r"""
const done = arguments[arguments.length - 1];
const [NAME, PAGE_URL] = arguments;
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const out = {};
  try {
    const host = Services.astraHost;
    const containers = ChromeUtils.importESModule("resource://astra/host/Containers.sys.mjs");
    await host.Tabs.createSpace({ request_id: "f028", name: NAME });
    await wait(1500);
    const space = host.__spacesState().spaces.find(s => s.name === NAME);
    out.space = space ? space.id : null;
    await host.Tabs.create({ request_id: "f028-page", url: PAGE_URL });
    for (let i = 0; i < 80; i += 1) {
      const title = (() => { try { return window.gBrowser.selectedBrowser?.contentTitle ?? ""; } catch { return ""; } })();
      if (title.startsWith("F028COOKIE")) break;
      await wait(250);
    }
    out.context = containers.userContextForSpace(space.id);
    out.cookieAfterVisit = Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: out.context })
      .map(c => ({ name: c.name, value: c.value }));
    const st = ChromeUtils.importESModule("resource://astra/host/Tabs.sys.mjs").__tabsState();
    for (const tab of [...st.tabs.values()].filter(t => t.space_id === space.id)) {
      await host.Tabs.close({ request_id: "f028-close", astra_tab_id: tab.id });
    }
    await host.Tabs.switchSpace({ request_id: "f028-back", space: "space-1" });
    await wait(800);
  } catch (e) { out.error = `${e?.message ?? e} :: ${e?.stack ?? ""}`; }
  done(JSON.stringify(out));
})()
"""

BOOT2 = r"""
const done = arguments[arguments.length - 1];
const [SPACE_ID, CONTEXT, PAGE_URL] = arguments;
(async () => {
  const out = {};
  try {
    const host = Services.astraHost;
    const containers = ChromeUtils.importESModule("resource://astra/host/Containers.sys.mjs");
    out.spacesBefore = host.__spacesState().spaces.map(s => s.id);
    out.cookieBefore = Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: CONTEXT })
      .map(c => ({ name: c.name, value: c.value }));
    // The real user path: deleteSpace must report success only after the
    // container store is erased.
    out.delete = await host.Tabs.deleteSpace({ request_id: "f028-delete", space: SPACE_ID });
    out.cookieAfterDelete = Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: CONTEXT })
      .map(c => ({ name: c.name, value: c.value }));
    // A replacement space with the same id resolves its container the same way.
    const reused = containers.userContextForSpace(SPACE_ID);
    out.reusedContext = reused;
    out.cookieAtReusedContext = Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: reused })
      .map(c => ({ name: c.name, value: c.value }));
  } catch (e) { out.error = `${e?.message ?? e} :: ${e?.stack ?? ""}`; }
  done(JSON.stringify(out));
})()
"""


BOOT_WRITE1 = r"""
const done = arguments[arguments.length - 1];
const [NAME, URL] = arguments;
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const out = {};
  try {
    const host = Services.astraHost;
    const containers = ChromeUtils.importESModule("resource://astra/host/Containers.sys.mjs");
    const read = id => Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: id })
      .map(c => ({ name: c.name, value: c.value }));
    await host.Tabs.createSpace({ request_id: "w", name: NAME });
    await wait(1500);
    const space = host.__spacesState().spaces.find(s => s.name === NAME);
    out.space = space ? space.id : null;
    await host.Tabs.create({ request_id: "w-page", url: URL });
    for (let i = 0; i < 80; i += 1) {
      const title = (() => { try { return window.gBrowser.selectedBrowser?.contentTitle ?? ""; } catch { return ""; } })();
      if (title.includes("racep=1")) break;
      await wait(100);
    }
    out.context = containers.userContextForSpace(space.id);
    out.cookieBeforeDelete = read(out.context);
    out.delete = await host.Tabs.deleteSpace({ request_id: "w-delete", space: space.id });
    out.cookieAfterDelete = read(out.context);
    await wait(400);
    out.cookieAfterWait = read(out.context);
  } catch (e) { out.error = `${e?.message ?? e} :: ${e?.stack ?? ""}`; }
  done(JSON.stringify(out));
})()
"""

BOOT_WRITE2 = r"""
const done = arguments[arguments.length - 1];
const [CONTEXT] = arguments;
(async () => {
  const out = {};
  try {
    out.cookieAfterRestart = Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: CONTEXT })
      .map(c => ({ name: c.name, value: c.value }));
  } catch (e) { out.error = `${e?.message ?? e}`; }
  done(JSON.stringify(out));
})()
"""



BOOT_LATE1 = r"""
const done = arguments[arguments.length - 1];
const [NAME, URL] = arguments;
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const out = {};
  try {
    const host = Services.astraHost;
    const containers = ChromeUtils.importESModule("resource://astra/host/Containers.sys.mjs");
    const read = id => Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: id })
      .map(c => ({ name: c.name, value: c.value }));
    await host.Tabs.createSpace({ request_id: "l", name: NAME });
    await wait(1500);
    const space = host.__spacesState().spaces.find(s => s.name === NAME);
    out.space = space ? space.id : null;
    await host.Tabs.create({ request_id: "l-page", url: URL });
    for (let i = 0; i < 80; i += 1) {
      const title = (() => { try { return window.gBrowser.selectedBrowser?.contentTitle ?? ""; } catch { return ""; } })();
      if (title.includes("latep=1")) break;
      await wait(100);
    }
    out.context = containers.userContextForSpace(space.id);
    out.cookieBefore = read(out.context);
    const pending = host.Tabs.deleteSpace({ request_id: "l-delete", space: space.id });
    // A real event-loop turn, the window a New Tab click gets while the erase
    // is pending.
    await wait(10);
    out.created = await host.Tabs.create({ request_id: "l-late", url: URL });
    out.delete = await pending;
    const tabs = ChromeUtils.importESModule("resource://astra/host/Tabs.sys.mjs").__tabsState();
    out.tabsInDeletedSpace = [...tabs.tabs.values()]
      .filter(t => t.space_id === space.id)
      .map(t => t.id);
    out.cookieAfter = read(out.context);
  } catch (e) { out.error = `${e?.message ?? e} :: ${e?.stack ?? ""}`; }
  done(JSON.stringify(out));
})()
"""

BOOT_LATE2 = r"""
const done = arguments[arguments.length - 1];
const [CONTEXT] = arguments;
(async () => {
  const out = {};
  try {
    out.cookieAfterRestart = Services.cookies.getCookiesFromHost("127.0.0.1", { userContextId: CONTEXT })
      .map(c => ({ name: c.name, value: c.value }));
  } catch (e) { out.error = `${e?.message ?? e}`; }
  done(JSON.stringify(out));
})()
"""



class Site(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/writer"):
            page = WRITER_PAGE
        elif self.path.startswith("/late"):
            page = LATE_PAGE
        else:
            page = PAGE
        body = page.encode()
        self.send_response(200)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        self.send_header("set-cookie", f"f028={COOKIE}; Max-Age=3600; Path=/")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


def new_profile():
    profile = tempfile.mkdtemp(prefix="astra-f028-")
    with open(os.path.join(profile, "user.js"), "w") as fh:
        fh.write(f'user_pref("marionette.port", {PORT});\n')
        fh.write('user_pref("astra.onboarding.force", "skip");\n')
        fh.write('user_pref("browser.shell.checkDefaultBrowser", false);\n')
        fh.write('user_pref("browser.startup.page", 0);\n')
        fh.write('user_pref("browser.startup.homepage", "about:blank");\n')
        fh.write('user_pref("extensions.webextensions.remote", true);\n')
        fh.write('user_pref("browser.chrome.site_icons", false);\n')
        fh.write('user_pref("browser.chrome.favicons", false);\n')
        fh.write('user_pref("browser.shell.shortcutFavicons", false);\n')
        fh.write('user_pref("browser.sessionstore.resume_from_crash", false);\n')
        fh.write('user_pref("toolkit.startup.max_resumed_crashes", -1);\n')
    return profile


def launch(profile):
    log = open(os.path.join(profile, "browser.log"), "ab")
    proc = subprocess.Popen(
        [BIN, "-profile", profile, "-no-remote", "-remote-allow-system-access",
         "--marionette", "about:blank"],
        cwd=os.path.dirname(BIN), stdout=log, stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    return proc, log


def connect():
    m = L.Marionette(PORT, timeout=120)
    m.sock.settimeout(300)
    m.cmd("WebDriver:NewSession", {"capabilities": {}})
    m.cmd("WebDriver:SetTimeouts", {"script": 300000, "implicit": 0, "pageLoad": 120000})
    m.cmd("Marionette:SetContext", {"value": "chrome"})
    return m


def quit_browser(m):
    try:
        m.execute("Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit); return true;")
    except Exception:
        pass


def stop(proc, log):
    try:
        proc.wait(timeout=20)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=10)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    try:
        log.close()
    except Exception:
        pass


def main():
    if astra_env.missing_reason():
        print("SKIP: %s" % astra_env.missing_reason())
        return 2
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    page_url = f"http://127.0.0.1:{server.server_address[1]}/probe"
    writer_url = f"http://127.0.0.1:{server.server_address[1]}/writer"
    late_url = f"http://127.0.0.1:{server.server_address[1]}/late"
    profile = new_profile()
    writer_profile = new_profile()
    late_profile = new_profile()
    out = {}
    try:
        proc, log = launch(profile)
        try:
            m = connect()
            out["boot1"] = json.loads(m.execute_async(BOOT1, ["F028 Victim", page_url]))
            quit_browser(m)
        finally:
            stop(proc, log)
        proc, log = launch(profile)
        try:
            m = connect()
            out["boot2"] = json.loads(
                m.execute_async(
                    BOOT2,
                    [out["boot1"].get("space"), out["boot1"].get("context"), page_url],
                )
            )
            quit_browser(m)
        finally:
            stop(proc, log)
        # A page that keeps writing must not outlive the erase: the space is
        # deleted while its writer tab is still live.
        proc, log = launch(writer_profile)
        try:
            m = connect()
            out["writer1"] = json.loads(
                m.execute_async(BOOT_WRITE1, ["F028 Writer", writer_url])
            )
            quit_browser(m)
        finally:
            stop(proc, log)
        proc, log = launch(writer_profile)
        try:
            m = connect()
            out["writer2"] = json.loads(
                m.execute_async(BOOT_WRITE2, [out["writer1"].get("context")])
            )
            quit_browser(m)
        finally:
            stop(proc, log)
        # A tab created while the erase is pending must not outlive the space.
        proc, log = launch(late_profile)
        try:
            m = connect()
            out["late1"] = json.loads(
                m.execute_async(BOOT_LATE1, ["F028 Late", late_url])
            )
            quit_browser(m)
        finally:
            stop(proc, log)
        proc, log = launch(late_profile)
        try:
            m = connect()
            out["late2"] = json.loads(
                m.execute_async(BOOT_LATE2, [out["late1"].get("context")])
            )
            quit_browser(m)
        finally:
            stop(proc, log)
    finally:
        server.shutdown()
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(writer_profile, ignore_errors=True)
        shutil.rmtree(late_profile, ignore_errors=True)

    b1 = out.get("boot1") or {}
    b2 = out.get("boot2") or {}
    w1 = out.get("writer1") or {}
    w2 = out.get("writer2") or {}
    l1 = out.get("late1") or {}
    l2 = out.get("late2") or {}
    checks = {
        "space created": b1.get("space") == "space-2",
        "cookie stored in the space": bool(b1.get("cookieAfterVisit")),
        "cookie survives restart": bool(b2.get("cookieBefore")),
        "delete accepted": (b2.get("delete") or {}).get("accepted") is True,
        "store erased by delete": b2.get("cookieAfterDelete") == [],
        "reused id inherits nothing": b2.get("cookieAtReusedContext") == [],
        "writer: cookie stored": any(
            cookie.get("name") == "racep"
            for cookie in (w1.get("cookieBeforeDelete") or [])
        ),
        "writer: delete accepted": (w1.get("delete") or {}).get("accepted") is True,
        "writer: store empty after delete": w1.get("cookieAfterDelete") == [],
        "writer: store stays empty": w1.get("cookieAfterWait") == [],
        "writer: empty after restart": w2.get("cookieAfterRestart") == [],
        "late: cookie stored": bool(l1.get("cookieBefore")),
        "late: delete accepted": (l1.get("delete") or {}).get("accepted") is True,
        "late: no tab outlives the space": l1.get("tabsInDeletedSpace") == [],
        "late: store empty after delete": l1.get("cookieAfter") == [],
        "late: empty after restart": l2.get("cookieAfterRestart") == [],
    }
    out["checks"] = checks
    out["pass"] = (
        all(checks.values())
        and not b1.get("error")
        and not b2.get("error")
        and not w1.get("error")
        and not w2.get("error")
        and not l1.get("error")
        and not l2.get("error")
    )
    print(json.dumps(out, indent=2))
    return 0 if out["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
