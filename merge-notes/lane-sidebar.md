# Lane sidebar (#18/#16): merge notes

## Shared files this lane did not edit

`docs/astra/STATE.md` and `docs/astra/DECISIONS.md` are outside this lane's
files. D-66's "record the change" rule is deferred to the merge captain: the
only doc need is a STATE row naming `ui/app/src/session/sidebar-store.ts`
(`sidebar.state` + `sidebar.mode` mirror) as the D-65 persistence path, and the
new probe below. No wire type, route or schema changed.

## Register the new live probe

The probe is written but not registered, because both launchers are shared
files:

`tools/perf/full-suite.ps1` (inside the `$PROBES` table, after
`"sidebar_card_head"`):

```powershell
"sidebar_restart" = "tools/marionette-probe/sidebar-restart-probe.py"
```

`tools/perf/full-suite.sh` (inside the probe list, after `sidebar_card_head`):

```bash
"sidebar_restart:tools/marionette-probe/sidebar-restart-probe.py"
```

Register it only after the captain's live run is green; the probe is written
as code and was not run in this lane (single-tenant port 2828 / D:\astra-build).
