# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Exercise Settings → Appearance → Browser layout on a packaged build."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time

TOOLS = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(TOOLS / "lib"), str(TOOLS / "perf" / "stress")]

import astra_env
from marionette import Marionette


def app(session, body, *args):
    return session.js(
        "const d = document.querySelector('iframe[data-astra-app-frame]')?.contentDocument;"
        "if (!d) return null;" + body,
        list(args),
    )


def wait_for(description, predicate, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            print("PASS " + description, flush=True)
            return result
        time.sleep(0.15)
    raise AssertionError(description)


@contextmanager
def launch(profile, port, wait_for_browser=True):
    proc = subprocess.Popen(
        [astra_env.BINARY, "-no-remote", "-profile", str(profile),
         "-remote-allow-system-access", "--marionette", "about:blank"],
        cwd=Path(astra_env.BINARY).parent,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    session = None
    try:
        session = Marionette(port, wait=35)
        session.cmd("WebDriver:NewSession", {"capabilities": {}})
        session.cmd("Marionette:SetContext", {"value": "chrome"})
        session.cmd("WebDriver:SetWindowRect", {"width": 1280, "height": 860})
        if wait_for_browser:
            wait_for("the browser frame has finished booting", lambda: session.js(
                "return document.querySelector('.astra-frame')?.dataset.appBooted === 'true';"
            ), timeout=45)
        yield session
    finally:
        if session is not None:
            try:
                session.cmd("Marionette:Quit")
            except (OSError, EOFError, RuntimeError):
                pass
            finally:
                session.file.close()
                session.sock.close()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise


def check_layout(session, layout, address_slot, font):
    wait_for(f"{layout}: a single address field is in the {address_slot}", lambda: app(
        session, """
        const address = d.querySelectorAll('[data-astra-address]');
        return d.documentElement.dataset.uiLayout === arguments[0] && address.length === 1 &&
          !!address[0].closest(arguments[1]) && d.documentElement.dataset.font === arguments[2];
        """, layout, address_slot, font))
    family = "system-ui" if font == "system" else "InterVariable"
    wait_for(f"{layout}: chrome uses {family}", lambda: app(session, """
        return d.defaultView.getComputedStyle(d.body).fontFamily
          .replaceAll('"', '').startsWith(arguments[0]);
    """, family))


def choose_layout(session, name):
    session.js("return Services.astraHost.Commands.run({id:'settings.general'});")
    wait_for("Appearance navigation is available", lambda: app(session, """
        const button = [...d.querySelectorAll('.settings-nav-item')]
          .find(button => button.textContent.trim() === 'Appearance');
        if (!button) return false;
        button.click();
        return true;
    """))
    wait_for("Browser layout selector opens", lambda: app(session, """
        const button = d.querySelector('[data-setting="appearance.layout"] button');
        if (!button || button.disabled) return false;
        button.focus();
        button.dispatchEvent(new d.defaultView.KeyboardEvent('keydown',
          {key:'Enter', bubbles:true, cancelable:true}));
        return true;
    """))
    wait_for(f"{name} is selectable", lambda: app(session, """
        const option = [...d.querySelectorAll('[role="option"]')]
          .find(option => option.textContent.trim() === arguments[0]);
        if (!option) return false;
        const mouse = new d.defaultView.PointerEvent('pointerup',
          {bubbles:true, cancelable:true, pointerType:'mouse', button:0});
        option.dispatchEvent(mouse);
        option.click();
        return true;
    """, name))
    wait_for(f"{name} is stored in the engine profile",
             lambda: session.js("return Services.prefs.getStringPref('astra.ui.layout', '');")
             == name.lower())
    wait_for("Settings closes back to the browser", lambda: app(session, """
        const close = d.querySelector('.settings-panel-header button');
        if (!close) return false;
        close.click();
        return true;
    """))


def check_tab_controls(session, layout):
    active = app(session, "return d.querySelector('.shell').dataset.astraActiveTab;")
    wait_for(f"{layout}: New Tab is clickable", lambda: app(session, """
        const button = d.querySelector('.new-tab-row');
        if (!button) return false;
        button.click();
        return true;
    """))
    opened = wait_for(f"{layout}: the engine's new tab becomes active", lambda: app(session, """
        const id = d.querySelector('.shell').dataset.astraActiveTab;
        return id && id !== arguments[0] && d.querySelector(
          `[data-astra-tab-id="${CSS.escape(id)}"]`) ? id : null;
    """, active))
    wait_for(f"{layout}: the new tab can be closed", lambda: app(session, """
        const row = d.querySelector(`[data-astra-tab-id="${CSS.escape(arguments[0])}"]`);
        const button = row?.querySelector('.tab-close');
        if (!button) return false;
        button.click();
        return true;
    """, opened))
    wait_for(f"{layout}: the engine removes the closed tab", lambda: app(session, """
        return !d.querySelector(`[data-astra-tab-id="${CSS.escape(arguments[0])}"]`);
    """, opened))


def check_new_tab(session, layout):
    wait_for(f"{layout}: New Tab paints the selected layout", lambda: app(session, """
        const page = d.querySelector('[data-astra-new-tab] .newtab');
        if (!page) return false;
        const card = page.dataset.commandCard === 'true';
        return arguments[0] === 'new'
          ? card && page.dataset.background === 'solid' &&
            !page.querySelector('.mark, .when, .figures') &&
            !!page.querySelector('.command-actions')
          : !card && page.dataset.background === 'sky' && !!page.querySelector('.mark');
    """, layout))
    if layout != "new":
        return
    wait_for("the command card opens the browser launcher", lambda: app(session, """
        const button = d.querySelector('.command-actions button');
        if (!button) return false;
        button.click();
        return true;
    """))
    wait_for("the launcher opens as an interactive search", lambda: app(session, """
        return !!d.querySelector('[data-launcher-overlay] [role="dialog"] input');
    """))
    app(session, "d.querySelector('[data-launcher-overlay] > button').click();")
    wait_for("the launcher returns to New Tab", lambda: app(session, """
        return !d.querySelector('[data-launcher-overlay]') && !!d.querySelector('.command-actions');
    """))
    wait_for("the sidebar footer opens its menu above the controls", lambda: app(session, """
        const footer = d.querySelector('.sidebar-foot-utilities');
        const button = footer?.querySelector('button[aria-haspopup="menu"]');
        if (!button) return false;
        button.click();
        return true;
    """))
    wait_for("the sidebar menu stays within the window", lambda: app(session, """
        const footer = d.querySelector('.sidebar-foot-utilities');
        const menu = footer?.querySelector('[role="menu"][data-open="true"]');
        const box = menu?.getBoundingClientRect();
        return !!box && box.top >= 0 && box.bottom <= footer.getBoundingClientRect().bottom;
    """))
    app(session, """
        d.querySelector('.sidebar-foot-utilities button[aria-expanded="true"]')?.click();
    """)


def check_history(session):
    session.js("return Services.astraHost.Commands.run({id:'browser.history'});")
    wait_for("History opens with its search in the header", lambda: app(session, """
        return !!d.querySelector('[data-page="history"] .internal-toolbar input');
    """))
    app(session, "d.querySelector('[data-page=\"history\"] .internal-toolbar button')?.click();")
    wait_for("History returns to the active tab", lambda: app(session, """
        return d.querySelector('.shell')?.dataset.astraSurface === 'browse';
    """))


def check_downloads(session):
    session.js("return Services.astraHost.Commands.run({id:'browser.downloads'});")
    wait_for("Downloads opens with its search in the header", lambda: app(session, """
        return !!d.querySelector('[data-page="downloads"] .internal-toolbar input');
    """))
    app(session, "d.querySelector('[data-page=\"downloads\"] .internal-toolbar button')?.click();")
    wait_for("Downloads returns to the active tab", lambda: app(session, """
        return d.querySelector('.shell')?.dataset.astraSurface === 'browse';
    """))


def invoke_command(session, name):
    result = session.js("return Services.astraHost.Commands.run({id: arguments[0]});", [name])
    if not result or not result.get("accepted"):
        raise AssertionError(f"Browser command {name} was refused")


def check_remaining_pages(session):
    for page, body in (
        ("extensions", ".extension-search input"),
        ("gallery", ".gallery-shell"),
        ("notes", ".notes-page .column-head"),
        ("tasks", ".task-page .page-nav"),
        ("time", ".library-shell .internal-toolbar"),
    ):
        invoke_command(session, f"browser.{page}")
        wait_for(f"{page} opens its own page", lambda: app(session, """
            return !!d.querySelector(`[data-page="${arguments[0]}"] ${arguments[1]}`);
        """, page, body))
        if page == "extensions":
            wait_for("extension search filters the catalog to the named extension", lambda: app(
                session, """
                const field = d.querySelector('.extension-search input');
                if (field.value !== 'Bitwarden') {
                  field.value = 'Bitwarden';
                  field.dispatchEvent(new d.defaultView.Event('input', {bubbles: true}));
                }
                const items = [...d.querySelectorAll('[data-page="extensions"] .catalog > li')];
                return items.length === 1 && items[0].textContent.includes('Bitwarden');
            """))
        invoke_command(session, "browser.return")
        wait_for(f"{page} returns to the active tab", lambda: app(session, """
            return d.querySelector('.shell')?.dataset.astraSurface === 'browse';
        """))


def check_side_tools(session):
    for tool in ("bookmarks", "history", "downloads", "notes", "tasks", "time"):
        invoke_command(session, f"tool.{tool}")
        wait_for(f"{tool} opens in the side panel", lambda: app(session, """
            return !!d.querySelector(`.sidebar-tool-panel [data-tool="${arguments[0]}"]`);
        """, tool))
        if tool == "downloads":
            wait_for("sidebar downloads exposes its search", lambda: app(session, """
                return !!d.querySelector('[data-tool="downloads"] input[type="search"]');
            """))
        if tool == "history":
            wait_for("sidebar History finishes reading the fresh profile", lambda: app(session, """
                return d.querySelector('[data-tool="history"] .ui-empty h3')?.textContent.trim()
                    === 'Your browsing history belongs here';
            """))
        if tool == "bookmarks":
            wait_for("sidebar Bookmarks finishes reading the fresh profile", lambda: app(session, """
                return d.querySelector('[data-tool="bookmarks"] .ui-empty h3')?.textContent.trim()
                    === arguments[0];
            """, "No bookmarks yet"))
        wait_for(f"{tool} closes from its own toolbar", lambda: app(session, """
            const close = d.querySelector(
              `[data-tool="${arguments[0]}"] button[aria-label="Close tool"]`);
            if (!close) return false;
            close.click();
            return true;
        """, tool))
        wait_for(f"{tool} leaves the side panel", lambda: app(session, """
            return !d.querySelector(`.sidebar-tool-panel [data-tool="${arguments[0]}"]`);
        """, tool))


def check_source(session):
    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            body = b"<!doctype html><title>Layout probe</title><p>Source fixture</p>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Page) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/"
            session.js("return Services.astraHost.Tabs.create({url: arguments[0]});", [url])
            wait_for("a real page loads in the New layout", lambda: session.js("""
                return gBrowser.selectedBrowser?.currentURI.spec === arguments[0] &&
                  !gBrowser.selectedBrowser?.webProgress.isLoadingDocument;
            """, [url]))
            invoke_command(session, "page.viewSource")
            wait_for("Page Source displays the live page as text", lambda: app(session, """
                return d.querySelector('[data-page="source"] .viewer')?.textContent
                  .includes('<p>Source fixture</p>');
            """))
            invoke_command(session, "browser.return")
            wait_for("Page Source returns to the active tab", lambda: app(session, """
                return d.querySelector('.shell')?.dataset.astraSurface === 'browse';
            """))
        finally:
            server.shutdown()
            thread.join()


def check_private(session):
    private_window = """
        const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
          'resource://gre/modules/PrivateBrowsingUtils.sys.mjs');
        const wins = Services.wm.getEnumerator('navigator:browser');
        let privateWindow = null;
        while (wins.hasMoreElements()) {
          const candidate = wins.getNext();
          if (!candidate.closed && PrivateBrowsingUtils.isWindowPrivate(candidate)) {
            privateWindow = candidate;
            break;
          }
        }
    """
    created = session.js("""
        return Services.astraHost.Windows.create({request_id: 'layout-private', private: true});
    """)
    if not created or created.get("private") is not True:
        raise AssertionError(f"Private window creation failed: {created}")
    try:
        wait_for("the private window's browser frame is ready", lambda: session.js(
            private_window + "return privateWindow?.document.querySelector('.astra-frame')"
            "?.dataset.appBooted === 'true';"
        ))
        session.js(private_window + """
            const host = Services.astraHosts.get(privateWindow);
            return host.Tabs.create({window_id: arguments[0], url: 'about:blank'});
        """, [created["window_id"]])
        wait_for("the private window paints its disclosure without personal widgets",
                 lambda: session.js(private_window + """
            const d = privateWindow?.document
              .querySelector('iframe[data-astra-app-frame]')?.contentDocument;
            const page = d?.querySelector('[data-astra-new-tab] .newtab');
            return d?.documentElement.dataset.uiLayout === 'new' &&
              !!page?.querySelector('.private-info') &&
              !page.querySelector('.figures');
        """))
    finally:
        session.js(private_window + "privateWindow?.close();")
    wait_for("the private window closes independently",
             lambda: session.js(private_window + "return privateWindow === null;"))


@contextmanager
def test_profile(layout=None, onboarding="skip"):
    with tempfile.TemporaryDirectory(prefix="astra-layout-") as directory:
        profile = Path(directory)
        with socket.socket() as reserved:
            reserved.bind(("127.0.0.1", 0))
            port = reserved.getsockname()[1]
        (profile / "user.js").write_text(
            f'user_pref("marionette.port", {port});\n'
            f'user_pref("astra.onboarding.force", "{onboarding}");\n'
            'user_pref("astra.settings.ui.main-bar", "always");\n'
            'user_pref("astra.settings.ui.language", "en");\n'
            + (f'user_pref("astra.ui.layout", "{layout}");\n' if layout else ""),
            encoding="utf-8",
        )
        yield profile, port


def check_onboarding(session):
    wait_for("onboarding renders in the New layout with the system font", lambda: app(session, """
        return d.documentElement.dataset.uiLayout === 'new' &&
          d.documentElement.dataset.font === 'system' &&
          !!d.querySelector('.onboarding[data-step="welcome"]');
    """))
    wait_for("onboarding's welcome button is available", lambda: app(session, """
        const button = d.querySelector('.onboarding:is([data-phase="formed"], [data-phase="still"]) .welcome button');
        if (!button) return false;
        button.click();
        return true;
    """))
    wait_for("the welcome button advances onboarding", lambda: app(session, """
        return !!d.querySelector('.onboarding:not([data-step="welcome"])');
    """))


def main():
    astra_env.require()
    with test_profile() as (profile, port):
        with launch(profile, port) as session:
            check_layout(session, "old", ".browser-sidebar", "astra")
            check_new_tab(session, "old")
            check_tab_controls(session, "old")
            choose_layout(session, "New")
            check_layout(session, "new", ".stage-bar", "system")
            check_new_tab(session, "new")
            check_tab_controls(session, "new")
            wait_for("the new layout places the Essentials drop target above the tabs",
                     lambda: app(session, """
                         return !!d.querySelector('.tab-scroller > [data-essentials-drop]');
                     """))
            check_history(session)
            check_downloads(session)
        with launch(profile, port) as session:
            check_layout(session, "new", ".stage-bar", "system")
            choose_layout(session, "Old")
            check_layout(session, "old", ".browser-sidebar", "astra")
            wait_for("the old layout restores Essentials to the dock",
                     lambda: app(session, """
                         return !!d.querySelector('.dock [data-essentials-drop]');
                     """))
    with test_profile(layout="new") as (profile, port), launch(profile, port) as session:
        check_private(session)
        check_source(session)
    with test_profile(layout="new", onboarding="show") as (profile, port):
        with launch(profile, port, wait_for_browser=False) as session:
            check_onboarding(session)
    with test_profile(layout="new") as (profile, port), launch(profile, port) as session:
        check_remaining_pages(session)
        check_side_tools(session)
    return 0


if __name__ == "__main__":
    sys.exit(main())
