<script lang="ts">
  import { CheckmarkCircle02Icon, Download01Icon } from "@hugeicons/core-free-icons";
  import { extensions } from "$domain/extensions";
  import { tabs } from "$domain/tabs";
  import { surface } from "$domain/surface";
  import { webext } from "$domain/webext";
  import * as attention from "$session/attention.svelte";
  import Button from "$shared/ui/Button";
  import Icon from "$shared/ui/Icon";
  import * as m from "$shared/i18n/messages";

  // Always visible at the top of the sidebar while a Chrome Web Store
  // listing is in front. The store itself tells a Gecko browser to switch to
  // Chrome; Astra's own button is the install path, and it must not wait for
  // the page bar to be hovered into view.
  let listedId = $derived(
    webext.isAvailable() && surface.currentPage() === null
      ? extensions.chromeStoreListingId(tabs.activeTab()?.url ?? "")
      : null,
  );
  let installed = $derived(listedId === null ? null : webext.forChromeListing(listedId));
  let busy = $derived(webext.isInstalling());
  let failure = $derived(webext.review() === null ? webext.error() : null);
  let removing = $state(false);

  $effect(() => {
    void listedId;
    removing = false;
  });
  $effect(() => {
    if (installed === null || !webext.isRemovalAsked(installed.id)) return;
    removing = true;
    webext.settleRemovalAsk();
  });
  $effect(() => (removing ? attention.hold() : undefined));
  $effect(() => {
    if (listedId !== null && failure !== null) attention.pulse(4000);
  });
</script>

{#if listedId !== null}
  <div class="store-callout" data-store-callout>
    <span class="head">
      <span class="mark" aria-hidden="true">
        {#if installed}
          <Icon icon={CheckmarkCircle02Icon} size={18} />
        {:else}
          <Icon icon={Download01Icon} size={18} />
        {/if}
      </span>
      <strong>{installed?.name ?? m.webext_store_callout_title()}</strong>
    </span>
    {#if failure}
      <p class="body error" role="alert">{failure}</p>
    {:else}
      <p class="body" role="status">
        {installed && removing
          ? m.webext_remove_confirm({ name: installed.name })
          : installed
            ? m.webext_store_callout_installed()
            : m.webext_store_callout_body()}
      </p>
    {/if}
    {#if installed && removing}
      <div class="action">
        <Button size="compact" onclick={() => (removing = false)}>{m.webext_keep()}</Button>
        <Button
          size="compact"
          variant="danger"
          onclick={() => {
            if (installed) void webext.uninstall(installed.id);
            removing = false;
          }}>{m.webext_remove()}</Button
        >
      </div>
    {:else if installed}
      <div class="action">
        <Button size="compact" onclick={() => (removing = true)}>{m.webext_store_remove()}</Button>
      </div>
    {:else}
      <div class="action">
        <Button
          size="compact"
          pending={busy}
          data-extension-store-install
          onclick={() => {
            const id = tabs.activeTab()?.id;
            if (id !== undefined) void webext.prepare(id);
          }}>{busy ? m.webext_store_installing() : m.webext_store_install()}</Button
        >
      </div>
    {/if}
  </div>
{/if}

<style>
  .store-callout {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0 var(--sidebar-inset) 8px;
    padding: 10px;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: color-mix(in srgb, var(--color-chrome) 74%, var(--color-raised));
    color: var(--color-text);
  }

  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .mark {
    display: grid;
    flex: none;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: var(--radius-control);
    background: var(--color-raised);
    color: var(--color-label-secondary);
  }

  .head strong {
    min-width: 0;
    font-size: var(--text-label);
    font-weight: 600;
    line-height: 1.3;
    white-space: normal;
  }

  .body {
    margin: 0;
    font-size: var(--text-caption);
    line-height: 1.4;
    color: var(--color-label-secondary);
    overflow-wrap: anywhere;
  }

  .error {
    color: var(--color-danger);
  }

  .action {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
</style>
