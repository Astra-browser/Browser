# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Verify onboarding artwork, theme contrast, preview and completion."""

import base64
import importlib.util
from pathlib import Path
import time

spec = importlib.util.spec_from_file_location(
    "layout_probe", Path(__file__).with_name("browser-layout-probe.py"))
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


def capture(session, destination):
    result = session.cmd("WebDriver:TakeScreenshot", {"full": False})
    destination.write_bytes(base64.b64decode(result["value"]))


def main():
    layout.astra_env.require()
    evidence = Path(__file__).resolve().parents[2] / "out" / "onboarding"
    evidence.mkdir(parents=True, exist_ok=True)
    for theme in ("light", "dark"):
        with layout.test_profile(layout="new", onboarding="show") as (profile, port):
            with (profile / "user.js").open("a", encoding="utf-8") as prefs:
                prefs.write(f'user_pref("astra.settings.appearance.theme", "{theme}");\n')
            with layout.launch(profile, port, wait_for_browser=False) as session:
                layout.wait_for(f"{theme}: onboarding opens with its particle canvas",
                                lambda: layout.app(session, """
                    return !!d.querySelector('.onboarding[data-step="welcome"] .air');
                """))
                session.js("""
                    return Services.astraHost.Settings.set({
                      key: 'appearance.theme', value: arguments[0],
                    });
                """, [theme])
                layout.wait_for(f"{theme}: the requested theme is applied", lambda: layout.app(
                    session, "return d.documentElement.dataset.theme === arguments[0];", theme))
                layout.wait_for(f"{theme}: Earth renders and the wordmark forms",
                                lambda: layout.app(session, """
                    const page = d.querySelector('.onboarding');
                    return !!page?.querySelector('[data-universe] .earth[data-rendered]') &&
                      page.dataset.phase === 'still' &&
                      !page.querySelector('.welcome p');
                """))
                def clock():
                    return layout.app(session, """
                      const canvas = d.querySelector('[data-universe] .earth');
                      const gl = canvas?.getContext('webgl');
                      const program = gl?.getParameter(gl.CURRENT_PROGRAM);
                      return program && gl.getUniform(program, gl.getUniformLocation(program, 'elapsed'));
                    """)
                before = clock()
                layout.wait_for(f"{theme}: Earth keeps rotating on the GPU",
                                lambda: clock() > before + 3)
                layout.wait_for(f"{theme}: Get started clears the Astra wordmark",
                                lambda: layout.app(session, """
                    const page = d.querySelector('.onboarding');
                    const mark = page.querySelector('.mark path').getBoundingClientRect();
                    const button = page.querySelector('.welcome button').getBoundingClientRect();
                    return button.top > mark.bottom + 12;
                """))
                capture(session, evidence / f"welcome-{theme}.png")
                layout.check_onboarding(session)
                for previous in ("import", "essentials", "launcher"):
                    layout.wait_for(f"{theme}: {previous} advances", lambda: layout.app(
                        session, """
                        if (d.querySelector('.onboarding')?.dataset.step !== arguments[0])
                          return false;
                        d.querySelector('.onboarding .bar .end button')?.click();
                        return true;
                    """, previous))
                    layout.wait_for(f"{theme}: {previous} advances with a camera transition",
                                    lambda: layout.app(session, """
                        return d.querySelector('.onboarding .rig')?.getAnimations()
                          .some(animation => animation.playState === 'running');
                    """))
                    layout.wait_for(f"{theme}: {previous} camera transition settles",
                                    lambda: layout.app(session, """
                        return !d.querySelector('.onboarding .rig')?.getAnimations()
                          .some(animation => animation.playState === 'running');
                    """))
                    if previous == "essentials":
                        paused = clock()
                        time.sleep(0.3)
                        layout.wait_for(f"{theme}: the offscreen Earth pauses on Launcher",
                                        lambda: clock() == paused)
                layout.wait_for(f"{theme}: Ready shows the current browser layout",
                                lambda: layout.app(session, """
                    const page = d.querySelector('.onboarding[data-step="ready"]');
                    return !!page?.querySelector('[data-current-sidebar] .current-essentials') &&
                      !!page.querySelector('[data-current-sidebar] .current-tools') &&
                      !!page.querySelector('[data-current-stage] .current-toolbar') &&
                      !!page.querySelector('[data-current-stage] .current-field') &&
                      !page.querySelector('.search, [data-universe]');
                """))
                layout.wait_for(f"{theme}: the final camera settles", lambda: layout.app(
                    session, """
                    return !d.querySelector('.onboarding .rig')?.getAnimations()
                      .some(animation => animation.playState === 'running');
                """))
                capture(session, evidence / f"ready-{theme}.png")
                session.js("Services.prefs.clearUserPref('astra.onboarding.force');")
                layout.app(session, "d.querySelector('.onboarding .bar .end button').click();")
                layout.wait_for(f"{theme}: completion keeps the current browser during the fade",
                                lambda: layout.app(session, """
                    const page = d.querySelector('.onboarding[data-leaving="true"]');
                    return !!page?.querySelector('[data-current-stage] .departure') &&
                      !!page.querySelector('[data-current-sidebar]') &&
                      !page.querySelector('.browse');
                """))
                layout.wait_for(f"{theme}: Start browsing opens the browser", lambda: layout.app(
                    session, "return !d.querySelector('.onboarding') && !!d.querySelector('.shell');"),
                    timeout=30)
                layout.wait_for(f"{theme}: completion is stored by the host",
                                lambda: session.js("""
                    return Services.astraHost.Settings.get({key: 'onboarding.completed'})
                      .then(value => value === 'true');
                """))
            with (profile / "user.js").open("a", encoding="utf-8") as prefs:
                prefs.write('user_pref("astra.onboarding.force", "");\n')
            with layout.launch(profile, port) as session:
                layout.wait_for(f"{theme}: completion survives restart", lambda: layout.app(
                    session, "return !d.querySelector('.onboarding');"))
    with layout.test_profile(layout="new", onboarding="show") as (profile, port):
        with (profile / "user.js").open("a", encoding="utf-8") as prefs:
            prefs.write('user_pref("ui.prefersReducedMotion", 1);\n')
        with layout.launch(profile, port, wait_for_browser=False) as session:
            layout.wait_for("reduced motion shows the fully risen Earth and solid name",
                            lambda: layout.app(session, """
                const page = d.querySelector('.onboarding[data-phase="still"]');
                const canvas = page?.querySelector('.earth[data-rendered]');
                const gl = canvas?.getContext('webgl');
                const program = gl?.getParameter(gl.CURRENT_PROGRAM);
                return !!program && gl.getUniform(program, gl.getUniformLocation(program, 'elapsed')) === 10 &&
                  !page.querySelector('.air') &&
                  d.defaultView.getComputedStyle(page.querySelector('.stars')).animationName === 'none';
            """))
            time.sleep(1)
            layout.wait_for("reduced motion keeps the Earth still", lambda: layout.app(session, """
                const gl = d.querySelector('.earth').getContext('webgl');
                const program = gl.getParameter(gl.CURRENT_PROGRAM);
                return gl.getUniform(program, gl.getUniformLocation(program, 'elapsed')) === 10;
            """))
            layout.check_onboarding(session)
    with layout.test_profile(layout="new", onboarding="show") as (profile, port):
        with (profile / "user.js").open("a", encoding="utf-8") as prefs:
            prefs.write('user_pref("webgl.disabled", true);\n')
        with layout.launch(profile, port, wait_for_browser=False) as session:
            layout.wait_for("a graphics fallback keeps the Earth visible", lambda: layout.app(
                session, """
                const universe = d.querySelector('[data-universe]');
                return !!universe?.querySelector('.earth[data-failed]') &&
                  d.defaultView.getComputedStyle(universe.querySelector('.fallback')).visibility === 'visible';
            """))
            layout.check_onboarding(session)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
