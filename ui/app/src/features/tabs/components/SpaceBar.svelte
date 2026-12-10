<script lang="ts">
  import "$shared/ui/Menu/surface.css";
  import * as m from "$shared/i18n/messages";
  import { Add01Icon, ArrowDown01Icon, Globe02Icon } from "@hugeicons/core-free-icons";
  import { tabs } from "$domain/tabs";
  import { uiCommands as ui } from "$domain/ui-commands";
  import Icon from "$shared/ui/Icon";
  import { untrack, type Snippet } from "svelte";
  import SpaceGlyph from "./SpaceGlyph.svelte";
  import FavIcon from "$shared/ui/FavIcon";
  import { favicons } from "$domain/favicons";
  import SpaceFlowBody from "./SpaceFlowBody.svelte";
  import * as requests from "../lib/space-requests.svelte";
  import { SpaceFlow } from "../lib/space-flow.svelte";

  /** What the browser sets beside the plus: pinned extensions. */
  let { extras, spaceCreator = false }: { extras?: Snippet | undefined; spaceCreator?: boolean } =
    $props();

  // The switcher loads the first time the chip is approached or opened, and
  // stays, so reopening is the panel's motion alone.
  let loaded = $state(false);
  const load = () => (loaded = true);
  $effect(() => {
    if (flow.open) load();
  });

  let panel = $state<HTMLElement>();
  let chip = $state<HTMLButtonElement>();
  let creator = $state<HTMLButtonElement>();
  let fromCreator = false;
  const flow = new SpaceFlow((restore) => {
    if (restore) (fromCreator ? creator : chip)?.focus();
    fromCreator = false;
  });
  /** A space with no mark of its own wears the first site it holds. */
  const activePreview = $derived(flow.active?.previews.find((ref) => ref !== null) ?? null);

  $effect(() => {
    const command = ui.uiCommand();
    if (command.id !== "space.new" && command.id !== "space.edit") return;
    untrack(() => {
      if (requests.claim(command.seq)) requests.ask(command.id === "space.new" ? "new" : "edit");
    });
  });

  // Closing on the press, as every panel in the column does: a press anywhere
  // but the panel and the chip that toggles it, the rest of the bar included.
  $effect(() => {
    if (!flow.open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (
        !(target instanceof Node) ||
        !(
          panel?.contains(target) ||
          chip?.contains(target) ||
          (spaceCreator && creator?.contains(target))
        )
      )
        flow.dismiss();
    };
    const away = () => flow.dismiss();
    // WebKit does not focus a pressed button, so Escape is heard window-wide.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      flow.escape();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", away);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", away);
      window.removeEventListener("keydown", escape);
    };
  });
</script>

<!--
  The space name opens the switcher. New layout creates a space from the plus.
-->
<div class="space-bar" data-cascade data-under-panel style:--cascade={0} role="presentation">
  <button
    bind:this={chip}
    type="button"
    class="space-chip"
    aria-haspopup="dialog"
    aria-expanded={flow.open}
    aria-label={m.space_open_switcher({ name: flow.active?.name ?? "" })}
    data-state={flow.open ? "open" : "closed"}
    onpointerenter={load}
    onfocus={load}
    onclick={() => {
      fromCreator = false;
      if (flow.open) flow.dismiss();
      else flow.show();
    }}
  >
    {#if flow.active}
      {#if flow.active.icon}
        <SpaceGlyph icon={flow.active.icon} color={flow.active.color} />
      {:else if activePreview}
        {@const ref = activePreview}
        <span class="space-fav" aria-hidden="true"
          ><FavIcon
            image={favicons.image(ref)}
            tone={favicons.tone(ref)}
            size={16}
            fallback={Globe02Icon}
          /></span
        >
      {/if}
    {/if}
    <span class="space-name">{flow.active?.name ?? ""}</span>
    <span class="space-chevron"><Icon icon={ArrowDown01Icon} size={12} strokeWidth={2} /></span>
  </button>
  <div class="space-end">
    {@render extras?.()}
    <button
      type="button"
      bind:this={creator}
      class="space-add"
      class:space-new-tab={!spaceCreator}
      class:space-new-space={spaceCreator}
      title={spaceCreator ? m.space_new() : m.new_tab()}
      aria-label={spaceCreator ? m.space_new() : m.new_tab()}
      aria-haspopup={spaceCreator ? "dialog" : undefined}
      disabled={spaceCreator && flow.making !== null}
      onclick={() => {
        if (spaceCreator) {
          fromCreator = true;
          flow.show();
          void flow.make();
        } else void tabs.open();
      }}><Icon icon={Add01Icon} size={16} /></button
    >
  </div>
  <div
    bind:this={panel}
    class="ui-menu ui-disclosure-panel ui-popover space-panel sidebar-softens"
    role="dialog"
    aria-label={flow.editing ? m.space_edit_label({ name: flow.editing.name }) : m.space_switcher()}
    data-open={flow.open}
    data-editing={flow.editing !== null || undefined}
    inert={!flow.open}
  >
    {#if loaded || flow.open}<div class="space-panel-body"><SpaceFlowBody {flow} /></div>{/if}
  </div>
</div>

<style>
  .space-bar {
    position: relative;
    z-index: 30;
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--tab-gap);
    padding-inline: var(--tab-inset);
    padding-block: var(--tab-gap);
  }

  .space-chip {
    display: flex;
    flex: 0 1 auto;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 30px;
    padding-inline: var(--tab-inset) 6px;
    border: 0;
    border-radius: var(--radius-tab);
    background: transparent;
    color: var(--color-label-secondary);
    font: inherit;
    font-size: var(--sidebar-row-text);
    font-weight: 600;
    letter-spacing: -0.01em;
    cursor: default;
    outline: none;
    transition:
      background-color var(--motion-fast) var(--ease-out),
      color var(--motion-fast) var(--ease-out);
  }

  .space-chip:hover,
  .space-chip:focus-visible,
  .space-chip[data-state="open"] {
    background: var(--row-hover);
    color: var(--color-text);
  }

  .space-chip:focus-visible {
    box-shadow: var(--row-rim);
  }

  .space-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .space-chevron {
    display: grid;
    flex: none;
    margin-inline-start: -3px;
    color: var(--color-faint);
    place-items: center;
    transition: rotate var(--motion-base) var(--ease-out);
  }

  .space-chip[data-state="open"] .space-chevron {
    rotate: 180deg;
  }

  .space-end {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--tab-gap);
    margin-inline-start: auto;
  }

  .space-add {
    display: grid;
    flex: none;
    width: var(--control-height);
    height: var(--control-height);
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--color-muted);
    cursor: default;
    place-items: center;
    transition:
      background-color var(--motion-fast) var(--ease-out),
      color var(--motion-fast) var(--ease-out),
      scale var(--motion-slow) var(--ease-spring);
  }

  .space-add:hover,
  .space-add:focus-visible {
    outline: none;
    background: var(--row-hover);
    color: var(--color-text);
  }

  .space-add:active {
    scale: 0.92;
  }

  /* Opens out of the chip it hangs from. */
  .space-panel {
    inset-inline: var(--tab-inset);
    min-width: 0;
    padding: 0;
    transform-origin: 44px -10px;

    /* It lies over the list's text: solid, so nothing under it reads. */
    background: var(--color-float);
    backdrop-filter: none;
  }

  /* The list scrolls inside the still material when it runs long; the
     editor keeps its own actions in view and scrolls only its body. */
  .space-panel-body {
    display: flex;
    flex-direction: column;
    max-height: min(560px, calc(100vh - 200px));
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: var(--menu-pad);
  }

  .space-panel[data-editing] .space-panel-body {
    overflow: hidden;
    padding: 0;
  }

  @media (prefers-reduced-motion: reduce) {
    .space-chevron {
      transition: none;
    }
  }

  /* The site mark stands in the glyph's box, so the name does not move when a
     space gains or loses its icon. */
  .space-fav {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    inline-size: 16px;
    block-size: 16px;
  }
</style>
