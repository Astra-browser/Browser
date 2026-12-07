# Production implementation roadmap

The prototype demonstrates a proposed interface using synthetic data. Production migration would preserve Astra-owned chrome and the existing host-to-Gecko routes.

| Proposed surface | Existing seam | Migration and risk |
| --- | --- | --- |
| Stable sidebar, grouped tabs and width | `ui/app/src/features/sidebar`, `features/tabs`, `session/sidebar-mode.svelte.ts`, and `domain/tabs` | Start with sidebar and row geometry. Retain per-window identity, active-tab projection, order, close and reopen paths. Probe native stage docking and hidden-sidebar keyboard focus. |
| Visible Space and Profile | `features/sidebar`, Spaces/Profile settings, Windows and Profiles host modules | Reuse the actual model for switching. Probe container and private boundaries, pinned grouping, restoration after switching, and independent windows. Keep Window controls in the platform-owned layout. |
| Address and page toolbar | `features/address`, `features/omnibox`, `app/browser/Shell.svelte`, and Navigation host module | Move geometry after validating keyboard and pointer paths. Measure content occlusion in compact, fullscreen, split and high-DPI windows. Preserve page identity and the command table. |
| Searchable commands | `domain/ui-commands`, `shared/ipc`, and host Commands/Keymap | Index the real discoverable commands by scope and enabled state. Search owned tab models without caching private content. Use existing keymap conventions and record conflicting commands. |
| Library, saved pages and Notes | `domain/surface/surfaces.ts`, `features/library`, `features/history`, `features/bookmarks`, `features/downloads`, `features/notes` and `features/tasks` | Keep full pages and panel paths. First validate the named Library entry and direct Downloads route. Use Places, Downloads and owned stores for all real rows and recovery. |
| Focus, overlays and state transitions | `features/menus`, `features/dialogs`, shared Disclosure and Dialog, and shell overlay positions | Preserve the invoking control, ownership and teardown. Test app iframe and Gecko content crossings, platform pickers, forced colors, and zoom. Verify every existing context menu still reaches Astra's route. |
| Appearance | `features/settings/components/appearance`, shared theme tokens, shell window materials | Migrate semantic roles independently from new geometry. Validate light, dark, custom and high contrast on Windows and Linux. Collect performance before adding expensive composition effects. |

## Order and gates

1. Review the standalone prototype with people who use different input and accessibility modes. Compare stable list, project, and search variants using the same fixtures. Retest label placement and narrow layout before freezing tokens.
2. Land sidebar geometry and identity in one production increment. Run state and brand gates, contract and unit tests, and packaged Marionette checks for single and multi-window interaction.
3. Land command and Library changes through the existing IPC seams. Extend generated bindings, route tables and contract tests if a wire change is needed and record the decision in project state.
4. Migrate appearance and secondary tools in small increments. Track every release-blocking gap in the existing scope and compare Windows and Linux latency, frame paint, memory, startup, DPI and keyboard behavior.

Projects in the standalone model are an exploratory association of sample tabs and links. Determine their production relationship to the Work feature flag and existing stores before specifying a new engine-facing type.
