"""Live probe: the debug instrument arms normally and records nothing in private.

Builds a standalone bundle of `chrome-strict.ts`, launches the packaged dev
build headless with a throwaway profile, loads the bundle into a normal chrome
window and a private one, and asserts:

  - the normal window arms, samples frames and writes a JSON report
  - the private window does not arm, exposes no `__astraStrict`, and records
    nothing, including when only `PrivateBrowsingUtils` reports it private

Usage:
  python3 tools/marionette-probe/strict-private-probe.py
  python3 tools/marionette-probe/strict-private-probe.py --bundle <built.js>

Without --bundle the probe builds one with `esbuild` on PATH. This is a
manual probe, not part of the full suite. It never modifies the engine or
overlay.
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "tools", "perf", "stress"))
import astra_env  # noqa: E402

HOST, PORT = "127.0.0.1", 2838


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
            chunk = self.f.read(n - len(rest))
            if not chunk:
                raise EOFError("closed-mid")
            rest += chunk
        return json.loads(rest.decode())

    def cmd(self, method, params=None):
        self._id += 1
        p = json.dumps([0, self._id, method, params or {}]).encode()
        self.sock.sendall(str(len(p)).encode() + b":" + p)
        while True:
            msg = self._read()
            if isinstance(msg, list) and len(msg) == 4 and msg[1] == self._id:
                if msg[2]:
                    raise RuntimeError(f"{method} -> {msg[2]}: {json.dumps(msg[3])[:500]}")
                return msg[3]


def build_bundle() -> str:
    out = os.path.join(tempfile.mkdtemp(prefix="astra-strict-bundle-"), "strict-probe.js")
    esbuild = shutil.which("esbuild")
    if not esbuild:
        raise RuntimeError("esbuild not found; install it or pass --bundle with a built bundle")
    cmd = [
        esbuild,
        os.path.join(ROOT, "ui", "app", "src", "shared", "strict", "chrome-strict.ts"),
        "--bundle",
        "--format=iife",
        "--global-name=AstraStrict",
        f"--outfile={out}",
    ]
    proc = subprocess.run(
        subprocess.list2cmdline(cmd) if os.name == "nt" else cmd,
        shell=os.name == "nt",
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"esbuild failed: {proc.stderr or proc.stdout}")
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bundle", help="prebuilt chrome-strict IIFE bundle")
    args = parser.parse_args()
    bundle = os.path.abspath(args.bundle) if args.bundle else build_bundle()

    profile = tempfile.mkdtemp(prefix="astra-strict-probe-")
    with open(os.path.join(profile, "prefs.js"), "w", encoding="utf-8") as f:
        f.write(
            f'user_pref("marionette.port", {PORT});\n'
            'user_pref("astra.onboarding.force", "skip");\n'
            'user_pref("browser.privatebrowsing.autostart", false);\n'
        )
    log = open(os.path.join(profile, "log"), "wb")
    proc = subprocess.Popen(
        [
            astra_env.BINARY,
            "-profile",
            profile,
            "-no-remote",
            "-headless",
            "-remote-allow-system-access",
            "--marionette",
            "about:blank",
        ],
        stdout=log,
        stderr=subprocess.STDOUT,
        env={**os.environ, "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"},
    )
    m = None
    try:
        m = M(PORT)
        m.cmd("WebDriver:NewSession", {"capabilities": {}})
        m.cmd("Marionette:SetContext", {"value": "chrome"})
        probe_url = f"resource://astra-strict-probe/{quote(os.path.basename(bundle))}"
        script = f"""
        return (async () => {{
          const bundleDir = {json.dumps(os.path.dirname(bundle))};
          Services.env.set("ASTRA_STRICT", "1");
          const res = Services.io
            .getProtocolHandler("resource")
            .QueryInterface(Ci.nsIResProtocolHandler);
          res.setSubstitution(
            "astra-strict-probe",
            Services.io.newFileURI(new FileUtils.File(bundleDir)),
          );
          const probeUrl = {json.dumps(probe_url)};
          const wins = Services.wm.getEnumerator("navigator:browser");
          let win = null;
          while (wins.hasMoreElements()) {{
            const w = wins.getNext();
            if (!w.closed && !w.privateBrowsingMode) {{ win = w; break; }}
          }}
          if (!win) throw new Error("no normal browser window");
          Services.scriptloader.loadSubScript(probeUrl, win);
          const handle = win.AstraStrict.startChromeStrict({{
            mode: "host",
            invoke: async () => null,
          }});
          const normalArmed = handle !== null;
          await new Promise((resolve) => win.setTimeout(resolve, 300));
          const report = handle ? await handle.report() : null;
          if (handle) handle.stop();

          const privateWin = OpenBrowserWindow({{ private: true }});
          await new Promise((resolve) =>
            privateWin.addEventListener("load", resolve, {{ once: true }}));
          Services.scriptloader.loadSubScript(probeUrl, privateWin);
          const privateHandle = privateWin.AstraStrict.startChromeStrict({{
            mode: "host",
            invoke: async () => null,
          }});
          const result = {{
            normalArmed,
            reportPath: report ? report.dumpPath : null,
            reportVersion: report ? report.version : null,
            reportFrames: report ? report.frames.count : null,
            reportBudgetMs: report ? report.budget.frameMs : null,
            privateArmed: privateHandle !== null,
            privateGlobal: "__astraStrict" in privateWin,
            marker: privateWin.document.documentElement.getAttribute("privatebrowsingmode"),
            privateByUtils: ChromeUtils.importESModule(
              "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
            ).PrivateBrowsingUtils.isWindowPrivate(privateWin),
          }};
          privateWin.close();
          Services.env.set("ASTRA_STRICT", "");
          return result;
        }})();
        """
        result = m.cmd("WebDriver:ExecuteScript", {"script": script, "args": []})["value"]
        print(json.dumps(result, indent=2))
        report_ok = False
        report_path = result.get("reportPath")
        if report_path and os.path.exists(report_path):
            with open(report_path, encoding="utf-8") as f:
                report = json.load(f)
            frames = report.get("frames", {}).get("count", 0)
            report_ok = (
                report.get("version") == 1
                and report.get("budget", {}).get("frameMs") == 8
                and isinstance(frames, int)
                and frames > 0
            )
            print("report:", json.dumps({"version": report.get("version"), "frames": report.get("frames")}))
        ok = (
            result["normalArmed"] is True
            and report_ok
            and result.get("reportFrames", 0) > 0
            and result["privateArmed"] is False
            and result["privateGlobal"] is False
            and result["privateByUtils"] is True
        )
        print("strict-private-probe:", "PASS" if ok else "FAIL")
        return 0 if ok else 1
    finally:
        if m:
            try:
                m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
            except Exception:
                pass
        try:
            proc.terminate()
        except Exception:
            pass
        log.close()


if __name__ == "__main__":
    sys.exit(main())
