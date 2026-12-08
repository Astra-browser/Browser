<script lang="ts">
  import { onMount } from "svelte";
  import earth from "../assets/earth.jpg";
  import stars from "../assets/stars.webp";
  import { createEarth } from "../lib/earth";

  let { active = true }: { active?: boolean } = $props();
  let canvas: HTMLCanvasElement;
  let renderer = $state.raw<ReturnType<typeof createEarth>>(null);
  onMount(() => {
    renderer = createEarth(canvas, earth);
    if (!renderer) canvas.dataset.failed = "true";
    return () => renderer?.dispose();
  });
  $effect(() => renderer?.setActive(active));
</script>

<div class="universe" data-universe aria-hidden="true">
  <div class="stars" style:background-image={`url("${stars}")`}></div>
  <div class="fallback" style:background-image={`url("${earth}")`}></div>
  <canvas bind:this={canvas} class="earth" width="1248" height="1088"></canvas>
</div>

<style>
  .universe {
    position: absolute;
    inset: 0;
    overflow: hidden;
    background: var(--universe-space);
  }

  .stars {
    position: absolute;
    inset: 0;
    background-size: cover;
    background-position: 48% 32%;
    opacity: 0.6;
    animation: stars-arrive 6s var(--ease-out) both;
  }

  .earth {
    position: absolute;
    inset: 0;
    inline-size: 100%;
    block-size: 100%;
    opacity: 0;
  }

  .earth:global([data-rendered]) {
    opacity: 1;
  }

  .fallback {
    position: absolute;
    inset-inline-start: -46%;
    inset-block-start: 65%;
    inline-size: 192%;
    aspect-ratio: 1;
    border-radius: 50%;
    background-size: 200% 100%;
    box-shadow: var(--universe-atmosphere);
    filter: brightness(0.12);
    visibility: hidden;
  }

  .universe:has(:global([data-failed])) .fallback {
    visibility: visible;
  }

  @keyframes stars-arrive {
    from {
      opacity: 0;
      transform: translateY(-4%);
    }

    to {
      opacity: 0.6;
      transform: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .stars {
      animation: none;
    }
  }

  :global([data-reduce-motion="true"]) .stars {
    animation: none;
  }
</style>
