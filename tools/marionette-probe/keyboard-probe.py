"""Live probe: the keyboard's own commands answer on a real build.

Rows:
  * Ctrl+Shift+T reopens the most recently closed tab, in this window and focused.
  * F6 moves focus to the address field with a visible focus ring.
  * Ctrl+L still reaches the same field (the row F6 must not replace).

Run against the packaged dev build after `forge build --faster`:

    python3 tools/marionette-probe/keyboard-probe.py [outdir]

Exit 0 PASS, 1 FAIL, 2 SKIP (no built binary). The profile is throwaway.
"""
import http.server
import json
import os
import socketserver
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
import astra_env  # noqa: E402
sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
from marionette import Marionette  # noqa: E402

FIREFOX = astra_env.BINARY
PORT = int(os.environ.get("ASTRA_KEYBOARD_PORT", "2856"))
HTTP_PORT = int(os.environ.get("ASTRA_KEYBOARD_HTTP_PORT", "2857"))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    tempfile.gettempdir(), "astra-keyboard")
os.makedirs(OUT, exist_ok=True)

if not os.path.exists(FIREFOX):
    print("SKIP no built binary at", FIREFOX)
    sys.exit(2)

APP = ("const f=document.querySelector('iframe[data-astra-app-frame]');"
       "const d=f&&f.contentDocument;")
PAGE = (b"<!doctype html><meta charset=utf-8><title>Reopen Marker</title>"
        b"<h1 id=marker>marker</h1>")
CTRL, SHIFT, F6 = "\ue009", "\ue008", "\ue036"

passed = 0
failed = 0


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body, ctype = PAGE, "text/html; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class Server(socketserver.TCPServer):
    allow_reuse_address = True


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS {name}")
    else:
        failed += 1
        print(f"FAIL {name} {detail}")


def wait(read, timeout=30, step=0.2):
    end = time.time() + timeout
    value = None
    while time.time() < end:
        value = read()
        if value:
            return value
        time.sleep(step)
    return value


def press(session, *keys):
    """A real key chord: presses in order, releases in reverse."""
    acts = [{"type": "keyDown", "value": key} for key in keys]
    acts += [{"type": "keyUp", "value": key} for key in reversed(keys)]
    session.cmd("WebDriver:PerformActions", {"actions": [
        {"type": "key", "id": "keyboard", "actions": acts}]})
    try:
        session.cmd("WebDriver:ReleaseActions")
    except Exception:
        pass


def main():
    page_url = f"http://127.0.0.1:{HTTP_PORT}/marker.html"
    httpd = Server(("127.0.0.1", HTTP_PORT), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    profile = tempfile.mkdtemp(prefix="astra-keyboard-")
    with open(os.path.join(profile, "user.js"), "w") as prefs:
        prefs.write(f'user_pref("marionette.port", {PORT});\n'
                    'user_pref("astra.onboarding.force", "skip");\n'
                    'user_pref("browser.shell.checkDefaultBrowser", false);\n')
    log = open(os.path.join(OUT, "browser.log"), "wb")
    process = subprocess.Popen(
        [FIREFOX, "-profile", profile, "-no-remote", "-remote-allow-system-access",
         "--marionette", "about:blank"],
        cwd=os.path.dirname(FIREFOX), stdout=log, stderr=subprocess.STDOUT,
        env={**os.environ, "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"})
    session = None
    try:
        session = Marionette(PORT)
        session.cmd("WebDriver:NewSession", {"capabilities": {}})
        session.cmd("Marionette:SetContext", {"value": "chrome"})
        check("app frame booted", wait(lambda: session.js(
            "return document.querySelector('.astra-frame')"
            "?.getAttribute('data-app-booted') === 'true';"), 60) or False)
        check("host Tabs ready", wait(lambda: session.js(
            "return !!(Services.astraHost && Services.astraHost.Tabs);"), 30) or False)
        window_id = session.js(
            "return Services.astraHost.__bindCurrentWindow("
            "document.defaultView) || 'win-1';")
        time.sleep(1.0)

        def model():
            raw = session.js(
                "return Services.astraHost.Tabs.list({request_id:'k',"
                " window_id: arguments[0]}).then(r => JSON.stringify(r));",
                [window_id])
            return json.loads(raw or "{}").get("tabs", [])

        def native_count():
            return session.js("return gBrowser.tabs.length;")

        def native_urls():
            return json.loads(session.js(
                "return JSON.stringify([...gBrowser.tabs].map(t => "
                "t.linkedBrowser?.currentURI?.spec ?? null));"))

        def focus_state():
            raw = session.js("return (()=>{" + APP + """
              const active = d.activeElement;
              const isAddress = !!active && active.hasAttribute('data-astra-address');
              const field = isAddress ? active.closest('.address-field') : null;
              const style = field ? d.defaultView.getComputedStyle(field) : null;
              const addresses = [...d.querySelectorAll('[data-astra-address]')];
              return JSON.stringify({
                app: active ? (active.tagName + '#' + active.id) : null,
                address: isAddress,
                focusVisible: isAddress ? active.matches(':focus-visible') : null,
                ring: style ? style.boxShadow : null,
                outline: style ? (style.outlineStyle + ' ' + style.outlineWidth) : null,
                native: document.activeElement
                  ? (document.activeElement.id || document.activeElement.tagName) : null,
                activeHtml: active ? active.outerHTML.slice(0, 120) : null,
                addresses: addresses.map((node) => ({
                  type: node.type, active: node === active,
                  width: node.getBoundingClientRect().width,
                })),
              });
            })()""")
            return json.loads(raw or "{}")

        # --- Ctrl+Shift+T: close a page tab, then take it back -------------
        created = json.loads(session.js(
            "return Services.astraHost.Tabs.create({request_id:'marker',"
            " window_id: arguments[0], url: arguments[1]})"
            ".then(r => JSON.stringify(r));", [window_id, page_url]))
        loaded = wait(lambda: any(tab.get("url") == page_url for tab in model()), 25)
        check("the page tab opened", bool(loaded), json.dumps(created))
        check("the page actually loaded",
              (wait(lambda: page_url in native_urls(), 20) or False),
              json.dumps(native_urls()))
        count_before = native_count()

        closed = json.loads(session.js(
            "return Services.astraHost.Commands.run({request_id:'close',"
            " id:'tab.close', window_id: arguments[0]})"
            ".then(r => JSON.stringify(r));", [window_id]))
        check("closing the tab is admitted", closed.get("accepted") is True,
              json.dumps(closed))
        check("the tab closed", (wait(lambda: native_count() == count_before - 1, 10) or False),
              native_count())
        closed_count = session.js("""return (()=>{
          const win = Services.wm.getMostRecentWindow("navigator:browser");
          const store = ChromeUtils.importESModule(
            "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs"
          ).SessionStore;
          try { return store.getClosedTabCountForWindow(win); }
          catch (e) { return "throw " + e; }
        })()""")
        check("the engine kept the closed tab", isinstance(closed_count, int)
              and closed_count >= 1, closed_count)

        press(session, CTRL, SHIFT, "t")
        reopened = wait(lambda: native_count() == count_before, 6)
        check("Ctrl+Shift+T reopens the closed tab", bool(reopened),
              f"{native_count()} of {count_before}")
        check("the reopened tab is the same page",
              (wait(lambda: page_url in native_urls(), 10) or False),
              json.dumps(native_urls()))
        check("the reopened tab is in front",
              session.js("return gBrowser.selectedTab?.linkedBrowser"
                         "?.currentURI?.spec === arguments[0];", [page_url]) is True,
              session.js("return gBrowser.selectedTab?.linkedBrowser"
                         "?.currentURI?.spec ?? null;"))

        # --- F6: focus the address field, ring visible ----------------------
        # The issue's state is the New Tab in front: `MAIN#astra-stage` has
        # focus and the column owns the one address field. (On a page the
        # address is edited in the launcher, which Ctrl+L also opens.)
        home = next((tab.get("astra_tab_id") for tab in model() if not tab.get("url")), None)
        check("the window has a New Tab to focus from", home is not None)
        if home is not None:
            session.js("return Services.astraHost.Tabs.select({request_id:'home',"
                       " astra_tab_id: arguments[0]}).then(r => JSON.stringify(r));",
                       [home])
            home_ready = wait(lambda: session.js(
                "return (()=>{" + APP +
                "return !!d.querySelector('main#astra-stage[data-astra-new-tab]');"
                "})()"), 10)
            check("the New Tab came to the front", bool(home_ready))
        session.js("return (()=>{" + APP +
                   "const stage = d.querySelector('main') || d.body;"
                   "stage.setAttribute('tabindex', '-1'); stage.focus();"
                   "return d.activeElement.tagName;})()")
        time.sleep(0.3)
        before = focus_state()
        check("focus starts outside the address field", before.get("address") is False,
              json.dumps(before))
        press(session, F6)
        time.sleep(0.6)
        after = focus_state()
        check("F6 focuses the address field", after.get("address") is True,
              json.dumps(after))
        check("F6 shows the focus ring", after.get("focusVisible") is True,
              json.dumps(after))
        check("the ring is drawn", bool(after.get("ring"))
              and after.get("ring") != "none", json.dumps(after))

        # --- Ctrl+L still reaches the same field ---------------------------
        session.js("return (()=>{" + APP + "d.querySelector('[data-astra-address]')"
                   ".blur(); (d.querySelector('main') || d.body).focus();"
                   "return true;})()")
        press(session, CTRL, "l")
        time.sleep(0.6)
        ctrl_l = focus_state()
        check("Ctrl+L still focuses the address field", ctrl_l.get("address") is True,
              json.dumps(ctrl_l))
    finally:
        try:
            if session:
                session.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
        except Exception:
            pass
        try:
            process.wait(timeout=15)
        except Exception:
            process.kill()
        log.close()
        httpd.shutdown()

    print(f"\nkeyboard: {passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())


