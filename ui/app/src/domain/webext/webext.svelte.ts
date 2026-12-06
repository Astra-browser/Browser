import {
  commands,
  type WebExtensionAccessRequestView,
  type WebExtensionPromptView,
  type WebExtensionReview,
  type WebExtensionStoreButtonState,
  type WebExtensionView,
} from "$shared/ipc/bindings";
import { events } from "$shared/ipc/native-events";
import * as notices from "$session/notice.svelte";

let available = $state<boolean | null>(null);
let installed = $state<WebExtensionView[]>([]);
let pendingReview = $state<WebExtensionReview | null>(null);
let installPrompt = $state<WebExtensionPromptView | null>(null);
let answeringPrompt = $state(false);
let preparing = $state(false);
let confirming = $state(false);
// The extension just added, until it has started.
let settling = $state<string | null>(null);
let failure = $state<string | null>(null);
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
// Extensions ask for access one request at a time; later ones wait.
let accessQueue = $state<WebExtensionAccessRequestView[]>([]);
let answering = $state(false);
// An installed extension whose in-page Remove button was clicked; the browser's
// own remove control asks to confirm.
let removalAsked = $state<string | null>(null);
let removalTimer: ReturnType<typeof setTimeout> | undefined;

export const isAvailable = () => available === true;
export const list = () => installed;
export const review = () => pendingReview;
export const prompt = () => installPrompt;
export const isAnsweringPrompt = () => answeringPrompt;
export const isPreparing = () => preparing;
export const isConfirming = () => confirming;
export const isInstalling = () => preparing || confirming || settling !== null;
export const error = () => failure;
export const accessRequest = () => accessQueue[0] ?? null;
export const isAnswering = () => answering;
export const named = (id: string) => installed.find((extension) => extension.id === id) ?? null;
export const byInstall = (install: string) =>
  installed.find((extension) => extension.install_id === install) ?? null;
/** Buttons the address field has room for beside the tray. */
export const MAX_PINNED = 3;
export const pinnedCount = () =>
  installed.filter((extension) => extension.pinned && extension.enabled).length;
export const isRemovalAsked = (id: string) => removalAsked === id;
export const settleRemovalAsk = () => (removalAsked = null);

/** What the store's in-page button shows on the listing `extensionId` in
 * `tabId`; native shows it only on that listing in front. */
export function showStoreButton(
  tabId: string,
  extensionId: string,
  label: (state: WebExtensionStoreButtonState) => string,
): void {
  const state: WebExtensionStoreButtonState =
    named(extensionId) !== null ? "remove" : isInstalling() ? "adding" : "add";
  void commands.webExtensionStoreButton(tabId, extensionId, state, label(state));
}

/** A click on the in-page button starts the same review as the address
 * field's, or asks to confirm removal in the browser's own controls. */
export function listenForStoreClicks(): Promise<() => void> {
  return events.webExtensionStoreClicked.listen(({ payload }) => {
    if (named(payload.extension_id) === null) {
      void prepare(payload.tab_id);
      return;
    }
    removalAsked = payload.extension_id;
    clearTimeout(removalTimer);
    removalTimer = setTimeout(() => (removalAsked = null), 3000);
  });
}

export function listenForAccess(): Promise<() => void> {
  return events.webExtensionAccessRequested.listen((event) => {
    accessQueue = [...accessQueue, event.payload];
    if (named(event.payload.extension_id) === null) void refresh();
  });
}

export function listenForPrompt(): Promise<() => void> {
  return events.webExtensionPromptChanged.listen((event) => {
    installPrompt = event.payload.prompt;
    if (installPrompt === null) answeringPrompt = false;
    // The engine's prompt carries the package's real permissions; it
    // replaces the pre-install sheet instead of stacking over it.
    else pendingReview = null;
  });
}

export async function answerPrompt(
  accept: boolean,
  privateWindows = false,
  technicalData = true,
): Promise<void> {
  const current = installPrompt;
  if (current === null || answeringPrompt) return;
  answeringPrompt = true;
  try {
    const result = await commands.webExtensionAnswerPrompt(
      current.prompt_id,
      accept,
      privateWindows,
      technicalData,
    );
    if (result.status !== "ok") failure = result.error;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    if (installPrompt?.prompt_id === current.prompt_id) installPrompt = null;
    answeringPrompt = false;
    await refresh();
  }
}

export async function answerAccess(allowed: boolean): Promise<void> {
  const current = accessQueue[0];
  if (current === undefined || answering) return;
  answering = true;
  try {
    const result = await commands.webExtensionAnswerAccess(current, allowed);
    if (result.status !== "ok") failure = result.error;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    accessQueue = accessQueue.slice(1);
    answering = false;
  }
}

let listed = 0;

export async function refresh(): Promise<void> {
  const epoch = ++listed;
  const result = await commands.webExtensionList();
  if (epoch !== listed) return;
  if (result.status === "ok") {
    available = true;
    installed = Array.isArray(result.data) ? result.data : [];
    if (settling !== null && named(settling)?.state !== "starting") settling = null;
    // Extensions start in the background after a change; follow them until
    // every one has settled.
    clearTimeout(refreshTimer);
    if (installed.some((extension) => extension.state === "starting")) {
      refreshTimer = setTimeout(() => void refresh(), 600);
    }
  } else {
    settling = null;
    if (available === null) available = false;
  }
}

type Reviewed =
  { status: "ok"; data: WebExtensionReview | null } | { status: "error"; error: string };

// Every way of installing ends in the same review; one runs at a time.
async function reviewing(request: () => Promise<Reviewed>): Promise<void> {
  if (preparing) return;
  preparing = true;
  failure = null;
  try {
    const result = await request();
    if (result.status === "ok") {
      pendingReview = result.data;
      failure = null;
    } else failure = result.error;
  } catch (error) {
    // A thrown bridge command must not leave the install menu disabled.
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    preparing = false;
  }
}

export const prepare = (tabId: string) => reviewing(() => commands.webExtensionPrepare(tabId));
export const chooseFile = (folder: boolean) =>
  reviewing(() => commands.webExtensionChooseFile(folder));
const prepareFile = (path: string) => reviewing(() => commands.webExtensionPrepareFile(path));
export const reviewUpdate = (id: string) => reviewing(() => commands.webExtensionReviewUpdate(id));

export function listenForDrops(accept: () => boolean = () => true): Promise<() => void> {
  return events.webExtensionDropped.listen((event) => {
    if (accept()) void prepareFile(event.payload);
  });
}

export async function confirm(
  reviewId: string,
  privateWindows = false,
  technicalData = true,
): Promise<void> {
  const current = pendingReview;
  if (current === null || current.review_id !== reviewId || confirming) return;
  confirming = true;
  try {
    const result = await commands.webExtensionConfirm(
      current.id,
      current.review_id,
      privateWindows,
      technicalData,
    );
    if (result.status === "ok") {
      const disabled = result.data?.disabled === true;
      const warning = disabled
        ? result.data?.grants_may_remain
          ? "The extension was installed but is disabled. Some newly granted permissions could not be removed."
          : "The extension was installed but is disabled."
        : null;
      if (warning !== null) notices.show(warning, "data");
      if (pendingReview?.review_id === current.review_id) {
        pendingReview = null;
        failure = warning;
      }
      settling = disabled ? null : current.id;
      await refresh();
    } else if (pendingReview?.review_id === current.review_id) {
      failure = result.error;
    }
  } catch (error) {
    if (pendingReview?.review_id === current.review_id) {
      failure = error instanceof Error ? error.message : String(error);
    }
  } finally {
    confirming = false;
  }
}

export function cancel(reviewId: string): void {
  if (pendingReview?.review_id !== reviewId || confirming) return;
  pendingReview = null;
  failure = null;
  void commands.webExtensionCancel(reviewId);
}

export async function setEnabled(id: string, enabled: boolean): Promise<void> {
  const result = await commands.webExtensionSetEnabled(id, enabled);
  failure = result.status === "ok" ? null : result.error;
  await refresh();
}

export async function setPinned(id: string, pinned: boolean): Promise<void> {
  if (pinned && pinnedCount() >= MAX_PINNED) return;
  installed = installed.map((extension) =>
    extension.id === id ? { ...extension, pinned } : extension,
  );
  const result = await commands.webExtensionSetPinned(id, pinned);
  if (result.status !== "ok") {
    failure = result.error;
    await refresh();
  }
}

export async function setAccess(id: string, mode: string, sites: string[] = []): Promise<void> {
  const result = await commands.webExtensionSetAccess(id, mode, sites);
  failure = result.status === "ok" ? null : result.error;
  await refresh();
}

export async function openOptions(id: string): Promise<void> {
  const result = await commands.webExtensionOpenOptions(id);
  if (result.status !== "ok") failure = result.error;
}

export async function retry(extension: WebExtensionView): Promise<void> {
  const result = await commands.webExtensionRetry(extension.profile_id, extension.install_id);
  failure = result.status === "ok" ? null : result.error;
  await refresh();
}

export async function uninstall(id: string): Promise<void> {
  const result = await commands.webExtensionUninstall(id);
  failure = result.status === "ok" ? null : result.error;
  await refresh();
}

/** Clear timers and transient flags; the window is going away or remounting. */
export function dispose(): void {
  listed += 1;
  clearTimeout(refreshTimer);
  clearTimeout(removalTimer);
  refreshTimer = undefined;
  removalTimer = undefined;
  accessQueue = [];
  preparing = false;
  confirming = false;
  answering = false;
  settling = null;
  pendingReview = null;
  installPrompt = null;
  answeringPrompt = false;
  failure = null;
  available = null;
  installed = [];
  removalAsked = null;
}
