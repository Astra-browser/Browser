<script lang="ts">
  import * as m from "$shared/i18n/messages";
  import { surface as browser } from "$domain/surface";
  import { tabs } from "$domain/tabs";
  import { preferences } from "$domain/preferences";
  import { loadDownloadsList } from "$features/downloads";
  import LazyView from "$shared/ui/LazyView";
  import IconButton from "$shared/ui/IconButton";
  import SearchField from "$shared/ui/SearchField";
  import { ArrowLeft02Icon } from "@hugeicons/core-free-icons";
  let { kind }: { kind: "downloads" } = $props();
  let newLayout = $derived(preferences.value("ui.layout") === "new");
  let query = $state("");
</script>

<section class="library-shell" data-library={kind}>
  <header class="internal-toolbar" class:with-search={newLayout}>
    <IconButton
      icon={ArrowLeft02Icon}
      label={m.settings_back()}
      onclick={() => void browser.close()}
    /><span class:toolbar-current={newLayout}>{m.browser_downloads_title()}</span>
    {#if newLayout}
      <div class="download-search">
        <SearchField
          label={m.browser_search_downloads()}
          placeholder={m.browser_search_downloads()}
          size="chrome"
          value={query}
          oninput={(value) => (query = value)}
        />
      </div>
    {/if}
  </header>
  <div class="library-content" class:with-search={newLayout}>
    {#if !newLayout}
      <header class="settings-page-heading">
        <h1>{m.browser_downloads_title()}</h1>
        <p>{m.browser_downloads_description()}</p>
      </header>
    {/if}
    {#if tabs.profile()?.id}{#key tabs.profile()?.id}<LazyView
          loader={loadDownloadsList}
          loadingLabel={m.download_loading()}
          failureLabel={m.surface_render_failed()}
          retryLabel={m.surface_retry()}
          >{#snippet children(DownloadsList)}<DownloadsList
              profile={tabs.profile()!.id}
              query={newLayout ? query : ""}
            />{/snippet}</LazyView
        >{/key}{/if}
  </div>
</section>

<style>
  /* The paper's gutters: 48px beside a wide column, 24px in a narrow one. */
  .library-content {
    padding: 40px clamp(24px, 5vw, 48px);
  }

  .library-content .settings-page-heading h1 {
    font-size: var(--text-headline);
    font-weight: 600;
    letter-spacing: -0.03em;
  }

  .internal-toolbar.with-search {
    flex-wrap: wrap;
    block-size: auto;
    padding-block: 10px;
  }

  .download-search {
    flex: 1 1 18rem;
    max-inline-size: 480px;
    margin-inline: auto;
  }

  @media (width <= 820px) {
    .library-content {
      padding: 28px 24px 40px;
    }
  }

  @media (width <= 760px) {
    .library-content {
      padding: 24px 20px 40px;
    }
  }

  .library-content.with-search {
    align-self: center;
    inline-size: min(100%, 880px);
    min-block-size: 0;
    overflow-y: auto;
    padding-block-start: 20px;
  }
</style>
