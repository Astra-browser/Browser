"""Verify reviewed Chrome package replacement and restore in packaged Gecko."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import zipfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "engine/obj-astra-windows/dist/bin"

RUN = r"""
const [path, core, done] = arguments;
(async () => {
  const host = Services.astraHost;
  const database = Services.dirsvc.get("ProfD", Ci.nsIFile);
  database.append("probe.sqlite");
  const started = await host.Boot.launchCore({command: core, arguments: ["--db", database.path]});
  if (started.error) throw new Error(started.error.message);
  const extensions = host.ChromeExtensions;
  const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const first = await extensions.prepareFile({path});
  const id = first.id;
  try {
    const firstPersistence = await extensions.confirm({review_id: first.review_id});
    const firstRecord = await extensions.record({id});
    const replacement = await extensions.prepareFile({path});
    const replacementPersistence = await extensions.confirm({review_id: replacement.review_id});
    const secondRecord = await extensions.record({id});
    const installed = await AddonManager.getAddonByID(id);
    await installed.uninstall();
    const restored = await extensions.restore();
    const restoredAddon = await AddonManager.getAddonByID(id);
    return {
      installed: firstPersistence === "session" && replacementPersistence === "session",
      replaced: firstRecord.xpi_path !== secondRecord.xpi_path,
      restored: restored.restored === 1 && restored.failed === 0 && restoredAddon?.id === id,
    };
  } finally {
    await (await AddonManager.getAddonByID(id))?.uninstall();
    await extensions.forget({id});
    await host.Boot.shutdown({reason: "probe complete"});
  }
})().then(done, error => done(String(error) + "\n" + String(error?.stack ?? "")));
"""


def main():
    spec = importlib.util.spec_from_file_location("raw", Path(__file__).with_name("mario-raw.py"))
    raw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(raw)
    with tempfile.TemporaryDirectory(prefix="astra-chrome-replacement-") as temporary:
        work = Path(temporary)
        bundle = work / "bin"
        shutil.copytree(SOURCE, bundle)
        host = ROOT / "overlay/astra/host/ChromeExtensions.sys.mjs"
        target = bundle / "chrome/astra/content/astra/res/host" / host.name
        shutil.copyfile(host, target)
        assert host.read_bytes() == target.read_bytes()
        shutil.copyfile(ROOT / "target/debug/astra-core.exe", bundle / "astra-core.exe")
        fixture = work / "fixture.zip"
        with zipfile.ZipFile(fixture, "w") as archive:
            archive.writestr("manifest.json", json.dumps({
                "manifest_version": 3,
                "name": "Astra Replacement Probe",
                "version": "1.0",
            }))
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            raw.PORT = sock.getsockname()[1]
        profile = work / "profile"
        profile.mkdir()
        (profile / "user.js").write_text(
            f'user_pref("marionette.port", {raw.PORT});\nuser_pref("astra.onboarding.force", "skip");\n',
            encoding="utf-8",
        )
        with (work / "browser.log").open("wb") as log:
            process = subprocess.Popen(
                [str(bundle / "firefox.exe"), "-headless", "-profile", str(profile), "-no-remote", "--marionette", "about:blank"],
                cwd=bundle, env=dict(os.environ, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1"),
                stdout=log, stderr=subprocess.STDOUT,
            )
        try:
            for _ in range(125):
                try:
                    client = raw.Marionette()
                    break
                except ConnectionRefusedError:
                    if process.poll() is not None:
                        raise RuntimeError(f"Firefox exited: {process.returncode}")
                    time.sleep(0.2)
            else:
                raise RuntimeError("Marionette did not start")
            try:
                client.cmd("WebDriver:NewSession", {"capabilities": {}})
                client.cmd("Marionette:SetContext", {"value": "chrome"})
                result = client.cmd("WebDriver:ExecuteAsyncScript", {"script": RUN, "args": [str(fixture), str(bundle / "astra-core.exe")]})
                value = result.get("value")
                print(value, flush=True)
                if value != {"installed": True, "replaced": True, "restored": True}:
                    raise RuntimeError("Chrome replacement probe failed")
            finally:
                client.f.close()
                client.sock.close()
        finally:
            process.terminate()
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=10)


if __name__ == "__main__":
    main()
