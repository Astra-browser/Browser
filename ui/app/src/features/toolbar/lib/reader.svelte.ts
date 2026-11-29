/**
 * Reader mode state, per tab. The engine owns the reader document and reports
 * whether the page in front offers it; this holds that answer for the control
 * and asks the host to publish it when the tab in front changes.
 */
import { SvelteMap } from "svelte/reactivity";
import { commands } from "$shared/ipc/bindings";
import { events } from "$shared/ipc/native-events";
import { tabs } from "$domain/tabs";

export type ReaderState = Readonly<{ available: boolean; enabled: boolean }>;

const NONE: ReaderState = { available: false, enabled: false };
const states = new SvelteMap<string, ReaderState>();

let lastActive: string | null = null;
let disposed = false;
let listening = false;
const stops: Array<() => void> = [];

function record(payload: { astra_tab_id?: unknown; enabled?: unknown; available?: unknown }) {
  if (typeof payload.astra_tab_id !== "string" || payload.astra_tab_id === "") return;
  states.set(payload.astra_tab_id, {
    available: payload.available === true,
    enabled: payload.enabled === true,
  });
}

function request(tabId: string | null) {
  lastActive = tabId;
  if (!tabId) return;
  // The host owns the live answer; it publishes nav.reader-changed, and that
  // event is the one path this control reads.
  void commands.runCommand("page.reader.sync").catch(() => {});
}

async function listen() {
  if (listening) return;
  listening = true;
  const offs = await Promise.all([
    events.reader.listen(({ payload }) => record(payload)),
    events.itemsChanged.listen(({ payload }) => {
      const active = typeof payload?.active === "string" ? payload.active : null;
      if (active !== lastActive) request(active);
    }),
  ]);
  if (disposed) {
    for (const off of offs) off();
    listening = false;
    return;
  }
  stops.push(...offs);
}

/** Start following the engine. The first projection covers a restored tab. */
export function initReader() {
  disposed = false;
  void listen();
  request(tabs.activeId());
}

export function readerState(tabId: string | null | undefined): ReaderState {
  if (typeof tabId !== "string" || tabId === "") return NONE;
  return states.get(tabId) ?? NONE;
}

/** Ask the engine to enter or leave reader mode for the tab in front. */
export function toggleReader(tabId: string | null | undefined): void {
  if (typeof tabId !== "string" || tabId === "") return;
  void commands.runCommand("page.reader").catch(() => {});
}

export function disposeReader(): void {
  disposed = true;
  listening = false;
  for (const off of stops) off();
  stops.length = 0;
  lastActive = null;
  states.clear();
}
