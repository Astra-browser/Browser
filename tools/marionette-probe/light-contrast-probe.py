# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Check themed surfaces, rendered contrast, focus and theme switching."""

import base64
import importlib.util
import json
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "layout_probe", Path(__file__).with_name("browser-layout-probe.py"))
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)

CONTRAST = """
    const ground = arguments[0] ?? '#e2e8f0';
    const canvas = d.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    function rgba(color) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data].map((v, i) => i === 3 ? v / 255 : v);
    }
    function over(fg, bg) {
      return fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3])).concat(1);
    }
    function luminance(color) {
      return color.slice(0, 3).map(v => {
        const channel = v / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    }
    function contrast(fg, bg) {
      const a = luminance(over(fg, bg)), b = luminance(bg);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    }
    function token(name) {
      const swatch = d.createElement('span');
      swatch.style.color = 'var(' + name + ')';
      d.body.append(swatch);
      const color = rgba(d.defaultView.getComputedStyle(swatch).color);
      swatch.remove();
      return color;
    }
    const surfaces = ['--layout-chrome', '--layout-page', '--layout-surface', '--layout-toolbar']
      .map(name => ({name, color: token(name)}));
    surfaces.push({name: 'gradient foot', color: rgba(ground)});
    const text = ['--color-text', '--color-label-secondary', '--color-muted', '--color-faint']
      .flatMap(name => surfaces.map(bg => ({name: name + ' on ' + bg.name,
        ratio: contrast(token(name), bg.color)})));
    const focus = surfaces.map(bg => ({name: 'focus ring on ' + bg.name,
      ratio: contrast(token('--layout-focus-edge'), bg.color)}));
    const icons = [...d.querySelectorAll('.content-bar button svg, .sidebar-foot-utilities svg, .command-actions svg')]
      .filter(icon => icon.checkVisibility({opacityProperty:true, visibilityProperty:true}) &&
        icon.getBoundingClientRect().width > 0 && !icon.closest('button:disabled'))
      .map(icon => {
        const chain = [];
        for (let el = icon; el; el = el.parentElement) chain.unshift(el);
        let bg = rgba(ground), opacity = 1;
        for (const el of chain) {
          const css = d.defaultView.getComputedStyle(el);
          bg = over(rgba(css.backgroundColor), bg);
          opacity *= Number(css.opacity);
        }
        const color = rgba(d.defaultView.getComputedStyle(icon).color);
        color[3] *= opacity;
        return {name: icon.closest('button')?.getAttribute('aria-label') ?? 'utility icon',
          ratio: contrast(color, bg), background: bg, foreground: color, opacity};
      });
    function renderedContrast(element, foreground) {
      const chain = [];
      for (let el = element; el; el = el.parentElement) chain.unshift(el);
      let bg = rgba(ground), opacity = 1;
      for (const el of chain) {
        const css = d.defaultView.getComputedStyle(el);
        bg = over(rgba(css.backgroundColor), bg);
        opacity *= Number(css.opacity);
      }
      foreground[3] *= opacity;
      return contrast(foreground, bg);
    }
    const renderedText = [];
    const walker = d.createTreeWalker(d.body, d.defaultView.NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement;
      if (!node.textContent.trim() || !element?.checkVisibility({
        opacityProperty:true, visibilityProperty:true
      }) || element.closest('[aria-hidden="true"], button:disabled, [aria-disabled="true"]')) continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || box.bottom < 0 || box.top > d.defaultView.innerHeight)
        continue;
      renderedText.push({name: node.textContent.trim().slice(0, 70),
        ratio: renderedContrast(element, rgba(d.defaultView.getComputedStyle(element).color))});
    }
    const placeholders = [...d.querySelectorAll('input[placeholder], textarea[placeholder]')]
      .filter(element => element.checkVisibility({opacityProperty:true, visibilityProperty:true}))
      .map(element => {
        const css = d.defaultView.getComputedStyle(element, '::placeholder');
        const color = rgba(css.color);
        color[3] *= Number(css.opacity);
        return {name: element.getAttribute('placeholder'), ratio: renderedContrast(element, color)};
      });
    return {text, icons, renderedText, placeholders, focus, surfaces};
"""


def capture(session, path):
    path.write_bytes(base64.b64decode(
        session.cmd("WebDriver:TakeScreenshot", {"full": False})["value"]))


def main(theme="light"):
    layout.astra_env.require()
    output = Path(__file__).resolve().parents[2] / "out" / f"{theme}-neutral"
    output.mkdir(parents=True, exist_ok=True)
    with layout.test_profile(layout="new") as (profile, port):
        with layout.launch(profile, port) as session:
            session.js("""
                return Services.astraHost.Settings.set({key:'appearance.theme',value:arguments[0]});
            """, [theme])
            session.js("""
                return Services.astraHost.Settings.set({key:'ui.reduce-motion',value:'true'});
            """)
            layout.wait_for(f"the neutral {theme} theme is active", lambda: layout.app(session, """
                return d.documentElement.dataset.theme === arguments[0] &&
                  !d.documentElement.hasAttribute('data-palette') &&
                  !!d.querySelector('.newtab[data-command-card]');
            """, theme))
            layout.wait_for("raised surfaces have distinct tones and shadows", lambda: layout.app(
                session, """
                const css = d.defaultView.getComputedStyle;
                const card = d.querySelector('.newtab .field');
                const page = d.querySelector('.newtab');
                const tab = d.querySelector('.browse-tab[data-selected="true"]');
                return card && tab && css(card).backgroundColor !== css(page).backgroundColor &&
                  css(card).boxShadow !== 'none' && css(tab).boxShadow !== 'none';
            """))
            layout.wait_for("contrast sampling uses the settled reduced-motion state",
                            lambda: layout.app(session, """
                return d.documentElement.dataset.reduceMotion === 'true';
            """))
            layout.wait_for("theme colors and the selected tab finish transitioning",
                            lambda: layout.app(session, """
                const field = d.querySelector('.address-field');
                const tab = d.querySelector('.browse-tab[data-selected="true"]');
                if (!field || !tab) return false;
                const probe = d.createElement('span');
                probe.style.display = 'none';
                probe.style.backgroundColor = 'var(--color-address)';
                probe.style.color = 'var(--color-text)';
                tab.append(probe);
                const expectedText = d.defaultView.getComputedStyle(probe).color;
                field.append(probe);
                const expectedField = d.defaultView.getComputedStyle(probe).backgroundColor;
                probe.remove();
                return d.defaultView.getComputedStyle(field).backgroundColor === expectedField &&
                  d.defaultView.getComputedStyle(tab).color === expectedText &&
                  Number(d.defaultView.getComputedStyle(tab).opacity) === 1;
            """))
            report = layout.app(session, CONTRAST, "#e2e8f0" if theme == "light" else "#303a47")
            capture(session, output / "browser.png")
            (output / "contrast.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
            for group, minimum in (("text", 4.5), ("icons", 3), ("renderedText", 4.5), ("placeholders", 4.5), ("focus", 3)):
                assert report[group], f"no {group} sampled"
                worst = min(report[group], key=lambda item: item["ratio"])
                assert worst["ratio"] >= minimum, worst
                print(f"PASS {group} contrast minimum {worst['ratio']:.2f}:1", flush=True)
            capture(session, output / "browser.png")
            session.js("""
                return Services.astraHost.Settings.set({key:'ui.reduce-motion',value:'false'});
            """)
            layout.check_new_tab(session, "new")
            session.js("return Services.astraHost.Commands.run({id:'settings.general'});")
            layout.wait_for("Settings uses raised groups on a separate canvas",
                            lambda: layout.app(session, """
                const group = d.querySelector('.ui-settings-group');
                return !!group && d.defaultView.getComputedStyle(group).boxShadow !== 'none';
            """))
            settings = layout.app(session, CONTRAST, "#e2e8f0" if theme == "light" else "#303a47")
            (output / "settings-contrast.json").write_text(
                json.dumps(settings, indent=2), encoding="utf-8")
            for group in ("renderedText", "placeholders"):
                worst = min(settings[group], key=lambda item: item["ratio"])
                assert worst["ratio"] >= 4.5, worst
                print(f"PASS Settings {group} contrast minimum {worst['ratio']:.2f}:1", flush=True)
            capture(session, output / "settings.png")
            session.js("""
                return Services.astraHost.Settings.set({key:'ui.contrast',value:'true'});
            """)
            layout.wait_for("the increased contrast preference still strengthens labels",
                            lambda: layout.app(session, """
                const root = d.documentElement;
                const probe = d.createElement('span');
                probe.style.color = 'var(--color-muted)';
                d.body.append(probe);
                const muted = d.defaultView.getComputedStyle(probe).color;
                probe.style.color = 'var(--color-text)';
                const text = d.defaultView.getComputedStyle(probe).color;
                probe.remove();
                return root.dataset.contrast === 'true' && muted === text;
            """))
            session.js("""
                return Services.astraHost.Settings.set({key:'ui.contrast',value:'false'});
            """)
            session.js("""
                return Services.astraHost.Settings.set({key:'appearance.theme',value:arguments[0]});
            """, ["dark" if theme == "light" else "light"])
            layout.wait_for("the theme switch still applies the other appearance", lambda: layout.app(
                session, "return d.documentElement.dataset.theme === arguments[0];",
                "dark" if theme == "light" else "light"))
            layout.choose_layout(session, "Old")
            layout.check_layout(session, "old", ".browser-sidebar", "astra")
            layout.choose_layout(session, "New")
            layout.check_layout(session, "new", ".stage-bar", "system")
    return 0


if __name__ == "__main__":
    raise SystemExit(main("dark" if "--dark" in sys.argv else "light"))
