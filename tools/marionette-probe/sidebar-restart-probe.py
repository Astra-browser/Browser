"""Sidebar restart probe: Astra's own sidebar shape, mode and width survive a
real quit and relaunch, and the engine's sidebar never appears.

D-65 makes the native sidebar permanently inert; D-62's wrap is gone. The
column's shape, mode and width are therefore Astra's own record in Astra's
settings store (`sidebar.state`, with `sidebar.mode` mirrored for the Settings
page). This probe drives the real packaged dev build through four launches of
one profile:

  phase 1  fresh profile: default column, resize to the maximum, put it away
  phase 2  relaunch: the put-away card and its width return; show it, open a
           second window (it takes the stored shape, and its own resize does
           not move the first window), close it
  phase 3  relaunch: the last committed width returns; write a record whose
           shape no longer fits the model and set a native sidebar pref
  phase 4  relaunch: the invalid record falls back to the default, and no
           native panel, launcher, splitter, switcher or sidebar-main element
           appears from the pref

Usage: python tools/marionette-probe/sidebar-restart-probe.py [out-dir]

Exit 0 PASS, 1 FAIL, 2 SKIP (no built binary).
"""
import json
import os
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import astra_env  # noqa: E402
from marionette import Marionette  # noqa: E402

astra_env.require()

HOST, PORT = "127.0.0.1", 2866
FIREFOX = astra_env.BINARY
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "out", "sidebar-restart")

DEFAULT_WIDTH = 260
MIN_WIDTH = 252
MAX_WIDTH = 460
STATE_KEY = "sidebar.state"

APP = "const f=document.querySelector('iframe[data-astra-app-frame]');const d=f&&f.contentDocument;"


def js(body):
    return "return (() => {" + APP + body + "})()"


STATE = js("""
  if (!d) return null;
  const a = d.querySelector('aside.browser-sidebar');
  if (!a) return null;
  return JSON.stringify({
    hidden: a.hasAttribute('data-hidden'),
    peek: a.hasAttribute('data-peek'),
    width: a.style.width ? Math.round(parseFloat(a.style.width)) : null,
  });
""")

TOGGLE = js("""
  if (!d) return 'no app';
  const b = [...d.querySelectorAll('header button')]
    .find((x) => /toggle sidebar/i.test(x.getAttribute('aria-label') || ''));
  if (!b) return 'no button';
  b.click();
  return 'ok';
""")

RESIZE = lambda key: js(f"""
  if (!d) return 'no app';
  const h = d.querySelector('[role="separator"]');
  if (!h || h.getAttribute('aria-disabled') === 'true') return 'no handle';
  h.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', {{ key: '{key}', bubbles: true }}));
  return 'ok';
""")

WINDOWS = """return JSON.stringify((() => {
  const out = [];
  const iter = Services.wm.getEnumerator('navigator:browser');
  while (iter.hasMoreElements()) {
    const w = iter.getNext();
    if (w.closed) continue;
    const doc = w.document.querySelector('iframe[data-astra-app-frame]')?.contentDocument;
    const a = doc?.querySelector('aside.browser-sidebar');
    out.push({
      current: w === window,
      booted: (w.document.querySelector('.astra-frame')?.getAttribute('data-app-booted') ?? null) === 'true',
      hidden: a ? a.hasAttribute('data-hidden') : null,
      width: a && a.style.width ? Math.round(parseFloat(a.style.width)) : null,
    });
  }
  return out;
})())"""

CREATE_WINDOW = """return Services.astraHost.Windows.create({ request_id: 'restart' })
  .then((r) => JSON.stringify(r));"""

RESIZE_OTHER = """return (() => {
  const wins = [];
  const iter = Services.wm.getEnumerator('navigator:browser');
  while (iter.hasMoreElements()) {
    const w = iter.getNext();
    if (!w.closed && w !== window) wins.push(w);
  }
  const w = wins[0];
  const doc = w?.document.querySelector('iframe[data-astra-app-frame]')?.contentDocument;
  const h = doc?.querySelector('[role="separator"]');
  if (!h) return 'no handle';
  h.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  return 'ok';
})()"""

CLOSE_OTHER = """return (() => {
  const iter = Services.wm.getEnumerator('navigator:browser');
  while (iter.hasMoreElements()) {
    const w = iter.getNext();
    if (!w.closed && w !== window) w.close();
  }
  return 'ok';
})()"""

NATIVE = """return JSON.stringify((() => {
  const selectors = [
    '#sidebar-container', '#sidebar-box', '#sidebar-header', '#sidebar-main',
    '#sidebar-splitter', '#sidebar-launcher-splitter', '#sidebar-switcher-target',
    'sidebar-main',
  ];
  const shown = [];
  for (const selector of selectors) {
    for (const element of document.querySelectorAll(selector)) {
      const style = getComputedStyle(element);
      if (element.getClientRects().length > 0 && style.visibility !== 'hidden'
          && style.display !== 'none') {
        shown.push(selector);
      }
    }
  }
  return {
    shown,
    launchButton: [...document.querySelectorAll('button, toolbarbutton')]
      .some((item) => /sidebar/i.test(item.id || '') && item.getClientRects().length > 0),
  };
})())"""


def launch(profile):
    log = open(os.path.join(profile, "log"), "ab")
    return subprocess.Popen(
        [
            FIREFOX,
            "-profile",
            profile,
            "-no-remote",
            "-remote-allow-system-access",
            "--marionette",
            "about:blank",
        ],
        cwd=os.path.dirname(FIREFOX),
        stdout=log,
        stderr=subprocess.STDOUT,
    )


def session(m):
    m.cmd("WebDriver:NewSession", {"capabilities": {}})
    m.cmd("Marionette:SetContext", {"value": "chrome"})
    m.cmd("WebDriver:SetWindowRect", {"width": 1280, "height": 900})
    return m


def booted(m):
    return m.js(
        js(
            "return document.querySelector('.astra-frame')"
            "?.getAttribute('data-app-booted') === 'true';"
        )
    )


def wait(fn, timeout=60, step=0.2):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            last = fn()
            if last:
                return last
        except Exception:
            last = None
        time.sleep(step)
    return last


def read_state(m):
    value = m.js(STATE)
    return json.loads(value) if value else None


def read_store(m):
    return m.js(f"return Services.astraHost.Settings.get({{ key: '{STATE_KEY}' }});")


def read_windows(m):
    return json.loads(m.js(WINDOWS))


def quit_browser(m, proc):
    try:
        m.js("Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit); return true;")
    except Exception:
        pass
    try:
        proc.wait(timeout=40)
    except Exception:
        proc.terminate()
    time.sleep(2.0)


def main():
    os.makedirs(OUT, exist_ok=True)
    profile = tempfile.mkdtemp(prefix="astra-sidebar-restart-")
    with open(os.path.join(profile, "prefs.js"), "w", encoding="utf-8") as prefs:
        prefs.write(f'user_pref("marionette.port", {PORT});\n')
        prefs.write('user_pref("astra.onboarding.force", "skip");\n')

    results = {"checks": [], "pass": False}

    def check(name, ok, detail=None):
        results["checks"].append({"name": name, "ok": bool(ok), "detail": detail})
        print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" -- {detail}"), flush=True)

    proc = None
    try:
        # --- phase 1: resize, put away, quit -----------------------------
        proc = launch(profile)
        m = session(Marionette(PORT))
        check("phase 1: app booted", bool(wait(lambda: booted(m), 90)))
        time.sleep(1.0)

        state = read_state(m)
        check(
            "phase 1: a fresh profile opens as the default full column",
            state is not None
            and state["hidden"] is False
            and state["width"] == DEFAULT_WIDTH,
            state,
        )
        check("phase 1: no stored record before the first settle", read_store(m) is None)

        check("phase 1: resize to the maximum", m.js(RESIZE("End")) == "ok")
        time.sleep(0.8)
        state = read_state(m)
        check(
            "phase 1: the column takes the maximum width",
            state is not None and state["width"] == MAX_WIDTH,
            state,
        )
        stored = json.loads(read_store(m) or "null")
        check(
            "phase 1: the record holds the full column and its width",
            stored == {"version": 1, "shape": "column", "mode": "default", "width": MAX_WIDTH},
            stored,
        )

        check("phase 1: put the column away", m.js(TOGGLE) == "ok")
        wait(lambda: (read_state(m) or {}).get("hidden") is True, 15)
        time.sleep(0.8)
        stored = json.loads(read_store(m) or "null")
        check(
            "phase 1: the record holds the put-away card and its width",
            stored == {"version": 1, "shape": "card", "mode": "hidden", "width": MAX_WIDTH},
            stored,
        )
        native = json.loads(m.js(NATIVE))
        check("phase 1: no native sidebar surface", native["shown"] == [] and not native["launchButton"], native)
        quit_browser(m, proc)

        # --- phase 2: the card returns, a second window takes the store ---
        proc = launch(profile)
        m = session(Marionette(PORT))
        check("phase 2: app booted", bool(wait(lambda: booted(m), 90)))
        time.sleep(1.0)
        state = wait(lambda: read_state(m), 20)
        check(
            "phase 2: the column reopens put away at the width it was left",
            state is not None
            and state["hidden"] is True
            and state["peek"] is False
            and state["width"] == MAX_WIDTH,
            state,
        )
        check(
            "phase 2: the record is unchanged by the restart",
            (json.loads(read_store(m) or "null") or {}).get("mode") == "hidden",
            read_store(m),
        )

        check("phase 2: show the column", m.js(TOGGLE) == "ok")
        wait(lambda: (read_state(m) or {}).get("hidden") is False, 15)
        time.sleep(0.8)
        state = read_state(m)
        check(
            "phase 2: the full column keeps the restored width",
            state is not None and state["hidden"] is False and state["width"] == MAX_WIDTH,
            state,
        )

        created = m.js(CREATE_WINDOW)
        check("phase 2: second window created", created and "error" not in json.loads(created), created)
        windows = wait(
            lambda: (lambda w: w if len(w) == 2 and all(x["booted"] for x in w) else None)(
                read_windows(m)
            ),
            60,
        )
        check("phase 2: both windows booted", bool(windows), read_windows(m))
        if windows:
            first = next((w for w in windows if w["current"]), None)
            second = next((w for w in windows if not w["current"]), None)
            check(
                "phase 2: the second window reads the stored shape, not the first's model",
                second is not None
                and second["hidden"] is False
                and second["width"] == MAX_WIDTH,
                windows,
            )
            check("phase 2: resize the second window", m.js(RESIZE_OTHER) == "ok")
            time.sleep(0.8)
            windows = read_windows(m)
            first = next((w for w in windows if w["current"]), None)
            second = next((w for w in windows if not w["current"]), None)
            check(
                "phase 2: each window resizes its own column",
                first is not None
                and second is not None
                and first["width"] == MAX_WIDTH
                and second["width"] == MIN_WIDTH,
                windows,
            )
            stored = json.loads(read_store(m) or "null")
            check(
                "phase 2: the second window's settle is the committed record",
                stored == {"version": 1, "shape": "column", "mode": "default", "width": MIN_WIDTH},
                stored,
            )
            check("phase 2: close the second window", m.js(CLOSE_OTHER) == "ok")
            time.sleep(1.5)
        quit_browser(m, proc)

        # --- phase 3: last commit returns, write an invalid record --------
        proc = launch(profile)
        m = session(Marionette(PORT))
        check("phase 3: app booted", bool(wait(lambda: booted(m), 90)))
        time.sleep(1.0)
        state = wait(lambda: read_state(m), 20)
        check(
            "phase 3: the last committed width survives the restart",
            state is not None and state["hidden"] is False and state["width"] == MIN_WIDTH,
            state,
        )
        invalid = json.dumps({"version": 1, "shape": "card", "mode": "default", "width": 300})
        admitted = m.js(
            "return Services.astraHost.Settings.set({ request_id: 'restart', key: '"
            + STATE_KEY
            + "', value: "
            + json.dumps(invalid)
            + "});"
        )
        check(
            "phase 3: a stale record was written",
            isinstance(admitted, dict) and admitted.get("accepted") is True,
            admitted,
        )
        m.js("Services.prefs.setBoolPref('sidebar.revamp', true); return true;")
        m.js("Services.prefs.savePrefFile(null); return true;")
        quit_browser(m, proc)

        # --- phase 4: the invalid record falls back to the default --------
        proc = launch(profile)
        m = session(Marionette(PORT))
        check("phase 4: app booted", bool(wait(lambda: booted(m), 90)))
        time.sleep(1.0)
        state = wait(lambda: read_state(m), 20)
        check(
            "phase 4: a shape that no longer fits the model falls back to the default",
            state is not None
            and state["hidden"] is False
            and state["peek"] is False
            and state["width"] == DEFAULT_WIDTH,
            state,
        )
        native = json.loads(m.js(NATIVE))
        check(
            "phase 4: a native sidebar pref starts nothing",
            native["shown"] == [] and not native["launchButton"],
            native,
        )
        check(
            "phase 4: the native sidebar pref is still set",
            m.js("return Services.prefs.getBoolPref('sidebar.revamp', false);") is True,
        )
        quit_browser(m, proc)

        results["pass"] = all(item["ok"] for item in results["checks"])
    finally:
        try:
            if proc is not None and proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
        except Exception:
            pass
        with open(os.path.join(OUT, "restart.json"), "w", encoding="utf-8") as handle:
            json.dump(results, handle, indent=2)
        print(
            json.dumps(
                {"pass": results["pass"], "checks": len(results["checks"])},
                indent=2,
            )
        )
    return 0 if results["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
