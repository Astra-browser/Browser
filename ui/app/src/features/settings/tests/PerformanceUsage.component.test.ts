import { beforeEach, expect, test, vi } from "vitest";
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
  start: vi.fn(),
  stop: vi.fn(),
  nextUsage: null as null | (() => Promise<unknown>),
}));

vi.mock("$shared/ipc/bindings", () => ({
  commands: {
    performanceSampleStart: view.start,
    performanceSampleStop: view.stop,
    performanceUsage: () => (view.nextUsage ? view.nextUsage() : Promise.resolve(view.usage)),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  view.start.mockResolvedValue({ running: true, subscribers: 1, subscription: 7 });
  view.stop.mockResolvedValue({ running: false, subscribers: 0, released: true });
  view.nextUsage = null;
  view.usage.tabs = [];
  view.usage.gpu = null;
});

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
  expect(view.stop).toHaveBeenCalledWith(7);
});

test("states the empty case when no tab has a content process", async () => {
  const screen = await render(PerformanceUsage);
  await vi.waitFor(() =>
    expect(screen.container.textContent).toContain("No tab is using a content process right now."),
  );
  await screen.unmount();
});

test("keeps the GPU row when the tab list is empty", async () => {
  view.usage.gpu = { memory_bytes: 80 * 1024 * 1024, cpu: 0.01 };

  const screen = await render(PerformanceUsage);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Graphics process"));
  expect(screen.container.textContent).toContain("No tab is using a content process right now.");
  await screen.unmount();
});

test("offers a retry after startup fails", async () => {
  view.start.mockRejectedValueOnce(new Error("sampler unavailable"));
  view.usage.gpu = { memory_bytes: 80 * 1024 * 1024, cpu: 0.01 };

  const screen = await render(PerformanceUsage);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Try again"));
  await screen.getByRole("button", { name: "Try again" }).click();
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Graphics process"));
  expect(view.start).toHaveBeenCalledTimes(2);
  await screen.unmount();
  expect(view.stop).toHaveBeenCalledWith(7);
});

test("reacquires a subscription the host expired", async () => {
  let reads = 0;
  view.nextUsage = () => {
    reads += 1;
    if (reads === 1) return Promise.resolve({ ...view.usage, running: false, tabs: [] });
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
    ];
    return Promise.resolve({ ...view.usage, running: true });
  };

  const screen = await render(PerformanceUsage);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Video site"));
  expect(view.start).toHaveBeenCalledTimes(2);
  await screen.unmount();
  expect(view.stop).toHaveBeenCalledWith(7);
});
