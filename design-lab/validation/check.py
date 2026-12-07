"""Exercise the standalone prototype in the installed Astra Gecko build."""

import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "audit"))
from capture import Marionette, keys, port, wait


def run(session):
    rows = []

    def check(name, actual, expected=True):
        result = actual == expected
        rows.append({"check": name, "pass": result, "actual": actual, "expected": expected})
        print("PASS" if result else "FAIL", name, repr(actual), flush=True)

    def js(script, *args):
        return session.js(script, args)

    def read(selector, prop="textContent"):
        return js("return document.querySelector(arguments[0])?.[arguments[1]] ?? null;", selector, prop)

    def click(selector):
        js("document.querySelector(arguments[0]).click();", selector)

    def enter(selector, value):
        js("const e = document.querySelector(arguments[0]); e.value = arguments[1];"
           "e.dispatchEvent(new Event('input', {bubbles:true}));", selector, value)

    def choose(selector, value):
        js("const e = document.querySelector(arguments[0]); e.value = arguments[1];"
           "e.dispatchEvent(new Event('change', {bubbles:true}));", selector, value)

    def shot(name):
        folder = HERE / "screenshots"
        folder.mkdir(exist_ok=True)
        snap = session.cmd("WebDriver:TakeScreenshot", {"full": False})["value"]
        (folder / f"{name}.png").write_bytes(base64.b64decode(snap))

    js("""
      document.body.dataset.runtimeErrors = "";
      window.addEventListener("error", event => {
        document.body.dataset.runtimeErrors += event.message;
      });
    """)
    check("prototype mounted", read("h1"), "What the tide leaves behind")
    check("synthetic photography loaded", wait(lambda: js(
        "return document.querySelector('.article img')?.naturalWidth > 1000;"
    )))
    shot("AST-prototype-stage-default-light-desktop")
    check("essential visible controls have names and minimum targets", js("""
      return [...document.querySelectorAll('button.icon, .tab-main')]
        .filter(button => button.getBoundingClientRect().width > 0)
        .every(button => (button.getAttribute('aria-label') || button.textContent.trim())
          && button.getBoundingClientRect().width >= 24 && button.getBoundingClientRect().height >= 24);
    """))
    click('[data-action="save"]')
    check("page saved", read("#feedback [role=status]"), "Saved to Bookmarks")
    click('[data-action="library"]')
    click('[data-value="Bookmarks"]')
    check("saved page is discoverable in Bookmarks", "What the tide leaves behind" in read("#dialog-content"))
    click('[data-value="Downloads"]')
    check("Downloads is reachable from Library", "estuary-sampling-checklist.txt" in read("#dialog-content"))
    keys(session, "\ue00c")
    check("Escape returns focus to Library trigger", js("return document.activeElement.dataset.action;"), "library")

    click('[data-action="new"]')
    check("new tab opened", read("h1"), "New tab")
    check("new tab focuses its address input", js("return document.activeElement.id;"), "address")
    enter("#address", "sampling protocol")
    check("address shows matching suggestion", "Sampling protocol" in read("#suggestions"))
    keys(session, "\ue015")
    check("keyboard highlights a suggestion", js(
        "return document.querySelector('#address').getAttribute('aria-activedescendant');"
    ), "suggestion-0")
    keys(session, "\ue007")
    check("address loads sample page", read("h1"), "Sampling protocol")
    click("#back")
    check("back restores previous document", read("h1"), "New tab")
    click("#forward")
    check("forward restores later document", read("h1"), "Sampling protocol")
    click('.tab:has([aria-current=true]) .tab-more')
    keys(session, "\ue010")
    keys(session, "\ue007")
    check("keyboard End and Enter close selected tab", read("#feedback [role=status]"), "Closed Sampling protocol")
    click('[data-action="undo"]')
    check("Undo restores exact closed document", read("h1"), "Sampling protocol")
    click('.tab:has([aria-current=true]) .tab-more')
    click('[role=menuitem][data-action=group]')
    enter("#group-name", "Methods")
    js("document.querySelector('#group-form').requestSubmit();")
    check("group operation creates named section", read('[aria-label=Methods]') is not None)
    click('.tab:has([aria-current=true]) .tab-more')
    keys(session, "\ue00c")
    check("tab menu Escape restores invoker", js("return document.activeElement.dataset.action;"), "tab-menu")
    click('.tab:has([aria-current=true]) .tab-more')
    click('[data-action=pin]')
    check("pinned tab moves to the Pinned section", js(
        "return !!document.querySelector('[aria-label=Pinned] [aria-current=true]');"
    ))
    click('[data-action=split]')
    check("split shows two independent documents", js(
        "return document.querySelectorAll('.split > section').length;"
    ), 2)
    click('[data-action=split]')

    click("#space")
    click('[data-action=switch-space][data-value=personal]')
    check("space switch uses its own tabs", read("h1"), "Recipes for the weekend")
    click("#space")
    click('[data-action=switch-space][data-value=research]')
    check("returning to a space resumes its previous tab", read("h1"), "Sampling protocol")
    click("#space")
    click('[data-action=switch-space][data-value=personal]')
    click('[data-action=palette]')
    enter("#query", "what the tide")
    keys(session, "\ue007")
    check("search selects across spaces", read("h1"), "What the tide leaves behind")
    click('[data-action=notes]')
    enter("#note", "Synthetic validation note")
    js("document.querySelector('#note-form').requestSubmit();")
    check("notes writes into Library", "Synthetic validation note" in read("#dialog-content"))
    shot("AST-prototype-library-notes-light-desktop")
    click('[data-value=Tasks]')
    enter("#task", "Validate sample list")
    js("document.querySelector('#task-form').requestSubmit();")
    check("task writes into Library", "Validate sample list" in read("#dialog-content"))
    click("[data-task='1']")
    check("task completion checked", read("[data-task='1']", "checked"))
    keys(session, "\ue00c")
    click("#profile")
    click('[data-value="Private"]')
    click('[data-action=notes]')
    check("Private blocks access to retained notes", "Synthetic validation note" not in read("#dialog-content"))
    keys(session, "\ue00c")
    click("#profile")
    click('[data-value="Personal"]')
    check("returning to a profile resumes its previous tab", read("h1"), "What the tide leaves behind")

    choose("#direction", "projects")
    check("project direction has a project hierarchy", read(".project-choice") is not None)
    shot("AST-prototype-sidebar-projects-light-desktop")
    choose("#direction", "search")
    check("search direction surfaces a cross-space search", read(".search-entry") is not None)
    shot("AST-prototype-sidebar-search-light-desktop")
    choose("#direction", "spaces")
    click('[data-action=explorer]')
    choose("#theme", "dark")
    check("dark appearance applied", js("return document.documentElement.dataset.theme;"), "dark")
    keys(session, "\ue00c")
    click('[data-action=palette]')
    enter("#query", "what the tide")
    keys(session, "\ue007")
    shot("AST-prototype-stage-default-dark-desktop")
    click('[data-action=explorer]')
    choose("#theme", "contrast")
    click("#reduce")
    check("reduced motion setting suppresses overlay motion", js(
        "return getComputedStyle(document.querySelector('dialog')).animationName;"
    ), "none")
    choose("#theme", "light")
    seed_metrics = {}
    for count in (100, 500):
        seed_metrics[count] = js("""
          const button = document.querySelector(arguments[0]);
          const start = performance.now();
          button.click();
          return Math.round((performance.now() - start) * 10) / 10;
        """, f'[data-action=seed][data-value="{count}"]')
        check(f"sidebar renders {count} sample tabs", js("return document.querySelectorAll('.tab').length;"), count)
        check(f"tab rows keep two keyboard entry points with {count} tabs", js(
            "return document.querySelectorAll('.tab button[tabindex=\"0\"]').length;"
        ), 2)
        click('[data-action=explorer]')
    keys(session, "\ue00c")
    js("document.querySelector('#resize').focus();")
    keys(session, "\ue014")
    check("separator supports keyboard resize", js(
        "return document.querySelector('#resize').getAttribute('aria-valuenow');"
    ), "288")
    click("#hide")
    check("sidebar hidden with visible return", js(
        "return document.body.classList.contains('collapsed') && document.querySelector('#show').offsetWidth > 0;"
    ))
    click("#show")
    check("sidebar returns with focus", js("return document.activeElement.id;"), "hide")

    session.cmd("WebDriver:SetWindowRect", {"width": 660, "height": 740})
    time.sleep(.45)
    check("narrow layout fits browser viewport", js(
        "return document.documentElement.scrollWidth <= innerWidth && document.querySelector('#show').offsetWidth > 0;"
    ))
    shot("AST-prototype-stage-collapsed-light-compact")
    check("tested actions raised no script errors", js("return document.body.dataset.runtimeErrors;"), "")
    metrics = js("""
      return { viewport: [innerWidth, innerHeight], devicePixelRatio };
    """)
    metrics["seedMs"] = seed_metrics
    (HERE / "results.json").write_text(json.dumps({"checks": rows, "metrics": metrics}, indent=2) + "\n")
    return all(row["pass"] for row in rows)


def main(binary):
    url = (HERE.parent / "prototype" / "index.html").as_uri()
    with tempfile.TemporaryDirectory(prefix="astra-design-validation-", ignore_cleanup_errors=True) as temp:
        profile = Path(temp)
        connection_port = port()
        (profile / "user.js").write_text(
            f'user_pref("marionette.port", {connection_port});\n'
            'user_pref("astra.onboarding.force", "skip");\n'
            'user_pref("layout.css.devPixelsPerPx", "1.0");\n',
        )
        process = subprocess.Popen(
            [binary, "-profile", temp, "-no-remote", "--marionette", url],
            cwd=Path(binary).parent, env={**os.environ, "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        session = None
        try:
            session = Marionette(connection_port, wait=35)
            session.cmd("WebDriver:NewSession")
            session.cmd("WebDriver:SetWindowRect", {"width": 1500, "height": 940})
            session.cmd("WebDriver:Navigate", {"url": url})
            return run(session)
        finally:
            if session:
                try:
                    session.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
                except (EOFError, OSError, RuntimeError):
                    pass
                session.file.close()
                session.sock.close()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    sys.exit(0 if main(sys.argv[1]) else 1)
