import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import PerformanceUsage from "../components/PerformanceUsage.svelte";

const view = vi.hoisted(() => ({
  usage: {
    running: true,
    sampled_at: 1,
    cpu_count: 8,
    total_content_bytes: 0,
    pressure: "none" as const,
    tabs: [] as {
      astra_tab_id: string;
      title: string;
      url: string;
      private: boolean;
      memory_bytes: number;
      cpu: number;
      measured: boolean;
    }[],
    gpu: null as { memory_bytes: number; cpu: number } | null,
    history_length: 1,
  },
  start: vi.fn().mockResolvedValue({ running: true, subscribers: 1 }),
  stop: vi.fn().mockResolvedValue({ running: false, subscribers: 0 }),
}));

vi.mock("$shared/ipc/bindings", () => ({
  commands: {
    performanceSampleStart: view.start,
    performanceSampleStop: view.stop,
    performanceUsage: () => Promise.resolve(view.usage),
  },
}));

test("shows measured rows and releases the sampler when it closes", async () => {
  view.usage.tabs = [
    {
      astra_tab_id: "tab-video",
      title: "Video site",
      url: "https://video.example/",
      private: false,
      memory_bytes: 300 * 1024 * 1024,
      cpu: 0.25,
      measured: true,
    },
    {
      astra_tab_id: "tab-idle",
      title: "Idle site",
      url: "https://idle.example/",
      private: false,
      memory_bytes: 40 * 1024 * 1024,
      cpu: 0.002,
      measured: true,
    },
  ];
  view.usage.gpu = { memory_bytes: 80 * 1024 * 1024, cpu: 0.01 };

  const screen = await render(PerformanceUsage);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Video site"));
  expect(view.start).toHaveBeenCalledTimes(1);
  expect(screen.container.textContent).toContain("300 MB");
  expect(screen.container.textContent).toContain("25.0%");
  expect(screen.container.textContent).toContain("Graphics process");

  await screen.unmount();
  expect(view.stop).toHaveBeenCalledTimes(1);
});

test("states the empty case when no tab has a content process", async () => {
  view.usage.tabs = [];
  view.usage.gpu = null;

  const screen = await render(PerformanceUsage);
  await vi.waitFor(() =>
    expect(screen.container.textContent).toContain("No tab is using a content process right now."),
  );
  await screen.unmount();
});
