# Idle baseline — native surfaces made inert (kyoiske/astra#15)

Ticket: **Suppress the native sidebar and AI surfaces and prove they are inert**
(GitHub mirror 17). Method is `docs/astra/PLAN-160-PERF.md` §1/T-1.1: fresh
profile, launched to the homepage, untouched, at most one sample per second,
summed private memory across the process tree, working set and commit charge
reported separately and never mixed.

Two brackets are recorded. The first rebuilds each side of ASTRA-0022's startup
suppression, so its samples bracket only this ticket's change. The second
brackets the amendment that made the suppression structural, and because that
amendment changes only JS the before side is the same built binary with the
pre-amendment JS restored into the dist — no rebuilt engine, no engine change.

## Method (definition attached to every number)

Runner: `tools/perf/idle-baseline.ps1`. It:

1. deletes and recreates a throwaway profile, then launches the packaged dev
   binary (`D:\astra-build\obj-160-windows\dist\bin\firefox.exe`, reports
   `160.0.1`) with `-profile <fresh> -no-remote` and no URL. Astra's fresh
   profile opens its own home surface in one tab: the chrome tab underneath is
   `chrome://browser/content/blanktab.html` and the app frame renders the
   home/new-tab surface. Onboarding is not shown: a fresh profile was launched
   the same way and inspected at 18 s on 2026-11-24 — tab
   `chrome://browser/content/blanktab.html`, frame `browser-chrome.html`, frame
   text the home surface ("Space", "Open tabs", the address field), no
   onboarding document — and the header + window are not touched after the
   first paint;
2. waits 8 s for the homepage first paint, then samples once per second for
   60 s and never touches the window again;
3. resolves the live main process by image path (the Windows launcher can hand
   the launched PID to a new parent), walks `ParentProcessId` from it, and sums
   over the tree with no shared-page deduplication;
4. captures three separate metrics per process: `Process.WorkingSet64`
   (working set), `Process.PrivateMemorySize64` (commit charge) and
   `Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate` (private
   working set).

The headline is the **private working set** — the sum of `WorkingSetPrivate`,
median of the last 10 samples (50–60 s) — because `PLAN-160-PERF.md` §0 records
the existing 614.5 MB baseline as private WS. Working set counts shared pages
once per process, so it is tens to hundreds of MB higher and is not comparable
to a private-footprint figure. `PrivateMemorySize64` is commit charge (the
process table's private bytes), not a second private-footprint figure; it is
reported on its own line and never added to either of the other two.

## Bracket 1 — startup suppression (2026-11-24)

Three clean sessions per side, one fresh profile each, bracketing only ASTRA-0022
(the before binary is the same tree with the patch reversed, rebuilt).

| when | build (BuildID) | processes | private WS MB (headline) | working set MB | commit MB |
|---|---|---:|---:|---:|---:|
| before suppression | `20261124165736` | 12 | **468.0** | 919.3 | 610.3 |
| before suppression | `20261124165736` | 12 | **489.5** | 941.2 | 633.7 |
| before suppression | `20261124165736` | 12 | **452.5** | 903.9 | 595.2 |
| after suppression | `20261124170452` | 12 | **484.6** | 935.3 | 626.65 |
| after suppression | `20261124170452` | 12 | **468.4** | 920.3 | 614.15 |
| after suppression | `20261124170452` | 12 | **546.35** | 1035.8 | 695.85 |

| aggregate | private WS MB | working set MB | commit MB |
|---|---:|---:|---:|
| before, median of 3 | 468.0 | 919.3 | 610.3 |
| after, median of 3 | 484.6 | 935.3 | 626.65 |
| delta | **+16.6** | +16.0 | +16.35 |

Neither direction is attributable: the before range is 37.0 MB, the after range
77.9 MB, and this machine was also running an installed Firefox plus the
editor/analyser throughout. A separate after pair on an intermediate ASTRA-0022
build measured 446.5 and 453.6 MB, inside the same spread. The ticket therefore
records the method and both samples, and makes **no idle-memory claim**.

Raw evidence: `out/idle-u1/before1`–`before3` and `after1`–`after3`
(`samples.jsonl`, `summary.json`, `summary.md`, per-process table), with the
intermediate after pairs in `after-final1`/`after-final2` and
`after-intermediate1`/`after-intermediate2`. Those directories are under the
ignored `out/` tree; the numbers above are the committed record.

The ticket's 614.5 MB reference (`out/mem-baseline.md`) is the installed-package
session with 10 processes. This ticket measures the packaged dev build, which
starts 12 processes, so that figure is not the before sample and is not used as
the comparator.

## Bracket 2 — ASTRA-0022 as amended (2026-11-25, BuildID `20261125133840`)

Same method as above: fresh profile, homepage, untouched, one sample per second
for 60 s, process tree summed with no shared-page deduplication; private WS is
the headline and working set and commit are reported separately and never mixed.
Three clean sessions per side, run with the same runner on 2026-11-25.

Caveat: the amendment changes only JS — `SidebarController`'s entry points,
`gUIDensity`'s observer and the engine AI guards — so **the before side is the
same built binary with the pre-amendment JS restored into the dist**, not a
second engine build. It measures the amended JS in place.

| side | private WS MB (headline) | working set MB | commit MB |
|---|---:|---:|---:|
| before, median of 3 | 463.3 | 913.4 | 608.0 |
| after, median of 3 | 466.15 | 916.7 | 610.15 |
| delta | **+2.85** | +3.3 | +2.15 |

The before range is 13.1 MB and the after range 28.95 MB. The delta is inside
the session spread and in the direction of noise, so this bracket makes **no
memory claim** in either direction. What it records is that making the
suppression structural (every entry point refused, no lazy path) did not cost
measurably more at idle than removing the two startup dispatches alone.

## Reading the delta

The deltas are within the observed session spread, in the direction of noise.
They must not be read as the cost of the suppressed surfaces. What the change
actually removes is the `SidebarController` state object, its five observer
registrations and its MutationObserver/ResizeObserver, the
`sidebar-main`/`sidebar-panel-header` custom elements and their Lit components,
the `gUIDensity` MutationObserver on `#sidebar-container`, and `AIWindow`'s
Places listener, observer-service and pref listeners,
`SmartWindowTelemetry.init()` and model-data load. It is not a claim about how
much *fully opening* either surface costs, because neither is initialised.
