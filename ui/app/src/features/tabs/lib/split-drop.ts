/**
 * A tab dragged onto the middle of another tab means "show these two beside
 * each other". The top and bottom quarters stay placement zones, so grabbing a
 * row to reorder it never starts a split by accident.
 */
/** The row shape a drop reads: its dataset and box, nothing else. */
type SplitDropRow = {
  dataset: DOMStringMap;
  getBoundingClientRect(): DOMRect;
};

/** The element under the pointer, narrowed to what a drop needs. */
export type SplitDropCandidate = {
  closest(selector: string): SplitDropRow | null;
};

export function splitDropTarget({
  dragged,
  over,
  rect,
  x,
  y,
  enabled,
  canJoin,
}: {
  dragged: string;
  over: SplitDropCandidate | null;
  /** The row's box before the drag moved anything, when the caller has it. */
  rect?: DOMRect | null;
  x: number;
  y: number;
  enabled: boolean;
  canJoin: (target: string) => boolean;
}): string | null {
  if (!enabled || !dragged) return null;
  const row = over?.closest("[data-astra-tab-id]");
  const target = row?.dataset.astraTabId ?? "";
  if (!row || !target || target === dragged) return null;
  const box = rect ?? row.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const inset = Math.min(24, box.width * 0.15);
  const inside =
    x >= box.left + inset &&
    x <= box.right - inset &&
    y >= box.top + box.height * 0.25 &&
    y <= box.bottom - box.height * 0.25;
  return inside && canJoin(target) ? target : null;
}
