/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was obtained with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Host API Tabs module (v1). Firefox owns live tab objects (D-05); this
// module owns the *model*: stable `astra_tab_id`s, window association,
// ordering, pin/discard state, selection, and a per-tab history stack
// driving back/forward. The live `gBrowser` binding lives in
// Content.sys.mjs, which calls these model ops and mirrors them into real
// `<browser>` elements (verified ESR 153 APIs: `gBrowser.addTab(uri,
// {triggeringPrincipal, inBackground})`, `removeTab`, `selectedTab`,
// `moveTabTo(tab, {tabIndex})`, `pinTab`/`unpinTab`,
// `discardBrowser(tab)`, `reloadTab(tab)`, `duplicateTab(tab)`).
// Pure logic, no Firefox internals.

import { emit } from "./Events.sys.mjs";
import { HOST_API_VERSION, admitted, err, ok } from "./Envelope.sys.mjs";
import { Settings } from "./Settings.sys.mjs";
import { releaseSpaceContext } from "./Containers.sys.mjs";
import { dropPicture, isPicture, pictures, pictureFor } from "./TabPictures.sys.mjs";

export { HOST_API_VERSION };

/** Only the host driver may attach a captured picture to an unload. */
export const UNLOAD_PICTURE_TOKEN = Symbol("astra.unload-picture");

export const DEFAULT_WINDOW_ID = "win-1";

function chromeServices() {
  try {
    return globalThis.Services ?? null;
  } catch {
    return null;
  }
}

/**
 * The `win-N` this window's Host API module is bound to. `resource://` modules
 * are per chrome document, so a call that names no window belongs to the
 * window the module runs in — never to `win-1`, which may be another window.
 * `Windows.sys.mjs` owns the id record; this reads the binding, it never
 * makes one (the shell binds its window before any Host call).
 */
function hostWindowId() {
  const services = chromeServices();
  if (!services) return "";
  try {
    const win = globalThis.document?.defaultView ?? null;
    const id = win ? services.astraWindows?.ids?.get(win) : null;
    return typeof id === "string" ? id : "";
  } catch {
    return "";
  }
}

/**
 * One tab id space for the whole process. Each window has its own model, so a
 * per-module counter handed `tab-2` to a second window while the first one
 * still held it. The shared number is the identity; the tab itself stays in
 * its window's model.
 */
function nextTabNumber() {
  const services = chromeServices();
  if (services) {
    try {
      const next = (Number(services.astraTabSeq) || 0) + 1;
      services.astraTabSeq = next;
      return next;
    } catch {
      // A frozen Services keeps this window on its own counter.
    }
  }
  return ++_nextId;
}

// Close placement has no Firefox preference: `next`/`previous` are display
// order, and `recent` is the tab last looked at. The recent stack is per
// window and bounded, because it is a navigation affordance, not a history.
const MRU_CAP = 25;
const _mruByWindow = new Map(); // window_id -> [astra_tab_id] most recent first

// Archive is Astra's own reader of `tabs.archive`. It closes *idle open*
// (Today) tabs; Places history is not touched, so the page is still in
// History after its tab is gone. Every window owns its timer and teardown.
const ARCHIVE_INTERVAL_MS = 5 * 60 * 1000;
const ARCHIVE_AGE_MS = {
  "12h": 12 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};
const _archiveTimers = new Map(); // window_id -> { handle, clearIntervalFn }
let _archiveNow = () => Date.now();

function clockNow() {
  try {
    const value = _archiveNow();
    return Number.isFinite(value) ? value : Date.now();
  } catch {
    return Date.now();
  }
}

/** The open-tab placement this browser would use for a new page. */
function newTabPosition() {
  return Settings.current("tabs.new-position") === "after-current"
    ? "after-current"
    : "end";
}

/**
 * Where a link from another application lands. `new-tab` is not a placement
 * of its own: it defers to `tabs.new-position`. Recomputed on every call so a
 * settings change applies to the next open instead of a stale cached value.
 */
export function resolveExternalPosition() {
  const external = Settings.current("tabs.external-position") ?? "new-tab";
  const placement = external === "new-tab" ? newTabPosition() : external;
  return placement === "after-current" ? "after-current" : "end";
}

function touchMru(astra_tab_id) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return;
  const list = _mruByWindow.get(tab.window_id) ?? [];
  const at = list.indexOf(astra_tab_id);
  if (at >= 0) {
    list.splice(at, 1);
  }
  list.unshift(astra_tab_id);
  if (list.length > MRU_CAP) {
    list.length = MRU_CAP;
  }
  _mruByWindow.set(tab.window_id, list);
}

function forgetMru(astra_tab_id, window_id) {
  const id = window_id || _tabs.get(astra_tab_id)?.window_id;
  if (!id) return;
  const list = _mruByWindow.get(id);
  if (!list) return;
  const at = list.indexOf(astra_tab_id);
  if (at >= 0) list.splice(at, 1);
  if (list.length === 0) _mruByWindow.delete(id);
}

/** The most recently looked-at tab in the same window and space. */
function recentTabFor(tab) {
  if (!tab) return null;
  for (const id of _mruByWindow.get(tab.window_id) ?? []) {
    const candidate = _tabs.get(id);
    if (candidate && candidate.space_id === tab.space_id && id !== tab.astra_tab_id) {
      return id;
    }
  }
  return null;
}

/** Position among the tabs of one window, which is what gb.addTab indexes. */
function windowIndexOf(astra_tab_id) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return -1;
  return _order.filter((id) => _tabs.get(id)?.window_id === tab.window_id).indexOf(astra_tab_id);
}

/**
 * `Tabs.create` insertion. An explicit index still wins (duplicate and the
 * history stack callers use it). Otherwise `after-current` puts the new row
 * immediately after the selected tab; `end` keeps the old append behaviour.
 */
function insertionIndexFor({ index, window_id, space_id }) {
  if (Number.isInteger(index) && index >= 0 && index <= _order.length) {
    return index;
  }
  if (newTabPosition() !== "after-current" || !selectedForWindow(window_id)) {
    return _order.length;
  }
  const selected = _tabs.get(selectedForWindow(window_id));
  if (!selected || selected.window_id !== window_id || selected.space_id !== space_id) {
    return _order.length;
  }
  return _order.indexOf(selected.astra_tab_id) + 1;
}

// Schemes a tab may carry. The content binding loads under the system
// principal and refuses everything but http(s), so an address the stage can
// never show (data:, file:, javascript:, blob:, chrome:, resource:, and any
// about: page other than blank) becomes a New Tab here rather than travelling
// into the model and the projection.
const TAB_SCHEMES = new Set(["http:", "https:"]);

/** Past any real address: the engine cannot load it, so it is refused. */
const MAX_URL_LENGTH = 32 * 1024;

/** The address a tab stores: a loadable web address, or a New Tab. */
export function safeTabUrl(url) {
  if (typeof url !== "string" || url === "") {
    return "about:blank";
  }
  if (url === "about:blank") {
    return url;
  }
  // Firefox's internal blank tab is the engine's New Tab, not a page.
  if (url.startsWith("chrome://browser/content/blanktab")) {
    return "about:blank";
  }
  try {
    return TAB_SCHEMES.has(new URL(url).protocol) ? url : "about:blank";
  } catch {
    return "about:blank";
  }
}

/**
 * Onboarding's keep list: the address native keeps for each site. Chrome draws
 * the marks and names a site by id; the address is native's, so both surfaces
 * cannot disagree about what "kept" means. `tests/contract/onboarding_sites.mjs`
 * compares this table with `ui/app/src/features/onboarding/lib/catalog.ts`.
 */
export const ONBOARDING_SITES = Object.freeze({
  gmail: "https://mail.google.com/",
  "google-calendar": "https://calendar.google.com/",
  slack: "https://app.slack.com/client",
  whatsapp: "https://web.whatsapp.com/",
  notion: "https://www.notion.so/",
  linear: "https://linear.app/",
  github: "https://github.com/",
  figma: "https://www.figma.com/files",
  chatgpt: "https://chatgpt.com/",
  claude: "https://claude.ai/",
  youtube: "https://www.youtube.com/",
  spotify: "https://open.spotify.com/",
});

const _tabs = new Map(); // astra_tab_id -> tab record
const _order = []; // astra_tab_id in display order
const _history = new Map(); // astra_tab_id -> { entries: [url], index: n }
let _nextId = 1;
let _selectedId = "";
/** The tab last looked at in each space, so a switch back returns to it. */
const _selectedBySpace = new Map();
/** The tab each window has in front. A selection in one window must not
 *  repaint (or re-assert) the tab in front of another. */
const _selectedByWindow = new Map();

/** The tab in front of one window, or the process-wide last selection. */
function selectedForWindow(window_id = "") {
  if (window_id) return _selectedByWindow.get(window_id) ?? "";
  return _selectedId;
}

/** The ids one window shows, in model order, for the active space. */
function orderForWindow(window_id = "") {
  return activeOrder().filter(
    (id) => !window_id || _tabs.get(id)?.window_id === window_id,
  );
}

const closedHints = new Map();
export function __closedTabHint(windowId) { return closedHints.get(windowId)?.at(-1) ?? null; }
export function __consumeClosedTabHint(windowId) { closedHints.get(windowId)?.pop(); }

function snapshot(id) {
  const tab = _tabs.get(id);
  if (!tab) {
    return null;
  }
  const h = _history.get(id) ?? { entries: [], index: -1 };
  return {
    ...tab,
    // Private windows must never reach the on-disk organisation store; the
    // Content mount marks their tabs as soon as the native tab is bound.
    private: tab.private === true,
    // A mark belongs to the site that produced it: a navigation that lands on
    // another origin (typed address, `Navigation.commit`) must never keep the
    // old site's reference in a projection.
    icon: tab.icon && originOf(tab.url) === tab.icon.origin ? tab.icon : null,
    // P6c: the sign-in card the app renders under the address field, and the
    // failure an error page stands in front of.
    page_request: tab.page_request ?? null,
    failure: tab.failure ?? null,
    certificate_exception: tab.certificate_exception === true,
    // Drag/drop indices are per window, which is also what gb.addTab takes.
    index: _order
      .filter((entry) => _tabs.get(entry)?.window_id === tab.window_id)
      .indexOf(id),
    canGoBack: h.index > 0,
    canGoForward: h.index >= 0 && h.index < h.entries.length - 1,
    // Native group membership is part of the tab view the sidebar renders.
    group: _groups.get(id) ?? null,
  };
}

function selectInternal(id) {
  const target = _tabs.get(id);
  if (target?.discarded === true) {
    target.discarded = false;
    target.unload_pending = false;
    target.unload_auto = false;
    target.unload_attempt = (target.unload_attempt ?? 0) + 1;
    dropPicture(id);
  }
  for (const tab of _tabs.values()) {
    // Each window owns its selection flag; selecting in one window must not
    // clear the tab in front of every other window.
    if (!target || tab.window_id === target.window_id) {
      tab.selected = tab.astra_tab_id === id;
    }
  }
  _selectedId = id;
  if (target) {
    _selectedByWindow.set(target.window_id, id);
    _selectedBySpace.set(target.space_id, id);
    // One clock feeds the archive age, one feeds the sleep policy.
    target.last_active_at = clockNow();
    target.last_active_ms = Date.now();
    touchMru(id);
  }
  const snap = snapshot(id);
  emit("tab.updated", { ...snap, selected: true });
  return snap;
}

export function __tabsState() {
  return { tabs: _tabs, history: _history, get selectedId() { return _selectedId; } };
}

/** The tab in front of one window; used by that window's Content mount. */
export function __selectedInWindow(window_id = "") {
  return selectedForWindow(window_id);
}

/**
 * Mark a tab as belonging to a private window (P5b). Content calls this when
 * it binds a native tab, because the model itself never learns about window
 * privacy; the organisation store refuses anything not explicitly public.
 */
export function __markPrivate(astra_tab_id, isPrivate) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return false;
  tab.private = isPrivate === true;
  return true;
}

/** Clear a card only if it still belongs to `request` (stale answer safety). */
export function __clearPageRequest(astra_tab_id, request) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return false;
  if (tab.page_request?.request !== request) return false;
  return __setPageRequest(astra_tab_id, null);
}

/** The failed-page standing in front of a tab (P6c). `null` clears it. */
export function __setFailure(astra_tab_id, failure = null) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return false;
  tab.failure = failure;
  // A covering failure replaces the page, so the row must stop naming the
  // engine's error document ("Problem loading page" — an English engine string
  // that does not belong to this product). The host is the honest, neutral
  // label; the pane below it carries the sentence.
  if (failure && failure.covers_page === true) {
    try {
      const host = new URL(failure.url).host;
      if (host) tab.title = host;
    } catch {
      // A malformed failure URL keeps the title it had.
    }
  }
  emit("tab.updated", { astra_tab_id, failure });
  emitItemsChanged();
  return true;
}

/** Mark a page shown past a certificate the person accepted. */
export function __setCertificateException(astra_tab_id, accepted = false, origin = "") {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return false;
  tab.certificate_exception = accepted === true;
  tab.certificate_exception_origin = accepted === true ? origin : "";
  emit("tab.updated", { astra_tab_id, certificate_exception: tab.certificate_exception });
  emitItemsChanged();
  return true;
}

/** The sign-in card for one tab (P6c). `null` closes it. */
export function __setPageRequest(astra_tab_id, request = null) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return false;
  tab.page_request = request;
  emit("tab.updated", { astra_tab_id, page_request: request });
  emitItemsChanged();
  return true;
}

/** Spaces and the active space, without building a projection. */
export function __spacesState() {
  return {
    spaces: _spaces.map((space) => ({ ...space })),
    active_space_id: _activeSpaceId,
    active_profile_id: _activeProfileId,
  };
}

/** The profile whose spaces this window is showing. */
export function __activeProfileId() {
  return _activeProfileId;
}

/** The profile that owns a space, or null for an unknown id. */
export function __spaceOwner(space) {
  return spaceOf(space)?.profile_id ?? null;
}

/**
 * Make a profile the one this window shows. The active space follows: a space
 * from another profile is not left in front, because the person would then be
 * looking at a space the profile does not own.
 */
export function __setActiveProfile(profileId, name = "") {
  if (typeof profileId !== "string" || profileId === "") return false;
  const switched = _activeProfileId !== profileId;
  _activeProfileId = profileId;
  const named = __setProfileName(profileId, name);
  return switched || named;
}

/** Keep the display name of a profile current without selecting it. */
export function __setProfileName(profileId, name) {
  if (typeof profileId !== "string" || profileId === "") return false;
  if (typeof name !== "string" || name === "") return false;
  if (_profileNames.get(profileId) === name) return false;
  _profileNames.set(profileId, name);
  return true;
}

/**
 * Internal ownership move used once when an existing install's unowned
 * spaces are adopted by the running profile. A space never changes owner
 * afterwards; there is no UI command for this.
 */
export function __adoptSpace(space, profileId) {
  const target = spaceOf(space);
  if (!target || target.profile_id !== DEFAULT_PROFILE_ID) return false;
  if (typeof profileId !== "string" || profileId === "") return false;
  target.profile_id = profileId;
  return true;
}

/**
 * Replace the space list from a restored organisation snapshot (P5b). Runs
 * before bootstrap so adopted tabs land in a space that already exists.
 */
export function __applySpaces(spaces, active_space_id = "") {
  if (!Array.isArray(spaces) || spaces.length === 0) return false;
  const seen = new Set();
  const next = [];
  for (const space of spaces) {
    const id = typeof space?.id === "string" ? space.id : "";
    if (!/^space-\d+$/u.test(id) || seen.has(id)) continue;
    seen.add(id);
    next.push({
      id,
      name: typeof space.name === "string" && space.name !== "" ? space.name : id,
      icon: typeof space.icon === "string" ? space.icon : null,
      color: Number.isInteger(space.color) ? space.color : 0,
      theme: typeof space.theme === "string" ? space.theme : null,
      // A snapshot from before ownership existed restores unowned and is
      // adopted by the running profile on the first Profiles read.
      profile_id:
        typeof space.profile_id === "string" && space.profile_id !== ""
          ? space.profile_id
          : DEFAULT_PROFILE_ID,
    });
  }
  if (next.length === 0) return false;
  _spaces = next;
  _activeSpaceId = seen.has(active_space_id) ? active_space_id : next[0].id;
  _activeProfileId =
    next.find((space) => space.id === _activeSpaceId)?.profile_id ??
    DEFAULT_PROFILE_ID;
  const highest = next.reduce((max, space) => {
    const n = Number(/^space-(\d+)$/u.exec(space.id)?.[1] ?? 0);
    return Math.max(max, n);
  }, 1);
  _nextSpaceId = highest + 1;
  return true;
}

// Test-only + Windows.close: close every tab in a window.
export function __closeTabsInWindow(window_id) {
  __forgetWindow(window_id);
  const ids = [..._order].filter((id) => _tabs.get(id)?.window_id === window_id);
  for (const id of ids) {
    _tabs.delete(id);
    _history.delete(id);
    dropPicture(id);
    const i = _order.indexOf(id);
    if (i >= 0) {
      _order.splice(i, 1);
    }
    emit("tab.closed", { astra_tab_id: id, window_id });
  }
  _selectedByWindow.delete(window_id);
  if (_selectedId && !_tabs.has(_selectedId)) {
    _selectedId = "";
    // Never fall back to a tab from another space or window: the page in
    // front would belong to a surface the person is not looking at.
    const first = orderForWindow(window_id)[0] ?? activeOrder()[0];
    if (first !== undefined) {
      selectInternal(first);
    }
  }
  return ids;
}

/** The current unload attempt for a tab; a navigation or wake changes it. */
export function __unloadAttempt(astra_tab_id) {
  return _tabs.get(astra_tab_id)?.unload_attempt ?? 0;
}

/** Invalidate a pending unload because the document is being replaced. */
export function __cancelUnload(astra_tab_id) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return false;
  tab.unload_attempt = (tab.unload_attempt ?? 0) + 1;
  tab.discarded = false;
  tab.unload_pending = false;
  tab.unload_auto = false;
  dropPicture(astra_tab_id);
  return true;
}

/** Cancel every automatic unload still waiting on native preparation. */
export function __cancelAutomaticUnloads() {
  let cancelled = 0;
  for (const tab of _tabs.values()) {
    if (tab.unload_pending !== true || tab.unload_auto !== true) continue;
    tab.unload_attempt = (tab.unload_attempt ?? 0) + 1;
    tab.discarded = false;
    tab.unload_pending = false;
    tab.unload_auto = false;
    dropPicture(tab.astra_tab_id);
    cancelled += 1;
  }
  if (cancelled > 0) emitItemsChanged();
  return cancelled;
}

/** The origin a tab's icon is keyed under, or "" when the URL has none. */
function originOf(url) {
  try {
    const origin = new URL(url).origin;
    return origin && origin !== "null" ? origin : "";
  } catch {
    return "";
  }
}

/** `IconRef` validation: only `{ origin, revision }` reaches the projection. */
function asIconRef(value) {
  if (value === null) {
    return null;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const { origin, revision } = value;
  if (
    typeof origin !== "string" ||
    origin === "" ||
    typeof revision !== "string" ||
    revision === ""
  ) {
    return undefined;
  }
  return { origin, revision };
}

// Live-binding ingress (Content.sys.mjs progress listeners): patch a tab's
// externally-observed fields and announce it. Never throws.
export function __applyExternalUpdate(id, patch = {}) {
  const tab = _tabs.get(id);
  if (!tab) {
    return null;
  }
  if (typeof patch.title === "string") {
    tab.title = patch.title;
  }
  if (typeof patch.url === "string" && patch.url !== "") {
    // A navigation ends any sign-in prompt and failed page from the previous
    // document.
    tab.page_request = null;
    tab.failure = null;
    // A picture belongs to the document it captured, and an external commit
    // also invalidates any unload attempt still preparing that document.
    __cancelUnload(id);
    // An accepted bad certificate belongs to the origin it was accepted for.
    if (tab.certificate_exception && originOf(patch.url) !== tab.certificate_exception_origin) {
      tab.certificate_exception = false;
      tab.certificate_exception_origin = "";
    }
    // An icon belongs to the site that produced it. Landing on another origin
    // (typed address, link, redirect) must clear it at once, or the old site's
    // mark stays on the new page until its own icon arrives.
    const origin = originOf(patch.url);
    if (tab.icon && origin && tab.icon.origin !== origin) {
      tab.icon = null;
    }
    tab.url = patch.url;
  }
  if ("icon" in patch) {
    const icon = asIconRef(patch.icon);
    if (icon !== undefined) {
      tab.icon = icon;
    }
  }
  if (typeof patch.loading === "boolean") {
    tab.loading = patch.loading;
  }
  if (typeof patch.discarded === "boolean") {
    tab.discarded = patch.discarded;
    tab.unload_pending = false;
    tab.unload_auto = false;
    if (!patch.discarded) {
      dropPicture(id);
    }
  }
  // A page making sound is a live fact the media rail reads. It is separate
  // from mute: a muted tab can still be playing, and an audible one is
  // exactly what "Now playing" names.
  if (typeof patch.audible === "boolean") {
    tab.audible = patch.audible;
  }
  // A page still doing something in front counts as activity: its progress
  // events must not let the idle clock run down on the tab the person is on.
  if (tab.selected === true || id === selectedForWindow(tab.window_id)) {
    tab.last_active_ms = Date.now();
  }
  const snap = snapshot(id);
  emit("tab.updated", { ...snap });
  emitItemsChanged();
  return snap;
}

// Test-only: Navigation drives history through these without events of its own.
export function __pushHistory(id, url) {
  let h = _history.get(id);
  if (!h) {
    h = { entries: [], index: -1 };
    _history.set(id, h);
  }
  h.entries = h.entries.slice(0, h.index + 1);
  h.entries.push(url);
  h.index = h.entries.length - 1;
}

export function __historyFor(id) {
  return _history.get(id) ?? null;
}

/** Fill a model history from the engine's restored session history. A tab
 *  restored by SessionStore already has its real entries; without this the
 *  model said "one entry" and Back/Forward were dead on every restored tab. */
export function __syncHistory(id, history) {
  const entries = Array.isArray(history?.entries)
    ? history.entries
        .map((entry) => (typeof entry === "string" ? entry : entry?.url))
        .filter((url) => typeof url === "string" && url !== "")
    : [];
  if (entries.length === 0) return false;
  const index =
    Number.isInteger(history?.index) && history.index >= 0 && history.index < entries.length
      ? history.index
      : entries.length - 1;
  _history.set(id, { entries, index });
  return true;
}

/** Put a tab back in front without touching the MRU stack or activity clock.
 *  The engine selects the successor before it reports TabClose; restoring the
 *  closing tab this way lets `tabs.after-close=recent` step from the tab the
 *  person was really on instead of the engine's neighbour. */
export function __restoreSelection(id) {
  const target = _tabs.get(id);
  if (!target) return false;
  for (const tab of _tabs.values()) {
    if (tab.window_id === target.window_id) {
      tab.selected = tab.astra_tab_id === id;
    }
  }
  _selectedId = id;
  _selectedByWindow.set(target.window_id, id);
  _selectedBySpace.set(target.space_id, id);
  return true;
}

// --- Projection for the product UI (P3-T20) -------------------------------
// The ported app renders from `items-changed` snapshots (ItemsState), not
// from `tab.created`/`tab.updated` deltas. Until astra-core owns this
// projection, the host derives one from its own tab model so the shell can
// paint the real sidebar + New Tab instead of an empty stage.

const PROFILE_ID = "default";

// --- Spaces ---------------------------------------------------------------
// A space is an ordered group of tabs inside one profile. Native owns the
// list and each tab's membership; the projection carries both, so switching
// a space never has to re-open anything.
const DEFAULT_SPACE_ID = "space-1";
// A space belongs to exactly one Astra profile. `default` is the unowned
// value an existing install starts with; the Profiles module adopts those
// spaces into the running profile once, then ownership is immutable.
const DEFAULT_PROFILE_ID = "default";
let _spaces = [
  {
    id: DEFAULT_SPACE_ID,
    name: "Space",
    icon: null,
    color: 0,
    theme: null,
    profile_id: DEFAULT_PROFILE_ID,
  },
];
let _activeSpaceId = DEFAULT_SPACE_ID;
let _activeProfileId = DEFAULT_PROFILE_ID;
const _profileNames = new Map([[DEFAULT_PROFILE_ID, "Personal"]]);

/**
 * Native split-view projection. `Content.mountNative` owns the mapping from
 * Astra tab ids to the engine's tabs, and is the only writer: the members are
 * the live `TabSplitView.tabs` of the split view that owns the selected tab.
 * Native geometry and divider ratios stay native; the app only needs the
 * membership order so a split reads as one row in the sidebar.
 */
let _splitGroup = null;
/** Every native split view in this window, active or suspended. */
let _splitGroups = [];

/** Native tab-group membership, keyed by Astra tab id. Content writes it. */
const _groups = new Map();

/** Replace one tab's native group (or clear it). Returns whether it changed. */
export function __setTabGroup(id, group) {
  if (!id) return false;
  const before = _groups.get(id);
  const beforeKey = before ? `${before.id}|${before.label}|${before.color}|${before.collapsed}` : "";
  if (group === null || group === undefined) {
    _groups.delete(id);
    return beforeKey !== "";
  }
  const next = {
    id: String(group.id ?? ""),
    label: String(group.label ?? ""),
    color: typeof group.color === "string" ? group.color : null,
    collapsed: group.collapsed === true,
  };
  const afterKey = `${next.id}|${next.label}|${next.color}|${next.collapsed}`;
  _groups.set(id, next);
  return beforeKey !== afterKey;
}

/** Replace the split membership (normalised to Astra tab ids). */
export function __setSplitGroup(members) {
  const next =
    Array.isArray(members) && members.length > 1
      ? { members: members.filter((id) => typeof id === "string" && id !== "") }
      : null;
  const before = _splitGroup === null ? "" : _splitGroup.members.join("\u0000");
  const after = next === null ? "" : next.members.join("\u0000");
  _splitGroup = next;
  return before !== after;
}

/** The split membership the projection currently carries. */
export function __splitGroupState() {
  return _splitGroup === null ? null : { members: [..._splitGroup.members] };
}

/** Replace the set of split views the sidebar may render as cards. */
export function __setSplitGroups(groups) {
  const next = [];
  const seen = new Set();
  for (const group of Array.isArray(groups) ? groups : []) {
    const members = (group?.members ?? []).filter(
      (id) => typeof id === "string" && id !== "" && !seen.has(id),
    );
    if (members.length < 2) continue;
    for (const id of members) seen.add(id);
    next.push({ members });
  }
  const before = JSON.stringify(_splitGroups);
  _splitGroups = next;
  return before !== JSON.stringify(next);
}

/** Test/read helper for the card list. */
export function __splitGroupsState() {
  return _splitGroups.map((group) => ({ members: [...group.members] }));
}

/** The active space without building a projection (and without bumping its
 *  revision); host modules use this to scope their own stores. */
export function __activeSpaceId() {
  return _activeSpaceId;
}

/** Each space is its own Firefox container: cookies, logins and site storage
 *  are visible only inside it. Space 1 is the default (no container). */
export function __spaceUserContextId(space) {
  const match = /^space-(\d+)$/u.exec(String(space ?? ""));
  if (!match) return 0;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 1 ? n - 1 : 0;
}
let _nextSpaceId = 2;

function spaceOf(space_id) {
  return _spaces.find((space) => space.id === space_id) ?? null;
}

/** The active space's tabs, in display order. */
function activeOrder() {
  return _order.filter((id) => _tabs.get(id)?.space_id === _activeSpaceId);
}

/**
 * Put a tab where a drop asked for it: immediately before `before` inside its
 * own run (kept tabs, or open ones), or at the end of that run. `_order` is
 * global across spaces, so only this space's slots are rewritten; every other
 * space keeps the positions it had.
 */
function placeInRun(astra_tab_id, before) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) {
    return -1;
  }
  const kept = tab.pinned === true;
  const members = _order.filter(
    (id) => id !== astra_tab_id && _tabs.get(id)?.space_id === tab.space_id
  );
  const run = members.filter((id) => (_tabs.get(id)?.pinned === true) === kept);
  const rest = members.filter((id) => (_tabs.get(id)?.pinned === true) !== kept);
  const at = before === null ? -1 : run.indexOf(before);
  const insertAt = at < 0 ? run.length : at;
  const ordered = [...run.slice(0, insertAt), astra_tab_id, ...run.slice(insertAt)];
  const spaceOrder = kept ? [...ordered, ...rest] : [...rest, ...ordered];
  let cursor = 0;
  for (let i = 0; i < _order.length; i += 1) {
    if (_tabs.get(_order[i])?.space_id === tab.space_id) {
      _order[i] = spaceOrder[cursor];
      cursor += 1;
    }
  }
  return _order.indexOf(astra_tab_id);
}

/** The space in front always has somewhere to go: a window whose active space
 *  holds no tab has nothing to put on the stage, and every caller downstream
 *  (address bar, navigation, content) resolves a selected tab first. A space
 *  keeps its own New Tab, created on demand, in its own display order. */
async function ensureTabInActiveSpace(request_id = "", window_id = "") {
  const order = window_id ? orderForWindow(window_id) : activeOrder();
  if (order.length > 0) {
    return false;
  }
  await Tabs.create({ request_id, url: "about:blank", window_id: window_id || hostWindowId() || DEFAULT_WINDOW_ID });
  return true;
}

/** A new space takes the first unused "Space N" inside its own profile. */
function nextSpaceName(profileId = _activeProfileId) {
  for (let n = 2; n < 1000; n += 1) {
    const name = `Space ${n}`;
    if (
      !_spaces.some(
        (space) => space.profile_id === profileId && space.name === name,
      )
    ) {
      return name;
    }
  }
  return "Space";
}
let _projection = 0;

/** Fixed-width hex so JS string compare orders revisions without BigInt. */
function nextRevision() {
  _projection += 1;
  return _projection.toString(16).padStart(16, "0");
}

/** A tab with no committed page is a New Tab: `url` is null, not about:blank. */
function tabView(id) {
  const tab = _tabs.get(id);
  if (!tab) {
    return null;
  }
  const h = _history.get(id) ?? { entries: [], index: -1 };
  const blank =
    !tab.url ||
    tab.url === "about:blank" ||
    tab.url.startsWith("chrome://browser/content/blanktab");
  return {
    id,
    projection_revision: nextRevision(),
    title: tab.title || (blank ? "New Tab" : ""),
    url: blank ? null : tab.url,
    loading: tab.loading === true,
    can_go_back: h.index > 0,
    can_go_forward: h.index >= 0 && h.index < h.entries.length - 1,
    // The reference, never the pixels: chrome keeps rasters from
    // `favicons-changed` and repaints only when the revision changes. A ref
    // from another origin is a stale mark and is not projected.
    icon:
      tab.icon && originOf(tab.url) === tab.icon.origin ? tab.icon : null,
    // P6c: the sign-in card and the failed page are part of the projection
    // the app renders, not just the list/get view.
    page_request: tab.page_request ?? null,
    failure: tab.failure ?? null,
    certificate_exception: tab.certificate_exception === true,
    // Present while the page makes sound or is muted. The rail's media list
    // reads this, so a playing tab appears even before it is switched away
    // from (the previous shape only projected mute, so an unmuted video in
    // the tab in front looked like "Nothing playing").
    audio:
      tab.audible || tab.muted
        ? { muted: tab.muted === true, can_mute: true }
        : null,
    // The rail's sleeping list and the essential tile both read this. It is
    // the model's own state, set by `Tabs.unload`; a tab is only shown as
    // sleeping once the content binding confirms the browser was released.
    availability:
      tab.discarded === true && tab.unload_pending !== true ? { state: "sleeping" } : null,
    // Only an unloaded tab carries a picture: a live page renders itself, and
    // a picture left behind after wake would be a stale copy of the page.
    picture:
      tab.discarded === true && tab.unload_pending !== true ? pictureFor(id) : null,
    group: _groups.get(id) ?? null,
  };
}

/** Build the ItemsState the product UI renders (bindings.ts: ItemsState). */
export function __itemsSnapshot(window_id = "") {
  const shown = (id) =>
    _tabs.has(id) && (!window_id || _tabs.get(id)?.window_id === window_id);
  const order = activeOrder().filter(shown);
  // Kept sites are the section above Today, and their run comes first: the
  // sidebar, the rail and the dock all read the order from these nodes.
  const kept = order.filter((id) => _tabs.get(id)?.pinned === true);
  const open = order.filter((id) => _tabs.get(id)?.pinned !== true);
  const tabs = [...kept, ...open].map(tabView).filter(Boolean);
  const selected = selectedForWindow(window_id);
  const active = selected && order.includes(selected) ? selected : (order[0] ?? null);
  return {
    projection_revision: nextRevision(),
    // Window-scoped so a shell can drop another window's projection. The app
    // reads its own snapshot through the frame; no tab crosses the boundary.
    window_id: window_id || _tabs.get(active)?.window_id || DEFAULT_WINDOW_ID,
    // `id` stays the build's stable scope ("default") for command routing;
    // `name` follows the profile whose spaces are in front.
    profile: {
      id: PROFILE_ID,
      name: _profileNames.get(_activeProfileId) ?? "Personal",
      kind: "default",
    },
    spaces: _spaces.map((space) => ({
      ...space,
      tabs: _order.filter(
        (id) => shown(id) && _tabs.get(id)?.space_id === space.id,
      ).length,
      // The switcher stacks the mark of the space's first tabs beside its
      // name. A tab with no icon yet is null, which the app draws as a globe.
      previews: _order
        .filter((id) => shown(id) && _tabs.get(id)?.space_id === space.id)
        .slice(0, 3)
        .map((id) => _tabs.get(id)?.icon ?? null),
    })),
    active_space_id: _activeSpaceId,
    nodes: [
      ...kept.map((id) => ({
        id,
        parent_id: null,
        section: "favorites",
        kind: { type: "tab", tab_id: id },
      })),
      ...open.map((id) => ({
        id,
        parent_id: null,
        section: "today",
        kind: { type: "tab", tab_id: id },
      })),
    ],
    tabs,
    active,
    // Only a group whose members all still exist and are in this window is a
    // split; a close that the native side has not yet reported must not leave
    // a ghost row.
    split_group:
      _splitGroup !== null &&
      _splitGroup.members.length > 1 &&
      _splitGroup.members.every((id) => order.includes(id))
        ? { members: [..._splitGroup.members] }
        : null,
    split_groups:
      _splitGroups
        .filter(
          (group) =>
            group.members.length > 1 &&
            group.members.every((id) => order.includes(id)),
        )
        .map((group) => ({ members: [...group.members] }))
        .filter((group) => group.members.length > 1) || null,
  };
}

/** Announce the full projection; the app replaces its tree with it.
 *  One event per window: the snapshot carries that window's own tabs, and the
 *  shell drops anything whose `window_id` is not its own. */
export function emitItemsChanged() {
  const ids = new Set();
  for (const tab of _tabs.values()) {
    if (typeof tab.window_id === "string" && tab.window_id !== "") {
      ids.add(tab.window_id);
    }
  }
  for (const id of _mruByWindow.keys()) ids.add(id);
  if (ids.size === 0) ids.add(DEFAULT_WINDOW_ID);
  for (const id of ids) {
    emit("items-changed", __itemsSnapshot(id));
  }
}

const _deletionQueues = new Map(); // profile_id -> tail promise
const _deletingSpaces = new Set(); // space ids whose deletion is in flight

/** Run one deletion at a time per profile, so the last-space guard and the
 *  destructive erase cannot interleave with another deletion of the same
 *  profile. */
function serializedDeletion(profileId, task) {
  const tail = _deletionQueues.get(profileId) ?? Promise.resolve();
  const run = tail.then(task, task);
  const settled = run.then(
    () => {},
    () => {},
  );
  _deletionQueues.set(profileId, settled);
  settled.then(() => {
    if (_deletionQueues.get(profileId) === settled) {
      _deletionQueues.delete(profileId);
    }
  });
  return run;
}

async function deleteSpaceLocked({ request_id = "", space = "", owner = "" } = {}) {
  if (_spaces.length <= 1) return { operation_id: null, accepted: false };
  const at = _spaces.findIndex((entry) => entry.id === space);
  if (at < 0) return { operation_id: null, accepted: false };
  const target = _spaces[at];
  const removingProfile = typeof owner === "string" && owner === target.profile_id;
  const owned = _spaces.filter(
    (entry) => entry.profile_id === target.profile_id,
  ).length;
  if (!removingProfile) {
    if (target.profile_id !== _activeProfileId) {
      return { operation_id: null, accepted: false };
    }
    if (owned <= 1) return { operation_id: null, accepted: false };
  }
  _deletingSpaces.add(space);
  try {
    return await finishSpaceDeletion({ request_id, space, removingProfile });
  } finally {
    _deletingSpaces.delete(space);
  }
}

async function finishSpaceDeletion({ request_id, space, removingProfile }) {
  // Its tabs close with it: a tab cannot outlive the space that held it.
  // Close them before the erase — a live page in the container could write
  // storage during the awaited cleaner and survive the confirmation.
  for (const id of [..._order].filter((id) => _tabs.get(id)?.space_id === space)) {
    const closedWindowId = _tabs.get(id)?.window_id ?? DEFAULT_WINDOW_ID;
    _tabs.delete(id);
    _history.delete(id);
    dropPicture(id);
    const i = _order.indexOf(id);
    if (i >= 0) _order.splice(i, 1);
    emit("tab.closed", { astra_tab_id: id, window_id: closedWindowId });
  }
  // Every Astra profile's spaces live in the running directory's container
  // store, so the release applies to any deletion. `removingProfile` only
  // relaxes the last-space guard.
  const released = await releaseSpaceContext(space);
  if (!released) {
    return { operation_id: null, accepted: false };
  }
  // Nothing may have bound a tab while the cleaner ran; a tab that slipped in
  // would repopulate the store after the confirmation, so refuse and keep the
  // space rather than leave it behind.
  if ([..._order].some((id) => _tabs.get(id)?.space_id === space)) {
    return { operation_id: null, accepted: false };
  }
  // A reorder can run while the erase awaits, so the index is re-resolved.
  const index = _spaces.findIndex((entry) => entry.id === space);
  if (index < 0) return { operation_id: null, accepted: false };
  _spaces.splice(index, 1);
  emit("space.deleted", { space });
  if (_activeSpaceId === space) {
    const next = _spaces[Math.min(index, _spaces.length - 1)];
    _activeSpaceId = next.id;
    _activeProfileId = next.profile_id;
    _selectedId = "";
    const first = activeOrder()[0];
    if (first !== undefined) {
      selectInternal(first);
    } else {
      // The space that takes over may hold none of the closed space's tabs.
      await ensureTabInActiveSpace(request_id);
    }
  }
  emitItemsChanged();
  return { operation_id: null, accepted: true };
}

export const Tabs = {
  // The app calls this on boot (and retries) to receive its first snapshot.
  // A window always has one tab, so an empty model gets a fresh New Tab.
  async bootstrap({ request_id = "", window_id = "" } = {}) {
    const window = window_id || hostWindowId() || DEFAULT_WINDOW_ID;
    // A window always has one tab; another window's tabs are not this one's.
    // Bootstrapping `win-2` must not create a row in `win-1` or find the
    // normal window's New Tab and call it done.
    const hasTab = _order.some((id) => _tabs.get(id)?.window_id === window);
    if (!hasTab) {
      const astra_tab_id = `tab-${nextTabNumber()}`;
      _tabs.set(astra_tab_id, {
        astra_tab_id,
        url: "",
        title: "",
        selected: true,
        window_id: window,
        space_id: _activeSpaceId,
        pinned: false,
        discarded: false,
        muted: false,
        last_active_at: clockNow(),
        last_active_ms: Date.now(),
      });
      _order.push(astra_tab_id);
      // The New Tab is the first place in the tab's own history: Back from the
      // first page returns here instead of stopping at the first search.
      __pushHistory(astra_tab_id, "about:blank");
      _selectedId = astra_tab_id;
      _selectedByWindow.set(window, astra_tab_id);
      touchMru(astra_tab_id);
    }
    emitItemsChanged();
    return ok(request_id, { bootstrapped: true, selected_tab_id: _selectedId });
  },

  async create({ request_id = "", url = "about:blank", background = false, window_id = "", index = -1, dedupe = true } = {}) {
    if (typeof url !== "string" || url === "") {
      return err(request_id, "invalid_url", "url must be a non-empty string");
    }
    // An address the engine can never load (well past any real URL) used to be
    // coerced to a blank tab and reported as admitted. Refuse it here instead
    // of leaving a tab that silently ignores what was typed.
    if (url.length > MAX_URL_LENGTH) {
      return err(request_id, "invalid_url", "the address is too long");
    }
    url = safeTabUrl(url);
    window_id = window_id || hostWindowId() || DEFAULT_WINDOW_ID;
    const space_id = _activeSpaceId;
    // A space being deleted must not gain a tab during the awaited erase; the
    // page would outlive the space and repopulate the store after the
    // confirmation read.
    if (_deletingSpaces.has(space_id)) {
      return err(request_id, "space_deleting", "the space is being deleted");
    }
    // "Switch to an existing tab": opening a page that is already open in this
    // window and space selects that row instead of making a second copy. The
    // setting had a UI but no host reader at all.
    if (dedupe && url !== "about:blank" && Settings.current("tabs.switch-to-open") !== "false") {
      const existing = activeOrder()
        .map((id) => _tabs.get(id))
        .find(
          (tab) =>
            tab &&
            tab.window_id === window_id &&
            tab.space_id === space_id &&
            tab.private !== true &&
            tab.url === url,
        );
      if (existing) {
        if (!background || selectedForWindow(window_id) === "") selectInternal(existing.astra_tab_id);
        emitItemsChanged();
        return admitted(request_id, {
          astra_tab_id: existing.astra_tab_id,
          url,
          window_id,
          existing: true,
        });
      }
    }
    const astra_tab_id = `tab-${nextTabNumber()}`;
    _tabs.set(astra_tab_id, {
      astra_tab_id,
      url,
      title: "",
      selected: false,
      window_id,
      space_id,
      pinned: false,
      discarded: false,
      muted: false,
      private: false,
      last_active_at: clockNow(),
      last_active_ms: Date.now(),
    });
    const at = insertionIndexFor({ index, window_id, space_id });
    _order.splice(at, 0, astra_tab_id);
    // Seed the New Tab, then the page: a tab opened straight at a URL can
    // still step Back to the blank place it started from.
    __pushHistory(astra_tab_id, "about:blank");
    if (url !== "about:blank") __pushHistory(astra_tab_id, url);
    emit("tab.created", {
      astra_tab_id,
      url,
      window_id,
      // The index the native tab should take in gb.tabs: the projection's
      // order and the engine's tab strip must be the same list.
      index: windowIndexOf(astra_tab_id),
    });
    if (!background || selectedForWindow(window_id) === "") {
      selectInternal(astra_tab_id);
    }
    emitItemsChanged();
    return admitted(request_id, { astra_tab_id, url, window_id, index: at });
  },

  async select({ request_id = "", astra_tab_id = "" } = {}) {
    const target = _tabs.get(astra_tab_id);
    if (!target) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    // Selecting a tab from another space brings that space forward: a
    // selection outside the active space would leave the stage, the sidebar
    // and the address bar naming different tabs.
    if (target.space_id !== _activeSpaceId) {
      _activeSpaceId = target.space_id;
    }
    // Selecting a sleeping tab is how the person wakes it; `selectInternal`
    // clears the flag and releases the picture on every selection path.
    const snap = selectInternal(astra_tab_id);
    emitItemsChanged();
    return admitted(request_id, { astra_tab_id, url: snap.url, window_id: snap.window_id });
  },

  async close({ request_id = "", astra_tab_id = "" } = {}) {
    const tab = _tabs.get(astra_tab_id);
    const windowId = tab?.window_id ?? DEFAULT_WINDOW_ID;
    // Where it sat in the space that is on screen, before it leaves the order.
    const closedAt = orderForWindow(windowId).indexOf(astra_tab_id);
    if (tab && !tab.private) {
      const hints = closedHints.get(windowId) ?? [];
      hints.push({ blank: (!tab.url || tab.url === "about:blank") && (_history.get(astra_tab_id)?.entries.length ?? 0) <= 1, index: closedAt });
      if (hints.length > 25) hints.shift();
      closedHints.set(windowId, hints);
    }
    const strategy = Settings.current("tabs.after-close") ?? "next";
    forgetMru(astra_tab_id, tab?.window_id);
    dropPicture(astra_tab_id);
    const existed = _tabs.delete(astra_tab_id);
    _history.delete(astra_tab_id);
    const i = _order.indexOf(astra_tab_id);
    if (i >= 0) {
      _order.splice(i, 1);
    }
    if (existed) {
      emit("tab.closed", { astra_tab_id, window_id: tab.window_id });
      // The closed tab is no longer anyone's remembered selection.
      const wasSelected = selectedForWindow(windowId) === astra_tab_id;
      for (const [space, id] of _selectedBySpace) {
        if (id === astra_tab_id) _selectedBySpace.delete(space);
      }
      for (const [window_id, id] of _selectedByWindow) {
        if (id === astra_tab_id) _selectedByWindow.delete(window_id);
      }
      if (wasSelected || _selectedId === astra_tab_id) {
        if (_selectedId === astra_tab_id) _selectedId = "";
        const after = orderForWindow(windowId);
        let next;
        if (strategy === "recent") {
          // The tab last looked at, not the tab whose owner opened this one:
          // `browser.tabs.selectOwnerOnClose` is a different question and is
          // deliberately not mapped onto this setting.
          next = recentTabFor(tab);
        }
        if (next === null || next === undefined) {
          if (strategy === "previous") {
            // At the first row there is no left neighbour; the new first row
            // is the sensible fallback, not the far end of the strip.
            next = after[closedAt - 1] ?? after[closedAt] ?? after[after.length - 1];
          } else {
            // `next` (the row that took its place), and the same fallback a
            // native browser uses at either end of the strip.
            next = after[closedAt] ?? after[after.length - 1];
          }
        }
        if (next !== undefined && next !== null) {
          selectInternal(next);
        } else {
          await ensureTabInActiveSpace(request_id, windowId);
        }
      }
    }
    emitItemsChanged();
    return admitted(request_id, { closed: existed });
  },

  // --- Spaces -------------------------------------------------------------
  // Each answers an OperationAdmission: the projection that follows is the
  // result, so the UI never guesses what native did.

  /**
   * Create a space inside one profile. `profile` is the owner; without one
   * the active profile owns it. `activate: false` lets the Profiles page
   * mint a profile's home space without moving the window into it.
   */
  async createSpace({
    request_id = "",
    name = "",
    look = null,
    profile = "",
    activate = true,
  } = {}) {
    const owner =
      typeof profile === "string" && profile !== "" ? profile : _activeProfileId;
    if (typeof owner !== "string" || owner === "") {
      return { operation_id: null, accepted: false };
    }
    const previous = _activeSpaceId;
    const previousProfile = _activeProfileId;
    const id = `space-${_nextSpaceId++}`;
    _spaces.push({
      id,
      name:
        typeof name === "string" && name.trim() !== ""
          ? name.trim()
          : nextSpaceName(owner),
      icon: look?.icon ?? null,
      color: Number.isInteger(look?.color) ? look.color : 0,
      theme: look?.theme ?? null,
      profile_id: owner,
    });
    if (activate !== false) {
      _activeSpaceId = id;
      _activeProfileId = owner;
      _selectedId = "";
      // The new space is in front, so it needs its own New Tab rather than an
      // empty stage. `create` announces it; the snapshot below is the result.
      await ensureTabInActiveSpace(request_id);
      emit("space.switched", { space: id, previous, previous_profile: previousProfile });
    }
    emitItemsChanged();
    return { operation_id: null, accepted: true };
  },

  async updateSpace({ request_id = "", space = "", name = "", look = null, owner = "" } = {}) {
    const target = spaceOf(space);
    if (!target) return { operation_id: null, accepted: false };
    // A space is edited only inside the profile it belongs to. `owner` is the
    // internal profile-rename path; no UI caller passes it.
    if (target.profile_id !== _activeProfileId && owner !== target.profile_id) {
      return { operation_id: null, accepted: false };
    }
    if (typeof name === "string" && name.trim() !== "") target.name = name.trim();
    if (look) {
      target.icon = look.icon ?? null;
      target.color = Number.isInteger(look.color) ? look.color : target.color;
      target.theme = look.theme ?? null;
    }
    emitItemsChanged();
    return { operation_id: null, accepted: true };
  },

  /**
   * Delete a space. A profile keeps at least one space, so the last one of a
   * profile is refused. `owner` is an internal bypass used only when the
   * profile itself is being deleted; a UI caller never passes it.
   */
  async deleteSpace({ request_id = "", space = "", owner = "" } = {}) {
    const target = spaceOf(space);
    if (!target) return { operation_id: null, accepted: false };
    // Deletions of one profile are serialized so the last-space guard is
    // checked under the same lock that performs the destructive erase.
    return serializedDeletion(target.profile_id, () =>
      deleteSpaceLocked({ request_id, space, owner }),
    );
  },

  async reorderSpace({ request_id = "", space = "", before = null } = {}) {
    const at = _spaces.findIndex((entry) => entry.id === space);
    if (at < 0) return { operation_id: null, accepted: false };
    const movedSpace = _spaces[at];
    if (movedSpace.profile_id !== _activeProfileId) {
      return { operation_id: null, accepted: false };
    }
    // Reordering never crosses the profile boundary: a neighbour from
    // another profile is not a position this space can take.
    const beforeSpace = before === null ? null : spaceOf(before);
    const anchor =
      beforeSpace && beforeSpace.profile_id === movedSpace.profile_id
        ? before
        : null;
    const [moved] = _spaces.splice(at, 1);
    const to = anchor === null ? _spaces.length : _spaces.findIndex((entry) => entry.id === anchor);
    _spaces.splice(to < 0 ? _spaces.length : to, 0, moved);
    emitItemsChanged();
    return { operation_id: null, accepted: true };
  },

  async switchSpace({ request_id = "", space = "" } = {}) {
    const target = spaceOf(space);
    if (!target) return { operation_id: null, accepted: false };
    if (_deletingSpaces.has(space)) {
      return { operation_id: null, accepted: false };
    }
    const previous = _activeSpaceId;
    const previousProfile = _activeProfileId;
    _activeSpaceId = space;
    // Switching to a space always selects its owner; a window cannot show a
    // space whose profile is not the one in front.
    _activeProfileId = target.profile_id;
    const candidates = activeOrder();
    const remembered = _selectedBySpace.get(space);
    const chosen =
      remembered !== undefined && candidates.includes(remembered) ? remembered : candidates[0];
    _selectedId = "";
    if (chosen !== undefined) {
      selectInternal(chosen);
    } else {
      // Coming back to a space that was left without tabs lands on its own
      // New Tab instead of a stage nothing owns.
      await ensureTabInActiveSpace(request_id);
    }
    // The profile roster follows the active space; this is the one signal a
    // plain space switch (or a profile switch driving one) needs.
    emit("space.switched", {
      space,
      previous,
      profile: _activeProfileId,
      previous_profile: previousProfile,
    });
    emitItemsChanged();
    return { operation_id: null, accepted: true };
  },

  async stepSpace({ request_id = "", step = 1 } = {}) {
    if (!Number.isInteger(step) || step === 0) return { operation_id: null, accepted: false };
    // Stepping stays inside the profile in front; spaces of another profile
    // are reached by switching profiles, not by walking past a boundary.
    const visible = _spaces.filter(
      (entry) => entry.profile_id === _activeProfileId,
    );
    const at = visible.findIndex((entry) => entry.id === _activeSpaceId);
    if (at < 0 || visible.length === 0) return { operation_id: null, accepted: false };
    const next = (at + (step > 0 ? 1 : -1) + visible.length) % visible.length;
    return Tabs.switchSpace({ request_id, space: visible[next].id });
  },

  async moveTabToSpace({ request_id = "", tab = "", space = "" } = {}) {
    const target = _tabs.get(tab);
    const targetSpace = spaceOf(space);
    if (!target || !targetSpace) return { operation_id: null, accepted: false };
    // A tab may only move inside its own profile. Moving it into a space of
    // another profile would put a page from one profile in the other's
    // container, which is exactly the boundary this model keeps.
    if (targetSpace.profile_id !== _activeProfileId) {
      return { operation_id: null, accepted: false };
    }
    const previousSpace = target.space_id;
    target.space_id = space;
    if (previousSpace !== space) {
      // A moved tab gets a new native binding in the target container; the old
      // document's picture and sleeping flag no longer describe it.
      __cancelUnload(tab);
      emit("tab.space-changed", {
        astra_tab_id: tab,
        from_space_id: previousSpace,
        space_id: space,
      });
    }
    if (space !== _activeSpaceId) {
      const i = _order.indexOf(tab);
      if (i >= 0) _order.splice(i, 1);
      _order.push(tab);
      if (_selectedId === tab) {
        _selectedId = "";
        const first = activeOrder()[0];
        if (first !== undefined) {
          selectInternal(first);
        } else {
          // The moved tab was the space's last one; the space that stays in
          // front gets its own New Tab rather than an empty stage.
          await ensureTabInActiveSpace(request_id);
        }
      }
    }
    emitItemsChanged();
    return { operation_id: null, accepted: true };
  },

  async list({ request_id = "", window_id = "" } = {}) {
    const ids = window_id
      ? _order.filter((id) => _tabs.get(id)?.window_id === window_id)
      : [..._order];
    return ok(request_id, {
      tabs: ids.map((id) => snapshot(id)),
      selected_tab_id: selectedForWindow(window_id),
    });
  },

  async get({ request_id = "", astra_tab_id = "" } = {}) {
    const snap = snapshot(astra_tab_id);
    if (!snap) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    return ok(request_id, { tab: snap });
  },

  // Reorder a tab within its window's display order.
  async move({ request_id = "", astra_tab_id = "", index = 0 } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    if (!Number.isInteger(index) || index < 0) {
      return err(request_id, "invalid_index", "index must be a non-negative integer");
    }
    // The UI's index is the row position inside the tab's space; `_order` is
    // global across spaces, so splice within the space's slice.
    const from = _order.indexOf(astra_tab_id);
    const siblings = _order.filter(
      (id) => id !== astra_tab_id && _tabs.get(id)?.space_id === tab.space_id
    );
    const anchor = siblings[Math.min(index, siblings.length)] ?? null;
    let clamped = from;
    if (from >= 0) {
      _order.splice(from, 1);
      clamped = anchor === null ? _order.length : _order.indexOf(anchor);
      if (clamped < 0) clamped = _order.length;
      _order.splice(clamped, 0, astra_tab_id);
    }
    emit("tab.moved", { astra_tab_id, from_index: from, to_index: clamped });
    // The projection owns sidebar order, so a moved row has to reach it.
    emitItemsChanged();
    return admitted(request_id, { astra_tab_id, index: clamped });
  },

  // Fork a tab: same URL/history, new id, placed next to the source.
  async duplicate({ request_id = "", astra_tab_id = "", background = false } = {}) {
    const src = _tabs.get(astra_tab_id);
    if (!src) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    const created = await Tabs.create({
      request_id,
      // A New Tab has no committed address; its copy is another New Tab, not
      // an `invalid_url` refusal.
      url: src.url || "about:blank",
      background: true,
      window_id: src.window_id,
      index: _order.indexOf(astra_tab_id) + 1,
      // Duplicate is an explicit "make a copy"; it is never the dedupe path.
      dedupe: false,
    });
    if (created.error) {
      return created;
    }
    const dupId = created.astra_tab_id;
    const srcHist = _history.get(astra_tab_id);
    if (srcHist) {
      _history.set(dupId, { entries: [...srcHist.entries], index: srcHist.index });
    }
    const dup = _tabs.get(dupId);
    dup.title = src.title;
    dup.pinned = src.pinned;
    // A fork of a loaded page usually lands on the same origin while it
    // reloads, so it may keep the source's mark until its own arrives.
    dup.icon = src.icon ?? null;
    if (!background) {
      selectInternal(dupId);
    }
    // `create` announced the fork before the title/history were copied; the
    // sidebar would otherwise show the new row as an untitled blank.
    emitItemsChanged();
    return admitted(request_id, {
      astra_tab_id: dupId,
      url: src.url,
      source_tab_id: astra_tab_id,
    });
  },

  async pin({ request_id = "", astra_tab_id = "" } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    tab.pinned = true;
    emit("tab.pinned", { astra_tab_id });
    return admitted(request_id, { astra_tab_id, pinned: true });
  },

  async unpin({ request_id = "", astra_tab_id = "" } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    tab.pinned = false;
    emit("tab.unpinned", { astra_tab_id });
    return admitted(request_id, { astra_tab_id, pinned: false });
  },

  /**
   * The app's one placement verb: keep a tab (pin it) or let it go, and put it
   * before `before` inside its run. A drag calls this for a reorder just as for
   * a keep, so a tab never changes section without also landing where the
   * person let go of it.
   */
  async setEssential({ request_id = "", astra_tab_id = "", essential = false, before = null } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    if (typeof essential !== "boolean") {
      return err(request_id, "invalid_essential", "essential must be a boolean");
    }
    let anchor = typeof before === "string" && before !== "" ? before : null;
    if (anchor === astra_tab_id) {
      anchor = null;
    }
    if (anchor !== null) {
      const target = _tabs.get(anchor);
      if (!target) {
        return err(request_id, "no_such_tab", `unknown tab ${anchor}`);
      }
      // A row can only be placed among the tabs its list shows, so an anchor
      // from another space is a stale drop, not a position.
      if (target.space_id !== tab.space_id) {
        return err(request_id, "tab_in_other_space", `unknown tab ${anchor} in this space`);
      }
    }
    const changed = tab.pinned !== essential;
    const from = _order.indexOf(astra_tab_id);
    tab.pinned = essential;
    const index = placeInRun(astra_tab_id, anchor);
    if (changed) {
      emit(essential ? "tab.pinned" : "tab.unpinned", { astra_tab_id });
    }
    emit("tab.moved", { astra_tab_id, from_index: from, to_index: index });
    // The projection owns which section a tab sits in, so a kept or moved row
    // has to reach it.
    emitItemsChanged();
    return admitted(request_id, { astra_tab_id, pinned: essential, index });
  },

  /**
   * Keep an onboarding catalog site in Essentials. If its address is not open
   * in this space it opens in the background, then the tab is pinned. The
   * answer is only an admission: the app reads "kept" from the favorites
   * projection, so a site never appears kept because a reply said so.
   */
  async keepSite({ request_id = "", site = "", window_id = "" } = {}) {
    const url = ONBOARDING_SITES[site];
    if (typeof url !== "string") {
      return err(request_id, "unknown_site", `unknown site ${site}`);
    }
    window_id = window_id || hostWindowId() || DEFAULT_WINDOW_ID;
    const open = activeOrder()
      .map((id) => _tabs.get(id))
      .find((tab) => tab && tab.space_id === _activeSpaceId && tab.url === url);
    let astra_tab_id = open?.astra_tab_id ?? "";
    if (!astra_tab_id) {
      const created = await Tabs.create({
        request_id,
        url,
        background: true,
        window_id,
      });
      if (created?.error) return created;
      astra_tab_id = created?.astra_tab_id ?? "";
    }
    if (!astra_tab_id) {
      return err(request_id, "not_created", "the site tab was not created");
    }
    const pinned = await Tabs.setEssential({
      request_id,
      astra_tab_id,
      essential: true,
    });
    if (pinned?.error) return pinned;
    return admitted(request_id, { astra_tab_id, url, kept: true });
  },

  /**
   * Let go of an onboarding catalog site: unpin the tab native kept at its
   * address. The tab itself stays, so a site the person was using is not
   * closed behind their back; closing an Essential keeps it.
   */
  async releaseSite({ request_id = "", site = "", window_id = DEFAULT_WINDOW_ID } = {}) {
    const url = ONBOARDING_SITES[site];
    if (typeof url !== "string") {
      return err(request_id, "unknown_site", `unknown site ${site}`);
    }
    const kept = activeOrder()
      .map((id) => _tabs.get(id))
      .find(
        (tab) =>
          tab &&
          tab.space_id === _activeSpaceId &&
          tab.pinned === true &&
          tab.url === url,
      );
    if (!kept) {
      return admitted(request_id, { url, released: false });
    }
    const unpinned = await Tabs.setEssential({
      request_id,
      astra_tab_id: kept.astra_tab_id,
      essential: false,
    });
    if (unpinned?.error) return unpinned;
    return admitted(request_id, {
      astra_tab_id: kept.astra_tab_id,
      url,
      released: true,
    });
  },

  // Sleep a tab by unloading it: keep the session row (URL, scroll, history),
  // store the picture, then let the content binding drop the tab's content
  // browser. `discard` is the no-picture alias the older callers and contract
  // suites use.
  async unload({
    request_id = "",
    astra_tab_id = "",
    picture = null,
    token = null,
    expected_url = "",
    automatic = false,
  } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    if (tab.private === true) {
      return err(request_id, "private_tab", "a private tab records no picture");
    }
    // An automatic unload names the document it captured. A navigation that
    // landed in between invalidates the attempt instead of hibernating the
    // replacement document under the previous picture.
    if (expected_url && tab.url !== expected_url) {
      return err(request_id, "stale_unload", "the tab moved after the capture");
    }
    // An explicit repeat does not supersede an unload that is already pending
    // or complete: the tab stays asleep and keeps the picture it has.
    if (tab.discarded === true) {
      const pending = tab.unload_pending === true;
      return admitted(request_id, {
        astra_tab_id,
        discarded: true,
        unloaded: !pending,
        pending,
        picture: pictures.has(astra_tab_id),
        attempt: tab.unload_attempt ?? 0,
      });
    }
    tab.discarded = true;
    tab.unload_pending = true;
    tab.unload_auto = automatic === true;
    tab.unload_attempt = (tab.unload_attempt ?? 0) + 1;
    // A caller on the wire cannot supply pixels: only the host driver holds
    // the token, and `tabs_discard` still routes to the no-picture method.
    if (token === UNLOAD_PICTURE_TOKEN && isPicture(picture)) {
      pictures.put(astra_tab_id, picture, { window_id: tab.window_id });
    } else {
      dropPicture(astra_tab_id);
    }
    emit("tab.discarded", {
      astra_tab_id,
      unloaded: true,
      picture: pictures.has(astra_tab_id),
    });
    // The sleeping list reads the projection; a discard that never reaches it
    // leaves the rail claiming there is nothing asleep.
    emitItemsChanged();
    return admitted(request_id, {
      astra_tab_id,
      discarded: true,
      unloaded: false,
      pending: true,
      picture: pictures.has(astra_tab_id),
      attempt: tab.unload_attempt,
    });
  },

  async discard({ request_id = "", astra_tab_id = "" } = {}) {
    return Tabs.unload({ request_id, astra_tab_id });
  },
  async wakeup({ request_id = "", astra_tab_id = "" } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    dropPicture(astra_tab_id);
    tab.discarded = false;
    tab.unload_pending = false;
    tab.unload_attempt = (tab.unload_attempt ?? 0) + 1;
    // A freshly restored tab starts its idle clock now; otherwise the next
    // pass would immediately discard it again.
    tab.last_active_ms = Date.now();
    emit("tab.restored", { astra_tab_id, url: tab.url });
    emitItemsChanged();
    return admitted(request_id, { astra_tab_id, discarded: false, url: tab.url });
  },

  /**
   * Answer the card standing in front of a tab: a blocked pop-up, an external
   * app, or a page that stopped responding. Sign-in has its own route because
   * it carries credentials.
   */
  async answerPageRequest({ request_id = "", astra_tab_id = "", answer = "" } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return { ...err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`), accepted: false };
    }
    const request = tab.page_request;
    if (!request || request.kind === "http_auth") {
      // Already answered, or the wrong route for a sign-in card.
      return {
        request_id,
        host_api_version: HOST_API_VERSION,
        operation_id: null,
        accepted: false,
      };
    }
    if (answer !== "allow" && answer !== "always_allow" && answer !== "dismiss") {
      return { ...err(request_id, "invalid_answer", "answer must be allow, always_allow or dismiss"), accepted: false };
    }
    // "Wait" is simply closing the card; the page keeps loading. "Reload" is
    // allow on a hung page, and the content binding performs it.
    __setPageRequest(astra_tab_id, null);
    emit("page.request-answered", {
      astra_tab_id,
      kind: request.kind,
      answer,
      site: request.kind === "popup" || request.kind === "external_app" ? request.site : null,
    });
    return admitted(request_id, { astra_tab_id, answer });
  },

  // Title updates from live progress listeners (Content binding) or the
  // core (session restore) flow through here so `tab.updated` fires.
  async setTitle({ request_id = "", astra_tab_id = "", title = "" } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    if (typeof title !== "string") {
      return err(request_id, "invalid_title", "title must be a string");
    }
    tab.title = title;
    const snap = snapshot(astra_tab_id);
    emit("tab.updated", { ...snap });
      // Live progress listeners land here. The sidebar and the window title are
    // painted from the projection, so a title the page reports has to reach
    // it or the row keeps saying "New Tab" for the life of the tab.
    emitItemsChanged();
    return ok(request_id, { astra_tab_id, title });
  },

  async setMuted({ request_id = "", astra_tab_id = "", muted = false } = {}) {
    const tab = _tabs.get(astra_tab_id);
    if (!tab) {
      return err(request_id, "no_such_tab", `unknown tab ${astra_tab_id}`);
    }
    tab.muted = muted === true;
    const snap = snapshot(astra_tab_id);
    emit("tab.updated", { ...snap });
      emitItemsChanged();
    // `settle()` needs an admission; Content applies the native mute. Keep the
    // standard envelope fields so the Host API v1 contract still holds.
    return {
      request_id,
      host_api_version: HOST_API_VERSION,
      operation_id: null,
      accepted: true,
      astra_tab_id,
      muted: tab.muted,
    };
  },
};

/**
 * Adopt a native tab the engine created (window.open, target=_blank, restore)
 * into the model without announcing it yet. The caller binds its native tab to
 * the returned id, then calls `__announceAdopted` so the projection sees it.
 */
export function __adoptNative({
  url = "about:blank",
  selected = false,
  window_id = "",
  space_id = _activeSpaceId,
  private: privateWindow = false,
  index = null,
  after = "",
  before = "",
} = {}) {
  window_id = window_id || hostWindowId() || DEFAULT_WINDOW_ID;
  const astra_tab_id = `tab-${nextTabNumber()}`;
  _tabs.set(astra_tab_id, {
    astra_tab_id,
    url: safeTabUrl(url),
    title: "",
    selected: false,
    window_id,
    space_id,
    pinned: false,
    discarded: false,
    muted: false,
    private: privateWindow === true,
    last_active_at: clockNow(),
    last_active_ms: Date.now(),
  });
  // Native is the truth for where the engine put this tab. The caller passes
  // the nearest bound neighbours from gb.tabs, so the model splices at that
  // position instead of appending every adopted tab to the end. With no
  // bound neighbour (a fresh window, a test, a first adoption), the external
  // placement setting decides: `new-tab` defers to `tabs.new-position`.
  let at = Number.isInteger(index) && index >= 0 && index <= _order.length ? index : -1;
  if (at < 0 && after && _order.includes(after)) {
    at = _order.indexOf(after) + 1;
  }
  if (at < 0 && before && _order.includes(before)) {
    at = _order.indexOf(before);
  }
  if (at < 0) {
    if (resolveExternalPosition() === "after-current" && selectedForWindow(window_id)) {
      const current = _tabs.get(selectedForWindow(window_id));
      if (current && current.window_id === window_id) {
        at = _order.indexOf(current.astra_tab_id) + 1;
      }
    } else {
      at = _order.length;
    }
  }
  if (at < 0 || at > _order.length) at = _order.length;
  _order.splice(at, 0, astra_tab_id);
  __pushHistory(astra_tab_id, safeTabUrl(url));
  if (selected) {
    _selectedId = astra_tab_id;
    _selectedByWindow.set(window_id, astra_tab_id);
  }
  return astra_tab_id;
}

/** Announce an adopted native tab after its native element is bound. */
export function __announceAdopted(astra_tab_id, { selected = false } = {}) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab) return null;
  if (selected) {
    selectInternal(astra_tab_id);
  }
  emit("tab.created", {
    astra_tab_id,
    url: tab.url,
    window_id: tab.window_id,
    native: true,
    selected,
  });
  emitItemsChanged();
  return snapshot(astra_tab_id);
}

// --- Archive --------------------------------------------------------------
// `tabs.archive` closes a Today tab after it has gone unused for the chosen
// age. Only the tab is closed: the page's visit already lives in Places, so
// History keeps it. Pinned/essential tabs are never archived, and neither is
// the tab currently in front (the person is looking at it).

/** The configured idle age, or 0 for "never". */
export function __archiveAgeMs(value = Settings.current("tabs.archive")) {
  return ARCHIVE_AGE_MS[value] ?? 0;
}

/** One sweep. Kept as its own entry point so tests can drive it with a clock. */
export async function __archiveSweep({ window_id = "", now = clockNow() } = {}) {
  const age = __archiveAgeMs();
  if (age <= 0) {
    return { archived: [], age_ms: 0 };
  }
  const archived = [];
  for (const id of [..._order]) {
    const tab = _tabs.get(id);
    if (!tab || tab.pinned === true || tab.selected === true) continue;
    if (window_id && tab.window_id !== window_id) continue;
    if (!Number.isFinite(tab.last_active_at)) continue;
    if (now - tab.last_active_at < age) continue;
    archived.push(id);
  }
  for (const id of archived) {
    await Tabs.close({ request_id: `archive-${id}`, astra_tab_id: id });
  }
  return { archived, age_ms: age };
}

/**
 * Start one archive timer per window. `now`/`setIntervalFn`/`clearIntervalFn`
 * are injectable so the contract test can advance the clock without waiting
 * twelve hours. Replacing a window's timer is idempotent.
 */
export function __startArchiveScheduler({
  window_id = DEFAULT_WINDOW_ID,
  now = _archiveNow,
  setIntervalFn = (fn, ms) => globalThis.setInterval(fn, ms),
  clearIntervalFn = (handle) => globalThis.clearInterval(handle),
  intervalMs = ARCHIVE_INTERVAL_MS,
} = {}) {
  __stopArchiveScheduler(window_id);
  const clock = typeof now === "function" ? now : () => now;
  const handle = setIntervalFn(() => {
    void __archiveSweep({ window_id, now: Number.isFinite(clock()) ? clock() : clockNow() });
  }, intervalMs);
  if (handle === undefined || handle === null) return null;
  _archiveTimers.set(window_id, { handle, clearIntervalFn });
  return handle;
}

export function __stopArchiveScheduler(window_id = DEFAULT_WINDOW_ID) {
  const timer = _archiveTimers.get(window_id);
  if (!timer) return false;
  _archiveTimers.delete(window_id);
  try {
    timer.clearIntervalFn(timer.handle);
  } catch {
    // A window already torn down.
  }
  return true;
}

/** Release the tab/window-owned state (MRU stack and archive timer). */
export function __forgetWindow(window_id) {
  if (!window_id) return;
  closedHints.delete(window_id);
  __stopArchiveScheduler(window_id);
  _mruByWindow.delete(window_id);
}

/** Move every window's timer and stack to a predictable starting point. */
export function __setArchiveClockForTests(now) {
  _archiveNow = typeof now === "function" ? now : () => Date.now();
}

export function __setTabLastActiveForTests(astra_tab_id, at) {
  const tab = _tabs.get(astra_tab_id);
  if (!tab || !Number.isFinite(at)) return false;
  tab.last_active_at = at;
  return true;
}

export function __mruForTests(window_id = DEFAULT_WINDOW_ID) {
  return [...(_mruByWindow.get(window_id) ?? [])];
}

export function __archiveSchedulerActiveForTests(window_id = DEFAULT_WINDOW_ID) {
  return _archiveTimers.has(window_id);
}

/**
 * The sleeping policy's view of the model (`crates/astra-core/src/sleeping.rs`
 * `TabState`), one entry per tab, without native-only facts. The live driver
 * enriches these with audio/DevTools/beforeunload from the native tab.
 */
export function __sleepState() {
  const now = Date.now();
  return [..._order].filter((id) => _tabs.has(id)).map((id) => {
    const tab = _tabs.get(id);
    return {
      id,
      url: tab.url ?? "",
      title: tab.title ?? "",
      space_id: tab.space_id ?? null,
      window_id: tab.window_id ?? "",
      last_active_ms: Number.isFinite(tab.last_active_ms) ? tab.last_active_ms : now,
      active: tab.selected === true || id === selectedForWindow(tab.window_id),
      pinned: tab.pinned === true,
      discarded: tab.discarded === true,
      private: tab.private === true,
      has_page_request: tab.page_request != null,
    };
  });
}

// Test-only reset so contract tests (P1-T11/P2-T06) start from a clean slate.
export function __resetTabsForTests() {
  closedHints.clear();
  for (const window_id of [..._archiveTimers.keys()]) {
    __stopArchiveScheduler(window_id);
  }
  _mruByWindow.clear();
  _archiveNow = () => Date.now();
  _tabs.clear();
  _order.length = 0;
  _history.clear();
  _nextId = 1;
  try {
    if (globalThis.Services) globalThis.Services.astraTabSeq = 0;
  } catch {
    // A frozen Services keeps the local counter as the only one.
  }
  _selectedId = "";
  _selectedBySpace.clear();
  _selectedByWindow.clear();
  _deletionQueues.clear();
  _deletingSpaces.clear();
  // Spaces are part of the same model: leaving them behind made a suite's
  // spaces visible to the next one in the same process.
  _spaces = [
    {
      id: DEFAULT_SPACE_ID,
      name: "Space",
      icon: null,
      color: 0,
      theme: null,
      profile_id: DEFAULT_PROFILE_ID,
    },
  ];
  _activeSpaceId = DEFAULT_SPACE_ID;
  _activeProfileId = DEFAULT_PROFILE_ID;
  _splitGroup = null;
  _splitGroups = [];
  _groups.clear();
  _profileNames.clear();
  _profileNames.set(DEFAULT_PROFILE_ID, "Personal");
  _nextSpaceId = 2;
  _projection = 0;
  pictures.clear();
}
