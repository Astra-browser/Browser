<script lang="ts" module>
  // Rows past the first screenful share the last beat anyway; leaving them
  // out of the entrance keeps launch from animating hundreds of layers.
  const CASCADE_ROWS = 15;
</script>

<script lang="ts">
  import * as selection from "$session/tab-selection.svelte";
  import { onMount } from "svelte";
  import * as m from "$shared/i18n/messages";
  import { Cancel01Icon, ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
  import { tabFallbackIcon } from "../lib/tab-icon";
  import { tabLabel } from "../lib/tab-label";
  import type { TabView } from "$shared/ipc/bindings";
  import FavIcon from "$shared/ui/FavIcon";
  import { favicons } from "$domain/favicons";
  import Icon from "$shared/ui/Icon";
  import CaptureControl from "$shared/ui/CaptureControl";
  import AudioControl from "$shared/ui/AudioControl";
  import { tabs } from "$domain/tabs";
  import { preferences } from "$domain/preferences";
  import { peek } from "$domain/peek";
  import { closeOnMiddleClick } from "../lib/middle-click";

  let {
    cascade = 0,
    tab,
    active,
    grouped = false,
    depth = 0,
    closable = true,
    class: className = "",
    splitCandidate,
    autoPeek = false,
    pictureAllowed = true,
    onSelect,
    onClose,
    onDetach,
    onContextMenu,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  }: {
    /** This row's place in the launch cascade. */
    cascade?: number;
    tab: TabView;
    active: boolean;
    grouped?: boolean;
    depth?: number;
    closable?: boolean;
    class?: string;
    splitCandidate: boolean;
    /** A kept (pinned) tab previews itself after the configured hover delay. */
    autoPeek?: boolean;
    /** The list admits at most PICTURE_LIMIT rows to render a page picture. */
    pictureAllowed?: boolean;
    onSelect: (id: string, event?: MouseEvent) => void;
    onClose: (id: string) => void;
    /** Takes a split pane out of its split and leaves it as an ordinary tab. */
    onDetach?: ((id: string) => void) | undefined;
    onContextMenu: (event: MouseEvent, tab: TabView) => void;
    onPointerDown: (event: PointerEvent, tab: TabView) => void;
    onPointerMove: (event: PointerEvent) => void;
    onPointerUp: (event: PointerEvent) => void;
    onPointerCancel: (event: PointerEvent) => void;
  } = $props();

  function closeTab(event: MouseEvent) {
    event.stopPropagation();
    onClose(tab.id);
  }

  // A tab with no page yet is a different thing from a page whose site simply
  // supplies no icon, and the row should say which.
  let fallback = $derived(tabFallbackIcon(tab.content));
  // The row's own name: the committed title, or the host being loaded until
  // the site commits one, so a fresh row is never blank. The label and both
  // controls read the same string.
  let name = $derived(tabLabel(tab, m.untitled_tab()));
  // Depth steps the label in; the row's own inset is a token, so only the
  // steps are arithmetic. `indent` keeps the numeric form the audio control
  // positions itself with.
  let steps = $derived(grouped ? 0 : Math.min(depth, 8) * 13);
  let indent = $derived(8 + steps);
  // An unloaded tab has no live page, so the row draws the picture the host
  // kept at unload time. The list admits only a bounded number of rows.
  let picture = $derived(
    pictureAllowed && tab.availability?.state === "sleeping" ? (tab.picture ?? null) : null,
  );

  // Automatic hover preview, only for a kept tab and only while the setting
  // asks for it. One timer per row; leaving cancels it and closes only a card
  // this row opened.
  let peekTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelPeek(): void {
    if (peekTimer !== null) clearTimeout(peekTimer);
    peekTimer = null;
  }

  function enterRow(): void {
    if (!autoPeek || preferences.value("peek.pinned") !== "true") return;
    const settings = peek.settings();
    if (!settings.enabled || !settings.trigger.includes("hover")) return;
    const id = `tab:${tab.id}`;
    if (peek.has(id)) return;
    cancelPeek();
    peekTimer = setTimeout(
      () => {
        peekTimer = null;
        void peek.open({ tab_id: tab.id, source: "hover" });
      },
      Math.max(80, Number(settings.delay) || 420),
    );
  }

  function leaveRow(): void {
    cancelPeek();
    const id = `tab:${tab.id}`;
    const card = peek.state().find((entry) => entry.id === id);
    if (card?.source === "hover" && peek.settings().closeOnLeave) peek.close(id);
  }

  onMount(() => cancelPeek);
</script>

<li
  data-motion-key={`tab:${tab.id}`}
  data-plate
  data-astra-tab-id={tab.id}
  data-astra-tab-url={tab.url ?? ""}
  data-astra-projection-revision={tab.projection_revision}
  data-audio-host
  class={["browse-tab", grouped && "browse-tab-grouped", className]}
  data-selected={active}
  data-multiselected={selection.isSelected(tab.id) || undefined}
  data-split-candidate={splitCandidate}
  data-cascade={cascade < CASCADE_ROWS || undefined}
  style:--cascade={cascade}
>
  <button
    type="button"
    class="tab-open"
    style:padding-inline-start={`calc(var(--tab-inset, 8px) + ${steps}px)`}
    aria-current={active ? "page" : undefined}
    aria-label={name}
    oncontextmenu={(event) => onContextMenu(event, tab)}
    onpointerdown={(event) => onPointerDown(event, tab)}
    onpointermove={onPointerMove}
    onpointerup={onPointerUp}
    onpointercancel={onPointerCancel}
    onpointerenter={enterRow}
    onpointerleave={leaveRow}
    onclick={(event) => onSelect(tab.id, event)}
    {...closable ? closeOnMiddleClick(() => onClose(tab.id)) : {}}
  >
    {#if picture}
      <img class="tab-picture" data-astra-tab-picture src={picture} alt="" draggable="false" />
    {:else}
      <FavIcon
        image={favicons.image(tab.icon)}
        tone={favicons.tone(tab.icon)}
        loading={tab.loading}
        size={16}
        lit={active}
        {fallback}
        notched={!!tab.audio}
        sleeping={tab.availability?.state === "sleeping"}
      />
    {/if}
    <span data-astra-tab-label class="tab-label">{name}</span>
  </button>
  {#if tab.audio}
    <AudioControl
      audio={tab.audio}
      size={16}
      offset={indent}
      onToggle={(muted) => void tabs.setMuted(tab.id, muted)}
    />
  {/if}
  {#if tab.capture}
    <span class="tab-status" style:margin-inline-end={closable ? "28px" : "4px"}>
      <CaptureControl
        site={tab.url ?? tab.title}
        capture={tab.capture}
        onOpen={(x, y) => tabs.openMediaMenu(tab.id, x, y)}
      />
    </span>
  {/if}
  {#if onDetach}
    <button
      type="button"
      aria-label={m.split_detach_tab({ title: name })}
      title={m.split_detach()}
      class="tab-detach"
      onclick={(event) => {
        event.stopPropagation();
        onDetach(tab.id);
      }}
    >
      <Icon icon={ArrowUpRight01Icon} size={12} />
    </button>
  {/if}
  {#if closable}
    <button
      type="button"
      aria-label={m.close_named_tab({ title: name })}
      title={m.close_tab()}
      class="tab-close"
      onclick={closeTab}
    >
      <Icon icon={Cancel01Icon} size={12} />
    </button>
  {/if}
</li>

<style>
  /*
    The close control is absolutely positioned rather than reserved in the
    layout. Reserving it cost 28px of every row permanently to a button that
    is invisible until hover, which at 240px is the difference between a
    readable title and one that dies mid-word.
  */
  .browse-tab {
    position: relative;
    display: flex;
    align-items: center;
    height: var(--row-tab);
    border-radius: var(--radius-tab);
    color: var(--color-label-secondary);
    font-size: var(--sidebar-row-text);
    font-weight: var(--sidebar-row-weight);
    letter-spacing: -0.005em;
    transition:
      background-color var(--motion-fast) var(--ease-out),
      box-shadow var(--motion-fast) var(--ease-out),
      color var(--motion-base) var(--ease-out);
  }

  .browse-tab-grouped {
    border-radius: 0;
  }

  .browse-tab:not([data-selected="true"]):hover {
    background: var(--row-hover);
    color: var(--color-text);
  }

  /* Only the current tab is fully lit, and it is the one row genuinely above
     the column. The rest sit a step back so the list reads as one surface. */
  .browse-tab[data-selected="true"] {
    background: var(--row-active);
    color: var(--color-text);
    font-weight: var(--sidebar-row-weight-current);
  }

  .browse-tab[data-selected="true"]:not(.browse-tab-grouped) {
    box-shadow: var(--row-rim);
  }

  .browse-tab[data-split-candidate="true"] {
    box-shadow: inset 0 0 0 1px var(--color-accent);
  }

  .tab-open {
    display: flex;
    flex: 1;
    align-items: center;
    align-self: stretch;
    gap: var(--tab-inset);
    min-width: 0;
    padding-inline-end: 4px;
    border: 0;
    border-radius: inherit;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: default;
  }

  /* The ring sits inside the row: outside it, it would collide with the
     rows above and below at a 4px gap. */
  .tab-open:focus-visible {
    outline-offset: -2px;
  }

  /*
    A title clipped with an ellipsis reads as a failure; the same title
    dissolving into the row's edge reads as a deliberate edge. The fade is
    always applied — on a short title the gradient falls past the last glyph,
    so it costs nothing and needs no overflow measurement.
  */
  .tab-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    mask-image: var(--mask-fade-end);
    transition: margin-inline-end var(--motion-fast) var(--ease-out);
  }

  .tab-picture {
    flex: none;
    inline-size: 18px;
    block-size: 18px;
    border-radius: 5px;
    object-fit: cover;
    object-position: top center;
    background: var(--color-surface);
  }

  .tab-label:dir(rtl) {
    mask-image: var(--mask-fade-end-rtl);
  }

  /* While the close control shows, the title dissolves before it rather than
     running underneath it. The margin clears the control's 24px target plus
     its 4px inset. */
  .browse-tab:is(:hover, :focus-within) .tab-label,
  :global([data-close-buttons="always"]) .browse-tab:has(.tab-close) .tab-label {
    margin-inline-end: 24px;
  }

  .tab-status {
    display: flex;
    flex: none;
    align-items: center;
    gap: 2px;
  }

  .tab-close,
  .tab-detach {
    position: absolute;
    inset-inline-end: 4px;
    display: flex;
    align-items: center;
    justify-content: center;

    /* A 24px hit target in a 28px row: the smallest size WCAG 2.5.8 accepts,
       and small enough that the row keeps its height. */
    width: 24px;
    height: 24px;
    border: 0;
    border-radius: var(--radius-capsule);
    background: transparent;
    color: var(--color-faint);
    opacity: 0;
    cursor: default;
    transition:
      opacity var(--motion-fast) var(--ease-out),
      background-color var(--motion-fast) var(--ease-out),
      color var(--motion-fast) var(--ease-out);
  }

  .tab-detach {
    inset-inline-end: 30px;
  }

  .tab-close:hover,
  .tab-detach:hover {
    background: var(--row-pressed);
    color: var(--color-text);
  }

  :global([data-close-buttons="always"]) .tab-close,
  .tab-close:focus-visible,
  .tab-detach:focus-visible {
    opacity: 1;
  }

  .browse-tab:hover .tab-close,
  .browse-tab:hover .tab-detach {
    opacity: 1;
  }

  .browse-tab:has(.tab-detach):is(:hover, :focus-within) .tab-label {
    margin-inline-end: 48px;
  }

  @media (forced-colors: active) {
    .tab-label {
      mask-image: none;
    }
  }
</style>
