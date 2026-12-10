<script lang="ts">
  import { onMount } from "svelte";
  import { reducedMotion } from "$shared/lib/motion";
  import { SAIL_PATH, SAIL_PIECES } from "../lib/sail-pieces";
  import { sailMotion } from "../lib/sail-motion";
  import {
    clearSailWeatherCache,
    decodeWeatherPlace,
    watchSailWeather,
    type SailWeather,
  } from "$shared/lib/sail-weather";

  let { enabled = true, place = "" }: { enabled?: boolean; place?: string } = $props();
  let weather = $state<SailWeather>("calm");
  let weatherStatus = $state("unset");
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

  $effect(() => {
    const city = decodeWeatherPlace(place);
    if (!city) clearSailWeatherCache();
    if (!running || !city) {
      weather = "calm";
      weatherStatus = "unset";
      return;
    }
    weather = "calm";
    weatherStatus = "loading";
    return watchSailWeather(city, (value) => {
      weather = value.kind;
      weatherStatus = value.status;
    });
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
  data-weather={weather}
  data-weather-status={weatherStatus}
  aria-hidden="true"
  onpointerenter={scatter}
  onpointerleave={assemble}
>
  {#if active && weather !== "calm"}<div class="weather" aria-hidden="true">
      <svg viewBox="0 0 120 110" fill="none" stroke="currentColor" stroke-width="1.4">
        {#if weather === "rain" || weather === "storm"}
          <path
            d="M15 18l-4 10m30-20-4 10m25 4-4 10m34-21-4 10m24 18-4 10M21 50l-4 10m30-19-4 10m39 4-4 10m-47 9-4 10m65-4-4 10"
          />
          {#if weather === "storm"}<path d="M83 4l-8 17h10l-8 17 21-26H86l6-8" />{/if}
        {:else if weather === "snow"}<path
            d="M18 22h8m-4-4v8m62 7h8m-4-4v8M34 62h8m-4-4v8m64 7h8m-4-4v8M12 86h8m-4-4v8"
          />
        {:else if weather === "tornado"}<path
            d="M15 12q45-15 90 0T15 24q40-12 80 0T26 38q32-10 64 0T36 52q22-8 45 0T47 66q12-5 26 0T56 80l9 17"
          />
        {:else}<path d="M5 22h75q20 0 20-9t-13-4M18 43h82M8 70h40q20 0 20 8t-12 4" />{/if}
      </svg>
    </div>{/if}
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
          <g
            data-sail-piece={piece.index}
            style:transform-origin={`${piece.centerX}px ${piece.centerY}px`}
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
    --sail-rise: -6px;
    --sail-fall: 4px;
    --sail-left: -5deg;
    --sail-right: 6deg;

    transform-origin: 50% 85%;
  }

  [data-active="true"] .boat {
    animation: sailing 4.8s steps(40, end) infinite;
    animation-play-state: paused;
  }

  [data-weather="wind"] .boat,
  [data-weather="storm"] .boat,
  [data-weather="tornado"] .boat {
    --sail-rise: -9px;
    --sail-fall: 6px;
    --sail-left: -9deg;
    --sail-right: 11deg;
  }

  [data-running="true"][data-phase="sailing"] .boat {
    animation-play-state: running;
  }

  [data-sail-piece] {
    pointer-events: none;
    transform-box: view-box;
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
      transform: translateY(0) rotate(var(--sail-left));
    }

    33.3333% {
      transform: translateY(var(--sail-rise)) rotate(3deg);
    }

    66.6667% {
      transform: translateY(var(--sail-fall)) rotate(var(--sail-right));
    }
  }

  @keyframes wake {
    0%,
    100% {
      transform: translateX(-5px) scaleX(0.86);
    }

    50% {
      transform: translateX(5px) scaleX(1.1);
    }
  }

  .weather {
    position: absolute;
    inset: -18px -8px auto;
    pointer-events: none;
    opacity: 0.32;
    animation: weather-drift 2.4s steps(60, end) infinite;
    animation-play-state: paused;
  }

  .weather svg {
    inline-size: 120px;
    block-size: 110px;
    opacity: 1;
  }

  [data-phase="scattered"] .weather,
  [data-phase="returning"] .weather {
    visibility: hidden;
  }

  [data-weather="rain"] .weather,
  [data-weather="storm"] .weather {
    animation-duration: 1.2s;
    animation-timing-function: steps(30, end);
  }

  [data-weather="wind"] .weather {
    animation-name: wind-drift;
  }

  [data-weather="tornado"] .weather {
    animation-name: vortex;
    animation-direction: alternate;
  }

  [data-running="true"][data-phase="sailing"] .weather {
    animation-play-state: running;
  }

  @keyframes wind-drift {
    from {
      transform: translateX(-10px);
    }

    to {
      transform: translateX(10px);
    }
  }

  @keyframes vortex {
    from {
      transform: rotate(-8deg) scaleX(0.9);
    }

    to {
      transform: rotate(8deg) scaleX(1.05);
    }
  }

  @keyframes weather-drift {
    from {
      transform: translate(2px, -3px);
    }

    to {
      transform: translate(-2px, 5px);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    [data-active="true"] .boat,
    .wake {
      animation: none;
    }
  }
</style>
