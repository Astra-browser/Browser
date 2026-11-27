# Lane A (#32) — merge notes

- No change to `ui/packages/bridge/src/manifest.ts` was needed.
- Docs updates normally required by the root `AGENTS.md` ("record the change in
  `STATE.md` and a `D-nn` row") are deferred to Lane C / the merge captain:
  this lane must not edit `docs/astra/**`.
- The generated-file exclusions in `tools/no-any.mjs` are exact paths, not
  directories:
  - `ui/app/src/shared/ipc/bindings.ts` (Tauri Specta output; frozen).
  - `ui/app/src/shared/i18n/runtime.d.ts` (emitted by `paraglide-js compile`;
    gitignored).
- `bun run typecheck` in `ui/` now runs the workspace typecheck and then
  `node ../tools/no-any.mjs`. `bun run check` does the same after the frame
  check.
