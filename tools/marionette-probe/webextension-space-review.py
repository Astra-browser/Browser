# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Verify packaged Firefox space activation with a disposable add-on and profile."""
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
PROBE_ID = "space-review-probe@astra.test"

RUN = """
const [path, id, done] = arguments;
(async () => {
  const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
  const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
  await AddonManager.readyPromise;
  const addon = await AddonManager.installTemporaryAddon(new FileUtils.File(path));
  const token = "internal:privateBrowsingAllowed";
  const pref = "astra.webext.pending-grant-cleanup." + encodeURIComponent(id);
  const host = Services.astraHost;
  const spaceId = host.__spacesState().active_space_id;
  try {
    await addon.disable();
    await ExtensionPermissions.add(id, {permissions: [token], origins: [], data_collection: []});
    const mark = updateTime => Services.prefs.setStringPref(pref, JSON.stringify({updateTime, names: [token]}));
    Services.prefs.setStringPref("astra.settings.extensions.per-space", "true");
    Services.prefs.setStringPref("astra.extensions.user-disabled.v1", "[]");
    const assign = ids => Services.prefs.setStringPref("astra.extensions.spaces.v1", JSON.stringify({[spaceId]: ids}));
    const hasGrant = async () => (await ExtensionPermissions.get(id)).permissions.includes(token);
    const timestamp = addon.updateDate.getTime();
    assign([id]);
    mark(timestamp - 1);
    const first = await host.SpaceExtensions.apply({space_id: spaceId});
    const stalePreserved = first.applied && !addon.userDisabled && await hasGrant();
    assign([]);
    const excluded = await host.SpaceExtensions.apply({space_id: spaceId});
    const excludedDisabled = excluded.applied && addon.userDisabled;
    assign([id]);
    mark(timestamp);
    const included = await host.SpaceExtensions.apply({space_id: spaceId});
    return {
      stalePreserved,
      excludedDisabled,
      includedEnabled: included.applied && !addon.userDisabled,
      grantRemoved: !(await hasGrant()),
      recordCleared: !Services.prefs.prefHasUserValue(pref),
    };
  } finally {
    await addon.uninstall();
  }
})().then(done, error => done(String(error)));
"""


def main():
    spec = importlib.util.spec_from_file_location("raw", Path(__file__).with_name("mario-raw.py"))
    raw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(raw)
    with tempfile.TemporaryDirectory(prefix="astra-space-review-") as temporary:
        work = Path(temporary)
        bundle = work / "bin"
        shutil.copytree(SOURCE, bundle)
        for name in ("WebExtensions.sys.mjs", "SpaceExtensions.sys.mjs"):
            source = ROOT / "overlay/astra/host" / name
            target = bundle / "chrome/astra/content/astra/res/host" / name
            shutil.copyfile(source, target)
            assert source.read_bytes() == target.read_bytes()
        xpi = work / "fixture.xpi"
        with zipfile.ZipFile(xpi, "w") as archive:
            archive.writestr("manifest.json", json.dumps({
                "manifest_version": 2,
                "name": "Space Review Fixture",
                "version": "1.0",
                "browser_specific_settings": {"gecko": {"id": PROBE_ID}},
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
        process = subprocess.Popen(
            [str(bundle / "firefox.exe"), "-headless", "-profile", str(profile), "-no-remote", "--marionette", "about:blank"],
            cwd=bundle, env=dict(os.environ, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1"),
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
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
                result = client.cmd("WebDriver:ExecuteAsyncScript", {"script": RUN, "args": [str(xpi), PROBE_ID]})
                value = result.get("value")
                print(value, flush=True)
                if not isinstance(value, dict) or len(value) != 5 or not all(value.values()):
                    raise RuntimeError("Space review probe failed")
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
