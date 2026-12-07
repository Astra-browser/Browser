# Browser and desktop patterns

Sources were accessed on 2026-12-07. Browser documentation establishes that a pattern is offered on the documented platform. Product pages and release notes cannot establish task completion gains, adoption, accessibility conformance, or the reasons customers leave. This is a documentation comparison.

| Product | Documented model | Astra decision |
| --- | --- | --- |
| Arc | Spaces, pinned tabs, Peek and configurable expiry. Windows release notes include fixes for restoration and unanchored-sidebar discoverability. | Show the context name persistently and test recovery without any expiry timer. [The Browser Company, Arc Windows release notes, 2023–2026](https://resources.arc.net/hc/en-us/articles/22513842649623-Arc-for-Windows-2023-2026-Release-Notes) |
| Zen | Compact mode can reveal hidden bars through an edge or a persistent keyboard toggle. | Supply a labelled return control in the slim layout. Test edge reveal as an additional interaction. [Zen Browser, Compact Mode](https://docs.zen-browser.app/user-manual/compact-mode) |
| Firefox | Vertical rows and collapsible tab groups in each window. | Use visible text and group boundaries. Keep tab selection and group expansion separate. [Mozilla, Vertical Tabs](https://www.firefox.com/en-US/features/vertical-tabs/) |
| Chrome | An optional resizable side strip supports title scanning and a collapsed hover preview. | Let users control width and make title recovery work with focus as well as hover. [Google, Manage tabs in Chrome](https://support.google.com/chrome/answer/2391819) |
| Edge | Vertical tabs, tab grouping and dimmed sleeping state. | Add a textual state for sleep and avoid relying on reduced opacity for meaning. [Microsoft, Vertical tabs](https://explore.microsoft.com/en-us/edge/features/vertical-tabs) |
| Safari | Named Tab Groups shown in the sidebar and a thumbnail overview. | Give each space a short name, keep plain list rows for frequent switches, and reserve previews for comparison. [Apple, Edit and customize Tab Groups in Safari on Mac](https://support.apple.com/en-bh/guide/safari/ibrwd0cea393/mac) |
| Vivaldi | Workspaces contain tab stacks, with visible counts and cross-space movement. | Keep one level of grouping in a space. Expose a named Move command alongside drag. [Vivaldi, Workspaces](https://vivaldi.com/features/workspaces/) |
| Brave | Tabs and its separate utility sidebar can occupy different edges. | Route secondary resources through Library so the browser can preserve one reliable tab edge. [Brave, Vertical Tabs, 2023](https://brave.com/blog/vertical-tabs/) |
| Opera | Vertical tabs are compatible with Tab Islands, Workspaces and pins. | Preserve useful grouping and keep a short, visible vocabulary for the distinction between group and space. [Opera, Customization](https://help.opera.com/en/latest/customization/) |
| Orion | Profile switching lives beside search. App-level separation includes passwords, bookmarks, extensions and history. | Display profile identity separately from the working space and map isolation to the real host. [Kagi, Orion Profiles](https://help.kagi.com/orion/features/profiles.html) |
| Floorp | Current workspaces share tabs across windows of a profile. | Treat whether a switch acts on the current window as a product decision. Astra's scope specifies window-owned models. [Floorp, Workspaces](https://docs.floorp.app/docs/features/workspaces/) |
| SigmaOS | Workspaces, optional separate login profiles, and single-key actions for workspace creation and completion. | Preserve standard modified shortcuts and evaluate a dedicated contextual work list separately. [SigmaOS product tour](https://sigmaos.com/) |

## Desktop interactions

| Product | Pattern and transfer |
| --- | --- |
| Linear | A selection supports keyboard shortcuts, contextual menu and command menu. Provide the same tab actions in a visible row menu and the command launcher. [Linear, Issues](https://linear.app/docs/creating-issues) |
| Raycast | Action Panel provides secondary commands and returns from submenus with Escape. Preserve the command origin through dismissal. [Raycast, Action Panel](https://manual.raycast.com/action-panel) |
| Figma | Searches named actions by keyword. Index familiar verbs such as close, restore and save. [Figma, Use the actions menu](https://help.figma.com/hc/en-us/articles/23570416033943-Use-the-actions-menu-in-Figma-Design) |
| Notion | Sidebar expands nested destinations and exposes contexts. Keep a shallow tab hierarchy because pages already supply a second navigation model. [Notion, Navigate with the sidebar](https://www.notion.com/help/navigate-with-the-sidebar) |
| Things | Projects and the day planning model offer distinct views on one task collection. A task can retain the URL where it was created. [Cultured Code, Things](https://culturedcode.com/things/) |
| Obsidian | Saves and recalls open files, tab arrangement and panel sizes as workspace layouts. Consider a separate layout restoration control after validating tab restoration. [Obsidian, Workspaces](https://obsidian.md/help/plugins/workspaces) |
| VS Code | Profiles store configurations for different work setups. Astra should distinguish browser identity and site storage from merely selecting a visual preference. [Microsoft, VS Code Profiles](https://code.visualstudio.com/docs/configure/profiles) |
| Zed | A palette is a consistent keyboard path for actions that are spread across an editor. Sidebar-first browsing still gives essential actions a persistent path. [Zed, Command Palette](https://zed.dev/docs/command-palette) |

Craft's candidate help URL could not be opened. Superhuman, Finder and Apple Notes still need comparable first-party documentation review.

## Tab overload and preferences

- Chang et al. interviewed ten information workers over two weeks and surveyed 103 people. Keeping tabs open can support reminders and reduce the cost of finding unresolved information again. This evidence motivates a reversible transition from open to saved. It does not give a universal tab-count threshold. [When the Tab Comes Due, CHI 2021](https://joe.cat/images/papers/tabs.pdf)
- Chang et al. evaluated a task-centric browser extension with grouped bundles in a field deployment. The results motivate testing group recall and resumption tasks. The extension and its study population differ from Astra's intended audience. [Tabs.do, UIST 2021](https://lxieyang.github.io/assets/files/pubs/tabsdo-uist-2021/tabsdo-uist-2021.pdf)
- Rutishauser and Fritz report reduced overload for 13 of 28 deployment participants and observed active use of intermediary storage. This is evidence for testing a simple Save for later operation with a visible retrieval path. Higher save activity alone may just move clutter. [University of Zurich, From Tabs to Structures, CHI 2026](https://hasel.dev/from-tabs-to-structures/)
- A Zen request for auto-archive and a thread discussing workspace-specific pins illustrate different preferences about cleanup and scope. Treat the posts as self-selected anecdotes. Test how users recover a closed tab and whether they can predict where a saved page will appear. [Auto-archive request](https://www.reddit.com/r/zen_browser/comments/1yb7cpj/feature_request_native_autoarchive_for_unpinned/) · [Pinned tabs discussion](https://www.reddit.com/r/zen_browser/comments/1fx0xn3/pinned_tab_behavior_is_the_one_thing_keeping_me/)

The reviewed mechanisms converge on visible titles, explicit context, accessible recovery and optional density. The comparison leaves onboarding quality, motion preferences and long-duration comfort open for direct observation.
