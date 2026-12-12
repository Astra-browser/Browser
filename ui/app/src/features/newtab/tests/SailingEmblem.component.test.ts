import { afterEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import SailingEmblem from "../components/SailingEmblem.svelte";

afterEach(() => {
  delete document.documentElement.dataset.reduceMotion;
  vi.restoreAllMocks();
});

function pointer(host: Element, type: "pointerenter" | "pointerleave") {
  host.dispatchEvent(new PointerEvent(type, { pointerType: "mouse" }));
}

test("scatter, interrupt and reassemble use a bounded set of pieces", async () => {
  const screen = await render(SailingEmblem);
  const host = screen.container.querySelector("[data-sail]")!;
  await expect.poll(() => host.getAttribute("data-running")).toBe("true");
  expect(host.querySelectorAll("[data-sail-piece]")).toHaveLength(18);
  pointer(host, "pointerenter");
  await expect.poll(() => host.getAttribute("data-phase")).toBe("scattered");
  pointer(host, "pointerleave");
  await expect.poll(() => host.getAttribute("data-phase")).toBe("returning");
  const delays = [...host.querySelectorAll("[data-sail-piece]")].map(
    (piece) => piece.getAnimations()[0]?.effect?.getTiming().delay,
  );
  expect(new Set(delays).size).toBe(18);
  pointer(host, "pointerenter");
  pointer(host, "pointerleave");
  expect(host.getAnimations({ subtree: true }).length).toBeLessThanOrEqual(20);
  await expect.poll(() => host.getAttribute("data-phase"), { timeout: 4000 }).toBe("sailing");
  expect(host.querySelectorAll("[data-sail-piece]")).toHaveLength(18);
  expect(
    [...host.querySelectorAll("[data-sail-piece]")].every(
      (piece) => piece.getAnimations().length === 0,
    ),
  ).toBe(true);
  await screen.unmount();
  expect(host.getAnimations({ subtree: true })).toHaveLength(0);
});

test("off, reduced motion and document visibility stop the animation", async () => {
  const screen = await render(SailingEmblem, { enabled: false });
  const host = screen.container.querySelector("[data-sail]")!;
  expect(host.querySelectorAll("[data-sail-piece]")).toHaveLength(0);
  expect(host.getAnimations({ subtree: true })).toHaveLength(0);
  await screen.rerender({ enabled: true });
  await expect.poll(() => host.getAttribute("data-running")).toBe("true");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.poll(() => host.getAttribute("data-running")).toBe("false");
  expect(
    host.getAnimations({ subtree: true }).every((animation) => animation.playState !== "running"),
  ).toBe(true);
  hidden.mockRestore();
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.poll(() => host.getAttribute("data-running")).toBe("true");
  pointer(host, "pointerenter");
  document.documentElement.dataset.reduceMotion = "true";
  await expect.poll(() => host.getAttribute("data-active")).toBe("false");
  expect(host.querySelectorAll("[data-sail-piece]")).toHaveLength(0);
  expect(host.getAnimations({ subtree: true })).toHaveLength(0);
  pointer(host, "pointerleave");
  expect(host.getAttribute("data-phase")).toBe("sailing");
  document.documentElement.dataset.reduceMotion = "false";
  await expect.poll(() => host.getAttribute("data-running")).toBe("true");
});

test("idle sailing schedules no JavaScript animation frames or intervals", async () => {
  const screen = await render(SailingEmblem);
  const host = screen.container.querySelector("[data-sail]")!;
  await expect.poll(() => host.getAttribute("data-running")).toBe("true");
  const frame = vi.spyOn(window, "requestAnimationFrame");
  const interval = vi.spyOn(window, "setInterval");
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(frame).not.toHaveBeenCalled();
  expect(interval).not.toHaveBeenCalled();
});

test("visible jigsaw pieces scatter around all four sides of the sail", async () => {
  const screen = await render(SailingEmblem);
  const host = screen.container.querySelector("[data-sail]")!;
  await expect.poll(() => host.getAttribute("data-running")).toBe("true");
  const svg = host.querySelector("svg")!;
  const center = new DOMPoint(128, 126).matrixTransform(svg.getScreenCTM()!);
  pointer(host, "pointerenter");
  await expect.poll(() => host.getAttribute("data-phase")).toBe("scattered");
  const pieces = [...host.querySelectorAll<SVGGElement>("[data-sail-piece]")];
  await Promise.all(pieces.flatMap((piece) => piece.getAnimations().map((a) => a.finished)));
  const positions = pieces
    .filter((piece) => ![2, 5].includes(Number(piece.dataset.sailPiece)))
    .map((piece) => {
      const index = Number(piece.dataset.sailPiece);
      return new DOMPoint(93 + (index % 3) * 36, 36 + Math.floor(index / 3) * 36).matrixTransform(
        piece.getScreenCTM()!,
      );
    });
  expect(positions.filter((p) => p.x > center.x + 16).length).toBeGreaterThanOrEqual(3);
  expect(positions.filter((p) => p.x < center.x - 16).length).toBeGreaterThanOrEqual(3);
  expect(positions.filter((p) => p.y > center.y + 16).length).toBeGreaterThanOrEqual(3);
  expect(positions.filter((p) => p.y < center.y - 16).length).toBeGreaterThanOrEqual(3);
});
