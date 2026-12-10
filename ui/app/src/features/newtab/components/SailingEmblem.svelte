<script lang="ts">
  import { onMount } from "svelte";
  import { reducedMotion } from "$shared/lib/motion";
  import { SAIL_PATH, SAIL_PIECES } from "../lib/sail-pieces";
  import { sailMotion } from "../lib/sail-motion";

  let { enabled = true }: { enabled?: boolean } = $props();
  const id = $props.id();
  let svg = $state<SVGSVGElement>();
  let host = $state<HTMLDivElement>();
  let reduced = $state(true);
  let visible = $state(false);
  let foreground = $state(true);
  let phase = $state<"sailing" | "scattered" | "returning">("sailing");
  let active = $derived(enabled && !reduced);
  let running = $derived(active && visible && foreground);
  let motion: ReturnType<typeof sailMotion> | undefined;

  onMount(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => {
      reduced = reducedMotion();
    };
    const syncVisibility = () => {
      foreground = !document.hidden;
    };
    const observer = new MutationObserver(syncMotion);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduce-motion"],
    });
    const intersection = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
    });
    if (host) intersection.observe(host);
    media.addEventListener("change", syncMotion);
    document.addEventListener("visibilitychange", syncVisibility);
    syncMotion();
    syncVisibility();
    return () => {
      observer.disconnect();
      intersection.disconnect();
      media.removeEventListener("change", syncMotion);
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  });

  $effect(() => {
    if (!active || !svg) {
      phase = "sailing";
      return;
    }
    const controller = sailMotion(svg, () => {
      phase = "sailing";
    });
    motion = controller;
    return () => {
      controller.destroy();
      motion = undefined;
    };
  });
  $effect(() => {
    motion?.pause(!running);
  });

  function scatter(event: PointerEvent) {
    if (!running || event.pointerType === "touch") return;
    phase = "scattered";
    motion?.scatter();
  }
  function assemble() {
    if (!active || phase !== "scattered") return;
    phase = "returning";
    motion?.assemble();
  }
</script>

<div
  class="sail"
  bind:this={host}
  data-sail
  data-active={active}
  data-running={running}
  data-phase={phase}
  aria-hidden="true"
  onpointerenter={scatter}
  onpointerleave={assemble}
>
  <div class="boat">
    <svg bind:this={svg} viewBox="0 0 256 256" fill="currentColor">
      <path class="whole" d={SAIL_PATH} />
      {#if active}
        <defs
          >{#each SAIL_PIECES as piece (piece.index)}
            <clipPath id={`${id}-${piece.index}`}><path d={piece.clip} /></clipPath>
          {/each}</defs
        >
        {#each SAIL_PIECES as piece (piece.index)}
          <g data-sail-piece={piece.index}
            ><path clip-path={`url(#${id}-${piece.index})`} d={SAIL_PATH} /></g
          >
        {/each}
      {/if}
    </svg>
  </div>
  {#if active}<div class="wake">
      <svg viewBox="0 0 120 12" fill="none" stroke="currentColor" stroke-width="1.2">
        <path d="M16 5 Q30 1 45 5 T75 5 T104 5 M28 10 Q43 7 58 10 T90 10" />
      </svg>
    </div>{/if}
</div>

<style>
  .sail {
    position: relative;
    inline-size: 104px;
    block-size: 80px;
    color: var(--color-muted);
    pointer-events: auto;
    -moz-window-dragging: no-drag;
  }

  svg {
    display: block;
    inline-size: 72px;
    block-size: 72px;
    margin-inline: auto;
    overflow: visible;
    opacity: 0.68;
  }

  .boat {
    transform-origin: 50% 85%;
  }

  [data-active="true"] .boat {
    animation: sailing 4.8s steps(40, end) infinite;
    animation-play-state: paused;
  }

  [data-running="true"][data-phase="sailing"] .boat {
    animation-play-state: running;
  }

  [data-phase="sailing"] [data-sail-piece],
  [data-phase="scattered"] .whole,
  [data-phase="returning"] .whole {
    visibility: hidden;
  }

  [data-running="true"][data-phase="sailing"] :is(.boat, .wake) {
    will-change: transform;
  }

  .wake {
    position: absolute;
    inset-block-end: 0;
    inset-inline: 0;
    inline-size: 104px;
    block-size: 10px;
    opacity: 0.26;
    animation: wake 4.8s steps(60, end) infinite;
    animation-play-state: paused;
  }

  .wake svg {
    inline-size: 104px;
    block-size: 10px;
    opacity: 1;
  }

  [data-phase="scattered"] .wake,
  [data-phase="returning"] .wake {
    visibility: hidden;
  }

  [data-running="true"][data-phase="sailing"] .wake {
    animation-play-state: running;
  }

  @keyframes sailing {
    0%,
    100% {
      transform: translateY(0) rotate(-2deg);
    }

    33.3333% {
      transform: translateY(-3px) rotate(1deg);
    }

    66.6667% {
      transform: translateY(2px) rotate(2.5deg);
    }
  }

  @keyframes wake {
    0%,
    100% {
      transform: translateX(-3px) scaleX(0.9);
    }

    50% {
      transform: translateX(3px) scaleX(1.06);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    [data-active="true"] .boat,
    .wake {
      animation: none;
    }
  }
</style>
