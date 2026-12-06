"""Verify ordinary heading edits through the packaged Notes host on Windows."""
import importlib.util
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "engine/obj-astra-windows/dist/bin"

RUN = r"""
const done = arguments[arguments.length - 1];
(async () => {
  const notes = Services.astraHost.Notes;
  const call = async command =>
    (await notes.call({profile: "heading-probe", call: command})).response;
  const created = await call({
    kind: "create", request_id: "create", markdown: "## Original title ##\nA paragraph.",
  });
  const updated = await call({
    kind: "write", request_id: "update", id: created.summary.id,
    base_revision: created.summary.revision, markdown: "# Revised title\nA paragraph.",
  });
  const stored = await call({kind: "get", id: created.summary.id});
  return {
    created: created.summary.title === "Original title",
    updated: updated.summary.title === "Revised title",
    stored: stored.record.summary.title === "Revised title",
  };
})().then(done, error => done(String(error)));
"""


def main():
    spec = importlib.util.spec_from_file_location("raw", Path(__file__).with_name("mario-raw.py"))
    raw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(raw)
    with tempfile.TemporaryDirectory(prefix="astra-notes-heading-") as temporary:
        work = Path(temporary)
        bundle = work / "bin"
        shutil.copytree(SOURCE, bundle)
        for name in ("Notes.sys.mjs", "NotesHeading.sys.mjs"):
            source = ROOT / "overlay/astra/host" / name
            target = bundle / "chrome/astra/content/astra/res/host" / name
            shutil.copyfile(source, target)
            assert source.read_bytes() == target.read_bytes()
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
                result = client.cmd("WebDriver:ExecuteAsyncScript", {"script": RUN})
                value = result.get("value")
                print(value, flush=True)
                if value != {"created": True, "updated": True, "stored": True}:
                    raise RuntimeError("Notes heading probe failed")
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
