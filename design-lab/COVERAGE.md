# Coverage

[Source-discovered feature inventory](audit/surface-inventory.json) · [Interaction inventory](audit/interaction-inventory.json) · [State inventory](audit/state-inventory.json) · [Runtime details and control bounds](audit/runtime-evidence.json)

The inventory covers 39 feature directories and indexes 417 Svelte components. The live capture run observed 38 states. Work was the sole unmounted page attempt and the package's build record lists its flag as off.

| Area | What the baseline can establish | Open coverage |
| --- | --- | --- |
| Windows chrome | Packaged host boot, desktop paint, light and dark, default and compact windows, fullscreen enter/leave | Window actions, scaling sweep, loading and offline |
| Navigation | New tab, address focus, loopback HTTP navigation | Remote suggestions, history traversal, Find, page zoom, Reader and PDF |
| Sidebar | Default view, tab context commands, resize affordance | Drag reorder, sleeping and audio states, hover reveal, large collections, workspace persistence |
| Pages | Stage opens through host commands, with a screenshot for each mounted page | User-visible entry paths, populated and error states, deep operations |
| Settings | General plus individually observed sections in the evidence index | Every control change, import/export file round trip, native update states |
| Profiles and onboarding | First-run welcome and start. Host-level switching, per-profile cookie isolation, and restoration of the selected synthetic tab. | Sidebar profile trigger, complete onboarding, private persistence, and crash recovery |
| Menus and dialogs | Tab context, sidebar options, Spaces, Site information and Sleeping tabs in the synthetic profile | Submenus, page/link/image/selection contexts, permission decisions, passkeys, keyboard traversal and restoration |
| Work | Package metadata marks Work off | Work-enabled behavior and project tooling require an enabled build |
| Accessibility | Control labels and bounds, Ctrl+L on the packaged build | Narrator/NVDA pass, scaling, forced colors, full keyboard order and contrast |

An observed row establishes the specific state shown or asserted by its probe. **Partially inspected** means the surface has runtime evidence and open states. **Source only** means a feature or component has been located in the checkout. A blocked probe is retained in the raw evidence. It can reflect a product limitation, a mismatched selector, or a prerequisite the harness did not create.
