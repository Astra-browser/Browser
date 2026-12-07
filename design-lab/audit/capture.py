"""Capture the installed Windows browser with a synthetic profile and fixture."""

import argparse
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "tools" / "lib"))
from marionette import Marionette

APP = r"""
const f = document.querySelector('iframe[data-astra-app-frame]');
const d = f?.contentDocument;
const visible = el => !!el.getClientRects().length
  && f.contentWindow.getComputedStyle(el).visibility === 'visible';
const label = el => (el.getAttribute('aria-label') || el.title ||
  el.getAttribute('placeholder') || el.textContent).trim().replace(/\s+/g, ' ').slice(0, 120);
"""
STATE = APP + """
if (!d?.body) return null;
return {
  frame: f.src, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
  theme: d.documentElement.getAttribute('data-theme'),
  surface: d.querySelector('.stage-page')?.getAttribute('data-page'),
  sidebar: d.querySelector('.browser-sidebar')?.getBoundingClientRect().width,
  focused: d.activeElement && label(d.activeElement),
  headers: [...d.querySelectorAll('h1,h2,h3')].filter(visible).map(label),
  settings: [...d.querySelectorAll('[data-setting]')].filter(visible).map(el => el.dataset.setting),
  controls: [...d.querySelectorAll('button,a,input,select,textarea,[role=menuitem],[role=separator]')]
    .filter(visible).map(el => ({
      label: label(el), tag: el.localName, class: el.className,
      role: el.getAttribute('role'), tabIndex: el.tabIndex,
      expanded: el.getAttribute('aria-expanded'),
      checked: el.getAttribute('aria-checked'),
      disabled: el.disabled || el.getAttribute('aria-disabled') === 'true',
      bounds: [el.offsetWidth, el.offsetHeight],
    })),
  url: window.gBrowser?.selectedBrowser?.currentURI?.spec,
};
"""


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        body = """<!doctype html><meta charset=utf-8><title>Field notes</title>
        <main style="max-width:46em;margin:4em auto;font:20px/1.6 Georgia">
          <h1>Field notes</h1><p>Shoreline restoration reading list.</p>
          <p><a href="/reference">Open methods reference</a></p>
          <label>Draft note <input id="note" placeholder="Synthetic data only"></label>
          <p>This page is served by the audit on loopback.</p>
        </main>""".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait(read, seconds=12):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(0.15)
    return None


def keys(session, *chord):
    actions = [{"type": "keyDown", "value": key} for key in chord]
    actions.extend({"type": "keyUp", "value": key} for key in reversed(chord))
    session.cmd("WebDriver:PerformActions", {
        "actions": [{"type": "key", "id": "keyboard", "actions": actions}]
    })
    session.cmd("WebDriver:ReleaseActions")


def pointer(session, selector, name=None, button=0):
    point = session.js(APP + """
      const el = [...d.querySelectorAll(arguments[0])].find(
        el => visible(el) && (!arguments[1] || label(el) === arguments[1]));
      if (!el) return null;
      el.scrollIntoView({block: "nearest"});
      const box = el.getBoundingClientRect();
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      return x >= 0 && x < innerWidth && y >= 0 && y < innerHeight ? [x, y] : null;
    """, [selector, name])
    if not point:
        return False
    session.cmd("WebDriver:PerformActions", {"actions": [{
        "type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"},
        "actions": [
            {"type": "pointerMove", "x": point[0], "y": point[1], "duration": 90},
            {"type": "pointerDown", "button": button},
            {"type": "pointerUp", "button": button},
        ],
    }]})
    session.cmd("WebDriver:ReleaseActions")
    return True


def capture(session, rows, surface, component, state, method, observed=True, theme="system"):
    time.sleep(0.25)
    snapshot = session.js(STATE)
    if not snapshot:
        observed = False
    screenshot = None
    if observed:
        name = f"AST-{surface}-{component}-{state}-{theme}-{round(snapshot['viewport'][0])}.png"
        png = session.cmd("WebDriver:TakeScreenshot", {})["value"]
        (HERE / "screenshots").mkdir(exist_ok=True)
        (HERE / "screenshots" / name).write_bytes(base64.b64decode(png))
        screenshot = f"screenshots/{name}"
    rows.append({"id": surface, "component": component, "state": state,
                 "method": method, "status": "observed" if observed else "blocked",
                 "screenshot": screenshot, "snapshot": snapshot})
    print(surface, component, state, rows[-1]["status"], flush=True)


def record_sidebar(session):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return pointer(session, "button", "Toggle sidebar")
    folder = HERE / "recordings"
    folder.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="astra-design-film-") as temp:
        path = Path(temp)
        toggled = False
        for index in range(14):
            if index == 4:
                toggled = pointer(session, "button", "Toggle sidebar")
            png = session.cmd("WebDriver:TakeScreenshot", {})["value"]
            (path / f"{index:03}.png").write_bytes(base64.b64decode(png))
            time.sleep(.12)
        subprocess.run(
            [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-framerate", "6",
             "-i", str(path / "%03d.png"), "-vf", "scale=960:-2,format=yuv420p", "-c:v", "libvpx-vp9",
             "-b:v", "0", "-crf", "31", str(folder / "AST-sidebar-sidebar-toggle-system-compact.webm")],
            check=True,
        )
        return toggled


def inspect(session, rows, url, first_run, recording):
    session.cmd("WebDriver:SetWindowRect", {"x": 16, "y": 16, "width": 1280, "height": 860})
    if first_run:
        shown = wait(lambda: session.js(APP + """
          return [...(d?.querySelectorAll('button') ?? [])].some(
            el => visible(el) && /^Get started/.test(label(el)));
        """))
        capture(session, rows, "onboarding", "welcome", "first-run", "Forced first-run profile", shown)
        if shown:
            start = session.js(APP + """
              return [...d.querySelectorAll('button')].filter(visible).map(label).find(
                value => /^Get started/.test(value));
            """)
            advanced = pointer(session, "button", start)
            next_step = wait(lambda: session.js(APP + """
              return [...d.querySelectorAll('button')].filter(visible).some(
                el => /^Continue/.test(label(el)) && !el.disabled);
            """), 4)
            capture(session, rows, "onboarding", "welcome", "after-start", "Click Get started", advanced and next_step)
        return

    capture(session, rows, "chrome", "shell", "default", "Opened with an empty profile")
    keys(session, "\ue009", "t")
    new_tab = wait(lambda: session.js(APP + "return !!d.querySelector('[class*=newtab]');"), 3)
    capture(session, rows, "navigation", "new-tab", "default", "Ctrl+T", new_tab)
    keys(session, "\ue009", "l")
    focused = session.js(APP + "return d.activeElement?.localName === 'input';")
    capture(session, rows, "navigation", "address", "keyboard-focus", "Ctrl+L", focused)
    if focused:
        for char in url:
            keys(session, char)
        keys(session, "\ue007")
        reached = wait(lambda: session.js(
            "return window.gBrowser.selectedBrowser.currentURI.spec === arguments[0];", [url]))
        capture(session, rows, "navigation", "fixture", "loaded", "Typed loopback URL and Enter", reached)

    context = pointer(session, "[data-astra-tab-id]", button=2)
    menu = wait(lambda: session.js(APP + "return [...d.querySelectorAll('[role=menu]')].some(visible);"), 3)
    capture(session, rows, "menus", "tab", "context", "Right-click the first sidebar tab", context and menu)
    keys(session, "\ue00c")

    for name, component, selector in (
        ("Sidebar options", "sidebar", '[role=menu]'),
        ("Spaces — Space", "spaces", '[role=menu], [role=dialog]'),
        ("Site information, Connection is not encrypted", "site-identity", '.ui-popover .permissions'),
        ("Sleeping tabs", "sleeping-tabs", '[role=menu], [role=dialog]'),
    ):
        opened = pointer(session, "button", name)
        overlay = wait(lambda: session.js(APP + """
          return [...d.querySelectorAll(arguments[0])].some(visible);
        """, [selector]), 2)
        capture(session, rows, "menus", component, "opened", f"Pointer click {name}", opened and overlay)
        keys(session, "\ue00c")

    toggled = pointer(session, "button", "Use dark appearance")
    dark = wait(lambda: session.js(APP + """
      return [...d.querySelectorAll('button')].filter(visible).some(
        el => label(el) === 'Use light appearance');
    """), 3)
    capture(session, rows, "chrome", "shell", "loaded", "Pointer click Use dark appearance", toggled and dark, theme="dark")
    if dark:
        pointer(session, "button", "Use light appearance")

    for page in ("history", "downloads", "gallery", "extensions", "notes", "tasks", "time", "work", "source", "settings"):
        session.js("return Services.astraHost.Commands.run({id:'browser.' + arguments[0]});", [page])
        mounted = wait(lambda: session.js(APP + """
          const stage = d?.querySelector('.stage-page');
          return stage?.getAttribute('data-page') === arguments[0] && stage.innerText?.trim().length > 0;
        """, [page]), 3)
        capture(session, rows, "pages", page, "opened", f"Host command browser.{page}", mounted)
        if page != "settings":
            session.js("return Services.astraHost.Commands.run({id:'browser.return'});")

    sections = session.js(APP + """
      return [...d.querySelectorAll('.settings-nav-item')].filter(visible).map(label);
    """) or []
    for name in sections:
        if not name:
            continue
        slug = "-".join(name.lower().split())
        opened = pointer(session, ".settings-nav-item", name)
        heading = wait(lambda: session.js(APP + """
          return d.querySelector('.settings-page-heading h1')?.textContent.trim() === arguments[0];
        """, [name]), 3)
        capture(session, rows, "settings", slug, "opened", f"Click Settings → {name}", opened and heading)
    session.js("return Services.astraHost.Commands.run({id:'browser.return'});")
    session.cmd("WebDriver:SetWindowRect", {"width": 900, "height": 640})
    capture(session, rows, "chrome", "shell", "compact-window", "Window resized to 900 × 640")
    before = session.js(STATE)["sidebar"]
    if recording:
        toggled = record_sidebar(session)
    else:
        toggled = pointer(session, "button", "Toggle sidebar")
    changed = wait(lambda: session.js(STATE)["sidebar"] != before, 3)
    capture(session, rows, "sidebar", "sidebar", "toggled", "Pointer click Toggle sidebar", toggled and changed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--record", action="store_true")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    rows = []
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        url = f"http://127.0.0.1:{server.server_port}/"
        try:
            for mode in ("skip", "show"):
                run_profile(binary, mode, rows, url, args.record)
        finally:
            server.shutdown()
            worker.join()
            (HERE / "runtime-evidence.json").write_text(
                json.dumps(rows, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def run_profile(binary, mode, rows, url, recording):
    with tempfile.TemporaryDirectory(prefix="astra-design-", ignore_cleanup_errors=True) as directory:
        profile = Path(directory)
        connection_port = port()
        (profile / "user.js").write_text(
            f'user_pref("marionette.port", {connection_port});\n'
            f'user_pref("astra.onboarding.force", "{mode}");\n'
            'user_pref("browser.shell.checkDefaultBrowser", false);\n'
            'user_pref("browser.search.suggest.enabled", false);\n',
            encoding="utf-8",
        )
        process = subprocess.Popen(
            [str(binary), "-profile", str(profile), "-no-remote", "--marionette", "about:blank"],
            cwd=binary.parent, env={**os.environ, "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        session = None
        try:
            session = Marionette(connection_port, wait=35)
            session.cmd("WebDriver:NewSession", {"capabilities": {}})
            session.cmd("Marionette:SetContext", {"value": "chrome"})
            if not wait(lambda: session.js(APP + "return !!d?.querySelector('button');"), 35):
                raise RuntimeError(f"Astra app buttons did not mount in {mode} profile")
            inspect(session, rows, url, mode == "show", recording)
        finally:
            if session:
                try:
                    session.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
                except (EOFError, OSError, RuntimeError):
                    pass
                session.file.close()
                session.sock.close()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    main()
