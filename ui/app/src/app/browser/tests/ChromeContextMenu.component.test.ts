/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
import "$styles/global.css";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import { emitNativeEvent } from "$shared/testing/native-events";
import { revision, tabFixture } from "$shared/testing/fixtures";
import { surface } from "$domain/surface";
import { tabs } from "$domain/tabs";
import Shell from "../Shell.svelte";

vi.mock("../WorkWorkspace.svelte", async () => await import("./StageStub.svelte"));
vi.mock("$shared/flags", () => ({ flags: { work: true, ai: true, account: true } }));

vi.mock("$shared/i18n/messages", async (original) => ({
  ...(await original<typeof import("$shared/i18n/messages")>()),
  native_new_tab: () => "Neuer Tab",
  menu_new_window: () => "Neues Fenster",
  native_new_private_window: () => "Neues privates Fenster",
  native_reload_page: () => "Seite neu laden",
  native_bookmark_this_page: () => "Diese Seite als Lesezeichen speichern",
  native_view_page_source: () => "Seitenquelltext anzeigen",
  native_history: () => "Verlauf",
  native_bookmarks: () => "Lesezeichen",
  settings_title: () => "Einstellungen",
}));

vi.mock("$shared/ipc/bindings", async () => {
  const { mockBindings } = await import("$shared/testing/bindings");
  return mockBindings({
    pagePermissionCardHost: async () => {},
    tabsBootstrap: async () => {},
    tabsActivate: async () => ({ accepted: true, operation_id: null }),
    sidebarSetHidden: async () => {},
    sidebarSetWidth: async () => {},
  });
});

const menuLabels = () =>
  [...document.querySelectorAll(".shell-menu-item .shell-menu-label")].map((node) =>
    node.textContent?.trim(),
  );

const menuHints = () =>
  [...document.querySelectorAll(".shell-menu-item .shell-menu-hint")].map((node) =>
    node.textContent?.trim(),
  );

beforeEach(async () => {
  await page.viewport(1100, 800);
});

afterEach(() => {
  vi.restoreAllMocks();
  surface.dispose();
  tabs.dispose();
});

test("chrome context menu renders localized labels and keeps shortcut hints", async () => {
  await surface.init();
  await tabs.init();
  const tab = tabFixture();
  emitNativeEvent("itemsChanged", {
    projection_revision: revision(10),
    profile: null,
    spaces: [],
    active_space_id: null,
    nodes: [],
    tabs: [tab],
    active: tab.id,
    split_group: null,
  });
  const screen = await render(Shell);
  const host = screen.container.querySelector<HTMLElement>('[data-astra-surface="browse"]');
  expect(host).not.toBeNull();
  host!.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }),
  );
  await expect
    .poll(menuLabels)
    .toEqual([
      "Neuer Tab",
      "Neues Fenster",
      "Neues privates Fenster",
      "Seite neu laden",
      "Diese Seite als Lesezeichen speichern",
      "Seitenquelltext anzeigen",
      "Verlauf",
      "Lesezeichen",
      "Einstellungen",
    ]);
  const labels = menuLabels();
  for (const literal of [
    "New Tab",
    "New Window",
    "New Private Window",
    "Reload Page",
    "Bookmark This Page",
    "View Page Source",
    "History",
    "Bookmarks",
    "Settings",
  ]) {
    expect(labels).not.toContain(literal);
  }
  expect(menuHints()).toEqual(["Ctrl+T", "Ctrl+N", "Ctrl+Shift+P", "Ctrl+R", "Ctrl+D"]);
});
