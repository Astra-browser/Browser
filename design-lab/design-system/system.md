# Astra prototype design system

## Sidebar and stage

Use a 272 px sidebar at the default desktop width. A separator can move between 220 and 400 px by drag or 16 px keyboard steps. At narrow widths the sidebar becomes an overlay with a persistent return button. Compact mode is an explicit action. Its return control retains an accessible name and visual place.

Keep the new-tab action stable at the top of the tab list. Each row has a 40 px target, a short label, and dedicated space for a trailing menu or close action. Use a left marker and an emphasized label for selection. Keep the entire label accessible when its visual width truncates. Groups use a heading and an expanded state. Drag has a single insertion line, with Move up and Move down in the row's action menu. An offscreen selected tab scrolls into view upon explicit selection.

## Type, color and geometry

Use Segoe UI for desktop controls with system fallbacks and Georgia for the synthetic editorial document. Use 13–14 px for chrome controls, 12 px for supporting context, 16–18 px for panel headings, and a fluid serif heading in the simulated document. Preserve inherited text scaling and use regular line height for script coverage.

Apply the warm paper neutrals to chrome and blue-gray to boundaries where the content surface meets the toolbar. Use a restrained evergreen accent on primary and selected states. Solid fills keep contrast predictable. Dark and high-contrast themes retain the same geometry and selected-state marker. Avoid applying chrome colors to the simulated website by default, but support system forced colors on both surfaces.

Use 4, 8, 12, 16, 24 and 32 px increments. Horizontal hairlines divide stable regions. Buttons use 6–9 px radii and dialogs use 14 px. Use consistent 16–18 px stroke icons with a visible label on high-ambiguity actions. The border and text carry button states along with color.

## Interactions

| Component | States, input and focus |
| --- | --- |
| Address | Labelled text input, persistent enough to reconstruct the current route. Ctrl+L and F6 select text. Enter commits. Esc restores page title/address and dismisses suggestions. |
| Sidebar row | Default, hover, active, focus, group, pinned, drag target. Arrow keys and Home/End move in the tab list. Enter activates. Use a named action for every pointer-only move. |
| Palette | A modal dialog with search, labelled results and Return to run the current result. Arrow keys move between results. Escape returns focus to its invoker. Empty results show the entered query and an exit. |
| Menu | Labelled trigger, anchored width, viewport clamping, Escape dismissal, and focus return. Secondary actions appear in an explicit submenu. |
| Dialog | Visible title and close control, focus trapped by the platform dialog, Escape dismisses and returns focus. Confirmation targets name the affected resource. |
| Library | History, Bookmarks and Downloads use the same metadata rows with titles and dates. Notes and Tasks use a labelled input and explicit save or complete action. Projects show deliberately linked material. |
| Feedback | Status region announces user actions. Undo sits beside its outcome. A persistent restore command works after feedback disappears. |
| Settings | Section or panel headings identify context while the document stays intact. Theme, density, motion, and seeded tab count have immediate, local effect. |
| Tooltip | Only supplemental labels. Keep task-critical labels available on focus and through accessible names. |

## Motion and accessibility

Use 90 ms for control feedback and 140 ms for short opacity or 4 px position changes in transient surfaces. Move focus synchronously with the state change. Keep tab selection, menu activation and drag placement immediate. A reduced-motion setting and the system media query remove these transitions. A fixed viewport and explicit user action control sidebar resizing.

Record keyboard traversal, Escape return, text and control contrast, 24 px minimum targets where applicable, and overlap at narrow sizes. Treat automated metric checks as a subset of WCAG 2.2 AA evidence. A screen-reader and native Windows forced-colors pass remains an independent validation step.
