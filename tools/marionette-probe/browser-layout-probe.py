# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Exercise Settings → Appearance → Browser layout on a packaged build."""

from contextlib import contextmanager
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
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
def launch(profile, port):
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


def main():
    astra_env.require()
    with tempfile.TemporaryDirectory(prefix="astra-layout-") as directory:
        profile = Path(directory)
        with socket.socket() as reserved:
            reserved.bind(("127.0.0.1", 0))
            port = reserved.getsockname()[1]
        (profile / "user.js").write_text(
            f'user_pref("marionette.port", {port});\n'
            'user_pref("astra.onboarding.force", "skip");\n'
            'user_pref("astra.settings.ui.main-bar", "always");\n'
            'user_pref("astra.settings.ui.language", "en");\n',
            encoding="utf-8",
        )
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
    return 0


if __name__ == "__main__":
    sys.exit(main())
