"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const attr = value => String(value ?? "").replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

const icons = {
  plus: "M12 5v14M5 12h14",
  back: "m14 6-6 6 6 6M8 12h12",
  forward: "m10 6 6 6-6 6M4 12h12",
  down: "m6 9 6 6 6-6",
  close: "m6 6 12 12M18 6 6 18",
  panel: "M4 5h16v14H4zM9 5v14",
  split: "M4 5h16v14H4zM12 5v14",
  reload: "M20 8v5h-5M19 12a7 7 0 1 0-2 5",
  globe: "M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0ZM3 12h18M12 3c-4 4-4 14 0 18m0-18c4 4 4 14 0 18",
  search: "M16 10a6 6 0 1 0-12 0 6 6 0 0 0 12 0Zm-1 5 5 5",
  bookmark: "M6 4h12v16l-6-4-6 4V4z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  library: "M4 5v14m5-14v14m5-13 5 12",
  note: "M5 4h14v12l-4 4H5V4Zm3 5h8m-8 4h8m-1 7v-4h4",
  space: "m12 3 8 4-8 4-8-4 8-4Zm-8 9 8 4 8-4M4 17l8 4 8-4",
};

function icon(name) {
  const width = name === "more" ? 3.1 : 1.65;
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[name]}"/></svg>`;
}

function button(label, action, value = "", classes = "") {
  return `<button type="button" class="${classes}" data-action="${action}" data-value="${attr(value)}">${attr(label)}</button>`;
}

const pages = {
  coast: { title: "What the tide leaves behind", url: "fieldnotes.test/estuary/tide", glyph: "F", category: "Estuary journal", description: "Along a slow bend in the estuary, a field team tracks the return of eelgrass, birds and the quiet signs of a changing shore." },
  guide: { title: "Estuary field guide", url: "fieldnotes.test/estuary/guide", glyph: "F", category: "Reference", description: "An introduction to the mudflats, salt marshes and channels that make up a tidal estuary." },
  map: { title: "North inlet survey map", url: "shoreworks.test/maps/north-inlet", glyph: "S", category: "Survey", description: "A synthetic route for the next reading session. Start at the north boardwalk and compare conditions at all three observation points." },
  protocol: { title: "Sampling protocol", url: "shoreworks.test/methods/sampling", glyph: "S", category: "Methods", description: "Use the same fixed reference points at each visit so that changes can be observed between tides." },
  papers: { title: "Eelgrass monitoring references", url: "archive.test/references/eelgrass", glyph: "A", category: "Reading list", description: "A set of practice references for testing long tabs and resuming a reading session." },
  train: { title: "Coast line timetable", url: "journeys.test/timetables/coast", glyph: "J", category: "Travel", description: "Check the weekday schedule before leaving for the coast." },
  recipes: { title: "Recipes for the weekend", url: "kitchen.test/weekend", glyph: "K", category: "Kitchen", description: "A simple meal plan for two days at home." },
  studio: { title: "Reference type specimens", url: "studio.test/specimens", glyph: "T", category: "Studio", description: "Working references for a publication typography review." },
  blank: { title: "New tab", url: "", glyph: "+", category: "New tab", description: "" },
};

const state = {
  spaces: [{ id: "research", name: "Coastal research" }, { id: "studio", name: "Studio" }, { id: "personal", name: "Personal" }],
  profiles: ["Personal", "Studio", "Private"],
  profile: "Personal",
  space: "research",
  direction: "spaces",
  tabs: [],
  selected: null,
  closed: [],
  history: [],
  bookmarks: [{ page: "guide", space: "research", profile: "Personal" }],
  downloads: [{ name: "estuary-sampling-checklist.txt", size: "0.2 KB" }],
  notes: [{text:"Check when the eelgrass transect was last surveyed.", profile:"Personal", space:"research"}],
  tasks: [{title:"Compare the north inlet maps", done:false, profile:"Personal", space:"research"}],
  groupOpen: new Map(),
  lastSpace: new Map([["Personal", "research"], ["Studio", "studio"]]),
  lastTab: new Map(),
  project: "Field survey",
  split: null,
  pane: "History",
  dialog: null,
  menuOrigin: null,
  dialogOrigin: null,
  paletteIndex: 0,
  suggestionIndex: -1,
  tabTarget: null,
  width: 272,
  pendingUndo: null,
  loadingTimer: null,
  notificationTimer: null,
};
let id = 0;

function makeTab(page, space = state.space, profile = state.profile, group = "", pinned = false) {
  return { id: String(++id), page, space, profile, group, pinned, trail: [page], position: 0 };
}

state.tabs.push(
  makeTab("guide", "research", "Personal", "", true),
  makeTab("map", "research", "Personal", "", true),
  makeTab("coast", "research", "Personal", "Field survey"),
  makeTab("protocol", "research", "Personal", "Field survey"),
  makeTab("papers"),
  makeTab("recipes", "personal"),
  makeTab("train", "personal"),
  makeTab("studio", "studio", "Studio"),
);
state.selected = state.tabs[2].id;
state.lastTab.set("Personal:research", state.selected);
state.history.push({page: "coast", space: state.space, profile: state.profile});
const directions = ["spaces", "projects", "search"];
const suppliedDirection = new URLSearchParams(location.search).get("variant");
if (directions.includes(suppliedDirection)) state.direction = suppliedDirection;

const pageOf = tab => pages[tab?.page ?? "blank"];
const active = () => state.tabs.find(tab => tab.id === state.selected);
const findTab = tabId => state.tabs.find(tab => tab.id === tabId);
const visibleTabs = () => state.tabs.filter(tab => tab.space === state.space && tab.profile === state.profile);
const isPrivate = () => state.profile === "Private";
const contextKey = () => `${state.profile}:${state.space}`;

function renderTabs() {
  const list = $("#tab-scroll");
  const oldScroll = list.scrollTop;
  const tabs = visibleTabs();
  const display = tab => `<div class="tab" data-tab="${tab.id}" draggable="true">
    <button class="tab-main" tabindex="-1" data-action="activate" data-value="${tab.id}" aria-current="${tab.id === state.selected}" title="${attr(pageOf(tab).title)}"><span class="favicon" aria-hidden="true">${attr(pageOf(tab).glyph)}</span><span class="tab-label">${attr(pageOf(tab).title)}</span></button>
    <button class="tab-more icon" tabindex="-1" data-action="tab-menu" data-value="${tab.id}" aria-label="Tab actions for ${attr(pageOf(tab).title)}" aria-haspopup="true" title="Tab actions">${icon("more")}</button>
  </div>`;
  const section = (name, items, collapsible = false) => {
    const key = `${state.profile}:${state.space}:${name}`;
    const expanded = state.groupOpen.get(key) !== false;
    if (items.length === 0) return "";
    return `<section aria-label="${attr(name)}">
      <div class="group-title">${collapsible
        ? `<button data-action="group-toggle" data-value="${attr(key)}" aria-expanded="${expanded}">${expanded ? "⌄" : "›"} ${attr(name)}</button>`
        : attr(name)} <span>${items.length}</span></div>
      ${expanded ? items.map(display).join("") : ""}</section>`;
  };
  const pins = tabs.filter(tab => tab.pinned);
  const groups = [...new Set(tabs.filter(tab => tab.group && !tab.pinned).map(tab => tab.group))];
  if (state.direction === "projects") {
    const projectNames = [...new Set(["Field survey", "Reading", ...groups])];
    list.innerHTML = `<div class="group-title">Projects</div>${projectNames.map(name =>
      `<button class="project-choice" data-action="project-select" data-value="${attr(name)}" aria-pressed="${state.project === name}">${icon("space")}${attr(name)}</button>`
    ).join("")}${section(state.project, tabs.filter(tab => (tab.group || "Reading") === state.project))}
      ${button("Open project library", "projects", "", "project-choice")}`;
  } else if (state.direction === "search") {
    const recent = state.history.filter(item => item.profile === state.profile).map(item => item.page);
    const sorted = [...tabs].sort((first, second) => recent.indexOf(second.page) - recent.indexOf(first.page));
    list.innerHTML = `<button class="search-entry" data-action="palette">${icon("search")} Find across spaces</button>
      ${section("Recently viewed", sorted.slice(0, 10))}${section("Other open tabs", sorted.slice(10))}`;
  } else {
    list.innerHTML = section("Pinned", pins)
      + groups.map(group => section(group, tabs.filter(tab => !tab.pinned && tab.group === group), true)).join("")
      + section("Open tabs", tabs.filter(tab => !tab.pinned && !tab.group));
  }
  if (!tabs.length) list.innerHTML += '<p class="empty">No tabs in this space.</p>';
  const firstStop = $(".tab-main[aria-current=true]", list) ?? $(".tab-main", list);
  if (firstStop) tabStop(firstStop);
  list.scrollTop = oldScroll;
}

function tabStop(activeControl) {
  $$(".tab button[tabindex='0']", $("#tab-scroll")).forEach(control => { control.tabIndex = -1; });
  activeControl.tabIndex = 0;
  $(".tab-more", activeControl.closest(".tab")).tabIndex = 0;
}

function article(key) {
  const page = pages[key];
  if (key === "blank") return `<section class="new-page"><h1>New tab</h1><p>Search or open a page in ${attr(state.spaces.find(space => space.id === state.space).name)}.</p>
    ${button("Search pages", "palette")} ${button("Open Library", "library")}</section>`;
  const image = key === "coast" ? `<figure><img src="estuary.webp" alt="A tidal channel winds between patches of salt marsh toward distant wooded hills." width="1200" height="800">
    <figcaption>Salt marsh at low tide · Synthetic editorial illustration</figcaption></figure>` : "";
  const body = key === "coast" ?
    `<h2>Reading the shore</h2><p>At low tide the main channel narrows, revealing shallow pools along the bank. The team walks the same route each week to compare where sediment settles and where the current cuts a new edge.</p>
    <p>Start with the <a href="#guide" data-action="visit" data-value="guide">estuary field guide</a> or open the <a href="#protocol" data-action="visit" data-value="protocol">sampling protocol</a> side by side.</p>` :
    '<p>This sample page is part of the local browsing session. An address in this prototype opens a simulated document.</p>';
  return `<section><div class="page-masthead"><b>${key === "coast" || key === "guide" ? "The Field Journal" : attr(page.url.split("/")[0])}</b>
    <a href="#guide" data-action="visit" data-value="guide">Field index</a></div>
    <article class="article"><div class="section">${attr(page.category)}</div>
    <h1>${attr(page.title)}</h1><p class="standfirst">${attr(page.description)}</p>
    ${key === "coast" ? '<div class="byline">North Inlet field team · 7 December 2026</div>' : ""}
    ${image}${body}</article></section>`;
}

function renderPage() {
  const tab = active();
  const page = pageOf(tab);
  const documentStage = $("#document");
  documentStage.innerHTML = state.split
    ? `<div class="split">${article(tab?.page ?? "blank")}${article(state.split)}</div>`
    : article(tab?.page ?? "blank");
  documentStage.scrollTop = 0;
  hideSuggestions();
  $("#address").value = page.url;
  $("#back").disabled = !tab || tab.position === 0;
  $("#forward").disabled = !tab || tab.position === tab.trail.length - 1;
  $("#save").disabled = !page.url || isPrivate();
  $("#save").setAttribute("aria-pressed", String(state.bookmarks.some(
    entry => entry.page === tab?.page && entry.space === state.space && entry.profile === state.profile
  )));
}

function renderChrome() {
  const name = state.spaces.find(space => space.id === state.space).name;
  $("#space").innerHTML = `<span class="space-glyph" aria-hidden="true">${icon("space")}</span>
    <span><small>Space</small><strong>${attr(name)}</strong></span>${icon("down")}`;
  $("#profile").innerHTML = `<span class="avatar" aria-hidden="true">${attr(state.profile[0])}</span><span>${attr(state.profile)} profile</span>${icon("down")}`;
  $("#direction").value = state.direction;
  renderTabs();
  renderPage();
}

function notify(text, undo = null) {
  clearTimeout(state.notificationTimer);
  state.pendingUndo = undo;
  const feedback = $("#feedback");
  $("[role=status]", feedback).textContent = text;
  $("[data-action=undo]", feedback).hidden = !undo;
  feedback.hidden = false;
  state.notificationTimer = setTimeout(() => { feedback.hidden = true; }, undo ? 11000 : 5700);
}

function saveHistory(tab) {
  if (!tab || tab.page === "blank" || isPrivate()) return;
  state.history = state.history.filter(item => item.page !== tab.page || item.profile !== tab.profile || item.space !== tab.space);
  state.history.push({page: tab.page, profile: tab.profile, space: tab.space});
}

function selectTab(tabId, focus = false) {
  const tab = findTab(tabId);
  if (!tab || tab.profile !== state.profile) return;
  if (tab.space !== state.space) state.split = null;
  state.space = tab.space;
  state.selected = tabId;
  if (state.direction === "projects") state.project = tab.group || "Reading";
  if (!isPrivate()) {
    state.lastSpace.set(state.profile, state.space);
    state.lastTab.set(contextKey(), tabId);
  }
  state.groupOpen.set(`${state.profile}:${state.space}:${tab.group}`, true);
  saveHistory(tab);
  renderChrome();
  const control = $(`[data-action=activate][data-value="${tab.id}"]`);
  control?.scrollIntoView({ block: "nearest" });
  if (focus) control?.focus();
  if (matchMedia("(max-width: 680px)").matches) setSidebar(true, false);
}

function newTab() {
  const tab = makeTab("blank");
  state.tabs.push(tab);
  selectTab(tab.id);
  $("#address").focus();
}

function visit(key) {
  let tab = active();
  if (!tab) {
    tab = makeTab("blank");
    state.tabs.push(tab);
    state.selected = tab.id;
  }
  if (tab.page !== key) {
    tab.trail.splice(tab.position + 1);
    tab.trail.push(key);
    tab.position = tab.trail.length - 1;
    tab.page = key;
  }
  selectTab(tab.id);
}

function navigateAddress() {
  const suggested = $("#suggestions:not([hidden]) [aria-selected=true]");
  if (suggested) { suggested.click(); return; }
  const value = $("#address").value.trim();
  if (!value) return;
  const search = value.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
  let found = Object.keys(pages).find(key =>
    key !== "blank" && [pages[key].url, pages[key].title.toLowerCase()].includes(search)
  );
  if (!found) {
    const matches = Object.keys(pages).filter(key => key !== "blank"
      && `${pages[key].title} ${pages[key].url}`.toLowerCase().includes(search));
    if (matches.length === 1) found = matches[0];
  }
  if (found) {
    visit(found);
    $("#document").focus();
  } else {
    openPalette(value);
  }
}

function hideSuggestions() {
  const input = $("#address");
  state.suggestionIndex = -1;
  $("#suggestions").hidden = true;
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
}

function renderSuggestions() {
  const input = $("#address");
  const query = input.value.trim().toLowerCase();
  const results = Object.entries(pages).filter(([key, page]) => key !== "blank" && query
    && `${page.title} ${page.url}`.toLowerCase().includes(query)).slice(0, 6);
  if (!results.length) { hideSuggestions(); return; }
  const list = $("#suggestions");
  list.innerHTML = results.map(([key, page], index) =>
    `<button type="button" id="suggestion-${index}" role="option" aria-selected="false" tabindex="-1" data-action="visit-suggestion" data-value="${key}"><span>${attr(page.title)}</span><span data-kind>${attr(page.url)}</span></button>`
  ).join("");
  input.setAttribute("aria-expanded", "true");
  input.removeAttribute("aria-activedescendant");
  list.hidden = false;
  state.suggestionIndex = -1;
}

function closeTab(tabId) {
  const tab = findTab(tabId);
  if (!tab) return;
  const index = state.tabs.indexOf(tab);
  const local = visibleTabs();
  const position = local.indexOf(tab);
  state.tabs.splice(index, 1);
  const closed = { tab, index };
  if (!isPrivate()) state.closed.push(closed);
  if (state.selected === tabId) {
    state.selected = local[position + 1]?.id ?? local[position - 1]?.id ?? null;
    if (!isPrivate()) state.lastTab.set(contextKey(), state.selected);
  }
  renderChrome();
  notify(`Closed ${pageOf(tab).title}`, isPrivate() ? null : () => restore(closed));
  $(`[data-action=activate][data-value="${state.selected}"]`)?.focus();
}

function restore(item = state.closed.findLast(entry => entry.tab.profile === state.profile)) {
  if (!item || item.tab.profile !== state.profile || !state.closed.includes(item)) {
    notify("No closed tabs in this profile");
    return;
  }
  state.closed.splice(state.closed.indexOf(item), 1);
  state.tabs.splice(Math.min(item.index, state.tabs.length), 0, item.tab);
  selectTab(item.tab.id, true);
  notify(`Restored ${pageOf(item.tab).title}`);
}

function selectSpace(value) {
  if (!state.spaces.some(space => space.id === value)) return;
  state.space = value;
  state.split = null;
  if (!isPrivate()) state.lastSpace.set(state.profile, value);
  const local = visibleTabs();
  state.selected = local.find(tab => tab.id === state.lastTab.get(contextKey()))?.id ?? local[0]?.id ?? null;
  if (state.selected) selectTab(state.selected);
  else renderChrome();
}

function selectProfile(value) {
  if (!state.profiles.includes(value)) return;
  if (isPrivate()) state.tabs = state.tabs.filter(tab => tab.profile !== "Private");
  state.profile = value;
  state.pendingUndo = null;
  $("#feedback").hidden = true;
  selectSpace(state.lastSpace.get(value) ?? "research");
}

function openMenu(rows, anchor, coordinates) {
  closeMenu(false);
  const menu = $("#menu");
  state.menuOrigin = anchor;
  anchor?.setAttribute("aria-expanded", "true");
  menu.innerHTML = rows.map(row => row === null ? "<hr>" :
    `<button role="menuitem" type="button" tabindex="-1" data-action="${row.action}" data-value="${attr(row.value)}"${row.submenu ? ' aria-haspopup="menu"' : ""}${row.disabled ? " disabled" : ""}>${attr(row.label)}${row.submenu ? icon("forward") : row.hint ? `<kbd>${attr(row.hint)}</kbd>` : ""}</button>`
  ).join("");
  menu.hidden = false;
  const box = anchor?.getBoundingClientRect();
  const [x, y] = coordinates ?? [box?.left ?? 12, box?.bottom ?? 12];
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  $("button:not(:disabled)", menu)?.focus();
}

function closeMenu(restoreFocus = true) {
  $("#menu").hidden = true;
  const origin = state.menuOrigin;
  state.menuOrigin = null;
  if (origin) {
    origin.setAttribute("aria-expanded", "false");
    if (restoreFocus) origin.focus();
  }
}

function tabMenu(tabId, anchor, coordinates) {
  state.tabTarget = tabId;
  const tab = findTab(tabId);
  if (!tab) return;
  openMenu([
    {label: tab.pinned ? "Unpin tab" : "Pin tab", action: "pin", value: tab.id},
    {label: tab.group ? "Remove from group" : "Add to group…", action: "group", value: tab.id},
    {label: "Move tab", action: "move-menu", value: tab.id, submenu: true},
    {label: "Open beside current page", action: "split-tab", value: tab.id},
    null,
    {label: "Close tab", action: "close-tab", value: tab.id, hint: "Ctrl W"},
  ], anchor, coordinates);
}

const menuItems = [
  {label: "New tab", action: "new", hint: "Ctrl T"},
  {label: "Restore closed tab", action: "restore", hint: "Ctrl Shift T"},
  {label: "Find tabs and commands", action: "palette", hint: "Ctrl K"},
  null,
  {label: "Library", action: "library"},
  {label: "Page tools", action: "page-tools", submenu: true},
  {label: "Settings", action: "settings"},
  {label: "Keyboard shortcuts", action: "shortcuts"},
];

function showDialog(kind, title, content, focus, origin) {
  const dialog = $("#dialog");
  if (!dialog.open) state.dialogOrigin = origin ?? document.activeElement;
  state.dialog = kind;
  $("#dialog-title").textContent = title;
  $("#dialog-content").innerHTML = content;
  if (!dialog.open) dialog.showModal();
  $(focus ?? "#dialog-content button:not(:disabled)")?.focus();
}

function library(pane = "History", origin) {
  state.pane = pane;
  const panes = ["History", "Bookmarks", "Downloads", "Notes", "Tasks", "Projects"];
  const content = paneContent(pane);
  showDialog("library", "Library", `<nav class="library-tabs" aria-label="Library sections">${panes.map(name =>
    `<button data-action="library-pane" data-value="${name}" aria-pressed="${name === pane}">${name}</button>`
  ).join("")}</nav><section aria-label="${pane}">${content}</section>`, `[data-value="${pane}"]`, origin);
}

function paneContent(pane) {
  if (isPrivate()) return '<p class="empty">Library recording is paused in the Private profile.</p>';
  if (pane === "History" || pane === "Bookmarks") {
    const source = pane === "History" ? state.history : state.bookmarks;
    const entries = source.filter(item => item.profile === state.profile && item.space === state.space).toReversed();
    return entries.length ? entries.map(item => `<div class="detail-row"><div><strong>${attr(pages[item.page].title)}</strong><small>${attr(pages[item.page].url)}</small></div>${button("Open", "open-library", item.page)}</div>`).join("")
      : '<p class="empty">This space has no entries yet.</p>';
  }
  if (pane === "Downloads") {
    return state.profile === "Personal" ? state.downloads.map(item => `<div class="detail-row"><div><strong>${attr(item.name)}</strong><small>${item.size} · Sample file</small></div>${button("Download", "download", item.name)}</div>`).join("")
      : '<p class="empty">This profile has no downloads.</p>';
  }
  if (pane === "Notes") {
    const notes = state.notes.filter(note => note.profile === state.profile && note.space === state.space);
    return `${notes.map(note => `<p class="detail-row">${attr(note.text)}</p>`).join("") || '<p class="empty">No notes for this space.</p>'}
      <form class="form-row" id="note-form"><label for="note">New note</label><textarea id="note" class="dialog-input" required></textarea><button class="primary">Save note</button></form>`;
  }
  if (pane === "Tasks") {
    return `${state.tasks.map((task, index) => task.profile === state.profile && task.space === state.space ? `
      <label class="detail-row"><span>${attr(task.title)}</span><input type="checkbox" data-task="${index}" ${task.done ? "checked" : ""}></label>
    ` : "").join("")}<form class="form-row" id="task-form"><label for="task">New task</label><input id="task" class="dialog-input" required><button class="primary">Add task</button></form>`;
  }
  return `<h3>Field survey</h3><p>Active reading and reference material for Coastal research.</p>
    <div class="detail-row"><strong>Estuary field guide</strong>${button("Open", "open-library", "guide")}</div>
    <div class="detail-row"><strong>North inlet survey map</strong>${button("Open", "open-library", "map")}</div>`;
}

function settings(explorer = false) {
  const theme = document.documentElement.dataset.theme;
  const content = `<div class="detail-row"><div><strong>Appearance</strong><small>Controls the browser chrome</small></div>
    <select id="theme" aria-label="Appearance">${["light", "dark", "contrast"].map(name =>
      `<option ${theme === name ? "selected" : ""} value="${name}">${{light:"Light", dark:"Dark", contrast:"High contrast"}[name]}</option>`
    ).join("")}</select></div>
    <label class="detail-row">Compact tab rows <input id="density" type="checkbox" ${document.body.classList.contains("dense") ? "checked" : ""}></label>
    <label class="detail-row">Reduce motion <input id="reduce" type="checkbox" ${document.body.classList.contains("reduce") ? "checked" : ""}></label>`;
  const states = `<h3>Tab collection</h3><div class="library-tabs">${[1, 10, 100, 500].map(count => button(`${count} tabs`, "seed", count)).join("")}</div>
    <h3>Surface states</h3><div class="library-tabs">
      ${button("Empty search", "empty-search")}${button("Offline", "offline")}${button("Loading", "reload")}${button("Site information", "site")}${button("Permission prompt", "permission")}${button("Sample context menu", "sample-menu")}${button("New Tab", "new")}${button("Saved feedback", "sample-feedback")}
    </div>`;
  showDialog(explorer ? "explorer" : "settings", explorer ? "State explorer" : "Settings", content + (explorer ? states : ""));
}

const paletteCommands = [
  {title: "New tab", action: "new"}, {title: "Restore closed tab", action: "restore"},
  {title: "Save page to Bookmarks", action: "save"}, {title: "Settings", action: "settings"},
  ...["History", "Bookmarks", "Downloads", "Notes", "Tasks", "Projects"].map(name => ({
    title: `Open ${name}`, action: "library-pane", value: name,
  })),
];

function paletteResults() {
  const query = $("#query").value.trim().toLowerCase();
  const tabRows = state.tabs.filter(tab => tab.profile === state.profile && tab.page !== "blank").map(tab => ({
    title: pageOf(tab).title, filter: pageOf(tab).url, action: "activate", value: tab.id,
    kind: state.spaces.find(space => space.id === tab.space).name,
  }));
  const result = [...tabRows, ...paletteCommands.map(command => ({...command, kind: "Command"}))]
    .filter(item => `${item.title} ${item.filter ?? ""} ${item.kind}`.toLowerCase().includes(query)).slice(0, 35);
  if (state.paletteIndex >= result.length) state.paletteIndex = 0;
  $("#results").innerHTML = result.length ? result.map((item, index) =>
    `<button data-action="${item.action}" data-value="${attr(item.value)}" data-current="${index === state.paletteIndex}"><span>${attr(item.title)}</span><span data-kind>${attr(item.kind)}</span></button>`
  ).join("") : '<p class="empty">No matching tabs or commands.</p>';
  $("#result-status").textContent = `${result.length} results`;
}

function openPalette(search = "") {
  state.paletteIndex = 0;
  showDialog("palette", "Find tabs and commands", `<input class="dialog-input" id="query" aria-label="Search tabs and commands" value="${attr(search)}" placeholder="Enter a title, space or command">
    <span role="status" id="result-status"></span><div id="results" class="result-list"></div>`, "#query");
  paletteResults();
}

function setSidebar(collapsed, moveFocus = true) {
  document.body.classList.toggle("collapsed", collapsed);
  if (moveFocus) $(collapsed ? "#show" : "#hide").focus();
}

function setWidth(width) {
  state.width = Math.min(400, Math.max(220, width));
  document.documentElement.style.setProperty("--sidebar", `${state.width}px`);
  $("#resize").setAttribute("aria-valuenow", String(state.width));
}

function setDirection(direction) {
  if (!directions.includes(direction)) return;
  state.direction = direction;
  const next = new URL(location.href);
  next.searchParams.set("variant", direction);
  try { history.replaceState(null, "", next); } catch {} // Local file URL support varies.
  renderChrome();
}

function closeDialog(restoreFocus = true) {
  const origin = state.dialogOrigin;
  state.dialogOrigin = null;
  if ($("#dialog").open) $("#dialog").close();
  state.dialog = null;
  if (restoreFocus && origin?.isConnected) origin.focus();
}

function moveTab(tabId, delta) {
  const tab = findTab(tabId);
  const peers = visibleTabs().filter(item => item.pinned === tab.pinned && item.group === tab.group);
  const target = peers[peers.indexOf(tab) + delta];
  if (!target) return;
  const index = state.tabs.indexOf(target);
  state.tabs.splice(state.tabs.indexOf(tab), 1);
  state.tabs.splice(index, 0, tab);
  renderTabs();
  $(`[data-action=activate][data-value="${tab.id}"]`)?.focus();
  notify(delta < 0 ? "Moved tab up" : "Moved tab down");
}

function savePage() {
  const tab = active();
  if (!tab || tab.page === "blank" || isPrivate()) {
    notify("This page cannot be saved in the current profile");
    return;
  }
  const index = state.bookmarks.findIndex(item =>
    item.page === tab.page && item.space === state.space && item.profile === state.profile
  );
  if (index >= 0) {
    const [entry] = state.bookmarks.splice(index, 1);
    notify("Removed bookmark", () => { state.bookmarks.splice(index, 0, entry); renderPage(); notify("Bookmark restored"); });
  } else {
    state.bookmarks.push({page: tab.page, profile: state.profile, space: state.space});
    notify("Saved to Bookmarks");
  }
  $("#save").setAttribute("aria-pressed", String(index < 0));
}

function openSplit(page) {
  state.split = page ?? (state.split ? null : "protocol");
  renderPage();
}

function stageStatus(title, detail) {
  $("#document").innerHTML = `<section class="new-page"><h1>${attr(title)}</h1><p>${attr(detail)}</p>${button("Return to page", "return-page")}</section>`;
}

const actions = {
  new: newTab,
  activate: value => selectTab(value, true),
  visit,
  "visit-suggestion": value => { visit(value); $("#document").focus(); },
  "open-library": visit,
  "close-tab": closeTab,
  restore: () => restore(),
  sidebar: () => setSidebar(!document.body.classList.contains("collapsed")),
  palette: () => openPalette(),
  "empty-search": () => openPalette("unmatched example"),
  save: savePage,
  split: () => openSplit(),
  "split-tab": value => openSplit(findTab(value)?.page),
  "group-toggle": value => { state.groupOpen.set(value, state.groupOpen.get(value) === false); renderTabs(); $$("[data-action=group-toggle]").find(el => el.dataset.value === value)?.focus(); },
  "tab-menu": (value, anchor) => tabMenu(value, anchor),
  "sample-menu": () => tabMenu(state.selected, $(".tab-main[aria-current=true]") ?? $("#main-menu")),
  menu: (_value, anchor) => openMenu(menuItems, anchor),
  "page-tools": (_value, anchor) => openMenu([
    {label:"‹ Browser menu",action:"menu"}, null,
    {label:"Page information",action:"site"}, {label:"Split view",action:"split"},
    {label:"Save bookmark",action:"save"}, {label:"Find in page",action:"find"},
  ], anchor),
  spaces: (_value, anchor) => openMenu(state.spaces.map(space => ({
    label: `${space.id === state.space ? "✓ " : ""}${space.name}`, action: "switch-space", value: space.id,
  })).concat([{label:"New space…", action:"new-space"}]), anchor),
  profiles: (_value, anchor) => openMenu(state.profiles.map(name => ({
    label: `${name === state.profile ? "✓ " : ""}${name}`, action: "switch-profile", value: name,
  })), anchor),
  "switch-space": selectSpace,
  "switch-profile": selectProfile,
  "project-select": value => { state.project = value; renderTabs(); },
  "new-space": () => showDialog("space", "New space", '<form class="form-row" id="space-form"><label for="space-name">Space name</label><input class="dialog-input" id="space-name" maxlength="45" required><button class="primary">Create space</button></form>', "#space-name"),
  pin: value => {
    const tab = findTab(value);
    tab.pinned = !tab.pinned;
    renderTabs();
    $(`[data-action=activate][data-value="${value}"]`)?.focus();
    notify(tab.pinned ? "Tab pinned" : "Tab unpinned");
  },
  group: value => {
    const tab = findTab(value);
    if (tab.group) { tab.group = ""; renderTabs(); notify("Removed from group"); return; }
    state.tabTarget = value;
    showDialog("group", "Group tab", '<form class="form-row" id="group-form"><label for="group-name">Group name</label><input class="dialog-input" id="group-name" maxlength="45" required><button class="primary">Add to group</button></form>', "#group-name");
  },
  "move-menu": (value, anchor) => openMenu([
    {label: "‹ Tab actions", action: "submenu-return", value},
    {label: "Move up", action: "move-up", value}, {label: "Move down", action: "move-down", value}, null,
    ...state.spaces.filter(space => space.id !== state.space).map(space => ({
      label: `Move to ${space.name}`, action: "move-space", value: space.id,
    })),
  ], anchor),
  "submenu-return": (value, anchor) => tabMenu(value, anchor),
  "move-up": value => moveTab(value, -1),
  "move-down": value => moveTab(value, 1),
  "move-space": value => {
    const tab = findTab(state.tabTarget);
    if (!tab) return;
    tab.space = value;
    if (state.selected === tab.id) state.selected = visibleTabs()[0]?.id ?? null;
    renderChrome();
    notify(`Moved to ${state.spaces.find(space => space.id === value).name}`);
  },
  library: (_value, origin) => library("History", origin),
  notes: (_value, origin) => library("Notes", origin),
  projects: (_value, origin) => library("Projects", origin),
  "library-pane": (name, origin) => library(name, origin),
  settings: () => settings(),
  explorer: () => settings(true),
  site: () => {
    const page = pageOf(active());
    showDialog("site", "Page information", `<p>${attr(page.url || "New tab")}</p><p>This address belongs to the synthetic browsing session.</p>`);
  },
  permission: () => showDialog("permission", "Allow this page to use location?", '<p>Field Journal requests your approximate location.</p><div class="library-tabs">' + button("Block", "permission-result", "Blocked") + button("Allow once", "permission-result", "Allowed once", "primary") + '</div>'),
  "permission-result": value => notify(`Location · ${value}`),
  "sample-feedback": () => notify("Saved to Bookmarks"),
  shortcuts: () => showDialog("shortcuts", "Keyboard shortcuts", [
    ["New tab", "Ctrl+T"], ["Address", "F6 or Ctrl+L"], ["Find tabs and commands", "Ctrl+K"], ["Close tab", "Ctrl+W"], ["Restore closed tab", "Ctrl+Shift+T"], ["Tab row actions", "Shift+F10"],
  ].map(([name, chord]) => `<div class="detail-row">${name}<kbd>${chord}</kbd></div>`).join("")),
  find: () => showDialog("find", "Find in page", '<form id="find-form" class="form-row"><label for="find-text">Find text</label><input id="find-text" class="dialog-input" required><button class="primary">Find</button></form>', "#find-text"),
  download: name => {
    const url = URL.createObjectURL(new Blob(["Synthetic field checklist\n- Compare maps\n- Note tide and site conditions\n"], {type:"text/plain"}));
    const link = document.createElement("a");
    Object.assign(link, {href:url, download:name});
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    notify("Sample file downloaded");
  },
  seed: count => {
    const keep = state.tabs.filter(tab => tab.profile !== state.profile || tab.space !== state.space);
    const keys = ["coast", "guide", "map", "protocol", "papers", "studio", "train", "recipes"];
    const seeded = Array.from({length:Number(count)}, (_, index) => {
      const key = keys[index % keys.length];
      const group = index > 1 && index < Math.min(20, Number(count)) ? "Field survey" : "";
      return makeTab(key, state.space, state.profile, group, index === 1);
    });
    state.tabs = [...keep, ...seeded];
    selectTab(seeded[0].id);
    notify(`Loaded ${count} sample tabs`);
  },
  offline: () => stageStatus("You're offline", "This sample page could not be loaded."),
  "return-page": renderPage,
  reload: () => {
    clearTimeout(state.loadingTimer);
    stageStatus("Loading page", "Refreshing the sample document.");
    state.loadingTimer = setTimeout(renderPage, 320);
  },
  back: () => {
    const tab = active();
    if (!tab || tab.position === 0) return;
    tab.page = tab.trail[--tab.position]; renderPage(); renderTabs();
  },
  forward: () => {
    const tab = active();
    if (!tab || tab.position === tab.trail.length - 1) return;
    tab.page = tab.trail[++tab.position]; renderPage(); renderTabs();
  },
  undo: () => state.pendingUndo?.(),
  dismiss: () => { $("#feedback").hidden = true; },
  "close-dialog": () => closeDialog(),
};

const keepDialog = new Set(["library-pane", "download", "settings", "explorer", "empty-search", "site", "permission"]);
const keepMenu = new Set(["page-tools", "move-menu", "submenu-return", "menu"]);
document.addEventListener("click", event => {
  const control = event.target.closest("[data-action]");
  if (!control) {
    if (!event.target.closest("#menu")) closeMenu(false);
    return;
  }
  event.preventDefault();
  const {action, value} = control.dataset;
  const fn = actions[action];
  if (!fn) return;
  const inMenu = !!control.closest("#menu");
  const anchor = inMenu ? state.menuOrigin : control;
  if (inMenu && !keepMenu.has(action)) closeMenu();
  if (control.closest("#dialog-content") && !keepDialog.has(action)) closeDialog();
  fn(value, anchor);
});

document.addEventListener("contextmenu", event => {
  const row = event.target.closest("[data-tab]");
  if (!row) return;
  event.preventDefault();
  tabMenu(row.dataset.tab, $(".tab-more", row), [event.clientX, event.clientY]);
});

$("#dialog").addEventListener("cancel", event => {
  event.preventDefault();
  closeDialog();
});
$("#dialog").addEventListener("click", event => {
  if (event.target !== $("#dialog")) return;
  const box = event.target.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) closeDialog();
});

document.addEventListener("input", event => {
  if (event.target.id === "address") renderSuggestions();
  if (event.target.id !== "query") return;
  state.paletteIndex = 0;
  paletteResults();
});
$("#address-form").addEventListener("focusout", event => {
  if (!$("#address-form").contains(event.relatedTarget)) hideSuggestions();
});

document.addEventListener("change", event => {
  const target = event.target;
  if (target.id === "direction") setDirection(target.value);
  if (target.id === "theme") document.documentElement.dataset.theme = target.value;
  if (target.id === "density") document.body.classList.toggle("dense", target.checked);
  if (target.id === "reduce") document.body.classList.toggle("reduce", target.checked);
  if (target.dataset.task !== undefined) state.tasks[Number(target.dataset.task)].done = target.checked;
});

document.addEventListener("submit", event => {
  const form = event.target;
  event.preventDefault();
  if (form.id === "address-form") { navigateAddress(); return; }
  const input = $("input, textarea", form);
  if (!input) return;
  const value = input.value.trim();
  if (!value) return;
  if (form.id === "note-form" && !isPrivate()) {
    state.notes.push({text:value, profile:state.profile, space:state.space}); library("Notes");
  }
  if (form.id === "task-form" && !isPrivate()) {
    state.tasks.push({title:value, done:false, profile:state.profile, space:state.space}); library("Tasks");
  }
  if (form.id === "space-form") {
    const space = {id:`space-${Date.now()}`, name:value};
    state.spaces.push(space);
    closeDialog(); selectSpace(space.id);
  }
  if (form.id === "group-form") {
    const tab = findTab(state.tabTarget);
    tab.group = value;
    tab.pinned = false;
    state.groupOpen.set(`${state.profile}:${state.space}:${value}`, true);
    closeDialog(); renderTabs(); notify(`Grouped in ${value}`);
  }
  if (form.id === "find-form") {
    const found = $("#document").textContent.toLowerCase().includes(value.toLowerCase());
    $("#find-status")?.remove();
    input.insertAdjacentHTML("afterend", `<span id="find-status" role="status">${found ? "Text found in the sample page" : "No matches"}</span>`);
  }
});

function moveFocus(items, key) {
  const index = items.indexOf(document.activeElement);
  if (!items.length) return;
  const target = {Home:0, End:items.length - 1, ArrowDown:(index + 1) % items.length, ArrowUp:(index - 1 + items.length) % items.length}[key];
  items[target]?.focus();
}

document.addEventListener("keydown", event => {
  const {key, target} = event;
  const arrow = ["ArrowUp", "ArrowDown", "Home", "End"].includes(key);
  if (!$("#menu").hidden) {
    if (key === "Escape") { event.preventDefault(); closeMenu(); }
    if (arrow) { event.preventDefault(); moveFocus($$("button:not(:disabled)", $("#menu")), key); }
    if (key === "Tab") closeMenu();
    return;
  }
  if (state.dialog === "palette" && target.id === "query" && ["ArrowUp", "ArrowDown", "Enter"].includes(key)) {
    event.preventDefault();
    const items = $$("#results button");
    if (key === "Enter") items[state.paletteIndex]?.click();
    else if (items.length) {
      state.paletteIndex = (state.paletteIndex + (key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      items.forEach((item, index) => { item.dataset.current = String(index === state.paletteIndex); });
      items[state.paletteIndex].scrollIntoView({block:"nearest"});
    }
    return;
  }
  if ($("#dialog").open) return;
  if (target.id === "address" && key === "Escape") {
    $("#address").value = pageOf(active()).url; hideSuggestions(); return;
  }
  if (target.id === "address" && !$("#suggestions").hidden && ["ArrowDown", "ArrowUp"].includes(key)) {
    event.preventDefault();
    const results = $$("#suggestions button");
    const delta = key === "ArrowDown" ? 1 : -1;
    state.suggestionIndex = state.suggestionIndex === -1 && delta === -1
      ? results.length - 1 : (state.suggestionIndex + delta + results.length) % results.length;
    results.forEach((result, index) => {
      result.dataset.current = String(index === state.suggestionIndex);
      result.setAttribute("aria-selected", result.dataset.current);
    });
    target.setAttribute("aria-activedescendant", results[state.suggestionIndex].id);
    return;
  }
  if (target.matches(".tab-main") && arrow) { event.preventDefault(); moveFocus($$(".tab-main"), key); return; }
  if (target.matches(".tab-main") && key === "F10" && event.shiftKey) {
    event.preventDefault();
    tabMenu(target.dataset.value, $(".tab-more", target.closest(".tab")));
    return;
  }
  const modifier = event.ctrlKey || event.metaKey;
  if (key === "F6" || (modifier && key.toLowerCase() === "l")) {
    event.preventDefault(); $("#address").focus(); $("#address").select(); return;
  }
  if (!modifier || event.altKey) return;
  const command = {
    t: event.shiftKey ? () => restore() : newTab, k: () => openPalette(),
    w: () => closeTab(state.selected), ",": () => settings(), f: actions.find,
  }[key.toLowerCase()];
  if (command) { event.preventDefault(); command(); }
});

const sizer = $("#resize");
sizer.addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  setWidth({ArrowLeft:state.width - 16, ArrowRight:state.width + 16, Home:220, End:400}[event.key]);
});
sizer.addEventListener("pointerdown", event => sizer.setPointerCapture(event.pointerId));
sizer.addEventListener("pointermove", event => {
  if (sizer.hasPointerCapture(event.pointerId)) setWidth(event.clientX);
});

const rail = $("#tab-scroll");
rail.addEventListener("focusin", event => {
  if (event.target.matches(".tab-main")) tabStop(event.target);
});
rail.addEventListener("dragstart", event => {
  const row = event.target.closest("[data-tab]");
  if (!row) return;
  event.dataTransfer.setData("text/plain", row.dataset.tab);
  event.dataTransfer.effectAllowed = "move";
});
rail.addEventListener("dragover", event => {
  const row = event.target.closest("[data-tab]");
  if (!row) return;
  event.preventDefault();
  $$("[data-drop]", rail).forEach(item => delete item.dataset.drop);
  row.dataset.drop = "true";
  event.dataTransfer.dropEffect = "move";
});
function clearDrop() { $$("[data-drop]", rail).forEach(item => delete item.dataset.drop); }
rail.addEventListener("dragend", clearDrop);
rail.addEventListener("drop", event => {
  event.preventDefault();
  const target = findTab(event.target.closest("[data-tab]")?.dataset.tab);
  const source = findTab(event.dataTransfer.getData("text/plain"));
  clearDrop();
  if (!source || !target || source === target || !visibleTabs().includes(source)) return;
  source.group = target.group;
  source.pinned = target.pinned;
  state.tabs.splice(state.tabs.indexOf(source), 1);
  state.tabs.splice(state.tabs.indexOf(target), 0, source);
  renderTabs();
  notify("Tab moved");
});

$("#hide").innerHTML = icon("panel");
$$("[data-icon]").forEach(element => { element.innerHTML = icon(element.dataset.icon); });
let tooltipTimer;
function hideTooltip() {
  clearTimeout(tooltipTimer);
  $("#tooltip").hidden = true;
}
function scheduleTooltip(event) {
  const control = event.target.closest("button.icon[title]");
  if (!control || control.contains(event.relatedTarget)) return;
  hideTooltip();
  tooltipTimer = setTimeout(() => {
    const tooltip = $("#tooltip");
    tooltip.textContent = control.title;
    tooltip.hidden = false;
    const box = control.getBoundingClientRect();
    tooltip.style.left = `${Math.max(6, Math.min(box.left, innerWidth - tooltip.offsetWidth - 6))}px`;
    tooltip.style.top = `${box.bottom + tooltip.offsetHeight < innerHeight ? box.bottom + 4 : box.top - tooltip.offsetHeight - 4}px`;
  }, 420);
}
document.addEventListener("pointerover", scheduleTooltip);
document.addEventListener("pointerout", hideTooltip);
document.addEventListener("focusin", scheduleTooltip);
document.addEventListener("focusout", hideTooltip);
document.addEventListener("pointerdown", hideTooltip);
matchMedia("(max-width: 680px)").addEventListener("change", event => setSidebar(event.matches, false));
setSidebar(matchMedia("(max-width: 680px)").matches, false);
renderChrome();
