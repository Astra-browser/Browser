/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Typed callers for the native-surface commands added after the generated
// binding snapshot. Every name here is routed in
// `ui/packages/bridge/src/host-transport.ts` and asserted by
// `tests/contract/native_surfaces.mjs`, so an un-routed call fails a test
// rather than becoming a silent `unknown_command` in the app.

import { invoke } from "@tauri-apps/api/core";

export interface SplitOpenView {
  split?: boolean;
  opened?: boolean;
  members?: string[];
  panes?: number;
  astra_tab_id?: string;
  placement?: string;
  accepted?: boolean;
  reason?: string;
  restored?: boolean;
}

export interface SplitArrangement {
  id: string;
  name: string;
  space_id: string;
  ratio: number;
  panes: Array<{ url: string; title: string }>;
  created_at: number;
}

export interface SplitArrangementList {
  version: number;
  arrangements: SplitArrangement[];
}

/** Fire-and-forget intent: the native projection is the confirmation. */
const fire = (task: Promise<unknown>) => void task.catch(() => {});

export const splitOpenUrl = (url: string, placement: "left" | "right" = "right", pane = "") =>
  invoke<SplitOpenView>("split_open_url", { url, mode: "split", placement, pane });

/** Split two named tabs. `source` stays the pane in front; `other` joins. */
export const splitOpen = (source: string, other: string) =>
  invoke<SplitOpenView>("tabs_split", { source, other });

/** End the split that owns `id`, even when another tab is in front. */
export const splitUnsplit = (id: string) => invoke<SplitOpenView>("tabs_unsplit", { id });

export const splitReplace = (pane: string, other: string) =>
  invoke<SplitOpenView>("split_replace", { pane, other });

export const splitReplaceUrl = (pane: string, url: string) =>
  invoke<SplitOpenView>("split_replace", { pane, url });

export const splitSaveArrangement = (name: string) =>
  invoke<{ saved: boolean; arrangement: SplitArrangement }>("split_bookmark_save", { name });

export const splitArrangements = () => invoke<SplitArrangementList>("split_bookmark_list", {});

export const splitRestoreArrangement = (id: string) =>
  invoke<SplitOpenView>("split_bookmark_restore", { id });

export const splitDeleteArrangement = (id: string) => fire(invoke("split_bookmark_delete", { id }));

// --- Peek ------------------------------------------------------------------

export interface PeekView {
  id: string;
  tab_id: string;
  url: string;
  title: string;
  space_id: string;
  source: string;
  private: boolean;
  captured_at: number;
  image: string | null;
  thumbnail: string | null;
}

export interface PeekConfig {
  enabled: boolean;
  trigger: string;
  delay: number;
  size: string;
  position: string;
  scale: number;
  restore: boolean;
  closeOnLeave: boolean;
  showUrl: boolean;
  showTitle: boolean;
}

export interface PeekState {
  peeks: PeekView[];
  config: PeekConfig;
  private?: boolean;
}

export const peekOpen = (target: {
  tab_id?: string;
  url?: string;
  title?: string;
  source?: string;
}) => invoke<{ id: string; peek: PeekView }>("peek_open", target);

export const peekClose = (id: string) => invoke("peek_close", { id });
export const peekCloseAll = () => invoke("peek_close_all", {});
export const peekCapture = (id: string) => invoke("peek_capture", { id });
export const peekList = () => invoke<PeekState>("peek_list", {});
export const peekOpenTab = (id: string) => invoke("peek_open_tab", { id });
export const peekOpenSplit = (id: string) => invoke("peek_open_split", { id });
export const peekRestore = () => invoke<{ restored: number }>("peek_restore", {});
export const peekConfigure = (config: Partial<PeekConfig>) =>
  invoke<{ config: PeekConfig }>("peek_configure", { config });

// --- Space isolation -------------------------------------------------------

export interface SpaceHistoryStatus {
  space_id: string;
  entries: number;
  total: number;
  scope: string;
}

/** Status answers either the count or a failure envelope; see the clear type. */
export type SpaceHistoryStatusReply =
  SpaceHistoryStatus | { error: { code: string; message: string } };

export const spaceHistoryStatus = (spaceId = "") =>
  invoke<SpaceHistoryStatusReply>("space_history_status", { spaceId });

/**
 * The clear answers either a completed deletion or a failure envelope. The two
 * are a union so a caller cannot read `cleared` off a failure: the host answers
 * `error` when the index was emptied but Places removal did not complete.
 */
export type SpaceHistoryClearReply =
  | { cleared: number; removed: number; space_id: string }
  | { error: { code: string; message: string } };

export const spaceHistoryClear = (spaceId = "") =>
  invoke<SpaceHistoryClearReply>("space_history_clear", {
    spaceId,
  });

export interface SpaceExtensionView {
  id: string;
  name: string;
  version: string;
  icon: string | null;
  enabled: boolean;
  assigned: boolean;
  can_toggle: boolean;
}

export const spaceExtensions = (spaceId = "") =>
  invoke<{ space_id: string; per_space: boolean; extensions: SpaceExtensionView[] }>(
    "space_extensions_list",
    { spaceId },
  );

export const setSpaceExtension = (spaceId: string, id: string, enabled: boolean) =>
  invoke("space_extensions_assign", { spaceId, id, enabled });

export const copySpaceExtensions = (fromSpace: string, toSpace: string) =>
  invoke("space_extensions_copy", { fromSpace, toSpace });

export interface NativeTabGroupView {
  id: string;
  label: string;
  color: string | null;
  collapsed: boolean;
  members: string[];
}

export const createTabGroup = (id: string, label = "") =>
  invoke<{ created: boolean; group: NativeTabGroupView }>("tab_group_create", { id, label });

export const collapseTabGroup = (groupId: string, collapsed: boolean) =>
  invoke("tab_group_collapse", { groupId, collapsed });

export const ungroupTabs = (groupId: string) => invoke("tab_group_ungroup", { groupId });

export const cloneTabToSpace = (
  id: string,
  space: string,
  includeHistory = false,
  background = true,
) =>
  invoke<{ cloned: boolean; astra_tab_id: string; space_id: string; url: string }>(
    "tabs_clone_to_space",
    { id, space, includeHistory, background },
  );

// --- Group unload ----------------------------------------------------------

/** The host's answer for one Space unload. */
export interface GroupUnloadResult {
  scope: { space_id: string | null; window_id: string };
  considered: number;
  unloaded: string[];
  kept: Array<{ id: string; reason: string }>;
  unavailable: boolean;
}

export const unloadGroup = (scope: { spaceId?: string | null; windowId?: string | null }) =>
  invoke<GroupUnloadResult>("tabs_unload_scope", scope);

// --- Session history -------------------------------------------------------

/** The pages behind and ahead of a tab, as the engine kept them. */
export interface TabHistoryView {
  index: number;
  entries: Array<{ url: string; title: string }>;
}

export const tabHistory = (id: string) => invoke<TabHistoryView>("tabs_history", { id });

export const tabHistoryGo = (id: string, index: number) =>
  invoke<{ astra_tab_id: string; moved: boolean; index?: number; url?: string }>(
    "tabs_history_go",
    {
      id,
      index,
    },
  );

// --- Per-tab usage ---------------------------------------------------------

/** One tab's share of the content processes that serve it. */
export interface PerformanceTabUsage {
  astra_tab_id: string;
  title: string;
  url: string;
  private: boolean;
  memory_bytes: number;
  /** Fraction of total CPU capacity; one full core is 1 / cpu_count. */
  cpu: number;
  /** False when the tab has no content process (discarded, extension page). */
  measured: boolean;
}

/** The current window's measured usage. */
export interface PerformanceUsageView {
  running: boolean;
  failure: string | null;
  sampled_at: number | null;
  cpu_count: number;
  total_content_bytes: number;
  pressure: "none" | "moderate" | "critical";
  tabs: PerformanceTabUsage[];
  gpu: { memory_bytes: number; cpu: number } | null;
  history_length: number;
}

export const performanceSampleStart = () =>
  invoke<{ running: boolean; subscribers: number; subscription: string }>(
    "performance_sample_start",
    {},
  );

export const performanceSampleStop = (subscription: string) =>
  invoke<{ running: boolean; subscribers: number; released: boolean }>("performance_sample_stop", {
    subscription,
  });

export const performanceUsage = (subscription: string) =>
  invoke<PerformanceUsageView>("performance_usage", { subscription });
