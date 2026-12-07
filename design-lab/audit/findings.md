# Installed-browser baseline

The headed probe passed ten assertions on Astra 0.2.770 with Gecko 160.0.1. It confirmed host-mode boot and relay, an app frame and sidebar, a tab row and address field, no startup console errors in the captured sample, no app alert, and a painted desktop capture matching the 1.25 device-pixel ratio. [Boot snapshot](boot/snap.json) · [Desktop capture](boot/window.png)

The dedicated keyboard probe passed 17 assertions, including restoring the closed loopback tab with Ctrl+Shift+T, focus and a drawn focus ring after F6, and address focus after Ctrl+L. The state checker and the first-run, registry and keymap contract suites passed with 55, 27 and 72 assertions respectively. Brand lint reported five pre-existing matches in imported session notes.

Follow-up live probes passed for [Downloads history](probes/downloads-history.txt) (10 checks), [fullscreen](probes/fullscreen.txt) (12 checks), and [split view](probes/split-view.txt) (33 checks). The [profile switching probe](probes/profiles-switch.txt) passed storage and session isolation through the host. Its sidebar trigger was unavailable, so the stored evidence covers the host fallback. The [sidebar recording](recordings/AST-sidebar-sidebar-toggle-system-compact.webm) samples the actual collapse transition.

## Navigation map

1. Start a synthetic window. The upper-left panel contains Back, Forward, Reload, Home, Print, Sidebar options, and Toggle sidebar.
2. Press **Ctrl+T** and **Ctrl+L**, enter a loopback URL, and press **Enter**. The sidebar keeps the address and selected tab visible beside the document. Plain HTTP exposes a distinct connection warning.
3. Right-click a tab in the sidebar. The captured menu offers New Tab, Duplicate Tab, Add to Essentials, Open in Split View, Group with This Tab, and Close Tab.
4. The utility row contains Media, Downloads, Gallery, Notes, All Spaces, Sleeping tabs, Extensions, and appearance. The bottom of the sidebar offers the profile/tools entry and an Essentials drop target.
5. History, Downloads, Gallery, Extensions, Notes, Tasks, Time, Source, and Settings have distinct registry entries and mounted in the installed build when invoked through the host. User entry paths are covered only where the interaction inventory records them.

[Fixture screenshot](screenshots/AST-navigation-fixture-loaded-system-1266.png) · [Tab menu screenshot](screenshots/AST-menus-tab-context-system-1266.png) · [Registry](../../ui/app/src/domain/surface/surfaces.ts)

## Design opportunities

- The persistent sidebar anchors the document and preserves nearby tabs. Its utility row contains eight visually similar icon targets on the loaded page. Test whether regrouping infrequent controls behind a named Library or Tools entry helps first-time users find Downloads and Notes.
- The sidebar makes active tab state visible with a pale filled row. Test an additional shape or marker for the active tab when the custom theme narrows the difference between row and background colors.
- The command labels in the tab menu mix operations on the selected tab with tab creation. Test a dedicated, always-available New Tab action and reserve row menus for actions whose target is the selected tab.
- The blank Essentials drop target uses plain language. Preserve an equally visible path to save through both pointer and keyboard.

These opportunities are design hypotheses. The baseline records one installed build on one Windows workstation with synthetic data.
