import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { preferences } from "$domain/preferences";
import PerformancePage from "../components/sections/PerformancePage.svelte";

vi.mock("$shared/ipc/surfaces", () => ({
  performanceSampleStart: vi.fn().mockResolvedValue({
    running: true,
    subscribers: 1,
    subscription: "sub-1",
  }),
  performanceSampleStop: vi
    .fn()
    .mockResolvedValue({ running: false, subscribers: 0, released: true }),
  performanceUsage: vi.fn().mockResolvedValue({
    running: true,
    sampled_at: 1,
    cpu_count: 8,
    total_content_bytes: 0,
    pressure: "none",
    tabs: [],
    gpu: null,
    history_length: 1,
  }),
}));

vi.mock("$domain/preferences", () => ({
  preferences: {
    value: (key: string) =>
      ({
        "performance.sleep": "true",
        "performance.after": "5",
        "performance.memory": "balanced",
        "performance.exceptions": "kept.example",
      })[key],
    saving: () => false,
    saveFailed: () => false,
    set: vi.fn().mockResolvedValue(undefined),
  },
}));

test("performance controls dispatch durable settings and normalize awake sites", async () => {
  const screen = await render(PerformancePage);
  await screen.getByRole("switch", { name: "Put inactive tabs to sleep" }).click();
  expect(preferences.set).toHaveBeenCalledWith("performance.sleep", "false");
  await screen.getByLabelText("URL").fill("https://www.Example.com/a");
  await screen.getByRole("button", { name: "Add", exact: true }).click();
  expect(preferences.set).toHaveBeenCalledWith(
    "performance.exceptions",
    "kept.example\nexample.com",
  );
  await screen.getByRole("button", { name: "Remove kept.example" }).click();
  expect(preferences.set).toHaveBeenCalledWith("performance.exceptions", "");
  expect(screen.container.textContent).not.toContain("Preview");
});
