"""Exercise the home sail, its saved setting and bounded idle resources."""
import base64
import importlib.util
import json
from pathlib import Path
import time

spec = importlib.util.spec_from_file_location("layout", Path(__file__).with_name("browser-layout-probe.py"))
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


def capture(session, path):
    path.write_bytes(base64.b64decode(session.cmd("WebDriver:TakeScreenshot", {"full": False})["value"]))


def pointer(session, event):
    layout.app(session, """
        const sail = d.querySelector('[data-sail]');
        sail.dispatchEvent(new d.defaultView.PointerEvent(arguments[0], {pointerType:'mouse'}));
    """, event)


def phase(session, expected):
    layout.wait_for(f"the sail enters {expected}", lambda: layout.app(session,
        "return d.querySelector('[data-sail]')?.dataset.phase === arguments[0];", expected))


def sample(session):
    return session.js("""
        return ChromeUtils.requestProcInfo().then(main => ({
          at: ChromeUtils.now(),
          processes: [main, ...main.children].map(p => ({pid:p.pid,type:p.type,cpu:p.cpuTime,memory:p.memory}))
        }));
    """)


def measure(session):
    before = sample(session)
    time.sleep(6)
    after = sample(session)
    previous = {p["pid"]: p for p in before["processes"]}
    rows = []
    for process in after["processes"]:
        old = previous.get(process["pid"])
        if old:
            rows.append({"type": process["type"],
                "cpu_core_percent": (process["cpu"] - old["cpu"]) / ((after["at"] - before["at"]) * 1e6) * 100,
                "memory_change_mib": (process["memory"] - old["memory"]) / 1048576})
    return {"processes": rows, "cpu_core_percent": sum(p["cpu_core_percent"] for p in rows),
            "memory_change_mib": sum(p["memory_change_mib"] for p in rows)}


def settings(session):
    session.js("return Services.astraHost.Commands.run({id:'settings.general'});")
    layout.wait_for("New Tab settings opens", lambda: layout.app(session, """
        const button = [...d.querySelectorAll('.settings-nav-item')].find(e => e.textContent.trim() === 'New Tab');
        if (!button) return false;
        button.click();
        return true;
    """))


def toggle(session, expected):
    layout.wait_for("the sail animation switch is available", lambda: layout.app(session, """
        const button = d.querySelector('[data-setting="ntp.sail-motion"] [role="switch"]');
        if (!button || button.disabled) return false;
        button.click();
        return true;
    """))
    layout.wait_for(f"the engine stores sail motion {expected}", lambda: session.js("""
        return Services.prefs.getStringPref('astra.settings.ui.newtab-sail-motion', '') === arguments[0];
    """, [expected]))
    session.js("return Services.astraHost.Commands.run({id:'browser.return'});")


def main():
    layout.astra_env.require()
    output = Path(__file__).resolve().parents[2] / "out" / "sail-motion"
    output.mkdir(parents=True, exist_ok=True)
    with layout.test_profile(layout="new") as (profile, port):
        with layout.launch(profile, port) as session:
            layout.wait_for("the lightweight sailing emblem is active", lambda: layout.app(session, """
                return d.querySelector('[data-sail]')?.dataset.running === 'true';
            """))
            time.sleep(1)
            capture(session, output / "sailing.png")
            layout.wait_for("idle uses only two transform animations", lambda: layout.app(session, """
                const sail=d.querySelector('[data-sail]');
                const animations=sail.getAnimations({subtree:true});
                return animations.length === 2 && animations.every(a =>
                  a.effect.getKeyframes().every(k => !('filter' in k) && !('width' in k)));
            """))
            cadence = session.cmd("WebDriver:ExecuteAsyncScript", {"script": """
                const done = arguments[arguments.length - 1];
                const d = document.querySelector('iframe[data-astra-app-frame]').contentDocument;
                const boat = d.querySelector('[data-sail] .boat');
                let previous = '', changes = 0, start;
                function frame(at) {
                  start ??= at;
                  const transform = d.defaultView.getComputedStyle(boat).transform;
                  if (transform !== previous) { changes++; previous = transform; }
                  if (at - start >= 1000) done({changes, elapsed:at-start});
                  else d.defaultView.requestAnimationFrame(frame);
                }
                d.defaultView.requestAnimationFrame(frame);
            """})["value"]
            assert 1 < cadence["changes"] <= 32, cadence
            print(f"PASS idle motion changes only {cadence['changes']} times in one second", flush=True)
            pointer(session, "pointerenter")
            phase(session, "scattered")
            time.sleep(0.35)
            capture(session, output / "scattered.png")
            pointer(session, "pointerleave")
            phase(session, "returning")
            layout.wait_for("pieces return with distinct staggered timings", lambda: layout.app(session, """
                const pieces=[...d.querySelectorAll('[data-sail-piece]')];
                return pieces.length === 18 && new Set(pieces.map(p => p.getAnimations()[0]?.effect.getTiming().delay)).size === 18;
            """))
            time.sleep(0.45)
            capture(session, output / "returning.png")
            phase(session, "sailing")
            for _ in range(4):
                pointer(session, "pointerenter")
                pointer(session, "pointerleave")
            phase(session, "sailing")
            layout.wait_for("repeated hover leaves no retained piece animations", lambda: layout.app(session, """
                return [...d.querySelectorAll('[data-sail-piece]')].every(p => p.getAnimations().length === 0);
            """))
            layout.app(session, "d.querySelector('[data-sail]').style.display='none';")
            layout.wait_for("offscreen sailing pauses", lambda: layout.app(session, """
                const sail=d.querySelector('[data-sail]');
                return sail.dataset.running === 'false' && sail.getAnimations({subtree:true}).every(a => a.playState !== 'running');
            """))
            layout.app(session, "d.querySelector('[data-sail]').style.display='';")
            layout.wait_for("visible sailing resumes", lambda: layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.running === 'true';"))
            session.js("return Services.astraHost.Settings.set({key:'ui.reduce-motion',value:'true'});")
            layout.wait_for("reduced motion removes fragments and all sail animations", lambda: layout.app(session, """
                const sail=d.querySelector('[data-sail]');
                return sail.dataset.active === 'false' && !sail.querySelector('[data-sail-piece]') && !sail.getAnimations({subtree:true}).length;
            """))
            session.js("return Services.astraHost.Settings.set({key:'ui.reduce-motion',value:'false'});")
            try:
                layout.wait_for("the sail resumes after reduced motion is cleared", lambda: layout.app(session,
                    "return d.querySelector('[data-sail]')?.dataset.running === 'true';"))
            except AssertionError:
                print(layout.app(session, """
                    return {root:d.documentElement.dataset.reduceMotion,media:d.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches,hidden:d.hidden,sail:d.querySelector('[data-sail]')?.outerHTML.slice(0,300)};
                """), flush=True)
                raise
            settings(session)
            toggle(session, "false")
            layout.wait_for("the disabled sail is a single static vector", lambda: layout.app(session, """
                const sail=d.querySelector('[data-sail]');
                return sail?.dataset.active === 'false' && sail.querySelectorAll('path').length === 1 && !sail.getAnimations({subtree:true}).length;
            """))
            settings(session)
            toggle(session, "true")
            layout.wait_for("the settings switch restores sailing", lambda: layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.running === 'true';"))
            session.js("return Services.astraHost.Settings.set({key:'appearance.theme',value:'dark'});")
            layout.wait_for("the sail follows dark theme ink", lambda: layout.app(session,
                "return d.documentElement.dataset.theme === 'dark' && d.querySelector('[data-sail]')?.dataset.running === 'true';"))
            time.sleep(0.5)
            capture(session, output / "dark.png")
            settings(session)
            toggle(session, "false")
        with layout.launch(profile, port) as session:
            layout.wait_for("the disabled setting survives browser restart", lambda: layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.active === 'false';"))
            time.sleep(10)
            disabled = measure(session)
            session.js("return Services.astraHost.Settings.set({key:'ui.newtab-sail-motion',value:'true'});")
            layout.wait_for("resource sample enables the settled sail", lambda: layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.running === 'true';"))
            time.sleep(4)
            animated = measure(session)
            session.js("return Services.astraHost.Settings.set({key:'ui.newtab-sail-motion',value:'false'});")
            time.sleep(4)
            disabled_again = measure(session)
            resources = {"animated":animated,"disabled":disabled,"disabled_again":disabled_again}
            (output / "resources.json").write_text(json.dumps(resources,indent=2))
            print(json.dumps(resources), flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
