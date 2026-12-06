# Lane print (U-5) — merge notes

- No wire addition was needed. `page.print` was already a command id on the
  existing `run_command` route, and the keymap already binds Ctrl/Cmd+P. No
  `proto.ts`, `types.ts`, `manifest.ts`, bindings or contract shape changed.
- Docs updates normally required by the root `AGENTS.md` (a `STATE.md` U-5
  evidence row) are deferred to the merge captain: this lane does not own
  `docs/astra/**`.
- One stale refusal remains outside this lane's files:
  `ui/shell/src/content-menu.js` `case "page.print"` still returns
  `{ accepted: false, reason: "unavailable" }`. It is unreachable today because
  `buildItems()` adds no Print row to the page context menu, and the Astra menu
  added here calls the host command directly. The captain should delete or
  re-route that case when the page context menu gains a Print row.
- The probe row opens the preview from the real Astra menu button, then proves
  the print-to-PDF output through `PrintUtils.getPrintSettings("Mozilla Save to
  PDF")` + `browsingContext.print()` rather than driving the preview's file
  picker (a native platform surface that has no deterministic test path). The
  captain's live manual pass should also use the preview's own "Save to PDF"
  destination.
