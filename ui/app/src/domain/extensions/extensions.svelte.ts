import type {
  ExtensionActionFailedView,
  ExtensionActionShortcutView,
  ExtensionActionFailure,
  ExtensionActionView,
  ExtensionActionsView,
} from "$shared/ipc/bindings";
import { SvelteSet } from "svelte/reactivity";
import { commands } from "$shared/ipc/bindings";
import { events } from "$shared/ipc/native-events";
import { isPageTabId } from "$domain/surface";
import {
  ExtensionActionShortcutProjectionModel,
  ExtensionProjectionModel,
  failureForContext,
} from "./action-model";
import { createSlice } from "$shared/lib/lifecycle";
export { chromeStoreListingId, isChromeStoreListing } from "./store-listing";

const NOTICE_LIFETIME_MS = 5_000;
const ACTION_SHORTCUT_LIFETIME_MS = 1_000;

const model = new ExtensionProjectionModel();
const shortcutModel = new ExtensionActionShortcutProjectionModel();
let state = $state.raw<ExtensionActionsView>(model.actions);
let shortcutState = $state.raw<ExtensionActionShortcutView | null>(shortcutModel.view);
type VisibleFailure = Omit<ExtensionActionFailedView, "projection_revision"> & {
  projectionRevision?: string | undefined;
};
let failure = $state.raw<VisibleFailure | null>(null);
const invoking = new SvelteSet<string>();

let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let shortcutTimer: ReturnType<typeof setTimeout> | null = null;

type Unlisten = () => void;

export const failureReason = (profileId: string | null, tabId: string | null) =>
  failureForContext(failure, profileId, tabId);
export const isInvoking = (installId: string) => invoking.has(installId);
export const actionShortcut = (profileId: string | null, tabId: string | null) =>
  shortcutState !== null && shortcutState.profile_id === profileId && shortcutState.tab_id === tabId
    ? shortcutState
    : null;
export const consumeActionShortcut = (revision: string) => {
  const consumed = shortcutModel.consume(revision);
  if (consumed) {
    if (shortcutTimer !== null) clearTimeout(shortcutTimer);
    shortcutTimer = null;
    shortcutState = shortcutModel.view;
  }
  return consumed;
};

export function activeActions(profileId: string | null, tabId: string | null) {
  return pickActions(state, profileId, tabId, tabId !== null && isPageTabId(tabId));
}

/**
 * The actions a click would invoke in this window. An Astra page (settings,
 * extensions) is drawn over the native tab the engine still has selected, so
 * that tab's actions are the live ones while the page is in front.
 */
export function pickActions(
  view: ExtensionActionsView,
  profileId: string | null,
  tabId: string | null,
  pageTab: boolean,
) {
  if (profileId === null || tabId === null || view.profile_id !== profileId) return [];
  if (view.tab_id === tabId) return view.actions;
  return pageTab ? view.actions : [];
}

function clearVisibleFailure() {
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = null;
  failure = null;
}

function publishFailure(
  reason: ExtensionActionFailure,
  profileId: string,
  tabId: string,
  revision?: string,
) {
  failure = { reason, profile_id: profileId, tab_id: tabId, projectionRevision: revision };
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  const generation = slice.current();
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    if (!slice.isCurrent(generation)) return;
    if (revision !== undefined) model.clearFailure(revision);
    failure = null;
  }, NOTICE_LIFETIME_MS);
}

async function resolveListeners(promises: readonly Promise<Unlisten>[]): Promise<Unlisten[]> {
  const results = await Promise.allSettled(promises);
  const listeners: Unlisten[] = [];
  let failed = false;
  let failureReason: unknown;
  for (const result of results) {
    if (result.status === "fulfilled") listeners.push(result.value);
    else if (!failed) {
      failed = true;
      failureReason = result.reason;
    }
  }
  if (failed) {
    for (const stop of listeners) stop();
    throw failureReason;
  }
  return listeners;
}

export const slice = createSlice({
  async register({ isCurrent, attach }) {
    const listeners = await resolveListeners([
      events.extensionActionsChanged.listen((event) => {
        if (!isCurrent() || !model.applyActions(event.payload)) return;
        state = model.actions;
        shortcutModel.observeContextRevision(model.revision);
        shortcutState = shortcutModel.view;
        if (shortcutState === null && shortcutTimer !== null) {
          clearTimeout(shortcutTimer);
          shortcutTimer = null;
        }
        clearVisibleFailure();
      }),
      events.extensionActionFailed.listen((event) => {
        if (!isCurrent() || !model.applyFailure(event.payload)) return;
        shortcutModel.observeContextRevision(model.revision);
        shortcutState = shortcutModel.view;
        if (shortcutState === null && shortcutTimer !== null) {
          clearTimeout(shortcutTimer);
          shortcutTimer = null;
        }
        publishFailure(
          event.payload.reason,
          event.payload.profile_id,
          event.payload.tab_id,
          event.payload.projection_revision,
        );
      }),
      events.extensionActionShortcut.listen((event) => {
        if (!isCurrent() || !shortcutModel.apply(event.payload, model.revision)) return;
        shortcutState = shortcutModel.view;
        if (shortcutTimer !== null) clearTimeout(shortcutTimer);
        const revision = event.payload.projection_revision;
        shortcutTimer = setTimeout(() => {
          shortcutTimer = null;
          if (!isCurrent() || !shortcutModel.consume(revision)) return;
          shortcutState = shortcutModel.view;
        }, ACTION_SHORTCUT_LIFETIME_MS);
      }),
    ]);
    if (!isCurrent()) {
      for (const stop of listeners) stop();
      return;
    }
    attach(() => {
      for (const stop of listeners) stop();
    });
  },
  reset() {
    if (noticeTimer !== null) clearTimeout(noticeTimer);
    noticeTimer = null;
    if (shortcutTimer !== null) clearTimeout(shortcutTimer);
    shortcutTimer = null;
    invoking.clear();
    shortcutModel.clear();
    shortcutState = shortcutModel.view;
    failure = null;
  },
});

export const init = () => slice.init();
export const dispose = () => slice.dispose();

export async function invoke(
  profileId: string,
  tabId: string,
  action: ExtensionActionView,
  anchor: DOMRect,
): Promise<void> {
  const key = action.runtime.install_id;
  if (!action.enabled || invoking.has(key)) return;
  invoking.add(key);
  try {
    const admission = await commands.extensionActionInvoke(
      profileId,
      action.runtime.install_id,
      action.runtime.generation,
      action.revision,
      anchor.left,
      anchor.top,
      anchor.width,
      anchor.height,
    );
    if (!admission.accepted) publishFailure("invalid_request", profileId, tabId);
  } catch {
    publishFailure("native_admission_failed", profileId, tabId);
  } finally {
    invoking.delete(key);
  }
}
