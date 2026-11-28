/**
 * The persistent profiles and the one this window browses as. Rust owns the
 * roster, each profile's isolation and its avatar; this mirrors its last
 * projection. A picked photo is staged natively and named here by a token.
 */
import { SvelteMap } from "svelte/reactivity";
import {
  commands,
  type ProfileAvatarInputV1,
  type ProfileAvatarView,
  type ProfileEntryView,
  type ProfileKindView,
  type ProfilesView,
} from "$shared/ipc/bindings";
import { events } from "$shared/ipc/native-events";
import { forgetDrafts } from "$shared/lib/drafts";
import { observe } from "$shared/lib/observe";
import { operations, settle, type Settlement } from "$domain/operations";

let view = $state.raw<ProfilesView | null>(null);
let users = 0;
let stop: (() => void) | null = null;
let generation = 0;

const KINDS: readonly ProfileKindView[] = ["default", "named", "incognito"];

function avatarOf(value: unknown): ProfileAvatarView | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const style = record.style;
  if (style !== "initials" && style !== "symbol" && style !== "photo") return null;
  if (
    typeof record.color !== "number" ||
    typeof record.symbol !== "number" ||
    typeof record.revision !== "number"
  ) {
    return null;
  }
  return { style, color: record.color, symbol: record.symbol, revision: record.revision };
}

function entryOf(value: unknown): ProfileEntryView | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const avatar = avatarOf(record.avatar);
  if (
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    avatar === null ||
    typeof kind !== "string" ||
    !KINDS.includes(kind as ProfileKindView)
  ) {
    return null;
  }
  return { id: record.id, name: record.name, kind: kind as ProfileKindView, avatar };
}

/**
 * The roster crosses an untrusted document boundary (`profiles_get` and the
 * `profiles-changed` event). A payload without a roster used to reach
 * `current()` and throw during the first render, which emptied `#root`; an
 * unrecognised payload is now ignored instead of taking the frame down.
 */
export function asProfilesView(value: unknown): ProfilesView | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.profiles)) return null;
  const profiles: ProfileEntryView[] = [];
  for (const candidate of record.profiles) {
    const entry = entryOf(candidate);
    if (entry === null) return null;
    profiles.push(entry);
  }
  if (record.current !== null && typeof record.current !== "string") return null;
  if (typeof record.private !== "boolean") return null;
  const view: ProfilesView = {
    current: record.current,
    private: record.private,
    profiles,
  };
  if (typeof record.private_tabs === "number" || record.private_tabs === null) {
    view.private_tabs = record.private_tabs;
  }
  return view;
}

export const all = (): ProfileEntryView[] => view?.profiles ?? [];
export const current = (): ProfileEntryView | null =>
  view?.profiles?.find((profile) => profile.id === view?.current) ?? null;
export const inPrivate = () => view?.private ?? false;
/** The tabs of the private window while one exists, in front or set aside. */
export const privateTabs = (): number | null => view?.private_tabs ?? null;
/** A private window exists and the window is showing the regular tabs. */
export const privateAside = () => privateTabs() !== null && !inPrivate();
/** The profiles a window could switch to from here. */
export const others = (): ProfileEntryView[] =>
  all().filter((profile) => profile.id !== view?.current);

async function read(started: number) {
  const reply = await observe(
    Promise.resolve().then(() => commands.profilesGet()),
    5000,
  );
  if (started !== generation || reply.state !== "received") return;
  if (reply.value?.status === "ok") {
    const next = asProfilesView(reply.value.data);
    if (next !== null) view = next;
  }
}

/** Listens while anything shows profiles; the first user reads them. */
export async function retain() {
  users += 1;
  if (users > 1) {
    if (!view) await read(generation);
    return;
  }
  const started = ++generation;
  const unlisten = await events.profilesChanged.listen((event) => {
    const next = asProfilesView(event.payload);
    if (started === generation && next !== null) view = next;
  });
  if (started !== generation || users === 0) {
    unlisten();
    return;
  }
  stop = unlisten;
  await read(started);
}

export function release() {
  users = Math.max(0, users - 1);
  if (users > 0) return;
  generation += 1;
  stop?.();
  stop = null;
}

export type AvatarDraft = ProfileAvatarInputV1;

const applied = (result: Settlement) => result.outcome === "applied" || result.outcome === "no_op";

export const create = async (name: string, avatar: AvatarDraft, andSwitch = false) =>
  applied(await settle(commands.profilesCreate(name, avatar, andSwitch), andSwitch ? 8000 : 5000));

/** Switching is a relaunch-level operation this build cannot honour; the
 *  host answers a classified refusal rather than moving the window. */
export type SwitchResult = "applied" | "unsupported" | "failed";
export const switchTo = async (id: string): Promise<SwitchResult> => {
  const result = await settle(commands.profilesSwitch(id), 8000);
  if (applied(result)) return "applied";
  if (result.outcome === "rejected" && result.disposition?.reason === "unsupported_command") {
    return "unsupported";
  }
  return "failed";
};
export const rename = async (id: string, name: string) =>
  applied(await settle(commands.profilesRename(id, name)));
export const setAvatar = async (id: string, avatar: AvatarDraft) =>
  applied(await settle(commands.profilesSetAvatar(id, avatar)));
export type DeletionResult =
  { state: "completed" } | { state: "pending"; operation_id: string } | { state: "failed" };

// Native permits one foreground deletion; leave room for its bounded recovered cohort.
const MAX_PENDING_DELETIONS = 64;
const pendingDeletions = new SvelteMap<string, { profile: string; stop: () => void }>();
const completedDeletions = new SvelteMap<string, string>();

function finishDraftDeletion(operationId: string) {
  const pending = pendingDeletions.get(operationId);
  pendingDeletions.delete(operationId);
  if (pending) {
    completedDeletions.set(operationId, pending.profile);
    while (completedDeletions.size > MAX_PENDING_DELETIONS) {
      const oldest = completedDeletions.keys().next().value;
      if (oldest !== undefined) completedDeletions.delete(oldest);
    }
    pending.stop();
  }
}

function observeDeletion(profile: string, operationId: string) {
  if (pendingDeletions.has(operationId)) return;
  completedDeletions.delete(operationId);
  const pending = { profile, stop: () => {} };
  pendingDeletions.set(operationId, pending);
  const stop = operations.onDisposition(operationId, (disposition) => {
    if (
      disposition.operation_id !== operationId ||
      !pendingDeletions.has(operationId) ||
      disposition.outcome === "deferred"
    )
      return;
    if (disposition.outcome === "applied" || disposition.outcome === "no_op") forgetDrafts(profile);
    finishDraftDeletion(operationId);
  });
  // The bounded ledger may already contain completion before subscription.
  if (pendingDeletions.has(operationId)) pending.stop = stop;
  else stop();
}

/** Rechecks the same admitted deletion when its drain or erasure is still pending. */
export const remove = async (id: string, operationId?: string): Promise<DeletionResult> => {
  if (
    operationId &&
    (pendingDeletions.get(operationId)?.profile ?? completedDeletions.get(operationId)) !== id
  ) {
    return { state: "failed" };
  }
  if (!operationId && pendingDeletions.size >= MAX_PENDING_DELETIONS) return { state: "failed" };
  const result: Settlement = operationId
    ? await operations.waitForDisposition(operationId, 5000).then((reply): Settlement =>
        reply.state === "processed"
          ? {
              outcome:
                reply.disposition.outcome === "native_admission_failed"
                  ? "rejected"
                  : reply.disposition.outcome,
              disposition: reply.disposition,
            }
          : { outcome: "failed", reason: "unresolved", operation_id: operationId },
      )
    : await settle(commands.profilesDelete(id), 5000);
  if (applied(result)) {
    if (operationId) finishDraftDeletion(operationId);
    forgetDrafts(id);
    return { state: "completed" };
  }
  const pendingId =
    result.outcome === "failed"
      ? result.operation_id
      : result.outcome === "deferred"
        ? result.disposition?.operation_id
        : undefined;
  if (pendingId) {
    observeDeletion(id, pendingId);
    return { state: "pending", operation_id: pendingId };
  }
  if (operationId) finishDraftDeletion(operationId);
  return { state: "failed" };
};

export type PhotoPick = { token: string } | "cancelled" | "unsupported" | "unavailable";

/** The native picker; minutes may pass while the person chooses. */
export async function pickPhoto(): Promise<PhotoPick> {
  const reply = await observe(
    Promise.resolve().then(() => commands.profileAvatarPick()),
    10 * 60_000,
  );
  if (reply.state !== "received" || reply.value?.status !== "ok") return "unavailable";
  const pick = reply.value.data;
  return pick.kind === "picked" ? { token: pick.token } : pick.kind;
}
