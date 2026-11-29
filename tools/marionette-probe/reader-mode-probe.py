"""Live proof: the Astra reader control enters and leaves the engine's reader
mode on a real article, is offered only on an article, keeps its state across a
tab switch, and shows no Firefox reader toolbar.

Run against the packaged Windows/Linux dev build after `build --faster`:

    python3 tools/marionette-probe/reader-mode-probe.py

The dev build is launched with its own throwaway profile; nothing touches the
person's real one.
"""

import http.server, json, os, socket, subprocess, sys, tempfile, threading, time

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
import astra_env  # noqa: E402

HOST, PORT = "127.0.0.1", 2955
WEB_PORT = 8905
FIREFOX = astra_env.BINARY

PARAGRAPHS = "".join(
    "<p>The river ran below the old bridge for a hundred years before anyone "
    "thought to count the crossings. Each morning the ferryman walked the plank "
    "once, tested the rope twice, and wrote the water level in a ledger that "
    "nobody else ever read.</p>"
    "<p>When the surveyors finally arrived they found the ledger in a tin box "
    "under the stairs, its pages swollen with damp but still legible. The "
    "numbers told a story the town had forgotten: the river had risen, inch by "
    "inch, every spring for as long as the ferryman had kept his record.</p>"
    for _ in range(14)
)

ARTICLE = (
    "<!doctype html><meta charset=utf-8>"
    "<title>The ferryman's ledger</title>"
    "<meta name=viewport content='width=device-width, initial-scale=1'>"
    "<article><h1>The ferryman's ledger</h1>"
    "<p class=byline>By A. Correspondent</p>"
    f"{PARAGRAPHS}</article>"
).encode("utf-8")

PLAIN = b"""<!doctype html><meta charset=utf-8><title>Not an article</title>
<body style="margin:0;background:#182028;color:#e6edf3;font:16px sans-serif">
<p style="padding:24px">Just a line.</p>"""


class M:
    def __init__(self, port):
        end = time.time() + 90
        while time.time() < end:
            try:
                self.sock = socket.create_connection((HOST, port), timeout=60)
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("no marionette")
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

    def js(self, s, args=None):
        return self.cmd("WebDriver:ExecuteScript", {"script": s, "args": args or []})["value"]


def wait(fn, timeout=30, step=0.25):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(step)
    return last


APP = "const f=document.querySelector('iframe[data-astra-app-frame]');const d=f&&f.contentDocument;"

CONTROL = "return (()=>{" + APP + """
  const b=d&&d.querySelector('button.page-reader');
  return JSON.stringify({present:!!b,pressed:b?b.getAttribute('aria-pressed'):null});
})()"""

CLICK = "return (()=>{" + APP + """
  const b=d&&d.querySelector('button.page-reader');
  if(!b)return 'none';
  b.click();
  return 'clicked';
})()"""

URL = "return gBrowser.selectedBrowser.currentURI.spec;"


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = ARTICLE if self.path.startswith("/article") else PLAIN
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def main():
    astra_env.require()
    server = http.server.ThreadingHTTPServer(("127.0.0.1", WEB_PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    profile = tempfile.mkdtemp(prefix="astra-reader-")
    with open(os.path.join(profile, "prefs.js"), "w") as f:
        f.write(
            f'user_pref("marionette.port", {PORT});\n'
            'user_pref("astra.onboarding.force", "skip");\n'
        )
    log = open(os.path.join(profile, "log"), "wb")
    proc = subprocess.Popen(
        [FIREFOX, "-profile", profile, "-no-remote", "-remote-allow-system-access",
         "--marionette", "about:blank"],
        cwd=os.path.dirname(FIREFOX), stdout=log, stderr=subprocess.STDOUT,
    )
    failures = []
    m = None

    def check(label, ok, detail=""):
        print(("PASS " if ok else "FAIL ") + label + (f"  {detail}" if detail else ""))
        if not ok:
            failures.append(label + (f" ({detail})" if detail else ""))

    def control():
        try:
            return json.loads(m.js(CONTROL) or "{}")
        except Exception:
            return {}

    try:
        m = M(PORT)
        m.cmd("WebDriver:NewSession", {"capabilities": {}})
        m.cmd("Marionette:SetContext", {"value": "chrome"})
        if not wait(lambda: m.js(
                "return document.querySelector('.astra-frame')?.getAttribute('data-app-booted') === 'true';"), 60):
            failures.append("the app frame never booted")
        time.sleep(1)

        article_url = f"http://127.0.0.1:{WEB_PORT}/article"
        plain_url = f"http://127.0.0.1:{WEB_PORT}/plain"
        article_id = m.js(
            "return Services.astraHost.Tabs.create({request_id:'r1',url:arguments[0],selected:true})"
            ".then(r=>r.astra_tab_id);",
            [article_url],
        )

        # 1. Only an article offers the control.
        offered = wait(lambda: (lambda c: c if c.get("present") else None)(control()), 25) or {}
        check("the reader control is offered on an article", offered.get("present") is True,
              json.dumps(offered))
        check("the article's control starts unpressed", offered.get("pressed") is None,
              json.dumps(offered))

        plain_id = m.js(
            "return Services.astraHost.Tabs.create({request_id:'r2',url:arguments[0],selected:true})"
            ".then(r=>r.astra_tab_id);",
            [plain_url],
        )
        hidden = wait(lambda: (lambda c: c if c.get("present") is False else None)(control()), 20) or {}
        check("a page with no reader view offers no control", hidden.get("present") is False,
              json.dumps(hidden))

        # 2. The control enters reader mode.
        m.js("return Services.astraHost.Tabs.select({request_id:'r3',astra_tab_id:arguments[0]});",
             [article_id])
        wait(lambda: (lambda c: c if c.get("present") else None)(control()), 20)
        clicked = m.js(CLICK)
        check("the Astra control runs the reader command", clicked == "clicked", clicked)
        reader_url = wait(lambda: (lambda u: u if u and u.startswith("about:reader") else None)(
            m.js(URL)), 25)
        check("the engine entered its reader document", bool(reader_url), str(m.js(URL)))
        entered = wait(lambda: (lambda c: c if c.get("pressed") == "true" else None)(control()), 20) or {}
        check("the control reads as pressed in reader mode", entered.get("pressed") == "true",
              json.dumps(entered))

        # 3. No Firefox reader toolbar is drawn.
        m.cmd("Marionette:SetContext", {"value": "content"})
        toolbar = m.js("return (()=>{const t=document.querySelector('.toolbar-container');"
                       "return t?getComputedStyle(t).display:'missing';})();")
        check("the native reader toolbar is suppressed", toolbar in ("none", "missing"), str(toolbar))
        m.cmd("Marionette:SetContext", {"value": "chrome"})

        # 4. The state belongs to the tab: a switch away and back keeps it.
        m.js("return Services.astraHost.Tabs.select({request_id:'r4',astra_tab_id:arguments[0]});",
             [plain_id])
        isolated = wait(
            lambda: (lambda c: c if c.get("present") is False else None)(control()), 20
        ) or {}
        check("the plain tab keeps no reader control", isolated.get("present") is False,
              json.dumps(isolated))
        m.js("return Services.astraHost.Tabs.select({request_id:'r5',astra_tab_id:arguments[0]});",
             [article_id])
        restored = wait(lambda: (lambda c: c if c.get("pressed") == "true" else None)(control()), 20) or {}
        check("reader state survives a tab switch", restored.get("pressed") == "true",
              json.dumps(restored))
        check("the engine is still on the reader document",
              str(m.js(URL)).startswith("about:reader"), str(m.js(URL)))

        # 5. The same control leaves reader mode and restores the page.
        left_click = m.js(CLICK)
        check("the pressed control runs the reader command", left_click == "clicked", left_click)
        back = wait(lambda: (lambda u: u if u == article_url else None)(m.js(URL)), 25)
        check("the engine restored the article", back == article_url, str(m.js(URL)))
        left = wait(
            lambda: (lambda c: c if c.get("present") is True and c.get("pressed") is None else None)(
                control()
            ),
            20,
        ) or {}
        check(
            "the control stays visible and unpressed after leaving",
            left.get("present") is True and left.get("pressed") is None,
            json.dumps(left),
        )
    finally:
        server.shutdown()
        if m:
            try:
                m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
            except Exception:
                pass
        time.sleep(1)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
        log.close()

    if failures:
        print("\nFAIL")
        for failure in failures:
            print(" -", failure)
        return 1
    print("\nPASS: the Astra reader control toggles the engine's reader mode, is offered only on an article,")
    print("      keeps its state across a tab switch, and shows no Firefox reader toolbar.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
