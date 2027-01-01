<script lang="ts">
  // Loaded on the first visit to Work, the only place it shows.
  let accountButton: ReturnType<typeof importAccountButton> | null = null;
  function importAccountButton() {
    return import("$features/account").then((account) => account.loadAccountButton());
  }
  const loadAccountButton = () => (accountButton ??= importAccountButton());
  // The settings rail stands only beside the settings page, whose own code is
  // lazy too; loaded once and kept, like the account foot.
  let settingsNavigation: ReturnType<typeof loadSettingsNavigation> | null = null;
  const importSettingsNavigation = () => (settingsNavigation ??= loadSettingsNavigation());
  import LazyView from "$shared/ui/LazyView";
  import type { TabView } from "$shared/ipc/bindings";
  import { commands } from "$shared/ipc/bindings";
  import { newTabImage } from "$session/newtab-background.svelte";
  import SkyLight from "./SkyLight.svelte";
  import RenderBoundary from "$shared/ui/RenderBoundary";
  import { loadClearSiteData } from "$features/settings";
  import { EssentialTile } from "$features/essentials";
  import { AddressField, SiteDetails, SiteHead, findInPage } from "$features/address";
  import { SidebarPagePermission } from "$features/permissions";
  import { Dock } from "$features/dock";
  import { DownloadPulse, DownloadStatus } from "$features/downloads";
  import { loadMediaPlayer } from "$features/media";
  import { mediaPlayer } from "$domain/media-player";
  import { UpdateNotice } from "$features/updates";
  import { EssentialsRail } from "$features/essentials";
  import { ExtensionsSection, PinnedExtensions } from "$features/extensions";
  import { StoreInstallBanner, StoreInstallRail } from "$features/webext";
  import { sidebarTree } from "$features/tabs";
  import { SidebarBody } from "$features/tabs";
  import { TabList } from "$features/tabs";
  import { TabRail } from "$features/tabs";
  import { PageTabRow, pageTabView } from "$features/tabs";
  import { loadNavigationError, loadTabCapacityState } from "$features/tabs";
  import { selectionGlide } from "$features/tabs";
  import * as tabDrag from "$session/tab-drag.svelte";
  import * as splitPicker from "$session/split-picker.svelte";
  import { SplitPicker } from "$features/split";
  import { requestTab } from "$session/work-tab.svelte";
  import {
    expanded as sidebarWidth,
    isCompact,
    isHidden,
    sidebarCardShown,
  } from "$session/sidebar-mode.svelte";
  import { uiCommands as ui } from "$domain/ui-commands";
  import { untrack, type Component, type Snippet } from "svelte";
  import { clearRequest } from "$domain/site-data";
  import { BlockerShield, HidingBar, hideElements, toggleSiteProtection } from "$features/blocker";

  import { onMount } from "svelte";
  import { events } from "$shared/ipc/native-events";
  import { askSettings, handleNativeSection } from "$features/settings";
  import * as m from "$shared/i18n/messages";
  import { pageSurface, surface as browserPage, surfaceView } from "$domain/surface";
  import { loadToolSlot } from "$features/tools";
  import * as toolHost from "$session/tools.svelte";
  import * as notices from "$session/notice.svelte";
  import { webext } from "$domain/webext";
  import { loadSettingsNavigation } from "$features/settings";
  import { bookmarkReveal } from "$features/bookmarks";
  import { loadFocusCover } from "$features/time";
  import { focus } from "$domain/time";
  import { loadNewTabSearch } from "$features/search";
  import { loadNewTab } from "$features/newtab";
  import {
    ModeTabs,
    PrivateBar,
    PrivateReturn,
    Sidebar,
    SidebarSearch,
    SidebarNotice,
    UtilityTray,
  } from "$features/sidebar";
  import { ContentBar, PageNav } from "$features/toolbar";
  import { IS_WINDOWS } from "$shared/platform";
  import { flags } from "$shared/flags";
  import { installChromeMenu } from "$shared/lib/chrome-menu";
  import { ContextMenu, install as installShellMenu, openAt } from "$features/menus";
  import { installTabMenuPresenter } from "./tab-menu";
  import { tabs } from "$domain/tabs";
  import { preferences } from "$domain/preferences";
  import * as tabSelection from "$session/tab-selection.svelte";
  const newLayout = $derived(preferences.value("ui.layout") === "new");
  $effect(() => {
    tabSelection.follow(
      tabs.activeId(),
      tabs.activeSpaceId(),
      tabs.tabs().map((tab) => tab.id),
    );
  });
  onMount(() => () => tabSelection.clear());
  /** New Note, from the menu or its shortcut: a note starts where notes are open. */
  async function newNote() {
    const profile = tabs.profile()?.id;
    if (!profile) return;
    const page = browserPage.currentPage() === "notes";
    if (!page) toolHost.open("notes");
    const { noteSession } = await import("$domain/notes");
    await noteSession(profile, page ? "page" : "sidebar")?.create();
  }
  // Settings opened from a page lands on the section that page asked for.
  function openSettings() {
    handleNativeSection("settings.section.newtab");
    void browserPage.open("settings");
  }
  function openAccount(intent: "account" | "credits") {
    askSettings(intent === "credits" ? "credits" : null);
    handleNativeSection("settings.section.account");
    void browserPage.open("settings");
  }
  function openAbout() {
    handleNativeSection("settings.section.about");
    void browserPage.open("settings");
  }
  // Astra's own menu stands wherever the engine would offer a browser menu.
  // The page's menu arrives from the shell (see `installShellMenu`), so both
  // are drawn by the app and neither is a Firefox menu. Anything in the app
  // that does not own a menu of its own — the sidebar's empty space, the new
  // tab, settings, lists — gets this one; a tab, a kept site or a folder has
  // already handled the event (and marked it), so it is not overridden.
  onMount(() => {
    const stopShellMenu = installShellMenu();
    const stopTabMenu = installTabMenuPresenter();
    const stopChromeMenu = installChromeMenu((event) => {
      if (!(event.target instanceof Element)) return;
      openChromeContextMenu(event);
    });
    return () => {
      stopChromeMenu();
      stopTabMenu();
      stopShellMenu();
    };
  });
  // A restored session can open on a page, so the New Tab pair may not have
  // been fetched yet. Warm both chunks once the window is idle: the first
  // switch to a New Tab then mounts from the LazyView cache like every later
  // one, instead of painting its load state over the stage.
  onMount(() => {
    const warm = () => {
      void loadNewTab();
      void loadNewTabSearch();
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(warm, { timeout: 2500 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(warm, 1500);
    return () => window.clearTimeout(timer);
  });

  /** The browser's own menu: no page to act on, only the window and the app. */
  function openChromeContextMenu(event: MouseEvent) {
    const active = tabs.activeTab();
    const target = event.target instanceof Element ? event.target : null;
    const sidebar = target?.closest(".browser-sidebar");
    const home = target?.closest(".newtab");
    if (sidebar) {
      openAt(
        {
          x: event.clientX,
          y: event.clientY,
          items: [
            { kind: "item", id: "reload", label: "Reload Selected Tab", disabled: !active?.url },
            { kind: "item", id: "all", label: "Select All Tabs" },
            { kind: "item", id: "reopen", label: "Reopen Closed Tab", hint: "Ctrl+Shift+T" },
          ],
        },
        (id) => {
          if (id === "reload") {
            const selected = tabSelection.ids();
            if (selected.length) for (const tab of selected) tabs.reloadTab(tab);
            else tabs.reloadActive();
          } else if (id === "all") tabSelection.selectAll(tabs.tabs().map((tab) => tab.id));
          else
            void commands.runCommand("tab.reopen").then(
              (result) => {
                if (!result.accepted) notices.show("No closed tab could be reopened");
              },
              () => notices.show("The closed tab could not be reopened"),
            );
        },
      );
      return;
    }
    if (home) {
      const box = home.getBoundingClientRect();
      openAt(
        {
          x: event.clientX,
          y: event.clientY,
          items: [
            { kind: "item", id: "page.save", label: "Save Page As\u2026", hint: "Ctrl+S" },
            { kind: "item", id: "page.screenshot", label: "Take a Screenshot" },
            { kind: "separator" },
            { kind: "item", id: "page.devtools", label: "Inspect" },
            { kind: "item", id: "customize", label: "Customize Home Page" },
          ],
        },
        (id) => {
          if (id === "customize") openSettings();
          else
            window.parent.postMessage(
              {
                ns: "astra-shell",
                kind: "home-action",
                id,
                rect: { x: box.x, y: box.y, width: box.width, height: box.height },
              },
              "*",
            );
        },
      );
      return;
    }
    const page =
      browserPage.currentPage() === null &&
      (active?.content ?? "web") === "web" &&
      (active?.url ?? null) !== null;
    const items = [
      { kind: "item" as const, id: "tab.new", label: m.native_new_tab(), hint: "Ctrl+T" },
      { kind: "item" as const, id: "window.new", label: m.menu_new_window(), hint: "Ctrl+N" },
      {
        kind: "item" as const,
        id: "window.newPrivate",
        label: m.native_new_private_window(),
        hint: "Ctrl+Shift+P",
      },
      { kind: "separator" as const },
      ...(page
        ? [
            {
              kind: "item" as const,
              id: "page.reload",
              label: m.native_reload_page(),
              hint: "Ctrl+R",
            },
            {
              kind: "item" as const,
              id: "bookmark.current",
              label: m.native_bookmark_this_page(),
              hint: "Ctrl+D",
            },
            { kind: "item" as const, id: "page.viewSource", label: m.native_view_page_source() },
            { kind: "separator" as const },
          ]
        : []),
      { kind: "item" as const, id: "history.open", label: m.native_history() },
      { kind: "item" as const, id: "bookmarks.open", label: m.native_bookmarks() },
      { kind: "item" as const, id: "settings.open", label: m.settings_title() },
    ];
    openAt({ x: event.clientX, y: event.clientY, items }, (id) => {
      if (id === "tab.new") {
        tabs.open();
        return;
      }
      if (id === "page.reload") {
        tabs.reloadActive();
        return;
      }
      if (id === "page.viewSource") {
        void browserPage.open("source");
        return;
      }
      if (id === "history.open") {
        void browserPage.open("history");
        return;
      }
      if (id === "bookmarks.open") {
        toolHost.open("bookmarks");
        return;
      }
      if (id === "settings.open") {
        void browserPage.open("settings");
        return;
      }
      // Window and bookmark actions belong to the chrome window; it owns the
      // real window and the Places store.
      try {
        window.parent.postMessage({ ns: "astra-shell", kind: "menu-run", id }, "*");
      } catch {
        // No shell: the row has nowhere to run.
      }
    });
  }
  onMount(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void events.uiCommand
      .listen((event) => {
        if (event.payload === "note.new") void newNote();
        else if (event.payload === "context.actionFailed")
          notices.show("That action could not be completed. Try again.");
        else handleNativeSection(event.payload);
      })
      .then((unsubscribe) => {
        if (disposed) unsubscribe();
        else stop = unsubscribe;
      });
    // A note chosen in the launcher opens where notes already are: the page
    // if it is showing, the sidebar otherwise.
    const noteListener = events.noteOpenRequested.listen(({ payload: { profile, id } }) => {
      if (profile !== tabs.profile()?.id) return;
      const page = browserPage.currentPage() === "notes";
      if (!page) toolHost.open("notes");
      void import("$domain/notes").then(async ({ noteSession }) => {
        if (disposed || tabs.profile()?.id !== profile) return;
        await noteSession(profile, page ? "page" : "sidebar")?.requestOpen(id);
      });
    });
    return () => {
      disposed = true;
      stop?.();
      void noteListener.then((stop) => stop());
    };
  });
  // The picker is the one way a split starts from a tab: it names the tab the
  // person chose and lists the panes it may pair with. The sidebar still reads
  // `splitting` to mark candidates while the picker is open.
  let splitting = $derived(splitPicker.isOpen());
  onMount(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (tabs.replacePane() === null) return;
      event.preventDefault();
      tabs.cancelReplace();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  let inWork = $derived(browserPage.currentPage() === "work");
  // The registry row owns which component a page mounts; this stage owns only
  // where it mounts and the per-page props/keying the mount has always used.
  let pageRow = $derived.by(() => {
    const id = browserPage.currentPage();
    return id === null ? null : pageSurface(id);
  });
  // Settings stands beside the rail the way a tool panel does.
  let paneled = $derived(
    toolHost.activeTool() !== null || browserPage.currentPage() === "settings",
  );
  let incognito = $derived(tabs.profile()?.kind === "incognito");
  // The column's body settles in only when the environment changes, never on launch.
  let modeSwitched = $state(false);
  let shownMode: boolean | null = null;
  $effect(() => {
    const next = inWork;
    untrack(() => {
      if (shownMode !== null && shownMode !== next) modeSwitched = true;
      shownMode = next;
    });
  });

  // Kept sites fill the row beside the tool shelf first; the rest stack in
  // rows of even columns above it. The floor is the narrowest a tile may get
  // before a row gives one up; the lead is the shelf, its rule and their gaps
  // (--dock-tile, --dock-shelf-gap), which the row beside it does not have.
  const TILE_FLOOR = 48;
  const TILE_GAP = 6;
  const SHELF_LEAD = 65;
  let sitesWidth = $state(0);
  // Until the row has been measured, the column's own width stands in for
  // it, so the first frame is already split the way the measured one will be.
  let besideRoom = $derived(sitesWidth || Math.max(0, sidebarWidth() - SHELF_LEAD));
  let beside = $derived(Math.max(1, Math.floor((besideRoom + TILE_GAP) / (TILE_FLOOR + TILE_GAP))));
  let dockColumns = $derived(
    Math.max(1, Math.floor((besideRoom + SHELF_LEAD + TILE_GAP) / (TILE_FLOOR + TILE_GAP))),
  );

  // The current tab's plate travels to the next current tab. Measured before
  // the change lands and played after it, across every list in the column.
  // Another space's list is a different sheet, so a plate never crosses to it:
  // the new space simply shows its own current tab.
  let shownActive: string | null = null;
  let shownSpace: string | null = null;
  let glideFrom: ReturnType<typeof selectionGlide.capture> = null;
  $effect.pre(() => {
    const next = tabs.activeId();
    const space = tabs.activeSpaceId();
    untrack(() => {
      if (next === shownActive) return;
      const origin = selectionGlide.capture(shownActive);
      glideFrom = space === shownSpace ? origin : null;
    });
  });
  $effect(() => {
    const next = tabs.activeId();
    const space = tabs.activeSpaceId();
    untrack(() => {
      if (next === shownActive) {
        shownSpace = space;
        return;
      }
      selectionGlide.play(glideFrom, next);
      glideFrom = null;
      shownActive = next;
      shownSpace = space;
    });
  });
  let tree = $derived(sidebarTree(tabs.sidebarNodes(), tabs.tabs()));
  // A browser page is a tab of its own: its row stays in the list after a web
  // tab is chosen, and choosing the row again brings the page back.
  let pageTabKind = $derived(browserPage.pageTab());
  let pageTabRow = $derived(pageTabKind === null ? null : pageTabView(pageTabKind));
  // While the page tab is in front, no web tab is the current row.
  let shownActiveId = $derived(browserPage.pageTabSelected() ? null : tabs.activeId());
  let keptBeside = $derived(tree.favorites.slice(0, beside));
  let keptAbove = $derived(tree.favorites.slice(beside));
  // The rail shows one flat list. Folders and split grouping are shapes that
  // need labels, so they stay in the expanded body.
  let railTabs = $derived(
    tabs.tabs().filter((tab) => !railEssentials.some((essential) => essential.id === tab.id)),
  );
  let railEssentials = $derived(
    tree.favorites.flatMap((entry) => (entry.kind === "tab" ? [entry.tab] : [])),
  );
  let railClosable = $derived(
    new Set(tree.today.flatMap((entry) => (entry.kind === "tab" ? [entry.tab.id] : []))),
  );

  function linkCopied(copied: boolean) {
    if (copied) notices.show(m.notice_link_copied());
  }

  // The app frame sits under the page surface. Every pop-up the app draws —
  // the field's tray, a menu, a sheet, a select, a dialog — floats over that
  // page, so the frame has to be raised while one is open and its ground has
  // to step aside. The shell owns the stacking; this only asks. Keeping one
  // switch here means a new pop-up cannot silently be drawn behind the page.
  let trayRaised = $state(false);
  let popupRaised = $state(false);
  // The element that owns the raise, not just whether anything is open. A
  // menu that hands over to a dialog in the same turn keeps `popupRaised`
  // true, so the shell would never see a second `menu-open` after the menu's
  // own `menu-close` lowered the frame. Tracking the anchor makes that handover
  // a visible change and the dialog is raised instead of opening behind the page.
  let popupAnchor = $state.raw<Element | null>(null);
  let popupOpen = $derived(trayRaised || popupRaised);
  // Only a live page is a separate layer under this frame. Over the New Tab
  // or an internal page the app already owns the pixels, so raising the frame
  // and wiping its ground just makes the window's gradient jump.
  let pageBehind = $derived(browserPage.currentPage() === null && !!tabs.activeTab()?.url);
  let frameRaised = $derived(popupOpen && pageBehind);
  function raiseForTray(open: boolean) {
    trayRaised = open;
  }
  $effect(() => {
    const open = frameRaised;
    try {
      if (open) document.documentElement.dataset.astraRaised = "true";
      else
        requestAnimationFrame(() => {
          // Lowered first, then the ground comes back: the shell needs one
          // turn to put the frame under the page again.
          if (!frameRaised) delete document.documentElement.dataset.astraRaised;
        });
    } catch {
      // No document marker outside the chrome.
    }
  });
  let raisedPosted: boolean | null = null;
  let raisedAnchor: Element | null = null;
  $effect(() => {
    const open = frameRaised;
    const anchor = open ? popupAnchor : null;
    if (raisedPosted === open && raisedAnchor === anchor) return;
    raisedPosted = open;
    raisedAnchor = anchor;
    try {
      window.parent.postMessage(
        { ns: "astra-shell", kind: open ? "menu-open" : "menu-close" },
        "*",
      );
    } catch {
      // No shell: the panel is drawn in this document.
    }
  });
  // The real page surface is a sibling layer under this frame, so it paints
  // over the window whenever a web page is in front. An app page of ours
  // (Settings, History, …) owns the window instead and the shell has to put
  // that surface away. A parked page is still open but no longer in front,
  // which is why this follows the page that is *shown*, not the page that
  // merely exists — a host command cannot report a park, because parking
  // never reaches the host.
  let surfacePosted: boolean | null = null;
  $effect(() => {
    const internal = browserPage.currentPage() !== null;
    if (surfacePosted === internal) return;
    surfacePosted = internal;
    try {
      window.parent.postMessage({ ns: "astra-shell", kind: "surface", internal }, "*");
    } catch {
      // No shell: the stage is drawn in this document.
    }
  });
  // Pop-ups this app draws are the elements that claim to be one. A mutation
  // observer catches conditionally rendered menus and panels; a timeout
  // (rather than rAF) keeps it working under a hidden display.
  const POPUP_SELECTOR = [
    '[role="menu"]:not([inert]):not([data-open="false"])',
    '[role="dialog"]:not([inert]):not([data-open="false"])',
    '[role="alertdialog"]:not([inert]):not([data-open="false"])',
    '[role="listbox"]:not([inert]):not([data-open="false"])',
    "dialog[open]",
    ".ui-disclosure-panel[data-open='true']",
    ".shell-menu",
    "[data-astra-popup]",
  ].join(",");
  function popupVisible(element: Element): boolean {
    try {
      const style = getComputedStyle(element);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        element.getClientRects().length > 0
      );
    } catch {
      return false;
    }
  }
  let popupSync = 0;
  function syncPopups() {
    if (popupSync !== 0) return;
    popupSync = window.setTimeout(() => {
      popupSync = 0;
      try {
        const visible = [...document.querySelectorAll(POPUP_SELECTOR)].find(popupVisible) ?? null;
        popupAnchor = visible;
        popupRaised = visible !== null;
      } catch {
        popupAnchor = null;
        popupRaised = false;
      }
    }, 0);
  }
  onMount(() => {
    const observer = new MutationObserver(syncPopups);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "style", "data-open", "data-state", "open"],
    });
    syncPopups();
    // The shell owns the strips the page covers while it is in front: the top
    // edge reaches the bar, the window's left gutter reaches the column's
    // card. Both arrive here and travel on as the events the app already
    // listens for, so there is one owner for each state.
    const onShellMessage = (event: MessageEvent) => {
      const data = event.data as {
        ns?: string;
        kind?: string;
        hover?: boolean;
        near?: boolean;
      } | null;
      if (data?.ns !== "astra-shell") return;
      if (data.kind === "bar-hover") {
        if (data.hover === true) revealEnter();
        else revealLeave();
        return;
      }
      if (data.kind === "sidebar-edge") {
        window.dispatchEvent(
          new CustomEvent("astra:sidebar-edge", { detail: { near: data.near === true } }),
        );
      }
    };
    window.addEventListener("message", onShellMessage);
    // A window that lost the pointer and the focus cannot be hovering or
    // focusing the bar; see `dropBarHold`.
    const onWindowBlur = () => dropBarHold();
    window.addEventListener("blur", onWindowBlur);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") dropBarHold();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      observer.disconnect();
      window.removeEventListener("message", onShellMessage);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      if (popupSync !== 0) clearTimeout(popupSync);
      popupSync = 0;
      try {
        delete document.documentElement.dataset.astraRaised;
      } catch {
        // The document is already gone with the window.
      }
      try {
        window.parent.postMessage({ ns: "astra-shell", kind: "menu-close" }, "*");
      } catch {
        // No shell.
      }
    };
  });

  // Loaded when a command first asks to clear a site's data, then kept: the
  // dialog closes itself, and a native modal must never be removed while open.
  let ClearSiteData = $state.raw<Component | null>(null);
  $effect(() => {
    if (clearRequest.pending() && !untrack(() => ClearSiteData))
      void loadClearSiteData().then((module) => (ClearSiteData = module.default));
  });

  let handledCommand = 0;
  $effect(() => {
    const command = ui.uiCommand();
    if (command.seq === 0 || command.seq === handledCommand) return;
    handledCommand = command.seq;
    untrack(() => {
      if (command.id === "split.choose") {
        const source = tabs.activeId();
        if (source) splitPicker.open(source);
      }
      if (command.id === "page.copyLink") void tabs.copyActiveLink().then(linkCopied);
      if (command.id === "page.clearSiteData") clearRequest.ask(tabs.activeTab()?.url);
      if (command.id === "find.show") findInPage.show(tabs.activeId());
      if (command.id === "find.next") findInPage.step(true, tabs.activeId());
      if (command.id === "find.previous") findInPage.step(false, tabs.activeId());
      if (command.id.startsWith("bookmark.added=")) {
        bookmarkReveal.request(command.id.slice("bookmark.added=".length));
        toolHost.open("bookmarks");
      }
      if (command.id === "extensions.manage") void browserPage.open("extensions");
      if (command.id === "protection.site") void toggleSiteProtection();
      if (command.id === "protection.hide") void hideElements();
      if (command.id.startsWith("focus.shut="))
        notices.show(
          m.focus_shut_notice({ site: command.id.slice("focus.shut=".length) }),
          "focus",
        );
      if (command.id === "focus.alert=finished") notices.show(m.focus_done_title(), "focus");
      if (command.id === "focus.alert=break") notices.show(m.focus_break_title(), "focus");
      if (command.id === "focus.alert=focus") notices.show(m.focus_back_title(), "focus");
    });
  });
  let newTabShown = $derived.by(() => {
    const tab = tabs.activeTab();
    if (!tab || tab.url || (tab.content ?? "web") !== "web") return false;
    // A New Tab has no address; Home may report `loading` for a frame while
    // it returns to that same blank page. Keep the surface mounted either
    // way, so the stage never falls through to an empty black slot.
    return browserPage.currentPage() === null;
  });
  // The page bar's visibility. `auto` keeps it on the home page and internal
  // pages and takes it away once a real web page is in front; `hidden` leaves
  // it out of the way everywhere; `always` pins it. A pointer at the top edge
  // (or keyboard focus) brings it back.
  //
  // While the bar floats it is laid over the page instead of taking a row:
  // the page keeps its rectangle, the bar slides down over it, and the shell
  // raises this frame and clips it to the bar's strip. That is what removes
  // the layout shift the reveal used to cause. The hide is delayed a beat so
  // the pointer can travel from the top edge onto the bar ("trail").
  let barMode = $derived(preferences.value("ui.main-bar"));
  let barHover = $state(false);
  let barFocused = $state(false);
  let barHeldForPeek = $state(false);
  let barHideTimer: ReturnType<typeof setTimeout> | null = null;
  let barElement = $state<HTMLElement | null>(null);
  // A floating bar has two pointer homes, in two documents: the shell's
  // top-edge strip above it and the bar's own surface below it. Moving from
  // one to the other fires a leave and an enter across the iframe boundary in
  // an order neither side controls, so the trail timer decides on where the
  // pointer is now (a source is still held) rather than on which handler ran
  // last. Without this the leave from the strip hid the bar while the pointer
  // sat on its controls, which is why Back and Forward felt unreachable.
  let barRevealHover = false;
  let barPointerInside = false;
  function clearBarHide() {
    if (barHideTimer !== null) {
      clearTimeout(barHideTimer);
      barHideTimer = null;
    }
  }
  function holdBar() {
    clearBarHide();
    barHover = true;
  }
  function releaseBar() {
    clearBarHide();
    barHideTimer = setTimeout(() => {
      barHideTimer = null;
      if (barRevealHover || barPointerInside || barFocused) return;
      barHover = false;
    }, 260);
  }
  function revealEnter() {
    barRevealHover = true;
    holdBar();
  }
  function revealLeave() {
    barRevealHover = false;
    releaseBar();
  }
  function barEnter() {
    barPointerInside = true;
    holdBar();
  }
  function barLeave() {
    barPointerInside = false;
    releaseBar();
  }
  // Nothing inside this document can hold the bar once the document itself
  // has lost the pointer and the focus: a pointer that left through the window
  // edge, a native page taking the press, another app coming forward. Without
  // this the latches stayed set (a lost `pointerleave` never fires), the bar
  // stayed down, and the shell kept the whole app frame raised and clipped over
  // the page for a bar nobody could see — a sliver of chrome at the window's
  // edge and a live frame composited over the page for nothing.
  function dropBarHold() {
    barRevealHover = false;
    barPointerInside = false;
    barFocused = false;
    clearBarHide();
    barHover = false;
    barHeldForPeek = false;
  }
  $effect(() => () => clearBarHide());
  // A pinned bar never hides, so its hover/focus latches never get the
  // `barVisible === false` reset. Changing the mode must start from a clean
  // pointer state or the next hidden/auto mode stays latched open.
  let lastBarMode: string | null = null;
  $effect(() => {
    const next = barMode;
    if (next === lastBarMode) return;
    if (lastBarMode === null) {
      lastBarMode = next;
      return;
    }
    lastBarMode = next;
    untrack(() => {
      clearBarHide();
      barHover = false;
      barFocused = false;
      barRevealHover = false;
      barPointerInside = false;
      barHeldForPeek = false;
    });
  });
  let pageShown = $derived.by(() => {
    if (newTabShown || browserPage.currentPage() !== null) return false;
    const url = tabs.activeTab()?.url ?? null;
    return url !== null && url !== "" && url !== "about:blank";
  });
  // The column draws the page controls and the one address field while it is
  // in its full shape. Put away, the card *is* the column: the same head has
  // to slide out with it, or the card comes out headless — a column with no
  // way back and no address, which is what the peek used to look like. The
  // bar above the page therefore belongs to the shapes where the column is a
  // rail or standing beside a panel.
  let columnCompact = $derived(
    isCompact() ||
      toolHost.activeTool() !== null ||
      ["settings", "tasks", "notes", "work"].includes(browserPage.currentPage() ?? ""),
  );
  // A hidden column has no head to carry the field; the floating bar is the
  // only place the address can live while it is away.
  //
  let sidebarOwnsBar = $derived(
    !newLayout && !columnCompact && (!isHidden() || sidebarCardShown()),
  );
  // On Windows the window's own controls live at the page bar's trailing end,
  // so that bar has to exist in the full-column shape too even when it no
  // longer carries the field. Elsewhere a pinned bar (`ui.main-bar=always`)
  // keeps its own row, and a column that owns the field otherwise needs no bar
  // at all.
  let barPresent = $derived(!sidebarOwnsBar || IS_WINDOWS || barMode === "always");
  let barVisible = $derived(
    barPresent &&
      (barMode === "always" ||
        (barMode === "auto" && !pageShown) ||
        barHover ||
        barFocused ||
        barHeldForPeek),
  );
  // The bar floats whenever it is not pinned to a row: over a web page in
  // `auto`, and everywhere in `hidden`.
  let barOverPage = $derived(barMode === "hidden" || (barMode === "auto" && pageShown));
  $effect(() => {
    const peek = newLayout && barOverPage && isHidden() && sidebarCardShown();
    untrack(() => {
      barHeldForPeek = peek && (barHeldForPeek || barHover || barFocused);
    });
  });
  // A missed pointerleave (a surface torn down under the pointer, a window
  // blur) must not leave a source latched on and pin the bar down forever.
  $effect(() => {
    if (barVisible) return;
    barRevealHover = false;
    barPointerInside = false;
  });
  let barPosted = "";
  $effect(() => {
    // The shell only has to raise and clip for a floating bar when a native
    // page is actually behind it. On the home page or an internal surface the
    // app owns the pixels below the bar, so the bar floats without a clip.
    const overlay = barOverPage && pageShown;
    const shown = barVisible;
    // A layout read, not a reactive value: the density setting can change the
    // bar's height and the shell's clip has to follow it.
    const height = Math.round(barElement?.getBoundingClientRect().height ?? 0);
    const key = `${overlay}:${shown}:${height}:${newLayout}`;
    if (barPosted === key) return;
    barPosted = key;
    try {
      window.parent.postMessage(
        { ns: "astra-shell", kind: "bar", overlay, shown, height, newLayout },
        "*",
      );
    } catch {
      // No shell: the bar lives in this document.
    }
  });
  // Beside a new tab the window, whatever it is made of, takes on the
  // sky's light; it gives it back as a page arrives.
  $effect(() => {
    // Focus shuts a site by taking its page off the stage: the tab returns to
    // its New Tab and the cover stands where the page was. The host raises
    // `focus.cover=<site>` when the selected page is on the shut list.
    const cover = focus.cover();
    const id = tabs.activeId();
    const tab = tabs.activeTab();
    if (!cover || !id || !tab) return;
    if (tab.url && tab.url !== "about:blank") {
      void tabs.navigate(id, "about:blank");
    }
  });
  let skyShown = $derived(
    newTabShown && preferences.value("ui.newtab-background") !== "solid" && newTabImage() === null,
  );
  // The card a page stands on. A native page cannot paint its own drop, and
  // the internal stages paint only their ground, so the column draws the card
  // behind them. The new tab and the failure pane draw a pane of their own and
  // keep its shadow; a card under them would double the edge.
  let stageCard = $derived.by(() => {
    const tab = tabs.activeTab();
    if (focus.cover() !== null && browserPage.currentPage() === null) return true;
    if (tab && failedPane(tab) && browserPage.currentPage() === null) return false;
    if (newTabShown) return false;
    if (
      tab?.availability?.state === "waiting_for_capacity" ||
      tab?.availability?.state === "blocked_by_capacity"
    )
      return browserPage.currentPage() === null;
    return browserPage.currentPage() !== null || (tab?.url ?? null) !== null;
  });

  // A tab with nothing to show (a first load that failed, a restored page
  // that did not load, a crash it could not recover from, a page the engine
  // replaced with an empty error document) says why in its pane.
  function failedPane(tab: TabView): boolean {
    if (!tab.failure) return false;
    if (tab.failure.covers_page) return true;
    return !tab.loading && (!tab.url || tab.availability?.state === "sleeping");
  }
  // A load that failed over a page still showing leaves that page in place;
  // a notice says the new address did not open.
  $effect(() => {
    const outcome = webext.takeDisabledInstall();
    if (outcome === null) return;
    notices.show(
      outcome.grants_may_remain
        ? "The extension was installed but is disabled. Some newly granted permissions could not be removed."
        : "The extension was installed but is disabled.",
      "data",
    );
  });

  let failureNoticed: string | null = null;
  $effect(() => {
    const tab = tabs.activeTab();
    const failure = tab?.failure;
    const key =
      failure && tab.url && !failedPane(tab) ? `${tab.id} ${failure.url} ${failure.reason}` : null;
    untrack(() => {
      if (key === null || key === failureNoticed) return;
      failureNoticed = key;
      let host = failure?.url ?? "";
      try {
        host = new URL(host).host || host;
      } catch {
        // The address is shown as given.
      }
      notices.show(m.navigation_error_notice({ host }));
    });
  });
  // A search belongs to the page it runs in; moving to another page ends it.
  $effect(() => {
    const active = tabs.activeId();
    untrack(() => {
      if (findInPage.isOpen() && findInPage.searching() !== active) findInPage.hide();
    });
  });
  function selectTab(id: string) {
    // Choosing any web tab gives it the window: a page open over it is put
    // behind its own tab row instead of making the person back out first.
    if (browserPage.pageSelected()) browserPage.park();
    const pane = tabs.replacePane();
    if (pane !== null) {
      tabs.replaceWith(pane, id);
      return;
    }
    if (splitting) {
      const source = splitPicker.sourceId();
      if (source !== null && source !== id) {
        void tabs.splitWith(source, id).catch(() => {});
        return;
      }
    }
    // In Work a tab opens over the canvas; the work stays where it is.
    if (inWork) requestTab(id);
    else tabs.activate(id);
  }
</script>

<!-- The player of a tab playing behind the page in front; its code loads the
     first time there is one. -->
{#snippet player(
  compact: boolean,
)}{#if mediaPlayer.view()}{#await loadMediaPlayer() then { default: MediaPlayer }}<MediaPlayer
        {compact}
      />{/await}{/if}{/snippet}

<!-- The page's controls and the one address field, composed once here and
     rendered wherever the window puts them: the column's head while it is in
     its full shape, the bar above the page otherwise. A snippet is only
     mounted where it is drawn, so the field exists once either way. -->
{#snippet pageNav()}<PageNav buttonSize={30} iconSize={16} />{/snippet}
{#snippet addressField()}
  <AddressField>
    {#snippet trailing(page)}
      {#if isHidden() && !sidebarCardShown()}<StoreInstallRail toolbar />{/if}
      <UtilityTray
        label={page === null
          ? m.utilities()
          : page.warning
            ? m.site_info_label_status({ status: page.warning })
            : m.site_info_label()}
        warning={page?.warning}
        onopen={() => raiseForTray(true)}
        onclose={() => raiseForTray(false)}
      >
        {#snippet children(open)}
          {#snippet siteHead(name: string | null, control?: Snippet)}
            <SiteHead {page} label={name}>{@render control?.()}</SiteHead>
          {/snippet}
          <BlockerShield {open} head={page ? siteHead : undefined} />
          <ExtensionsSection />
          <SiteDetails {page} {open} />
        {/snippet}
      </UtilityTray>
    {/snippet}
  </AddressField>
{/snippet}

{#snippet pinnedSites()}
  <div
    class="dock-sites sidebar-pinned-sites"
    data-essentials-drop
    data-over={tabDrag.overEssentials()}
    data-empty={tree.favorites.length === 0}
  >
    {#if tree.favorites.length === 0}
      <span class="dock-sites-hint">{m.essential_drop_hint()}</span>
    {/if}
    <TabList
      entries={tree.favorites}
      section="favorites"
      variant="essentials"
      columns={Math.min(3, dockColumns)}
      label={m.essentials()}
      {splitting}
      onSelect={selectTab}
      >{#snippet essentialTile(props)}<EssentialTile {...props} />{/snippet}</TabList
    >
  </div>
{/snippet}

<!-- The chrome view starts at the window's corner in every shape and draws
     the gutter itself, which stays a place to drag the window by. -->
<div
  class="shell flex h-screen w-screen p-2"
  data-tauri-drag-region
  class:pb-0={inWork}
  data-caption={IS_WINDOWS || undefined}
  data-astra-active-tab={tabs.activeId() ?? ""}
  data-astra-surface={browserPage.currentPage() ?? "browse"}
  data-private={incognito || undefined}
>
  <a href="#astra-stage" class="skip-link">{m.ui_skip_to_content()}</a>
  <!--
    The window's left gutter is the shell's to watch, not the app's: the app
    frame starts 8px in, so a strip drawn here covered 8..24 and reported
    "left the edge" the moment the pointer reached the window's real edge. The
    shell's own strip covers 0..16 and posts `sidebar-edge`; this document only
    listens for it.
  -->
  {#if !newTabImage()}<SkyLight shown={skyShown} />{/if}
  <Sidebar
    nav={sidebarOwnsBar ? pageNav : undefined}
    field={sidebarOwnsBar ? addressField : undefined}
    peekBelowBar={barVisible}
    >{#snippet browserBody(compact)}
      {#if !compact && !inWork}<StoreInstallBanner />{/if}
      {#if compact && (inWork || paneled)}
        {#if !inWork}<StoreInstallRail />{/if}
        {#if paneled}<div class="rail-search"><SidebarSearch /></div>{/if}
      {:else if compact}<StoreInstallRail />
      {:else if !incognito && preferences.enabled("work")}<div class="sidebar-head">
          <ModeTabs />
        </div>{/if}
      <!-- One column in both environments: only what it lists changes, and the
           new list settles in where the old one was. -->
      {#key inWork}<div class="sidebar-mode-body" data-arriving={modeSwitched}>
          {#if compact}
            {#if pageTabRow}<PageTabRow
                tab={pageTabRow}
                active={browserPage.pageTabSelected()}
                compact
                onSelect={() => browserPage.selectPage()}
                onClose={() => void browserPage.dismiss()}
              />{/if}
            <TabRail
              entries={railTabs}
              closable={railClosable}
              onSelect={selectTab}
              spaces={false}
              activeId={shownActiveId}
            />
          {:else}
            <!--
            The address field belongs to the main page now, in the bar above
            the stage; the column starts at the list. Work floats its page
            over the whole window, sidebar included.
          -->
            {#if !inWork}<SidebarPagePermission />{/if}

            <HidingBar />
            {#if splitting}<p class="shrink-0 px-3 pb-1 text-[12px] text-accent" aria-live="polite">
                {m.choose_split()}
              </p>{/if}
            {#if tabs.replacePane() !== null}<p
                class="shrink-0 px-3 pb-1 text-[12px] text-accent"
                aria-live="polite"
              >
                Choose a tab to replace this pane. Press Escape to cancel.
              </p>{/if}
            <SidebarBody
              pinned={tree.pinned}
              today={tree.today}
              {splitting}
              onSelect={selectTab}
              activeId={shownActiveId}
              favorites={newLayout && !incognito && !inWork ? pinnedSites : undefined}
              spaceCreator={newLayout}
            >
              {#snippet pageTab()}{#if pageTabRow}<PageTabRow
                    tab={pageTabRow}
                    active={browserPage.pageTabSelected()}
                    onSelect={() => browserPage.selectPage()}
                    onClose={() => void browserPage.dismiss()}
                  />{/if}{/snippet}
              {#snippet extras()}<PinnedExtensions />{/snippet}
            </SidebarBody>
            <!-- Brief notices and downloads sit at the foot of the column, by the dock. -->
            <SidebarNotice />
            {#if tabs.profile()?.id}<DownloadStatus
                profile={tabs.profile()!.id}
                onopen={() => toolHost.open("downloads")}
              />{/if}
            <UpdateNotice view="cards" />
            <PrivateReturn />
            {@render player(false)}
          {/if}
        </div>{/key}
    {/snippet}{#snippet dock(
      compact,
    )}{#snippet accountFoot()}{#await loadAccountButton() then { default: AccountButton }}<AccountButton
            name={tabs.profile()?.name ?? ""}
          />{/await}{/snippet}{#if compact && incognito}{@render player(true)}<PrivateBar
          compact
        />{:else if compact}{@render player(true)}{#if tabs.profile()?.id && !inWork}<DownloadPulse
            profile={tabs.profile()?.id ?? ""}
          />{/if}<PrivateReturn compact /><UpdateNotice view="glyph" onabout={openAbout} /><Dock
          compact
          tools={!inWork}
          foot={inWork && flags.account ? accountFoot : undefined}
        >
          {#snippet sites()}<EssentialsRail
              entries={railEssentials}
              onSelect={selectTab}
            />{/snippet}
        </Dock>{:else if incognito}
        <!-- A private window keeps nothing, so it has no tools or kept sites;
             its foot names the scope and closes it. -->
        <PrivateBar />{:else if newLayout && !inWork}<Dock />{:else}<Dock>
          {#snippet above()}
            <div
              class="dock-sites"
              data-essentials-drop
              data-over={tabDrag.overEssentials()}
              hidden={keptAbove.length === 0}
            >
              <TabList
                entries={keptAbove}
                section="favorites"
                variant="essentials"
                columns={dockColumns}
                label={m.essentials()}
                {splitting}
                onSelect={selectTab}
                >{#snippet essentialTile(props)}<EssentialTile {...props} />{/snippet}</TabList
              >
            </div>
          {/snippet}
          {#snippet sites()}
            <div
              class="dock-sites"
              bind:clientWidth={sitesWidth}
              data-essentials-drop
              data-over={tabDrag.overEssentials()}
              data-empty={tree.favorites.length === 0}
            >
              {#if tree.favorites.length === 0}<span class="dock-sites-hint"
                  >{m.essential_drop_hint()}</span
                >{/if}
              <TabList
                entries={keptBeside}
                section="favorites"
                variant="essentials"
                label={m.essentials()}
                {splitting}
                onSelect={selectTab}
                >{#snippet essentialTile(props)}<EssentialTile {...props} />{/snippet}</TabList
              >
            </div>
            {#if tabDrag.moveFailed()}<p class="sidebar-move-error" role="alert">
                {m.essential_move_failed()}
              </p>{/if}
          {/snippet}
        </Dock>{/if}{/snippet}{#snippet settingsNavigation()}{#await importSettingsNavigation() then { default: Navigation }}<Navigation
        />{/await}{/snippet}{#snippet toolPanel(kind)}<LazyView
        loader={loadToolSlot}
        loadingLabel={m.surface_loading()}
        failureLabel={m.surface_render_failed()}
        retryLabel={m.surface_retry()}
        >{#snippet children(View)}<View
            tool={kind}
            profile={tabs.profile()?.id ?? "unbound"}
            onclose={toolHost.close}
          />{/snippet}</LazyView
      >{/snippet}</Sidebar
  >
  <div class="stage-column" data-bar-overlay={barOverPage} data-sidebar-docked={!isHidden()}>
    {#if barPresent}
      <!-- The page's own bar: navigation and the one address field, above the
           stage. The field is composed once at the top of this file, with the
           tray that acts on the page it names, and the bar only places it.
           It stays in the tree on every surface: internal pages keep it in a
           row, and a web page floats it over the page when the person pinned
           it or reached for the top edge. When the column's head owns the
           field, the bar keeps only the window's controls (Windows). -->
      <div
        class="stage-bar"
        role="toolbar"
        tabindex="-1"
        aria-label={sidebarOwnsBar && IS_WINDOWS ? m.ui_window_controls() : m.ui_navigation()}
        data-drag-region
        data-hidden={!barVisible}
        data-mode={barMode}
        bind:this={barElement}
        onpointerenter={barEnter}
        onpointerleave={barLeave}
        onfocusin={() => (barFocused = true)}
        onfocusout={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && barElement?.contains(next)) return;
          barFocused = false;
        }}
      >
        <ContentBar
          nav={!sidebarOwnsBar || !IS_WINDOWS}
          field={sidebarOwnsBar ? undefined : addressField}
        />
      </div>
    {/if}
    {#if barOverPage && barPresent}
      <!-- The strip that brings a floating bar back. It stays in the tree
           while the bar is shown so keyboard focus is not dropped; when the
           bar is down it sits beneath it and takes no pointer. -->
      <button
        type="button"
        class="bar-reveal"
        data-active={!barVisible}
        aria-label={m.ui_show_bar()}
        title={m.ui_show_bar()}
        onpointerenter={revealEnter}
        onpointerleave={revealLeave}
        onfocus={() => (barFocused = true)}
        onblur={() => (barFocused = false)}
      ></button>
    {/if}
    {#if stageCard}<div class="stage-card" aria-hidden="true"></div>{/if}
    {#if browserPage.navigationFailed()}<div class="navigation-error" role="alert">
        {m.browser_nav_failed()}
      </div>{/if}
    {#if focus.cover() !== null && browserPage.currentPage() === null}
      <!-- Focus shuts the site this tab shows; native has taken the page off
         the stage, so this stands where it was. -->
      <main class="internal-stage" id="astra-stage" tabindex="-1">
        <div class="stage-page">
          <LazyView
            loader={loadFocusCover}
            loadingLabel={m.surface_loading()}
            failureLabel={m.surface_render_failed()}
            retryLabel={m.surface_retry()}
            >{#snippet children(View)}<View site={focus.cover() ?? ""} />{/snippet}</LazyView
          >
        </div>
      </main>
    {:else if (tabs.activeTab()?.availability?.state === "waiting_for_capacity" || tabs.activeTab()?.availability?.state === "blocked_by_capacity") && browserPage.currentPage() === null}
      {@const capacityTab = tabs.activeTab()}
      <main class="internal-stage" id="astra-stage" tabindex="-1">
        {#if capacityTab}<LazyView
            loader={loadTabCapacityState}
            loadingLabel={m.surface_loading()}
            failureLabel={m.surface_render_failed()}
            retryLabel={m.surface_retry()}
            >{#snippet children(View)}<View tab={capacityTab} />{/snippet}</LazyView
          >{/if}
      </main>
    {:else if tabs.activeTab() && failedPane(tabs.activeTab()!) && browserPage.currentPage() === null}
      {@const failedTab = tabs.activeTab()}
      {@const failure = failedTab?.failure}
      <!-- A page that could not be shown: the pane says why instead of staying blank. -->
      <main class="min-w-0 flex-1 ps-2" id="astra-stage" tabindex="-1">
        <div class="content-pane h-full w-full overflow-hidden">
          {#if failedTab && failure}<LazyView
              loader={loadNavigationError}
              loadingLabel={m.surface_loading()}
              failureLabel={m.surface_render_failed()}
              retryLabel={m.surface_retry()}
              >{#snippet children(View)}<View tab={failedTab} {failure} />{/snippet}</LazyView
            >{/if}
        </div>
      </main>
    {:else if newTabShown}
      <!--
      A tab opened straight to an address is loading before it has a URL; it
      goes to its page rather than flashing the new tab first.
      Occupies exactly the rect a content WebView would, so moving between a
      page and the new tab never changes the window's shape. The inline start
      inset matches the core layout gap between chrome and content.
    -->
      <main class="min-w-0 flex-1 ps-2" data-astra-new-tab id="astra-stage" tabindex="-1">
        <!-- New Tab paints its own ground, so its dock can open onto the frame. -->
        <div class="content-pane h-full w-full overflow-hidden" data-ground="own">
          <LazyView
            loader={loadNewTab}
            loadingLabel={m.surface_loading()}
            failureLabel={m.surface_render_failed()}
            retryLabel={m.surface_retry()}
            >{#snippet children(NewTab)}<NewTab
                oncustomize={openSettings}
                onaccount={flags.account ? openAccount : undefined}
                ontasks={() => void browserPage.open("tasks")}
                ontime={() => void browserPage.open("time")}
                >{#snippet search()}{#key tabs.activeId()}<LazyView
                      loader={loadNewTabSearch}
                      loadingLabel={m.surface_loading()}
                      failureLabel={m.surface_render_failed()}
                      retryLabel={m.surface_retry()}
                      >{#snippet children(Search)}<Search
                          tabId={tabs.activeId()}
                        />{/snippet}</LazyView
                    >{/key}{/snippet}</NewTab
              >{/snippet}</LazyView
          >
        </div>
      </main>
    {/if}
    {#if pageRow}
      <main class="internal-stage" id="astra-stage" tabindex="-1">
        <!-- Each destination arrives as its own page: the ground settles in
           while its content rises onto it. Which component arrives comes from
           the surface registry; the keying and props a page already used stay
           with the stage. -->
        {#key pageRow.id}<div class="stage-page" data-page={pageRow.id}>
            <RenderBoundary title={m.surface_render_failed()} retryLabel={m.surface_retry()}>
              {#if pageRow.id === "work" || pageRow.id === "notes" || pageRow.id === "time" || pageRow.id === "gallery"}
                {#key tabs.profile()?.id}<LazyView
                    loader={surfaceView(pageRow.loader)}
                    loadingLabel={m.surface_loading()}
                    failureLabel={m.surface_render_failed()}
                    retryLabel={m.surface_retry()}
                    >{#snippet children(View)}
                      {#if pageRow.id === "notes"}<View
                          profile={tabs.profile()?.id ?? ""}
                          onclose={() => void browserPage.close()}
                        />{:else}<View />{/if}
                    {/snippet}</LazyView
                  >{/key}
              {:else if pageRow.id === "source"}
                {#key tabs.activeId()}<LazyView
                    loader={surfaceView(pageRow.loader)}
                    loadingLabel={m.surface_loading()}
                    failureLabel={m.surface_render_failed()}
                    retryLabel={m.surface_retry()}
                    >{#snippet children(View)}<View
                        tab={tabs.activeId() ?? ""}
                      />{/snippet}</LazyView
                  >{/key}
              {:else}
                <LazyView
                  loader={surfaceView(pageRow.loader)}
                  loadingLabel={m.surface_loading()}
                  failureLabel={m.surface_render_failed()}
                  retryLabel={m.surface_retry()}
                  >{#snippet children(View)}
                    {#if pageRow.id === "downloads"}<View kind="downloads" />{:else}<View />{/if}
                  {/snippet}</LazyView
                >
              {/if}
            </RenderBoundary>
          </div>{/key}
      </main>
    {/if}
  </div>
</div>
{#if ClearSiteData}<ClearSiteData />{/if}
<ContextMenu />
<SplitPicker />

<style>
  /* Keyboard-only way past the chrome: hidden until it takes focus, then a
     chip over the column. Fixed so it never disturbs the shell's layout. */
  .skip-link {
    position: fixed;
    inset-inline-start: 12px;
    top: -48px;
    z-index: 100;
    padding: 8px 12px;
    border-radius: var(--radius-row);
    background: var(--color-raised);
    color: var(--color-text);
    font-size: var(--text-label);
    text-decoration: none;
    box-shadow: var(--shadow-overlay);
    transition: top var(--motion-fast) var(--ease-out);
  }

  .skip-link:focus-visible {
    top: 12px;
    outline: 2px solid var(--color-ring);
    outline-offset: 2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .skip-link {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .skip-link:focus-visible {
      outline-color: Highlight;
      border: 1px solid Highlight;
    }
  }

  .stage-column {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  /* A floating bar is laid over the page instead of taking a row. The page
     keeps the whole stage's rectangle; the bar travels on its own layer and
     must paint the window's own field, not a second chrome tone: the bar and
     the gutter beside it are one surface, and a grey slab over a dark field
     was an obvious patch of colour that appeared and vanished with the bar.
     `fixed` anchors the field to the viewport, so the slice under the bar is
     the same slice of the field the window paints around it. The bar still
     covers the page (the field is opaque) and keeps its soft edge.
     Its ground is opaque: a 94%-opaque chrome plus a 14px backdrop blur
     bought a slightly softer edge, but a blur over a strip that the page
     slides under is re-computed every frame of every slide — the sidebar's
     peek made the whole window feel slow. */
  .stage-column[data-bar-overlay="true"] .stage-bar {
    position: absolute;
    z-index: 30;
    inset-block-start: 0;
    inset-inline: 0;
    background: var(--shell-ground) fixed;
    border-block-end: 1px solid var(--color-border);
    box-shadow: var(--shadow-float);
    transition:
      transform var(--motion-base) var(--ease-out),
      opacity var(--motion-fast) var(--ease-out);
  }

  .stage-column[data-bar-overlay="true"] .stage-bar[data-hidden="true"] {
    opacity: 0;
    pointer-events: none;
    transform: translateY(calc(-100% - 2px));
  }

  .stage-column[data-bar-overlay="true"] .stage-bar[data-hidden="false"] {
    opacity: 1;

    /* No transform at rest: `background-attachment: fixed` is resolved
       against the viewport only while no ancestor/self transform creates a
       containing block, and the field slice must line up with the window's.
       The slide still animates from the translated hidden state. */
    transform: none;
  }

  /* The top edge of the stage is free while the bar is away: reaching it
     brings the bar back. It stays inside the column so the window's own
     drag strip and the sidebar are untouched. When the bar is down the strip
     sits beneath it and lets the bar take the pointer. */
  .bar-reveal {
    position: absolute;
    z-index: 12;
    inset-block-start: 0;
    inset-inline: 0;
    block-size: 8px;
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: default;
  }

  .bar-reveal[data-active="false"] {
    pointer-events: none;
  }

  .bar-reveal:focus-visible {
    outline: none;
    background: var(--color-accent);
  }

  @media (prefers-reduced-motion: reduce) {
    .stage-column[data-bar-overlay="true"] .stage-bar {
      transition: none;
    }
  }

  /* The card the page stands on. A native page is rounded by the shell but
     cannot paint its own drop, and an internal stage paints only its ground,
     so the column draws the card under both. It is transparent and takes no
     pointer: only the drop outside the page's own rectangle shows. */
  .stage-card {
    position: absolute;
    inset-block: var(--main-bar-height) 0;
    inset-inline: var(--main-bar-inset) 0;
    border-radius: var(--content-radius);
    box-shadow: var(--shadow-card);
    pointer-events: none;
  }

  /* The shell moves the native page into the gutter; the card's shadow
     follows it so the drop still traces the page's own edge. */
  .stage-column[data-bar-overlay="true"] .stage-card {
    inset-block-start: 8px;
  }

  .stage-column > :global(main) {
    flex: 1;
    min-height: 0;
  }

  .rail-search {
    display: flex;
    justify-content: center;
    margin-block: 8px 14px;
  }

  .sidebar-mode-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
  }

  .sidebar-mode-body[data-arriving="true"] {
    /* Release the opacity backdrop root after entry so descendant menus can blur. */
    animation: mode-body-in var(--motion-slow) var(--ease-emphasized) backwards;
  }

  @keyframes mode-body-in {
    from {
      opacity: 0;
      translate: 0 6px;
    }
  }
</style>
