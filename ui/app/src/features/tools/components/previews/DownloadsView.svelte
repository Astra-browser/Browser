<script lang="ts">
  import type { ToolHostProps } from "$session/tool-drafts.svelte";
  import { loadDownloadsList } from "$features/downloads";
  import ToolFrame from "../ToolFrame.svelte";
  import LazyView from "$shared/ui/LazyView";
  import * as m from "$shared/i18n/messages";
  import { preferences } from "$domain/preferences";
  let viewProps: ToolHostProps = $props();
  const searchable = $derived(preferences.value("ui.layout") === "new");
</script>

<ToolFrame
  {...viewProps}
  caption={false}
  searchLabel={m.browser_search_downloads()}
  searchOpen={searchable}
  searchFocus={false}
  ><LazyView
    loader={loadDownloadsList}
    loadingLabel={m.download_loading()}
    failureLabel={m.surface_render_failed()}
    retryLabel={m.surface_retry()}
    >{#snippet children(DownloadsList)}<DownloadsList
        profile={viewProps.profile}
        query={searchable ? viewProps.state.query : ""}
      />{/snippet}</LazyView
  ></ToolFrame
>
