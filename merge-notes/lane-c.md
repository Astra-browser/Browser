# Lane C deferred change: docs/astra/UPSTREAM.md

`docs/astra/UPSTREAM.md` was dirty in the shared worktree (modified by another
agent), so Lane C did not edit it. The only change this ticket needs there is
the ASTRA-0022 row below, inserted after the ASTRA-0012 row in the
"Patch health (Phase 1)" table:

```markdown
| ASTRA-0022 `patches/ASTRA-0022-astra-inert-native-surfaces.patch` | P3 (86 added / 20 changed lines) | `browser/base/content/browser.js`, `browser/components/BrowserComponents.manifest`, `browser/components/sidebar/browser-sidebar.js`, `browser/components/aiwindow/ui/modules/AIWindow.sys.mjs`, `browser/components/aiwindow/ui/modules/AutoTabGroupingSuggestions.sys.mjs`, `browser/components/genai/GenAI.sys.mjs`, `browser/components/genai/LinkPreview.sys.mjs`, `toolkit/components/ml/actors/MLEngineParent.sys.mjs`, `toolkit/components/ml/content/EngineProcess.sys.mjs`, `toolkit/components/translations/actors/TranslationsParent.sys.mjs` | `clean` — D-64/D-65: `SidebarController` never initialises on an Astra path, every public sidebar entry point returns before state, DOM or observers, `promiseInitialized` resolves at load, `getUIState` returns null and `updateUIState` ignores; the engine AI entry points (`GenAI`, `LinkPreview`, auto-tab-grouping preload, `EngineProcess.createEngine`, `MLEngineParent.getEngine`, `TranslationsParent`) refuse before a menu, listener, pref observer, model or store. Prefs stay at shipping defaults; no new pref or wire shape. Evidence: `tools/marionette-probe/native-surfaces-probe.py` startup + entry-point rows · via `forge import` 2026-11-24 |
```

Notes for whoever applies it:

- Counts are from `git apply --numstat` on the patch file at `integration/d66-queue`:
  86 added, 20 removed, across the 10 `Upstream-Files` named in the patch header.
- The `Test:` field in the patch header says the D-65 amendment is patch-only
  (no build or probe was run), so the row describes the probe rows as the gate,
  not as a recorded pass.
- The footprint bullet above the table (dated 2026-11-08, "12 patches, 2,527
  P2/P3 lines") is stale — the series is now 22 patches — but re-measuring it
  is outside #29 and was left alone rather than guessed.
- Nothing else in `UPSTREAM.md` mentions the sidebar, D-62 or D-65; no other
  line needs changing for this sync.
