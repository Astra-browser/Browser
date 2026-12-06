"""Live probe: a freshly built UI bundle mounts (#60).

Usage:
  python3 tools/marionette-probe/fresh-mount-probe.py [path-to-firefox]

Launches the packaged dev build with a throwaway profile and asserts, against
the running app frame:

  - the shell reports `.astra-frame[data-app-booted=true]`
  - `#root` has rendered children (the entry's `fail()` empties it)
  - the app frame shows its first tab row, so it is the real product UI
  - `document.title` is `Astra`, not `Astra unavailable: ...`
  - `data-astra-mounted` is stamped by the chrome entry
  - the console carries no `profiles ... is not a function` / `.find is not a
    function` / `profiles is undefined` signature

This is the runtime half of the build regression: `stage-chrome.mjs` rejects a
bundle whose HTML or chunk imports reference files it did not emit, and this
probe rejects a bundle that loads but does not mount.

Exit 0 on PASS, 1 on FAIL, 2 when the build is absent.
"""
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
import astra_env  # noqa: E402

HOST, PORT = "127.0.0.1", 2836
DEFAULT_BINARY = astra_env.BINARY
FIREFOX = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_BINARY

FATAL = re.compile(
    r"(Astra unavailable|profiles is undefined|\.find is not a function"
    r"|can't access property \"find\"|TypeError: \(intermediate value\))"
)


class M:
    def __init__(self, port):
        deadline = time.time() + 90
        while time.time() < deadline:
            try:
                self.sock = socket.create_connection((HOST, port), timeout=20)
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("marionette did not open")
        self.f = self.sock.makefile("rb")
        self._id = 0
        self._read()

    def _read(self):
        data = b""
        while b":" not in data:
            c = self.f.read(1)
            if not c:
                raise EOFError("closed")
            data += c
        n = int(data.split(b":")[0])
        rest = data.split(b":", 1)[1]
        while len(rest) < n:
            c = self.f.read(n - len(rest))
            if not c:
                raise EOFError("closed-mid")
            rest += c
        return json.loads(rest.decode())

    def cmd(self, method, params=None):
        self._id += 1
        p = json.dumps([0, self._id, method, params or {}]).encode()
        self.sock.sendall(str(len(p)).encode() + b":" + p)
        while True:
            msg = self._read()
            if isinstance(msg, list) and len(msg) == 4 and msg[1] == self._id:
                if msg[2]:
                    raise RuntimeError(f"{method} -> {msg[2]}: {json.dumps(msg[3])[:300]}")
                return msg[3]

    def js(self, script):
        return self.cmd("WebDriver:ExecuteScript", {"script": script, "args": []})["value"]


def main():
    if not os.path.isfile(FIREFOX):
        print(f"SKIP no binary at {FIREFOX}", file=sys.stderr)
        return 2

    profile = tempfile.mkdtemp(prefix="astra-fresh-mount-")
    with open(os.path.join(profile, "prefs.js"), "w", encoding="utf-8") as f:
        f.write(
            f'user_pref("marionette.port", {PORT});\n'
            'user_pref("astra.onboarding.force", "skip");\n'
        )
    log = open(os.path.join(profile, "log"), "wb")
    proc = subprocess.Popen(
        [
            FIREFOX,
            "-profile",
            profile,
            "-no-remote",
            "-headless",
            "-remote-allow-system-access",
            "--marionette",
            "about:blank",
        ],
        cwd=os.path.dirname(FIREFOX),
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    failed = 0
    m = None
    try:
        m = M(PORT)
        m.cmd("WebDriver:NewSession", {"capabilities": {}})
        m.cmd("Marionette:SetContext", {"value": "chrome"})

        def check(name, cond, detail=None):
            nonlocal failed
            print(("PASS " if cond else "FAIL ") + name + ("" if cond else f" -- {detail}"))
            if not cond:
                failed += 1

        app = (
            "const f=document.querySelector('iframe[data-astra-app-frame]');"
            "const d=f&&f.contentDocument;"
        )
        booted = None
        deadline = time.time() + 90
        while time.time() < deadline:
            booted = m.js(
                "return document.querySelector('.astra-frame')"
                "?.getAttribute('data-app-booted');"
            )
            if booted == "true":
                break
            time.sleep(0.3)
        check("the shell reports the app frame booted", booted == "true", booted)

        state = m.js(
            "return (() => {"
            + app
            + "if (!d) return null;"
            "const root=d.getElementById('root');"
            "return {"
            "children: root ? root.children.length : -1,"
            "title: d.title,"
            "mounted: d.documentElement.dataset.astraMounted ?? null,"
            "revealed: d.documentElement.dataset.astraReveal ?? null,"
            "bridge: root ? root.dataset.bridgeMode ?? null : null,"
            "rows: d.querySelectorAll('[data-astra-tab-id]').length,"
            "bar: !!d.querySelector('.space-bar'),"
            "};"
            "})()"
        )
        check("#root has rendered children", bool(state) and state["children"] > 0, state)
        check("the app frame shows a tab row", bool(state) and state["rows"] > 0, state)
        check("the app frame shows the Space bar", bool(state) and state["bar"], state)
        check("the document title is Astra", bool(state) and state["title"] == "Astra", state)
        check("the chrome entry stamped astraMounted", bool(state) and state["mounted"] is not None, state)
        check("the bridge booted in host mode", bool(state) and state["bridge"] == "host", state)

        messages = m.js(
            "return Services.console.getMessageArray()"
            ".map(m => m.errorMessage || m.message || String(m)).filter(Boolean);"
        ) or []
        fatal = [message for message in messages if FATAL.search(message)]
        check("no fatal mount error in the console", not fatal, fatal[:4])
    finally:
        if m is not None:
            try:
                m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
            except Exception:
                pass
        try:
            proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            proc.kill()
        log.close()

    print(f"\n{'PASS' if failed == 0 else 'FAIL'} ({failed} failed)")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
