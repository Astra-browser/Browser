<script lang="ts">
  import { ArrowLeft02Icon, PuzzleIcon } from "@hugeicons/core-free-icons";
  import { onMount } from "svelte";
  import { surface as browser } from "$domain/surface";
  import { extensions } from "$domain/extensions";
  import { preferences } from "$domain/preferences";
  import { tabs } from "$domain/tabs";
  import { webext } from "$domain/webext";
  import { commands } from "$shared/ipc/bindings";
  import { IS_WINDOWS } from "$shared/platform";
  import EmptyState from "$shared/ui/EmptyState";
  import Icon from "$shared/ui/Icon";
  import IconButton from "$shared/ui/IconButton";
  import Menu from "$shared/ui/Menu";
  import SearchField from "$shared/ui/SearchField";
  import * as m from "$shared/i18n/messages";
  import { getLocale } from "$shared/i18n/runtime";
  import { catalog, storeListing } from "../lib/catalog";
  import CatalogCard from "./CatalogCard.svelte";
  import ExtensionRow from "./ExtensionRow.svelte";

  let installed = $derived(webext.list());
  let query = $state("");
  const newLayout = $derived(preferences.value("ui.layout") === "new");
  const filter = $derived(newLayout ? query.trim().toLocaleLowerCase(getLocale()) : "");
  const matchingInstalled = $derived(
    filter
      ? installed.filter((entry) => entry.name.toLocaleLowerCase(getLocale()).includes(filter))
      : installed,
  );
  const matchingCatalog = $derived(
    filter
      ? catalog
          .map((group) => ({
            ...group,
            entries: group.entries.filter((entry) =>
              entry.name.toLocaleLowerCase(getLocale()).includes(filter),
            ),
          }))
          .filter((group) => group.entries.length > 0)
      : catalog,
  );
  let failure = $derived(webext.error());
  let installedIds = $derived(new Set(installed.map((extension) => extension.id)));
  let profileId = $derived(tabs.profile()?.id ?? null);
  let tabId = $derived(tabs.activeId());
  let actions = $derived(extensions.activeActions(profileId, tabId));
  const actionFor = (installId: string) =>
    actions.find((action) => action.runtime.install_id === installId) ?? null;

  onMount(() => void webext.refresh());

  const openInTab = (url: string) => void commands.browserOpenUrl(url, true);
</script>

<section class="library-shell">
  <header class="internal-toolbar" class:with-search={newLayout}>
    <IconButton
      icon={ArrowLeft02Icon}
      label={m.settings_back()}
      onclick={() => void browser.close()}
    /><span class="toolbar-current">{m.webext_page_title()}</span>
    {#if newLayout}<div class="extension-search">
        <SearchField
          label={m.webext_search()}
          placeholder={m.webext_search()}
          size="chrome"
          value={query}
          oninput={(value) => (query = value)}
        />
      </div>
    {:else}<span class="spacer"></span>{/if}
    <div class="toolbar-actions">
      <Menu
        label={m.webext_install_file()}
        triggerClass="toolbar-action"
        align="end"
        entries={[
          { kind: "item", id: "package", label: m.webext_install_package() },
          { kind: "item", id: "folder", label: m.webext_install_folder() },
        ]}
        onselect={(id) => void webext.chooseFile(id === "folder")}
      >
        {#snippet trigger()}{m.webext_install_file()}{/snippet}
      </Menu>
      <button
        type="button"
        class="toolbar-action"
        onclick={() => openInTab("https://chromewebstore.google.com/")}
        >{m.webext_open_store()}</button
      >
      <button
        type="button"
        class="toolbar-action"
        onclick={() => openInTab("https://addons.mozilla.org/firefox/")}
        >{m.webext_open_firefox_store()}</button
      >
    </div>
  </header>

  <div class="content">
    {#if failure !== null}
      <p class="failure" role="alert">{failure}</p>
    {/if}

    {#if installed.length === 0 && !filter}
      <div class="empty">
        <EmptyState title={m.webext_empty_title()} description={m.webext_empty_help()}>
          {#snippet icon()}<Icon icon={PuzzleIcon} size={28} />{/snippet}
        </EmptyState>
      </div>
    {:else if matchingInstalled.length > 0}
      <h2 class="heading">
        {m.webext_installed()} <span class="count">{matchingInstalled.length}</span>
      </h2>
      <ul class="group">
        {#each matchingInstalled as extension (extension.id)}
          <ExtensionRow {extension} action={actionFor(extension.install_id)} {profileId} {tabId} />
        {/each}
      </ul>
    {/if}

    {#if matchingCatalog.length > 0}<h2 class="heading">
        {IS_WINDOWS ? m.webext_page_title() : m.webext_recommended()}
      </h2>{/if}
    {#each matchingCatalog as group (group.title)}
      <h3 class="group-title">{group.title()}</h3>
      <ul class="catalog">
        {#each group.entries as entry (entry.id)}
          <CatalogCard
            {entry}
            installed={installedIds.has(entry.id)}
            onget={() => openInTab(storeListing(entry.id))}
          />
        {/each}
      </ul>
    {/each}
    {#if filter && matchingInstalled.length === 0 && matchingCatalog.length === 0}
      <p role="status" class="no-results">{m.panel_no_results()}</p>
    {/if}

    <p class="note">{m.webext_blocker_note()}</p>
  </div>
</section>

<style>
  .spacer {
    flex: 1;
  }

  .toolbar-actions {
    display: contents;
  }

  .with-search .toolbar-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .with-search {
    flex-wrap: wrap;
    block-size: auto;
    padding-block: 10px;
  }

  .extension-search {
    flex: 1 1 15rem;
    max-inline-size: 480px;
    margin-inline: auto;
  }

  .no-results {
    padding-block: 28px;
    text-align: center;
    color: var(--color-muted);
  }

  .internal-toolbar :global(.toolbar-action) {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding-inline: 10px;
    border: 0;
    border-radius: var(--radius-control-compact);
    background: none;
    font: inherit;
    color: var(--color-muted);
    cursor: pointer;
    transition:
      background-color var(--motion-instant) var(--ease-smooth),
      color var(--motion-instant) var(--ease-smooth);
  }

  .internal-toolbar :global(.toolbar-action:hover),
  .internal-toolbar :global(.toolbar-action[data-state="open"]) {
    background: var(--row-active);
    color: var(--color-text);
  }

  /* The same reading column as History, so the destinations line up. */
  .content {
    --library-gutter: clamp(20px, 4vw, 48px);
    --library-column: 720px;

    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-inline: max(var(--library-gutter), calc((100% - var(--library-column)) / 2));
    padding-block: 12px 40px;
  }

  .failure {
    margin: 0 0 12px;
    font-size: var(--text-caption);
    color: var(--color-danger);
  }

  /* A section title, in the page's own voice: ink at the size a group is
     named at, not a caption over it. */
  .heading {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin: 22px 0 10px;
    font-size: var(--text-page-title);
    font-weight: 600;
    letter-spacing: -0.006em;
    color: var(--color-text);
  }

  .heading:first-child,
  .failure + .heading {
    margin-block-start: 6px;
  }

  .count {
    font-size: var(--text-caption);
    font-weight: 500;
    color: var(--color-faint);
  }

  .group {
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
    border-radius: var(--radius-card);
    background: var(--color-card);
    box-shadow: var(--shadow-card);
  }

  .catalog {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 10px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .group-title {
    margin: 16px 0 8px;
    font-size: var(--text-caption);
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--color-muted);
  }

  .heading + .group-title {
    margin-block-start: 0;
  }

  .note {
    margin: 22px 0 0;
    font-size: var(--text-caption);
    line-height: 1.5;
    color: var(--color-faint);
  }

  .empty {
    padding-block: 12px;
  }
</style>
