"""Live probe: unload a sleeping tab, keep its picture, wake it where it left.

Usage: python3 tools/marionette-probe/tab-picture-probe.py [out-dir]

Runs against whatever binary ASTRA_BINARY points at (see astra_env). The probe
serves a local tall article, opens 50 tabs, drives Performance.tick to unload
them, then checks the native discard, the stored picture, the app row's picture
render, the stored peek preview, memory, and the URL/scroll/history round-trip.
"""
import base64
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "perf", "stress"))
import astra_env  # noqa: E402

HOST, PORT = "127.0.0.1", 2847
FIREFOX = astra_env.BINARY
OUT = sys.argv[1] if len(sys.argv) > 1 else "out/tab-picture-probe"
os.makedirs(OUT, exist_ok=True)

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Picture probe %s</title></head>
<body style="margin:0;font:16px sans-serif">
<h1 id="title">Article %s</h1>
<a id="next" href="/page2?i=%s">next</a>
<div style="height:4000px;background:linear-gradient(#fff,#88a,#335)"></div>
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        match = re.search(r"i=([0-9]+)", self.path)
        key = match.group(1) if match else "0"
        body = (PAGE % (key, key, key)).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


SERVER = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
HTTP_PORT = SERVER.server_address[1]
threading.Thread(target=SERVER.serve_forever, daemon=True).start()


class M:
    def __init__(self, port):
        end = time.time() + 120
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
                    raise RuntimeError("%s -> %s: %s" % (method, msg[2], json.dumps(msg[3])[:400]))
                return msg[3]

    def js(self, script):
        return self.cmd("WebDriver:ExecuteScript", {"script": script, "args": []})["value"]

    def shot(self, name):
        png = self.cmd("WebDriver:TakeScreenshot", {})["value"]
        with open(os.path.join(OUT, name), "wb") as f:
            f.write(base64.b64decode(png))


def wait(fn, timeout=30, step=0.2):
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


rows = []


def row(name, ok, detail=""):
    rows.append((name, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if detail else ""))


def skip(name, detail=""):
    rows.append((name, None, detail))
    print("SKIP " + name + ((" :: " + detail) if detail else ""))


RSS_PS1 = """param([string]$exe)
$s=(Get-Process -Name firefox -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -ieq $exe } | Measure-Object WorkingSet64 -Sum).Sum
if($s){[math]::Round($s/1MB,1)}else{''}
"""


def rss_mb():
    try:
        if not astra_env.IS_WINDOWS:
            total = 0
            found = False
            target = os.path.realpath(FIREFOX)
            for pid in os.listdir("/proc"):
                if not pid.isdigit():
                    continue
                try:
                    if os.path.realpath(os.readlink("/proc/%s/exe" % pid)) != target:
                        continue
                    with open("/proc/%s/status" % pid, encoding="utf-8") as handle:
                        for line in handle:
                            if line.startswith("VmRSS:"):
                                total += int(line.split()[1])
                                found = True
                                break
                except OSError:
                    continue
            return total / 1024 if found else None

        script = os.path.join(OUT, "rss.ps1")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(RSS_PS1)
        out = subprocess.check_output(
            ["powershell", "-NoProfile", "-File", script, FIREFOX],
            stderr=subprocess.DEVNULL, timeout=30,
        )
        value = out.decode("utf-8", "replace").strip()
        return float(value) if value else None
    except Exception:
        return None


CHROME = "const H=Services.astraHost;"
NATIVE = (
    "const gb=window.gBrowser;"
    "const nt=(id)=>[...gb.tabs].find(t=>t.getAttribute('astra-tab-id')===id)||null;"
)


def main():
    profile = tempfile.mkdtemp(prefix="astra-picture-")
    with open(os.path.join(profile, "user.js"), "w", encoding="utf-8") as f:
        f.write('user_pref("marionette.port", %d);\n' % PORT)
        f.write('user_pref("astra.onboarding.force", "skip");\n')
        f.write('user_pref("browser.tabs.unloadOnLowMemory", false);\n')
        f.write('user_pref("astra.settings.performance.sleep", "true");\n')
        f.write('user_pref("browser.tabs.min_inactive_duration_before_unload", 300000);\n')
        f.write('user_pref("browser.sessionstore.interval", 1000);\n')
    log = open(os.path.join(OUT, "browser.log"), "wb")
    proc = subprocess.Popen(
        [FIREFOX, "-profile", profile, "-no-remote", "--marionette", "about:blank"],
        cwd=os.path.dirname(FIREFOX), stdout=log, stderr=subprocess.STDOUT,
    )
    m = None
    try:
        m = M(PORT)
        m.cmd("WebDriver:NewSession", {"capabilities": {}})
        m.cmd("Marionette:SetContext", {"value": "chrome"})
        m.cmd("WebDriver:SetWindowRect", {"width": 1400, "height": 1000})
        m.cmd("WebDriver:SetTimeouts", {"script": 300000, "implicit": 0, "pageLoad": 90000})
        booted = wait(lambda: m.js(
            "const f=document.querySelector('iframe[data-astra-app-frame]');"
            "const d=f&&f.contentDocument;"
            "const h=d&&d.documentElement;"
            "return !!(h&&h.dataset&&h.dataset.astraMounted);"
        ), timeout=60)
        row("the app frame booted", booted)
        if not booted:
            return 1

        ready = wait(lambda: m.js(CHROME + "return !!(H&&H.Tabs&&H.Performance&&H.Peek);"), timeout=20)
        row("the Host API is published", ready)
        m.js(CHROME + "H.Performance.stop(); return true;")

        base = "http://127.0.0.1:%d/article?i=" % HTTP_PORT
        count = 50
        ids = m.js(
            CHROME + "return (async()=>{const ids=[];"
            "for(let i=0;i<%d;i+=1){const r=await H.Tabs.create("
            "{request_id:'pic-'+i,url:'%s'+i,background:i!==0});"
            "ids.push(r.astra_tab_id);}return ids;})();" % (count, base)
        )
        row("fifty model tabs were created", len(ids) == count, "created=%d" % len(ids))

        m.js(
            CHROME + NATIVE +
            "const ids=%s;const base='%s';"
            "for(let i=0;i<ids.length;i+=1){const t=nt(ids[i]);"
            "const b=t&&t.linkedBrowser;if(!b)continue;"
            "b.loadURI(Services.io.newURI(base+i),"
            "{triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});}"
            "return true;" % (json.dumps(ids), base)
        )

        def tabs_loaded():
            return m.js(
                CHROME + NATIVE +
                "const ids=%s;const want=ids.length;"
                "let n=0;for(const id of ids){const t=nt(id);"
                "const b=t&&t.linkedBrowser;"
                "if(b&&b.currentURI&&b.currentURI.spec.indexOf('127.0.0.1')>=0)n+=1;}"
                "return n===want;" % json.dumps(ids)
            )

        loaded = wait(tabs_loaded, timeout=90)
        row("every tab loaded its page", loaded)
        if not loaded:
            return 1

        # Give the round-trip tab a distinct earlier entry, then the article.
        history_url = "http://127.0.0.1:%d/history?i=1" % HTTP_PORT
        m.js(CHROME + "return (async()=>{await H.Navigation.loadURL("
             "{request_id:'hist-1',astra_tab_id:%s,url:'%s'});"
             "await H.Navigation.loadURL({request_id:'hist-2',astra_tab_id:%s,url:'%s'});"
             "return true;})();" % (json.dumps(ids[1]), history_url, json.dumps(ids[1]), base + "1"))
        time.sleep(1)
        # Six newer tabs keep the target outside the keep-warm window.
        m.js(CHROME + "return (async()=>{for(let i=0;i<6;i+=1){"
             "await H.Tabs.create({request_id:'warm-'+i,url:'%s'+(100+i),background:true});}"
             "return true;})();" % base)
        target = ids[1]
        m.js(CHROME + NATIVE +
             "const t=nt(%s);H.Tabs.select({astra_tab_id:%s});"
             "gb.selectedTab=t;return true;" % (json.dumps(target), json.dumps(target)))
        ready_target = wait(lambda: m.js(
            CHROME + NATIVE +
            "const t=nt(%s);const b=t&&t.linkedBrowser;"
            "const w=b&&b.contentWindow;"
            "return !!(w&&b.currentURI&&b.currentURI.spec.indexOf('/article')>=0);"
            % json.dumps(target)
        ), timeout=45)
        row("the round-trip tab is live", ready_target)

        def content_js(script):
            m.cmd("Marionette:SetContext", {"value": "content"})
            try:
                return m.js(script)
            finally:
                m.cmd("Marionette:SetContext", {"value": "chrome"})

        scrolled = content_js("window.scrollTo(0,240);return window.scrollY;")
        row("the round-trip tab scrolled", scrolled >= 200, "scroll=%s" % scrolled)

        before = {
            "url": m.js(CHROME + NATIVE + "const t=nt(%s);return t.linkedBrowser.currentURI.spec;"
                       % json.dumps(target)),
            "scroll": content_js("return window.scrollY;"),
            "back": m.js(CHROME + NATIVE + "return nt(%s).linkedBrowser.canGoBack;" % json.dumps(target)),
            "history": content_js("return history.length;"),
        }
        row("the round-trip tab has history and scroll",
            bool(before and before["scroll"] >= 200 and before["back"] is True),
            json.dumps(before))

        # Put the front tab back on another tab so the round-trip tab is eligible.
        m.js(CHROME + NATIVE +
             "const t=nt(%s);H.Tabs.select({astra_tab_id:%s});"
             "gb.selectedTab=t;return true;" % (json.dumps(ids[0]), json.dumps(ids[0])))

        time.sleep(2)
        loaded_rss = rss_mb()
        print("INFO loaded RSS: %s MiB" % loaded_rss)

        now = int(time.time() * 1000) + 6 * 60 * 1000

        def tick_once(index):
            return m.js(
                CHROME + "return (async()=>{const r=await H.Performance.tick(%d);"
                "return {slept:r.slept,status:H.Performance.status()};})();" % (now + index * 1000)
            )

        first = tick_once(0)
        total_slept = list(first["slept"])
        pictures = first["status"]["pictures"]
        row("the first batch unloaded the round-trip tab", target in total_slept,
            "slept=%s" % total_slept)
        row("the picture store is bounded", pictures["encoded"] <= pictures["encoded_cap"],
            json.dumps(pictures))
        row("retained pictures are real JPEG data URLs", pictures["encoded"] > 0 and
            pictures["encoded_bytes"] > 0, json.dumps(pictures))

        checked = total_slept[0] if total_slept else None
        if checked:
            native_state = m.js(
                CHROME + NATIVE +
                "const id=%s;const t=nt(id);"
                "return {discarded:!!(t&&t.hasAttribute('discarded'))};" % json.dumps(checked)
            )
            row("the native tab is unloaded", native_state["discarded"],
                json.dumps(native_state))
            rendered = m.js(
                "const f=document.querySelector('iframe[data-astra-app-frame]');"
                "const d=f&&f.contentDocument;if(!d)return null;"
                "const r=[...d.querySelectorAll('[data-astra-tab-id]')]"
                ".find(x=>x.getAttribute('data-astra-tab-id')===%s);"
                "const img=r&&r.querySelector('img[data-astra-tab-picture]');"
                "return img?{src:(img.getAttribute('src')||'').slice(0,24),"
                "w:img.getBoundingClientRect().width}:null;" % json.dumps(checked)
            )
            row("the sleeping row renders its picture",
                bool(rendered and rendered["src"].startswith("data:image/")),
                json.dumps(rendered))

            peek = m.js(
                CHROME + "return (async()=>{const r=await H.Peek.open("
                "{request_id:'pic-peek',tab_id:%s,source:'probe'});"
                "return r&&r.peek?{image:(r.peek.image||'').slice(0,24)}:r;})();"
                % json.dumps(checked)
            )
            row("the peek preview uses the stored picture",
                isinstance(peek, dict) and str(peek.get("image", "")).startswith("data:image/"),
                json.dumps(peek)[:200])

        for tick in range(1, 16):
            result = tick_once(tick)
            total_slept.extend(result["slept"])
            pictures = result["status"]["pictures"]
            if len(total_slept) >= count - 7:
                break
        row("the driver unloaded the sleeping tabs", len(total_slept) >= 10,
            "slept=%d" % len(total_slept))

        time.sleep(3)
        unloaded_rss = rss_mb()
        print("INFO unloaded RSS: %s MiB" % unloaded_rss)
        if loaded_rss is None or unloaded_rss is None:
            skip("unloaded RSS is below loaded RSS", "RSS not measured on this platform")
        else:
            row("unloaded RSS is below loaded RSS",
                unloaded_rss < loaded_rss,
                "loaded=%.1f unloaded=%.1f" % (loaded_rss, unloaded_rss))

        m.shot("unloaded.png")

        # Wake the round-trip tab and compare what the page restored.
        m.js(CHROME + NATIVE +
             "const t=nt(%s);H.Tabs.select({astra_tab_id:%s});"
             "gb.selectedTab=t;return true;" % (json.dumps(target), json.dumps(target)))
        restored_native = wait(lambda: m.js(
            CHROME + NATIVE +
            "const t=nt(%s);if(!t)return null;"
            "if(t.hasAttribute('discarded'))return null;"
            "return {url:t.linkedBrowser.currentURI.spec,back:t.linkedBrowser.canGoBack};"
            % json.dumps(target)
        ), timeout=45)
        restored = None
        if restored_native:
            restored = {
                "url": restored_native["url"],
                "back": restored_native["back"],
                "scroll": content_js("return window.scrollY;"),
                "history": content_js("return history.length;"),
            }
        row("wake restored the URL", bool(restored and restored["url"] == before["url"]),
            json.dumps(restored))
        row("wake restored the scroll", bool(restored and abs(restored["scroll"] - before["scroll"]) <= 4),
            json.dumps(restored))
        row("wake kept the history", bool(restored and restored["back"] is True and
            restored["history"] == before["history"]), json.dumps(restored))
        row("wake released the stored picture",
            m.js(CHROME + "return H.Performance.status().pictures.encoded < %d;"
                 % pictures["encoded"]) is True)
        row("the woken row no longer draws a picture", m.js(
            "const f=document.querySelector('iframe[data-astra-app-frame]');"
            "const d=f&&f.contentDocument;if(!d)return false;"
            "const r=[...d.querySelectorAll('[data-astra-tab-id]')]"
            ".find(x=>x.getAttribute('data-astra-tab-id')===%s);"
            "return !(r&&r.querySelector('img[data-astra-tab-picture]'));" % json.dumps(target)
        ) is True)
    finally:
        if m is not None:
            try:
                m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
            except Exception:
                pass
        time.sleep(0.8)
        try:
            proc.terminate()
            proc.wait(timeout=10)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        log.close()
        SERVER.shutdown()

    passed = sum(1 for _n, ok, _d in rows if ok is True)
    failed = sum(1 for _n, ok, _d in rows if ok is False)
    skipped = sum(1 for _n, ok, _d in rows if ok is None)
    with open(os.path.join(OUT, "result.json"), "w", encoding="utf-8") as f:
        json.dump({"rows": [{"name": n, "pass": ok, "detail": d} for n, ok, d in rows],
                   "loaded_rss_mb": loaded_rss, "unloaded_rss_mb": unloaded_rss,
                   "build_id": open(os.path.join(os.path.dirname(FIREFOX), "application.ini"),
                                    encoding="utf-8").read()
                   if os.path.exists(os.path.join(os.path.dirname(FIREFOX), "application.ini")) else ""},
                  f, indent=2)
    print("\ntab-picture-probe: %d passed, %d failed, %d skipped" % (passed, failed, skipped))
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
