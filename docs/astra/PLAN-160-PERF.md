# Plan — fix the 160 issues, then cut idle memory

Last updated 2026-11-24. This file is the handover: a fresh session should be able
to start from it without reading the previous conversation.

## 0. Where things stand (verified, with evidence)

| Item | State | Evidence |
|---|---|---|
| Engine base | Firefox **160.0.1** | `upstream.toml`; `engine/browser/config/version.txt` |
| Built binary | **works** — `Mozilla Firefox 160.0.1`, BuildID `20261123203148` | `D:\astra-build\obj-160-windows\dist\bin\firefox.exe --version` |
| Installer | built + installed + launched | `out/release/Astra-0.2.770-windows-x86_64-setup.exe` (89.5 MB, sha256 `83d3ab55…`) |
| Astra version | `0.2.770` | `branding/astra.toml`; `version-probe` PASS on the installed copy |
| UI | mounts and renders (Settings → About) | `version-probe` run against the installed binary |
| Patches | 21/21 applied, 3 rebased to intent | `out/patch-health.json` |
| Contracts | 75/77 pass, 1 skip, 1 pre-existing red | `out/contract-160.log` |
| Idle memory | **614.5 MB** private WS, 10 processes | `out/mem-baseline.md` |
| Live probes | **70 fail / 76 pass** of 146 rows — **un-triaged** | `out/full-suite-20261123T153229Z/results.json` |
| Merge to main | **not done** | on purpose: branch is not green |

### Uncommitted work in the tree (commit before anything else)

`tools/perf/stress/astra_env.py` (the `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS` fix),
`docs/astra/PLAN-160-PERF.md`, `docs/astra/REPORT-160-QA.md`,
`overlay/astra/branding/*.ico` (7 generated icons), plus generated churn in
`overlay/astra/jar.mn`, `overlay/astra/chrome/app/onboarding.html`,
`docs/astra/UPSTREAM.md`.

### Machine-local state that a fresh clone will NOT have

`engine/` is git-ignored, so all of this lives only on this machine:

- `third_party/node/node.exe` (tarball ships none) and a real node at the nvm
  `v22.16.0` path (the shim pointed at a missing install)
- `supply-chain/config.toml` cargo-vet exemption for `adblock 0.12.1` (D-60)
- `out/mozconfig.windows`: `--enable-lto=thin`, `--disable-debug-symbols`,
  `--with-wasi-sysroot=…` — the profile that fits this machine
- `engine/astra/branding/*.ico`

Consequence: **no PDBs**, so native crash stacks do not symbolicate. JS console,
`about:debugging` and Marionette all work.

## 1. Constraints (owner's words, binding)

1. **Idle** = browser opened, no extra tabs, the normal homepage loaded.
2. Memory: aim from **200 MB**, ceiling **400–450 MB**, no compromise to UX,
   snappiness or speed.
3. Nothing broken. **The adblocker must work — non-negotiable.**
4. **Q3 answered: floor only.** No trade at all. Nothing may get slower or worse,
   including: first-tab-after-idle latency, cold-surface first-open latency,
   homepage render delay.
5. **No hard limits.** No forced tab unloading, no memory caps, no clamping.
6. Profiling low-overhead; a gate or profiler must never crash the product.
7. **Order**: fix failures first, performance second.
8. Version: bump to **`0.2.771`** for perf work.

### What floor-only forbids (do not re-litigate)

Preallocation tuning (costs first-new-tab latency), cold-surface deferral,
deferred homepage, disabling GPU/WebRender, disabling JIT, single-process mode,
`dom.ipc.processCount` hacks (near-useless under Fission), `unloadOnLowMemory`,
raising `dom.ipc.processReuse` grace, and any pref that no longer exists in 160
(`browser.tabs.preloadedCount`, `javascript.options.mem.high_water_mark`,
`extensions.pocket.*`, `network.predictor.enabled`, `toolkit.shopping.*`).

### Honest target under floor-only

**614.5 MB → roughly 500–540 MB.** Reaching 400 without a trade requires finding
structural waste in the parent process. If that search fails, say so; do not
quietly take a trade.

## 2. Phase 0 — failures first (blocks everything)

Exit criterion: every failing probe row has a written cause and classification.

- **T-0.1** `tools/perf/full-suite.ps1` loses exit codes (`rc=` empty), so a SKIP
  (`exit 2`) is counted as FAIL. Fix capture, then re-run.
- **T-0.2** Classify all 70: `regression-on-160` / `stale-expectation` /
  `harness-bug` / `environment`.
- **T-0.3** Fix real regressions. Two are already known:
  `fullscreen` (`inDOMFullscreen=False` → suspect `ASTRA-0007`) and `blocker`
  (`cosmetic rule hid the element` → suspect `ASTRA-0004/0005`).
- **T-0.4** Retire stale expectations with their owner named. Never re-register a
  probe to make a run look green.
- **T-0.5** `blocker` family green — release gate, because the adblocker is
  non-negotiable.

## 3. Phase 1 — baseline and visibility

- **T-1.1** Idle baseline per the owner's definition: fresh profile, homepage
  loaded, untouched 60 s, one tab, sum `PrivateMemorySize64` across the tree.
  Record working set and commit charge separately. Then measure **Brave on this
  machine by the same method** so the comparison is honest.
- **T-1.2** `about:memory` from the chrome context currently fails
  (`NS_ERROR_XPC_NOT_ENOUGH_ARGS`). Until it reports, the parent's 479 MB is a
  black box and any parent-side optimisation is guesswork.

Known baseline for reference: idle 614.5 MB private WS / 1,050.7 MB summed WS /
10 processes; parent 479 MB WS, GPU 271 MB WS, five preallocated tab processes
37–66 MB WS each (mostly shared pages, so not additive savings).

## 4. Phase 2 — remove waste only

One change per commit, measured before/after, `blocker` green, revert path
stated. No change may move cost onto the user later.

- **T-2.1** Startup initialisation the product does not use — modules for
  build-flag-off features (AI/account/work per D-54) that still initialise.
- **T-2.2** Defaults paying for features Astra does not ship (D-15 bans
  telemetry/experiments/Mozilla services — check it is enforced in prefs, not
  only in policy).
- **T-2.3** Idle heap that is never returned — GC/CC and idle compaction, only
  where measurement proves JS speed is untouched.
- **T-2.4** Duplicated shared pages — 436 MB of the summed working set is shared
  code counted per process; reducible by loading fewer distinct modules, not by
  killing processes.
- **T-2.5** Parent process structural waste, once T-1.2 makes it visible.

## 5. Phase 3 — gates (soft)

- Memory: trend + **warning** at 450 MB. Never a hard failure (constraint 5).
- Startup, first-page-load, JS benchmark: recorded and compared; a regression
  blocks the perf commit that caused it.
- `blocker` probes: the only hard gate.
- Sampling ≤1/s, read-only counters, graceful teardown, harness crash must not
  take the browser with it.

## 6. Ordering and version

`0.2.771` on branch `perf/idle-memory`, cut after the failure triage lands, so the
617 MB baseline and every result are identifiable by version.

## 7. Evidence index

- `out/mem-baseline.md` — idle/page/10-tab memory, per-process
- `out/research/firefox-memory.md` — cited research on levers and their real impact
- `out/full-suite-20261123T153229Z/results.json` — the 146-row matrix
- `out/contract-160.log` — 77 contract suites
- `out/patch-health.json` — per-patch rebase health
- `docs/astra/REPORT-160-QA.md` — what was and was not verified
