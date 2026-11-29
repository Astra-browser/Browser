import { expect, test } from "vitest";
import type { ExtensionActionsView } from "$shared/ipc/bindings";
import { pickActions } from "../extensions.svelte";
import { isPageTabId } from "$domain/surface";

const view: ExtensionActionsView = {
  projection_revision: "00000000000000000000000000000001",
  profile_id: "default",
  tab_id: "tab-1",
  actions: [
    {
      runtime: { install_id: "probe@astra.test", generation: "0000000000000001" },
      revision: "00000000000000000000000000000001",
      label: "Probe",
      badge: "",
      icon_rgba_base64: null,
      icon_url: null,
      enabled: true,
      presents_popup: false,
      unread_badge: false,
    },
  ],
};

test("the actions of the tab in front are the ones a click invokes", () => {
  expect(pickActions(view, "default", "tab-1", false)).toHaveLength(1);
});

test("an Astra page keeps the engine's selected tab actions", () => {
  expect(pickActions(view, "default", "astra-page:extensions", true)).toHaveLength(1);
});

test("a page tab id is recognised without the surface's own selection flag", () => {
  expect(isPageTabId("astra-page:extensions")).toBe(true);
  expect(isPageTabId("tab-1")).toBe(false);
});

test("another tab does not inherit the actions", () => {
  expect(pickActions(view, "default", "tab-2", false)).toHaveLength(0);
});

test("another profile does not inherit the actions", () => {
  expect(pickActions(view, "incognito", "tab-1", false)).toHaveLength(0);
});
