"""Per-tab CPU and memory readout probe.

Opens a busy video tab and an idle tab from two origins (so each owns its
content process), starts the bounded sampler through the Settings page, reads
the real attributed rows, and proves the sampler is released when the page is
closed.

Usage: python3 tools/marionette-probe/performance-attribution-probe.py [out-dir]
"""
import base64
import http.server
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
import astra_env  # noqa: E402

HOST, PORT = "127.0.0.1", 2851
FIREFOX = astra_env.BINARY
OUT = sys.argv[1] if len(sys.argv) > 1 else "out/performance-attribution"

APP = "const f=document.querySelector('iframe[data-astra-app-frame]');const d=f&&f.contentDocument;"

VIDEO = """<!doctype html><title>Busy video</title>
<video id="v" autoplay muted loop playsinline></video>
<script>
const c = document.createElement('canvas');
c.width = 640; c.height = 360;
const ctx = c.getContext('2d');
let t = 0;
function draw() {
  ctx.fillStyle = `hsl(${t % 360} 80% 50%)`;
  ctx.fillRect(0, 0, 640, 360);
  t += 2;
  requestAnimationFrame(draw);
}
draw();
document.getElementById('v').srcObject = c.captureStream(30);
document.getElementById('v').play();
</script>
"""

IDLE = """<!doctype html><title>Idle page</title><p>Idle</p>"""


def js(body):
    return "return (() => {" + APP + body + "})()"


class M:
    def __init__(self, port):
        end = time.time() + 90
        while time.time() < end:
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

    def shot(self, name):
        png = self.cmd("WebDriver:TakeScreenshot", {})["value"]
        with open(os.path.join(OUT, name), "wb") as f:
            f.write(base64.b64decode(png))


def wait(fn, timeout=15, step=0.25):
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


def serve_pages():
    directory = tempfile.mkdtemp(prefix="astra-perf-pages-")
    for name, html in {"video.html": VIDEO, "idle.html": IDLE}.items():
        with open(os.path.join(directory, name), "w", encoding="utf-8") as handle:
            handle.write(html)

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=directory, **kwargs)

        def log_message(self, *_args):
            pass

    server = http.server.ThreadingHTTPServer(("", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


results = {"checks": [], "pass": False}


def check(name, ok, detail=None):
    results["checks"].append({"name": name, "ok": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" -- {detail}"), flush=True)


def host(m, expr):
    return m.js("return Services.astraHost." + expr)


def main():
    os.makedirs(OUT, exist_ok=True)
    profile = tempfile.mkdtemp(prefix="astra-perf-")
    with open(os.path.join(profile, "prefs.js"), "w", encoding="utf-8") as f:
        f.write(
            f'user_pref("marionette.port", {PORT});\n'
            'user_pref("astra.onboarding.force", "skip");\n'
        )
    log = open(os.path.join(profile, "log"), "wb")
    server = serve_pages()
    video_url = f"http://{HOST}:{server.server_port}/video.html"
    idle_url = f"http://127.0.0.2:{server.server_port}/idle.html"
    proc = subprocess.Popen(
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
    m = None
    try:
        m = M(PORT)
        m.cmd("WebDriver:NewSession", {"capabilities": {}})
        m.cmd("Marionette:SetContext", {"value": "chrome"})
        m.cmd("WebDriver:SetWindowRect", {"width": 1280, "height": 900})
        wait(lambda: m.js(js(
            "return document.querySelector('.astra-frame')"
            "?.getAttribute('data-app-booted') === 'true';")), 90)
        time.sleep(1)

        video = host(m, "Tabs.create({request_id:'perf',url:" + json.dumps(video_url) + "})")
        idle = host(m, "Tabs.create({request_id:'perf',url:" + json.dumps(idle_url) + "})")
        video_id = video.get("astra_tab_id") if isinstance(video, dict) else None
        idle_id = idle.get("astra_tab_id") if isinstance(idle, dict) else None
        host(m, "Tabs.select({request_id:'perf',astra_tab_id:" + json.dumps(video_id) + "})")
        time.sleep(2)

        started = host(m, "Performance.startSampling()")
        check("the sampler starts", isinstance(started, dict) and started.get("running") is True, started)
        subscription = started.get("subscription") if isinstance(started, dict) else None

        usage = None
        for _ in range(12):
            time.sleep(1)
            usage = host(m, "Performance.usage({subscription:"
                         + json.dumps(subscription) + "})")
            rows = usage.get("tabs", []) if isinstance(usage, dict) else []
            if any(row.get("url") == video_url and row.get("cpu", 0) > 0 for row in rows):
                break
        rows = usage.get("tabs", []) if isinstance(usage, dict) else []
        video_row = next((row for row in rows if row.get("url") == video_url), None)
        idle_row = next((row for row in rows if row.get("url") == idle_url), None)
        check("the video tab is attributed", video_row is not None and video_row.get("measured") is True, video_row)
        check("the idle tab is attributed", idle_row is not None and idle_row.get("measured") is True, idle_row)
        check("the video tab owns real memory",
              video_row is not None and video_row.get("memory_bytes", 0) > 0, video_row)
        check("the video tab consumes materially more CPU",
              video_row is not None and idle_row is not None
              and video_row.get("cpu", 0) > idle_row.get("cpu", 1) * 3,
              {"video": video_row, "idle": idle_row})
        check("the idle tab stays near zero",
              idle_row is not None and idle_row.get("cpu", 1) < 0.05, idle_row)
        check("the GPU process is reported beside the tabs",
              isinstance(usage, dict) and usage.get("gpu") is not None, usage.get("gpu"))
        check("the sampler history is bounded",
              isinstance(usage, dict) and 0 < usage.get("history_length", 0) <= 30, usage.get("history_length"))

        exhausted = host(m, "Performance.startSampling()")
        check("a second subscription reuses the sampler",
              isinstance(exhausted, dict) and exhausted.get("subscribers") == 2, exhausted)
        if isinstance(exhausted, dict):
            host(m, "Performance.stopSampling({subscription:"
                  + json.dumps(exhausted.get("subscription")) + "})")
        host(m, "Performance.stopSampling({subscription:" + json.dumps(subscription) + "})")
        check("the probe's own subscription is released",
              host(m, "Performance.samplingStatus()").get("running") is False)

        # The readout surface itself.
        host(m, "Commands.run({id:'settings.performance'})")
        rendered = wait(lambda: m.js(js(
            "const u=d.querySelector('[data-perf-usage]');"
            "if(!u) return '';"
            "const t=u.textContent||'';"
            "return t.includes('CPU') && t.includes('Memory')"
            " && (t.includes('Busy video') || t.includes('Idle page')) ? t : '';")))
        check("the Settings Performance page draws the readout",
              isinstance(rendered, str) and "CPU" in rendered and "Memory" in rendered, rendered)
        check("the readout lists the measured tabs",
              isinstance(rendered, str) and ("Busy video" in rendered or "Idle page" in rendered), rendered)
        m.shot("performance-readout.png")

        host(m, "Commands.run({id:'browser.return'})")
        released = wait(lambda: (
            lambda status: status if isinstance(status, dict) and status.get("running") is False else None
        )(host(m, "Performance.samplingStatus()")), 5)
        check("closing the page stops sampling", released is not None, released)
        check("closing the page releases the rows", len(host(m, "Performance.usage()").get("tabs", [])) == 0)

        results["pass"] = all(item["ok"] for item in results["checks"])
        return 0 if results["pass"] else 1
    finally:
        try:
            if m is not None:
                m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
        except Exception:
            pass
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except Exception:
            proc.kill()
        server.shutdown()
        log.close()
        with open(os.path.join(OUT, "report.json"), "w", encoding="utf-8") as handle:
            json.dump(results, handle, indent=2)
        print(json.dumps(results, indent=2), flush=True)


if __name__ == "__main__":
    sys.exit(main())
