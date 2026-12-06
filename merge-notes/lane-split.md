# Lane split (#25 / kyoiske/astra#23) — merge notes

## Shared files this lane had to touch

- `overlay/astra/jar.mn` — the HOST API block is generated from the filesystem
  (`node tools/stage-host-jar.mjs`). Adding `host/SplitAdapter.sys.mjs` required
  regenerating it; the only change is one sorted line. Re-running the generator
  on the merged tree is a no-op when no other host module was added.
- `tests/contract/native_surfaces.mjs` — two checks added, described below.

## What was extracted

- New `overlay/astra/host/SplitAdapter.sys.mjs` is now the only module that
  names the engine's split-view API: `gBrowser.addTabSplitView()`,
  `TabSplitView.unsplitTabs()`, `tab.splitview`, the wrapper's `tabs`/`panels`,
  the `tabpanels.splitViewSplitter` node, the split membership events, and the
  `width` attribute the engine uses for pane sizes. The upstream dependency is
  named in its header.
- `overlay/astra/host/SplitView.sys.mjs` keeps every policy/share/resizer/
  arrangement behaviour and now talks only to that adapter. No Host API route,
  payload, pref or engine behaviour changed.

## Remaining engine-method reference outside the adapter

`overlay/astra/host/Content.sys.mjs` (owned by lane #21, must not be touched
here) still takes splits apart for the `split.restore` preference at ~line 2000:

```js
for (const splitview of gb.splitViews ?? []) {
  splitview.unsplitTabs("astra_setting");
}
```

That is the one remaining `unsplitTabs` call outside the adapter. Routing it
through `splitViewsOf(gb)` + `unsplitView(view, "astra_setting")` from
`SplitAdapter.sys.mjs` is a one-line import swap for lane #21 / the merge
captain. Until then the static contract check guards `addTabSplitView` only;
once that swap lands the check can be widened to `unsplitTabs` and `splitview`
as well. No behaviour change is needed — the adapter helpers call the engine
exactly as the inline code does.

## Deferred to the merge captain

- `tools/marionette-probe/split-view-probe.py` is byte-identical (git diff
  empty); it must be run unchanged against the packaged dev build, 30/30.
- `docs/astra/STATE.md` / `DECISIONS.md`: this lane does not edit `docs/astra`.
  U-9 stays until the live probe passes; no `D-nn` row is needed for a pure
  extraction (D-45 already records the engine split as the source of truth).
