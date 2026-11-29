# Upstream Firefox base (P0-T01 verified, §1.2)

- **Channel:** esr · **Version: 153.6.0** (released 2026-10-27)
- Verified 2026-11-01 against `https://endoflife.date/api/firefox.json`:
  cycle 153 has `lts: true`, latest `153.6.0`. Rapid train at 159.0; ESR 140
  EOL 2026-09-29 as expected. Confirms plan F-04.
- **U-10 resolved (P1-T01):** tarball URL verified HTTP 200 + `.asc` signature
  via Mozilla release key; `engine/` extracted; baseline commit `61e41ec4`.
- Next ESR 175 planned 2027-06-29 (annual jump project, §11.2).

## Patch health (Phase 1)

| Patch | Tier | Upstream files touched | Status |
|---|---|---|---|
| ASTRA-0001 `patches/ASTRA-0001-astra-dir-hook.patch` | P2 (3 added lines) | `browser/app.mozbuild` | `clean` — applied by `forge overlay`; `forge lint` green; configure passes with `/astra` in `DIRS` · via `forge import` 2026-11-14 |
| ASTRA-0002 `patches/ASTRA-0002-shell-mount.patch` | P2 (7 added lines) | `browser/base/content/browser.xhtml` | `clean` — `#astra-root` + `resource://` CSS/module mount; `tests/contract/p1t08-shell.py` 5/5 PASS; "Hello Tab" GUI-verified, no Firefox chrome · via `forge import` 2026-11-14 |
| ASTRA-0006 `patches/ASTRA-0006-astra-chrome-unsanitized.patch` | P3 (34 added / 2 changed lines) | `dom/base/nsContentUtils.cpp` | `clean` — `chrome://astra/` documents are exempt from the *default* system-principal `innerHTML` sanitization so the Svelte UI can mount as real chrome (D-32); `forge lint` green; live proof `tests/contract/shell_app_chrome.py` 11/11 · via `forge import` 2026-11-14 |
| ASTRA-0012 `patches/ASTRA-0012-async-tab-switcher-null-uri.patch` | P2 (6 added / 1 changed line) | `browser/components/tabbrowser/AsyncTabSwitcher.sys.mjs` | `clean` — `updateDisplay()` treats a missing `currentURI` as an unloaded `about:` page instead of calling `schemeIs` on null (the switch raced a tab with no document); `forge lint` 12 patches clean, forward-applies to the baseline and reverse-checks as applied; `build --faster --jobs 2` 3 s; the dist `moz-src` module carries the guard · applied on `astra/async-tab-switcher-null-uri` 2026-11-08 · via `forge import` 2026-11-14 |
| ASTRA-0022 `patches/ASTRA-0022-astra-inert-native-surfaces.patch` | P3 (86 added / 20 changed lines) | `browser/base/content/browser.js`, `browser/components/BrowserComponents.manifest`, `browser/components/sidebar/browser-sidebar.js`, `browser/components/aiwindow/ui/modules/AIWindow.sys.mjs`, `browser/components/aiwindow/ui/modules/AutoTabGroupingSuggestions.sys.mjs`, `browser/components/genai/GenAI.sys.mjs`, `browser/components/genai/LinkPreview.sys.mjs`, `toolkit/components/ml/actors/MLEngineParent.sys.mjs`, `toolkit/components/ml/content/EngineProcess.sys.mjs`, `toolkit/components/translations/actors/TranslationsParent.sys.mjs` | `clean` — D-64/D-65: `SidebarController` never initialises on an Astra path, every public sidebar entry point returns before state, DOM or observers, `promiseInitialized` resolves at load, `getUIState` returns null and `updateUIState` ignores; the engine AI entry points (`GenAI`, `LinkPreview`, auto-tab-grouping preload, `EngineProcess.createEngine`, `MLEngineParent.getEngine`, `TranslationsParent`) refuse before a menu, listener, pref observer, model or store. Prefs stay at shipping defaults; no new pref or wire shape. Evidence: `tools/marionette-probe/native-surfaces-probe.py` 68/68 (startup, entry-point and split rows) on the 160 dev build, 2026-11-27; `forge import` 2026-11-24 |
| ASTRA-0023 `patches/ASTRA-0023-astra-space-clear.patch` | P2 (16 added / 1 changed line) | `toolkit/components/places/History.sys.mjs` | `clean` — `History.removeVisitsByFilter` accepts an optional `userContextId`, validates it and adds `v.userContextId = :userContextId` to the same conditions list; every existing filter path is unchanged when it is absent. Astra's space Clear deletes only that container's visits, so a sibling space's visit to a shared URL remains and profile scope cannot resurrect the cleared one. Evidence: `tests/contract/history_places.mjs` 79/79; live real-Places clear on the 160 dev build 2026-11-28; `native-surfaces-probe.py` 69/69 |

- **Branding active (P1-T03, 2026-11-01):** `out/mozconfig.linux` renders
  `--with-branding=astra/branding`; `brandShortName=Astra Nightly` in the
  packaged build, placeholder art + `astra.desktop` staged, window title
  GUI-verified. Dev defaults stand in for all `OWNER_DECISION` values
  (see `docs/astra/RELEASE_CHECKLIST.md`).
- Footprint budget (P1 snapshot): 688 upstream lines touched (budget ≤ 1,500), 5 patches (≤ 60), 0 P3. **Live 2026-11-08:** 12 patches; `forge footprint` reports 2,527 P2/P3 lines and 1 P3 (`ASTRA-0006`), so the line and P3 budgets are over. That overage is pre-existing: 2,235 of the lines are the in-tree blocker crate body in `ASTRA-0004`, and ASTRA-0012 contributes 7. Re-baseline or split ASTRA-0004 before treating this line as green again.
- **Full-build proof (P1-T04, 2026-11-01):** `obj-astra-linux/dist/bin/firefox`
  → `Mozilla Firefox 153.6.0esr`; `chrome/astra.manifest` registers
  `content`+`resource astra`; `hello.html` + `HostAPI.sys.mjs` packaged
  (GUI-verified); overlay chrome files land as symlinks, so
  `mach build faster` after an overlay edit is ~2 s (U-02 closed, see
  `docs/astra/BUILD_TIMES.md`).
- `engine/` workspace state (git-ignored in this repo): branch `astra/esr153`
  on top of baseline `61e41ec4` (`forge fetch` tarball, GPG-verified):
  `6977cf4` hooks (ASTRA-0001..0005) + `5fbb7b9` overlay tree + `fcdb2ae`
  vendor refresh + `d0c2ee2` blocker link fix (system-principal via XPCOM
  getter; inline helper is an undefined hidden symbol at libxul link).
  Reproduce with `forge fetch && forge overlay && forge import`.
- Upstream sync: `engine/` has a read-only `mozilla` remote
  (`https://github.com/mozilla-firefox/firefox.git`, the official mirror;
  push disabled). Pinned tag `FIREFOX_153_6_0esr_RELEASE`, branch `esr153`.
  Inspect drift with `git -C engine fetch mozilla <tag> --depth 1` then
  `git diff FETCH_HEAD -- <file>`. NOTE: our baseline is tarball-based, so
  histories are unrelated — never `pull`/`merge mozilla`; updating the base
  means a new `forge fetch` tarball + `forge import` (3-way) + fresh
  `mach vendor rust`, then refresh the stack above.
- Full-build proof of the overlay is P1-T04's gate (`./mach build`).
