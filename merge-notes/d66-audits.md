# D-66 audits — ADR-0002 check, ADR-0003 and ADR-0004 audit

Lane (#33): `chore/d66-audits`, worktree `E:\Astra-wt\w2-d66`, based on
`528b73e2`. This lane adds one check and records findings; it changes no product
file.

## 1. ADR-0002 — `tools/corrections.mjs`

A correction is a check, a type or a restructure, never a comment
(`D:\errand\docs\adr\0002-corrections-become-checks.md`, decision 4). The new
check fails the build on:

1. **Unreferenced marker** — `TODO`, `FIXME`, `HACK`, `XXX`, `workaround`,
   `quick-fix` or `for now` in a comment with no following reference.
   Referenced forms pass: `TODO(#33)`, `TODO(P4-T08 …)`,
   `TODO(Bug 1855290)`, `TODO(windows-port)`.
2. **Commented-out code** — a comment body that is a complete statement
   declaration (`const x =`, `function f(`, `fn f(`), a semicolon-terminated
   call/assignment, or a bare closing brace. Deliberately conservative: prose
   that starts with a keyword or contains a formula is not matched.
3. **Comment density** — comment lines over 20% of non-blank lines.

Scan scope: first-party source under `ui/`, `crates/`, `forge/`, `tests/`,
`tools/`, `overlay/`, `passkeys/`, `blocker/`, `config/` and root `setup.sh`.
`docs/` (prose) and `patches/` (upstream Firefox diffs, not our comments) are
excluded, as are generated files (`bindings.ts`, `shared/i18n/*.d.ts`) and
vendored/build trees. The check exempts only itself, because it must name the
patterns it forbids (ADR-0002 consequence, one-directory-wide exemption).
Strings are skipped, so a URL or user-facing copy cannot open a comment; in
Svelte only `<script>`/`<style>`/`<!-- -->` counts, never markup.

Usage: `node tools/corrections.mjs [path ...]`.

### Red/green proof

Clean sample (`clean-sample.ts`, two exports, no comments): `corrections: clean`,
exit 0.

Deliberate violation (`bad-sample.ts`: `// TODO add the rest`,
`// const stale = computeOldValue();`, `// … for now`, plus 40% density):
`corrections: FAILED (4 violations)` with one finding per rule, exit 1. The
temporary files were deleted; nothing in the repository was changed to make the
proof.

### Pre-existing violations on the clean tree

`node tools/corrections.mjs` on `528b73e2` reports **213 comment-density
findings, 0 unreferenced markers and 0 commented-out code**. The marker and
commented-out-code rules are green; the density backlog is the pre-existing
state of a documentation-heavy tree, exactly the case ADR-0002's consequences
describe ("move the reasoning into a check or an ADR"). The check was not
weakened and no product file was edited.

Because the tree is not clean, the CI job is **report-only**
(`continue-on-error: true`) in `.github/workflows/ci-fast.yml`. It should become
blocking once the list below is cleared; the marker/code rules can gate
immediately at that point.

<details>
<summary>Full comment-density list (213 files)</summary>

- `crates/astra-agents/src/lib.rs` - 60.0% (18/30)
- `crates/astra-blocker/src/lib.rs` - 25.0% (67/268)
- `crates/astra-blocker/src/lists.rs` - 22.2% (36/162)
- `crates/astra-blocker/src/seed.rs` - 25.5% (12/47)
- `crates/astra-blocker/tests/benchmark_hosts.rs` - 20.4% (23/113)
- `crates/astra-core/src/memory_ext.rs` - 37.3% (28/75)
- `crates/astra-core/src/policy.rs` - 25.0% (12/48)
- `crates/astra-extensions/src/lib.rs` - 54.9% (28/51)
- `crates/astra-extensions/src/types.rs` - 24.5% (60/245)
- `crates/astra-host-trait/src/downloads.rs` - 20.7% (6/29)
- `crates/astra-host-trait/src/lib.rs` - 23.3% (35/150)
- `crates/astra-host-trait/src/native.rs` - 41.7% (5/12)
- `crates/astra-host-trait/src/permissions.rs` - 25.8% (8/31)
- `crates/astra-host-trait/src/session.rs` - 31.6% (6/19)
- `crates/astra-host-trait/src/tabs.rs` - 27.8% (5/18)
- `crates/astra-host-trait/src/windows.rs` - 38.5% (5/13)
- `crates/astra-import/src/allow.rs` - 21.7% (10/46)
- `crates/astra-ipc/src/config.rs` - 28.1% (18/64)
- `crates/astra-ipc/src/error.rs` - 33.3% (14/42)
- `crates/astra-ipc/src/lib.rs` - 71.1% (27/38)
- `crates/astra-store/src/memory.rs` - 25.3% (145/573)
- `crates/astra-tasks/src/calendar.rs` - 26.8% (30/112)
- `crates/astra-tasks/src/lib.rs` - 57.5% (23/40)
- `crates/astra-time/src/focus.rs` - 23.4% (47/201)
- `crates/astra-time/src/host.rs` - 27.6% (24/87)
- `crates/astra-time/src/lib.rs` - 55.2% (16/29)
- `crates/astra-time/src/service.rs` - 21.7% (34/157)
- `overlay/astra/chrome/frame/Frame.sys.mjs` - 29.4% (53/180)
- `overlay/astra/chrome/shell-chrome.css` - 32.1% (44/137)
- `overlay/astra/chrome/shell/shell.css` - 50.0% (1/2)
- `overlay/astra/chrome/slots/slots.css` - 28.0% (14/50)
- `overlay/astra/chrome/slots/Slots.sys.mjs` - 20.9% (45/215)
- `overlay/astra/host/Accounts.sys.mjs` - 28.0% (14/50)
- `overlay/astra/host/Boot.sys.mjs` - 22.3% (131/588)
- `overlay/astra/host/BootSidecar.sys.mjs` - 85.7% (6/7)
- `overlay/astra/host/Close.sys.mjs` - 29.2% (35/120)
- `overlay/astra/host/Commands.sys.mjs` - 24.6% (145/589)
- `overlay/astra/host/Containers.sys.mjs` - 21.7% (83/382)
- `overlay/astra/host/ContentHide.sys.mjs` - 20.2% (115/569)
- `overlay/astra/host/ContentTools.sys.mjs` - 25.4% (46/181)
- `overlay/astra/host/Envelope.sys.mjs` - 64.5% (40/62)
- `overlay/astra/host/Events.sys.mjs` - 41.4% (29/70)
- `overlay/astra/host/Favicons.sys.mjs` - 20.8% (136/655)
- `overlay/astra/host/Helpers.sys.mjs` - 25.3% (45/178)
- `overlay/astra/host/History.sys.mjs` - 24.7% (54/219)
- `overlay/astra/host/HistoryCall.sys.mjs` - 27.6% (111/402)
- `overlay/astra/host/Launcher.sys.mjs` - 32.3% (103/319)
- `overlay/astra/host/MediaSelection.sys.mjs` - 48.7% (19/39)
- `overlay/astra/host/Metadata.sys.mjs` - 20.4% (166/813)
- `overlay/astra/host/Operations.sys.mjs` - 26.3% (42/160)
- `overlay/astra/host/PageSource.sys.mjs` - 43.8% (32/73)
- `overlay/astra/host/Performance.sys.mjs` - 22.4% (115/513)
- `overlay/astra/host/Sidebar.sys.mjs` - 33.0% (32/97)
- `overlay/astra/host/System.sys.mjs` - 24.3% (181/746)
- `overlay/astra/host/TabHistory.sys.mjs` - 41.3% (26/63)
- `overlay/astra/host/Work.sys.mjs` - 36.6% (59/161)
- `overlay/astra/prefs/local-settings.js` - 78.6% (11/14)
- `passkeys/engine/src/ct.rs` - 28.6% (4/14)
- `passkeys/engine/src/hmac.rs` - 27.0% (10/37)
- `passkeys/engine/src/lib.rs` - 51.0% (25/49)
- `tests/contract/content_slot.mjs` - 22.9% (27/118)
- `tests/contract/lib/harness.mjs` - 34.2% (25/73)
- `tests/contract/lib/manifest.mjs` - 47.1% (8/17)
- `tests/contract/lib/surfaces.mjs` - 50.0% (9/18)
- `tests/contract/native_nav_model.mjs` - 20.3% (14/69)
- `tests/contract/protected_content.mjs` - 20.2% (18/89)
- `tests/contract/upstream_pin.mjs` - 24.4% (21/86)
- `tests/forge_roundtrip.sh` - 20.3% (16/79)
- `tests/playwright/smoke.spec.ts` - 35.3% (12/34)
- `tests/playwright/support.ts` - 36.6% (45/123)
- `tools/blocker-wiring-check.sh` - 23.3% (44/189)
- `tools/bootstrap.sh` - 22.0% (18/82)
- `tools/brand-lint.sh` - 37.0% (17/46)
- `tools/distro-packages/scripts/postinstall.sh` - 41.7% (5/12)
- `tools/distro-packages/scripts/postremove.sh` - 40.0% (2/5)
- `tools/package-alpha.sh` - 31.0% (40/129)
- `tools/perf/hidden-display.sh` - 26.1% (12/46)
- `tools/run-dev.ps1` - 25.0% (8/32)
- `tools/run-dev.sh` - 28.9% (11/38)
- `tools/stage-host-jar.mjs` - 28.6% (22/77)
- `tools/venv-python.sh` - 60.7% (17/28)
- `ui/app/bundle-budget.ts` - 20.2% (20/99)
- `ui/app/chrome-entry/browser-chrome.ts` - 26.6% (95/357)
- `ui/app/globals.d.ts` - 34.1% (15/44)
- `ui/app/golden/mocks/tauri-core.ts` - 60.0% (9/15)
- `ui/app/playwright.config.ts` - 37.0% (20/54)
- `ui/app/scripts/stage-chrome.mjs` - 33.0% (29/88)
- `ui/app/src/domain/browser-export/index.ts` - 21.4% (3/14)
- `ui/app/src/domain/default-browser/default-browser.svelte.ts` - 21.2% (7/33)
- `ui/app/src/domain/extensions/extension-permissions.ts` - 36.1% (13/36)
- `ui/app/src/domain/notes/registry.ts` - 20.5% (8/39)
- `ui/app/src/domain/notes/transport.ts` - 22.2% (6/27)
- `ui/app/src/domain/permissions/site-permissions.ts` - 20.7% (12/58)
- `ui/app/src/domain/resources/media.ts` - 22.4% (13/58)
- `ui/app/src/domain/resources/transport.ts` - 20.7% (6/29)
- `ui/app/src/domain/site-data/clear-request.svelte.ts` - 23.5% (4/17)
- `ui/app/src/domain/surface/surfaces.ts` - 25.5% (40/157)
- `ui/app/src/entries/onboarding.ts` - 21.3% (13/61)
- `ui/app/src/features/address/lib/address-model.ts` - 29.3% (17/58)
- `ui/app/src/features/address/lib/site-info.ts` - 28.2% (11/39)
- `ui/app/src/features/dock/lib/dock-tools.ts` - 25.6% (10/39)
- `ui/app/src/features/downloads/components/PdfViewer.svelte` - 21.4% (15/70)
- `ui/app/src/features/downloads/lib/download-dialogs.ts` - 23.8% (29/122)
- `ui/app/src/features/downloads/lib/pdf.ts` - 51.2% (21/41)
- `ui/app/src/features/extensions/gallery/lib/gallery-view.ts` - 29.3% (12/41)
- `ui/app/src/features/extensions/index.ts` - 25.0% (1/4)
- `ui/app/src/features/extensions/lib/popup-hold.ts` - 26.3% (10/38)
- `ui/app/src/features/gallery/lib/gallery-model.ts` - 24.4% (10/41)
- `ui/app/src/features/media/index.ts` - 50.0% (1/2)
- `ui/app/src/features/newtab/lib/greeting.ts` - 30.8% (4/13)
- `ui/app/src/features/newtab/lib/ground.ts` - 22.4% (19/85)
- `ui/app/src/features/newtab/lib/layout.ts` - 25.3% (24/95)
- `ui/app/src/features/newtab/lib/system-clock.svelte.ts` - 25.0% (3/12)
- `ui/app/src/features/notes/lib/editor/portal.ts` - 33.3% (4/12)
- `ui/app/src/features/omnibox/lib/engines.ts` - 26.6% (29/109)
- `ui/app/src/features/omnibox/lib/ranking.ts` - 30.0% (18/60)
- `ui/app/src/features/onboarding/lib/camera.ts` - 35.7% (25/70)
- `ui/app/src/features/onboarding/lib/minds.ts` - 50.0% (1/2)
- `ui/app/src/features/rail/lib/rail-model.ts` - 36.0% (9/25)
- `ui/app/src/features/search/lib/search-model.ts` - 22.6% (28/124)
- `ui/app/src/features/settings/index.ts` - 28.6% (2/7)
- `ui/app/src/features/settings/lib/home-url.ts` - 50.0% (7/14)
- `ui/app/src/features/settings/lib/space-editor-request.svelte.ts` - 61.5% (8/13)
- `ui/app/src/features/sidebar/components/UtilityTray.svelte` - 21.5% (58/270)
- `ui/app/src/features/sidebar/lib/shape-morph.ts` - 21.1% (40/190)
- `ui/app/src/features/source/lib/source-lines.ts` - 30.4% (7/23)
- `ui/app/src/features/tabs/lib/middle-click.ts` - 29.4% (5/17)
- `ui/app/src/features/tabs/lib/page-tab.ts` - 22.6% (7/31)
- `ui/app/src/features/tabs/lib/selection-glide.ts` - 25.0% (3/12)
- `ui/app/src/features/tabs/lib/sheet-spring.ts` - 33.3% (11/33)
- `ui/app/src/features/tasks/index.ts` - 58.3% (7/12)
- `ui/app/src/features/tasks/lib/task-order.ts` - 32.1% (25/78)
- `ui/app/src/features/tasks/lib/today.svelte.ts` - 23.3% (7/30)
- `ui/app/src/features/time/lib/site-mark.ts` - 25.0% (3/12)
- `ui/app/src/features/toolbar/components/ContentBar.svelte` - 26.2% (27/103)
- `ui/app/src/features/welcome/lib/first-run.ts` - 36.5% (23/63)
- `ui/app/src/features/welcome/lib/steps.ts` - 36.8% (7/19)
- `ui/app/src/features/work/canvas/index.ts` - 61.1% (11/18)
- `ui/app/src/features/work/canvas/lib/plan-tasks.ts` - 53.6% (15/28)
- `ui/app/src/features/work/canvas/lib/save-note.ts` - 46.9% (15/32)
- `ui/app/src/features/work/canvas/lib/types.ts` - 35.1% (13/37)
- `ui/app/src/features/work/components/bar/model-tier.ts` - 22.7% (5/22)
- `ui/app/src/features/work/components/objects/Mark.svelte` - 20.8% (10/48)
- `ui/app/src/features/work/components/objects/near.ts` - 26.7% (4/15)
- `ui/app/src/features/work/lib/agent-steps.ts` - 21.9% (16/73)
- `ui/app/src/features/work/lib/arrival.ts` - 23.5% (12/51)
- `ui/app/src/features/work/lib/board/rating.ts` - 20.3% (12/59)
- `ui/app/src/features/work/lib/board/size.ts` - 36.4% (4/11)
- `ui/app/src/features/work/lib/board/versus.ts` - 30.8% (4/13)
- `ui/app/src/features/work/lib/camera-follow.ts` - 20.3% (15/74)
- `ui/app/src/features/work/lib/canvas-context.ts` - 41.3% (31/75)
- `ui/app/src/features/work/lib/composer-hole.ts` - 25.6% (10/39)
- `ui/app/src/features/work/lib/diagram-layout.worker.ts` - 50.0% (1/2)
- `ui/app/src/features/work/lib/diagram-metrics.ts` - 40.8% (20/49)
- `ui/app/src/features/work/lib/free-space.ts` - 23.9% (17/71)
- `ui/app/src/features/work/lib/project-environment-thread.ts` - 20.9% (52/249)
- `ui/app/src/features/work/lib/run/columns.ts` - 21.3% (16/75)
- `ui/app/src/features/work/lib/run/part-size.ts` - 23.2% (19/82)
- `ui/app/src/features/work/lib/subjects.ts` - 21.6% (52/241)
- `ui/app/src/features/work/lib/work-files.ts` - 23.5% (4/17)
- `ui/app/src/session/attention.svelte.ts` - 22.2% (12/54)
- `ui/app/src/session/motion.svelte.ts` - 28.1% (9/32)
- `ui/app/src/session/notice.svelte.ts` - 25.0% (4/16)
- `ui/app/src/session/sidebar-mode.svelte.ts` - 25.5% (71/278)
- `ui/app/src/session/split-picker.svelte.ts` - 24.5% (13/53)
- `ui/app/src/session/work-tab.svelte.ts` - 45.5% (5/11)
- `ui/app/src/shared/flags.ts` - 80.6% (25/31)
- `ui/app/src/shared/ipc/bridge.ts` - 27.0% (55/204)
- `ui/app/src/shared/ipc/work-constants.ts` - 50.0% (1/2)
- `ui/app/src/shared/lib/address.ts` - 50.0% (12/24)
- `ui/app/src/shared/lib/chrome-menu.ts` - 22.2% (6/27)
- `ui/app/src/shared/lib/fit.ts` - 34.8% (8/23)
- `ui/app/src/shared/lib/fullscreen.svelte.ts` - 27.8% (10/36)
- `ui/app/src/shared/lib/motion.ts` - 22.5% (9/40)
- `ui/app/src/shared/lib/translations.ts` - 30.8% (4/13)
- `ui/app/src/shared/lib/visible-interval.ts` - 20.8% (5/24)
- `ui/app/src/shared/lib/window-control.ts` - 33.8% (25/74)
- `ui/app/src/shared/lib/wordmark.ts` - 59.1% (13/22)
- `ui/app/src/shared/platform.ts` - 72.7% (8/11)
- `ui/app/src/shared/sky/place.ts` - 41.2% (7/17)
- `ui/app/src/shared/sky/scene.svelte.ts` - 33.3% (4/12)
- `ui/app/src/shared/testing/blocker.ts` - 21.7% (10/46)
- `ui/app/src/shared/testing/pointer.ts` - 36.7% (18/49)
- `ui/app/src/shared/testing/semantic-runtime.ts` - 25.0% (7/28)
- `ui/app/src/shared/ui/BrandMark/index.ts` - 50.0% (2/4)
- `ui/app/src/shared/ui/Button/control.css` - 26.8% (11/41)
- `ui/app/src/shared/ui/data/Artifact/site-marks.ts` - 23.1% (3/13)
- `ui/app/src/shared/ui/data/Code/index.ts` - 33.3% (1/3)
- `ui/app/src/shared/ui/FavIcon/FavIcon.svelte` - 20.3% (16/79)
- `ui/app/src/shared/ui/Menu/surface.css` - 26.2% (51/195)
- `ui/app/src/styles/axes/density.css` - 36.4% (12/33)
- `ui/app/src/styles/axes/material.css` - 52.8% (28/53)
- `ui/app/src/styles/fonts.css` - 23.9% (11/46)
- `ui/app/src/styles/global.css` - 24.7% (71/287)
- `ui/app/src/styles/tokens.css` - 26.3% (216/821)
- `ui/app/src/styles/tokens/sky.css` - 22.0% (20/91)
- `ui/app/src/vite-env.d.ts` - 46.2% (6/13)
- `ui/app/vite.chrome.ts` - 42.7% (32/75)
- `ui/app/vite.config.ts` - 40.0% (2/5)
- `ui/app/vite.frame.ts` - 21.2% (22/104)
- `ui/app/vite.onboarding.config.ts` - 23.8% (15/63)
- `ui/app/vitest.component.setup.ts` - 41.4% (12/29)
- `ui/packages/bridge/src/event-bus.ts` - 20.8% (15/72)
- `ui/packages/bridge/src/host-modules.ts` - 27.0% (20/74)
- `ui/packages/bridge/src/host-transport.ts` - 25.8% (25/97)
- `ui/packages/bridge/src/index.ts` - 23.5% (4/17)
- `ui/packages/bridge/src/manifest.test.ts` - 21.3% (10/47)
- `ui/packages/bridge/src/types.ts` - 34.1% (15/44)
- `ui/shell/src/app-frame.js` - 26.4% (85/322)
- `ui/shell/src/content/slot-state.js` - 51.5% (51/99)
- `ui/shell/src/content/stage-rect.js` - 26.2% (11/42)
- `ui/shell/src/popup.js` - 48.4% (15/31)
- `ui/shell/src/Shell.svelte` - 24.0% (514/2141)

</details>

## 2. ADR-0003 — human undo authority

Rule applied: undo/cleanup is authorised by the human's session, not a
capability that may have expired/been denied/been revoked; it crosses the same
seam as the forward action and its outcome is recorded (applied / mismatched /
failed). Astra has no `admitCall`/Slip capability layer, so the mapping is:
who triggered it, which seam it uses, and whether the write is conditional.

| Path:line | Rule applied | Verdict | Finding |
|---|---|---|---|
| `ui/app/src/domain/resources/tasks.svelte.ts:949` (with `:977`) | Same typed, conditional write as the forward path | **violation** | Undo builds `#update(id, inverse, { reversible: false })` with no `expect`, so `update_task` is applied unconditionally. Forward text edits pass `expect` (`:797`, `:833`), and `Resources.sys.mjs:1399` only enforces a conflict when `expect` is non-empty. A stale undo can overwrite a newer native value and is never reported as `conflict`. |
| `ui/app/src/domain/resources/tasks.svelte.ts:902-907`, `:1013` | Record the outcome | trade-off | The undo result is dropped (`undo()` ignores the boolean); a failed inverse lands in `#fail`/the job error shown by the panel, but no applied/mismatched/failed record is written. |
| `overlay/astra/host/Permissions.sys.mjs:676-682`, `:1395-1402`, `:691` | Human session, same seam, recorded outcome | compliant | Rollback removes a durable permission the engine never observed, through the same module that persisted it (`removePermission`), keyed by the prompt the human answered. The result is reported as `rejected`/`store_outcome_unknown`; success is `applied`/`mutation_applied`. Rollback is best-effort by design. |
| `overlay/astra/host/Commands.sys.mjs:395-414` (`:403`) | Human session, same seam, recorded outcome | compliant | `tab.reopen` is the undo of a close: user command, same Commands host, window-scoped `undoCloseTab`, and an admission (`accepted`, `refused`, `empty`) rather than a pretend success. Covered by `tests/contract/commands_model.mjs:180-224`. |
| `ui/app/src/domain/notes/notes.svelte.ts:828-831`, `:776-784` | Human session, same seam | compliant | Trash undo restores through the same notes call (`kind: "restore"`) that the forward trash used; the affordance is a transient notice, not a capability. Restore failure returns `false` (silently in `undo()`). |
| `ui/app/src/features/bookmarks/components/BookmarksPanel.svelte:223-227`, `lib/bookmarks-session.svelte.ts:153-164` | Human session, same seam | compliant | Delete undo re-adds through `write({kind:"add_link"})` and repositions with `move`, the same session seam as delete. The outcome is a boolean the caller ignores; no journal. |
| `ui/app/src/domain/blocker/hiding.svelte.ts:99-106` (`:22-24`) | Human session, same seam | compliant | Undo removes only hides added in the active hiding session, through the same `changeSite` seam as `save_selection`; scoping to the session (`active`) is the authority, not a revocable token. |
| `ui/app/src/domain/resources/tasks.svelte.ts:880-899` (`setTrashed`) | Cleanup/undo authorisation | compliant | Delete/restore is a user action, `reversible` drops the undo entry when it must not be offered (e.g. permanent paths), and the write uses `expected_revision`. |

Product fix deferred to a follow-up ticket: pass the pre-undo base into
`#update` as `expect` (and surface `conflict` as a mismatch) in
`tasks.svelte.ts:949`. No product file was edited here.

## 3. ADR-0004 — trust settles on read

Rule applied: a read may settle state only when no scheduler exists and the read
is the only trigger keeping the visible verdict truthful; the pure verdict stays
separate from the trigger, both are tested, and a scheduler must move the
trigger.

Astra has no trust list, trust rows or settlement scheduler (no analogue of
`listTrustViews`). The verdict models that exist are pure and do not write on
read:

| Path:line | Rule applied | Verdict | Finding |
|---|---|---|---|
| `crates/astra-agents/src/approvals.rs:378-401` | Pure verdict separate from the trigger | compliant | `evaluate` derives `GateOutcome` (proceed / needs approval / denied) from its inputs only; no state is settled. `ApprovalGate` (`:411-418`) is in-memory pending/allow-always state, changed by `submit`/decision, never by a read. |
| `crates/astra-store/src/lib.rs:2367-2382` | No read-triggered settlement | compliant | Approval outcomes are append-only `approvals_audit` rows written by `approval_record`; there is no list/read that mutates a verdict. |
| `blocker/engine/src/lib.rs:159`, `:448-462` | Pure verdict | compliant (not applicable) | `Verdict` is computed per request by `decide`; persistence (`record`) happens on the forward decision, not on a read. |
| `crates/astra-time/src/focus.rs:109-125` | Pure verdict | compliant (not applicable) | `FocusSession::verdict` is a pure function of URL and time; nothing is settled on read. |
| `overlay/astra/host/ChromeExtensions.sys.mjs:654`, `:759`, `:789` | No read-triggered settlement | compliant (not applicable) | The compatibility `verdict` is stored at install and only projected when listed; the read does not recompute or settle it. |

No violation and no read-settles-state trade-off exists in the current tree, so
ADR-0004 needs no follow-up. If a trust/settlement model is added later, the
errand ADR's scheduler swap applies in the same change.
