<script lang="ts">
  import { onMount } from "svelte";
  import * as m from "$shared/i18n/messages";
  import {
    performanceSampleStart,
    performanceSampleStop,
    performanceUsage,
    type PerformanceUsageView,
  } from "$shared/ipc/surfaces";
  import Button from "$shared/ui/Button";

  const POLL_MS = 2000;

  let usage = $state<PerformanceUsageView | null>(null);
  let unavailable = $state(false);
  let starting = $state(false);
  let retry: () => Promise<void> = async () => {};

  let rows = $derived(
    [...(usage?.tabs ?? [])].sort((a, b) => b.cpu - a.cpu || b.memory_bytes - a.memory_bytes),
  );

  function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
    const mb = bytes / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
  }

  function formatCpu(fraction: number): string {
    const percent = Math.max(0, fraction) * 100;
    return percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`;
  }

  function label(row: PerformanceUsageView["tabs"][number]): string {
    if (row.private) return m.perf_usage_private();
    return row.title || row.url || row.astra_tab_id;
  }

  onMount(() => {
    let live = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    let subscription: string | null = null;
    let recoveryTried = false;

    const stopPolling = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const read = () => {
      const asked = subscription;
      if (asked === null) return;
      void performanceUsage(asked)
        .then((next) => {
          if (!live || asked !== subscription) return;
          if (next.failure) {
            unavailable = true;
            usage = null;
            return;
          }
          if (!next.running) {
            subscription = null;
            usage = null;
            stopPolling();
            if (recoveryTried) {
              unavailable = true;
              return;
            }
            recoveryTried = true;
            void begin();
            return;
          }
          recoveryTried = false;
          if (next.sampled_at === null) {
            usage = null;
            unavailable = false;
            return;
          }
          usage = next;
          unavailable = false;
        })
        .catch(() => {
          if (live && asked === subscription) unavailable = true;
        });
    };

    const begin = async () => {
      if (!live || starting) return;
      if (subscription !== null) {
        read();
        if (timer === null) timer = setInterval(read, POLL_MS);
        return;
      }
      starting = true;
      unavailable = false;
      try {
        const started = await performanceSampleStart();
        if (!live) {
          void performanceSampleStop(started.subscription).catch(() => {});
          return;
        }
        subscription = started.subscription;
        read();
        if (timer === null) timer = setInterval(read, POLL_MS);
      } catch {
        if (live) unavailable = true;
      } finally {
        starting = false;
      }
    };

    retry = begin;
    void begin();

    return () => {
      live = false;
      stopPolling();
      if (subscription !== null) {
        void performanceSampleStop(subscription).catch(() => {});
      }
    };
  });
</script>

<div class="usage" data-perf-usage>
  {#if unavailable}
    <p class="empty">{m.perf_usage_unavailable()}</p>
    <div class="actions">
      <Button size="compact" pending={starting} onclick={() => void retry()}>
        {m.perf_usage_retry()}
      </Button>
    </div>
  {:else if usage === null}
    <p class="empty" aria-busy="true">{m.perf_usage_loading()}</p>
  {:else}
    {#if rows.length === 0}
      <p class="empty">{m.perf_usage_empty()}</p>
    {:else}
      <div class="row head" aria-hidden="true">
        <span></span>
        <span>{m.perf_usage_memory()}</span>
        <span>{m.perf_usage_cpu()}</span>
      </div>
      <ul aria-label={m.perf_usage_title()}>
        {#each rows as row (row.astra_tab_id || row.url)}
          <li class="row">
            <span class="name" title={label(row)}>{label(row)}</span>
            <span class="value">
              {row.measured ? formatBytes(row.memory_bytes) : m.perf_usage_unmeasured()}
            </span>
            <span class="value">
              {row.measured ? formatCpu(row.cpu) : "â€”"}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
    {#if usage.gpu}
      <p class="gpu">
        <span>{m.perf_usage_gpu()}</span>
        <span class="value">{formatBytes(usage.gpu.memory_bytes)}</span>
        <span class="value">{formatCpu(usage.gpu.cpu)}</span>
      </p>
    {/if}
  {/if}
</div>

<style>
  .usage {
    display: grid;
    gap: 6px;
    padding: 6px 16px 14px;
  }

  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 84px 64px;
    align-items: center;
    gap: 12px;
    min-block-size: 32px;
  }

  .head {
    color: var(--color-muted);
    font-size: var(--text-caption);
  }

  .head span:not(:first-child),
  .value {
    text-align: end;
  }

  ul {
    display: grid;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .name {
    overflow: hidden;
    font-size: var(--text-body);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .value {
    color: var(--color-label-secondary);
    font-variant-numeric: tabular-nums;
    font-size: var(--text-label);
  }

  .empty {
    margin: 0;
    padding: 8px 0;
    color: var(--color-muted);
    font-size: var(--text-body);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
  }

  .gpu {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 84px 64px;
    gap: 12px;
    margin: 4px 0 0;
    padding-block-start: 8px;
    border-block-start: 1px solid var(--color-border);
    color: var(--color-muted);
    font-size: var(--text-label);
  }
</style>
