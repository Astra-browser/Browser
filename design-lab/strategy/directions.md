# Design directions

## 1. Spaces with a stable tab list

One visible Space at a time in a resizable sidebar. Its current tab, pinned resources and groups stay in stable positions. Save for later creates a retrievable copy in the Space's Library, with closing as a separate action. Commands search together across actions and content but label and group the result types. This model preserves the installed browser's primary affordance and makes cross-space context and recovery explicit.

## 2. Projects as the first destination

The sidebar opens to named projects and shows tabs, reference links, notes and tasks for the selected project. A project remembers its working view. Unfiled browsing belongs to an Inbox. The approach reduces assembly for structured research. It introduces a filing decision and a second notion of context beside profiles and spaces.

## 3. Search as the first destination

A persistent search field leads the sidebar. The default list is recent pages with the current page anchored. The user filters Pages, Commands or Library and can choose whether search spans all spaces. This model handles exploratory and large sessions well when titles are remembered. Stable ordering and visible access to known tabs require extra care because recency moves items.

| Criterion | Stable list | Project first | Search first |
| --- | --- | --- | --- |
| First use | Familiar tab selection and visible context | Requires explaining projects and Inbox | Requires recognizing when to type or browse |
| Resumption | Recognizable title and group in a named space | Strong when resources have been filed | Strong when title or domain is remembered |
| Narrow window | Visible collapse control with named return | Project view competes with the document | Search can remain usable at narrow width |
| Implementation | Existing tabs, groups, spaces and library surfaces | Requires a project association beyond live tabs | Needs aggregation and ranking across owned stores |
| Risk | Large groups, long titles and saved-item buildup | Up-front filing and ambiguity about identity | Changes to order and inaccessible result keyboard behavior |

## Selected direction

Use the stable list as Astra's default. Keep Projects and Find tabs available as explicit, reversible alternatives in the demonstration. A project view may earn a larger role if people resume structured work faster and correctly distinguish Projects, Spaces and Profiles.

## Decision record

Use page title and domain for recognition. Keep the active row visible while possible. Preserve tab ordering until a person changes it. Expose close, pin, move, and restore as named, keyboard-reachable commands. Give Notes and Downloads a named Library entry alongside search. Use a distinct profile indicator and retain existing native-window placement in any production migration.

[Installed baseline](../audit/findings.md) · [Product and research evidence](../research/competitive-analysis.md)
