# Sidebar and home refinements

- [x] Remove the duplicate Spaces dock entry and increase icon spacing.
- [x] Reveal theme changes from the theme button, respecting reduced motion.
- [x] Verify website color-scheme propagation without losing unsaved page state.
- [x] Add bounded resize feedback at both sidebar limits.
- [x] Move home customization to the bottom-right.
- [x] Home context menu: Save As, Screenshot, Inspect, all owned by Astra.
- [x] Sidebar context menu: Reload Selected, Select All Tabs, Reopen Closed Tab.
- [x] Tab context menu: new above/below, reload, mute, pin, unload, duplicate.
- [x] Move submenu: new window, start, and existing space destinations.
- [x] Close tab and close matching duplicate tabs.
- [x] Component/contract verification and packaged native interaction probe.

The home inspector shows the actual DOM and computed styles. It is scoped to
the home surface rather than opening Firefox's developer-tools window.
Website appearance follows `prefers-color-scheme`; websites that ignore that
preference retain their own appearance. No forced reload discards drafts.

Evidence: `out/home-sidebar-live.log` (56 Windows checks),
`out/home-sidebar-components.log` (36 component tests),
`out/home-sidebar-selection.log` (three selection tests),
`out/home-sidebar-shell-all.log` (104 shell tests), and
`out/home-sidebar-contracts.log` (83 passed suites, one existing fixture skip).
Native export tests substitute the OS file chooser's result; PNG encoding,
filesystem writes, and Gecko HTML persistence run normally.
