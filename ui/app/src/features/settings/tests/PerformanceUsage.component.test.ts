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
  nextUsage: null as null | ((subscription: string) => Promise<unknown>),
}));

vi.mock("$shared/ipc/surfaces", () => ({
  performanceSampleStart: view.start,
  performanceSampleStop: view.stop,
  performanceUsage: (subscription: string) =>
    view.nextUsage ? view.nextUsage(subscription) : Promise.resolve(view.usage),
}));

beforeEach(() => {
  vi.clearAllMocks();
  view.start.mockResolvedValue({ running: true, subscribers: 1, subscription: "sub-7" });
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
  expect(view.stop).toHaveBeenCalledWith("sub-7");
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
  expect(view.stop).toHaveBeenCalledWith("sub-7");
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
  expect(view.stop).toHaveBeenCalledWith("sub-7");
});

test("keeps the loading state before the first sample", async () => {
  view.nextUsage = () => Promise.resolve({ ...view.usage, running: true, sampled_at: null });

  const screen = await render(PerformanceUsage);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Measuring tabs"));
  expect(screen.container.textContent).not.toContain(
    "No tab is using a content process right now.",
  );
  await screen.unmount();
});

test("reports a failed process read", async () => {
  view.nextUsage = () =>
    Promise.resolve({
      ...view.usage,
      running: true,
      failure: "process_read_failed",
      sampled_at: null,
    });

  const screen = await render(PerformanceUsage);
  await vi.waitFor(() =>
    expect(screen.container.textContent).toContain("This build cannot read per-tab usage."),
  );
  expect(screen.container.textContent).toContain("Try again");
  await screen.unmount();
});

test("ignores a stale running:false response after re-acquiring", async () => {
  vi.useFakeTimers();
  const pending: { resolve: (value: unknown) => void; subscription: string }[] = [];
  const readAt = (index: number) => {
    const item = pending[index];
    if (!item) throw new Error(`missing pending read ${index}`);
    return item;
  };
  view.nextUsage = (subscription) =>
    new Promise((resolve) => pending.push({ resolve, subscription }));
  view.start
    .mockResolvedValueOnce({ running: true, subscribers: 1, subscription: "sub-7" })
    .mockResolvedValueOnce({ running: true, subscribers: 1, subscription: "sub-8" });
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

  const screen = await render(PerformanceUsage);
  await vi.advanceTimersByTimeAsync(0);
  expect(pending).toHaveLength(1);
  expect(readAt(0).subscription).toBe("sub-7");

  await vi.advanceTimersByTimeAsync(2000);
  expect(pending).toHaveLength(2);
  readAt(1).resolve({ ...view.usage, running: false, tabs: [] });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(pending).toHaveLength(3);
  expect(readAt(2).subscription).toBe("sub-8");

  readAt(2).resolve({ ...view.usage, running: true });
  await vi.advanceTimersByTimeAsync(0);
  readAt(0).resolve({ ...view.usage, running: false, tabs: [] });
  await vi.advanceTimersByTimeAsync(0);

  await vi.advanceTimersByTimeAsync(2000);
  expect(pending[pending.length - 1]?.subscription).toBe("sub-8");
  expect(screen.container.textContent).toContain("Video site");

  await screen.unmount();
  vi.useRealTimers();
});
