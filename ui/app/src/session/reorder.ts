import { duration, easing } from "$shared/lib/motion";

/**
 * Reordering a list in place. The rows it passes slide aside to open a slot
 * for the row being dragged, which waits in that slot as a placeholder while
 * a card of it follows the pointer; all by transform, so the list never lays
 * itself out while a finger is down. Nothing is committed
 * until the drop; then the transforms are held until the reordered list
 * arrives and hands its rows to the list's own motion, which lands each one
 * from wherever it is drawn.
 */

const KEY = "data-motion-key";

type Slot = { element: HTMLElement; rect: DOMRect };

/** The part of a slot the pointer math reads. */
export type Band = { top: number; height: number };

/**
 * The slot the pointer at `y` holds the dragged row over. The row keeps the
 * offset it was grabbed at, so its centre follows the pointer from the press
 * (not from wherever a coarse first move crossed the drag threshold). Below the
 * last row the row waits on the last slot, so a release past the end means the
 * end even when the pointer jumped there in one move.
 */
export function slotFor(bands: readonly Band[], from: number, y: number, grab: number): number {
  const dragged = bands[from];
  const first = bands[0];
  const last = bands[bands.length - 1];
  if (dragged === undefined || first === undefined || last === undefined) return from;
  const top = Math.min(Math.max(y - grab, first.top), last.top);
  // The clamped row is resting on the first or the last slot. Comparing its
  // centre against them would hinge on the row's own height, which differs
  // from its neighbours' by a fraction of a pixel; resting on a slot is that
  // slot, at either end.
  if (top <= first.top) return 0;
  if (top >= last.top) return bands.length - 1;
  const centre = top + dragged.height / 2;
  let index = 0;
  for (const [at, band] of bands.entries()) {
    if (at === from) continue;
    if (band.top + band.height / 2 <= centre) index += 1;
  }
  return index;
}

export class Reorder {
  #slots: Slot[];
  #bands: Band[];
  #from: number;
  #index: number;
  #grab: number;
  #step: number;
  #reach: number;
  #inside = false;

  private constructor(slots: Slot[], from: number, grab: number, step: number, reach: number) {
    this.#slots = slots;
    this.#bands = slots.map((slot) => ({ top: slot.rect.top, height: slot.rect.height }));
    this.#from = from;
    this.#index = from;
    this.#grab = grab;
    this.#step = step;
    this.#reach = reach;
  }

  /** Starts a reorder of the direct row `key` in `list`, or declines when
   *  the row is not one the list can reorder by itself. `pressY` is where the
   *  pointer went down: the row keeps that grip for the whole gesture. */
  static begin(
    list: HTMLElement | undefined,
    key: string,
    pressY: number,
    region?: HTMLElement,
  ): Reorder | null {
    if (!list) return null;
    const slots = [...list.querySelectorAll<HTMLElement>(`:scope > [${KEY}]`)]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => ({ element, rect: element.getBoundingClientRect() }));
    const from = slots.findIndex((slot) => slot.element.getAttribute(KEY) === key);
    if (from < 0 || slots.length < 2) return null;
    const next = slots[from + 1] ?? slots[from - 1]!;
    const step =
      from + 1 < slots.length
        ? next.rect.top - slots[from]!.rect.top
        : slots[from]!.rect.top - next.rect.top;
    const motion = `transform ${duration("base")}ms ${easing("emphasized")}`;
    // The dragged row steps from slot to slot with the rest; only its dimming
    // eases in.
    const lift = ["opacity"]
      .map((property) => `${property} ${duration("fast")}ms ${easing("out")}`)
      .join(", ");
    for (const [index, slot] of slots.entries()) {
      slot.element.style.transition = index === from ? `${lift}, ${motion}` : motion;
    }
    const dragged = slots[from]!.element;
    dragged.dataset.lifted = "";
    // Past the last row the list's own space still means the end of it.
    const reach = Math.max(slots.at(-1)!.rect.bottom, region?.getBoundingClientRect().bottom ?? 0);
    const grab = Math.min(Math.max(pressY - slots[from]!.rect.top, 0), slots[from]!.rect.height);
    return new Reorder(slots, from, grab, Math.abs(step), reach);
  }

  /** Follows the pointer. Returns whether it is over the list, where a drop
   *  reorders; elsewhere the list rests and the drop means something else. */
  update(x: number, y: number): boolean {
    const first = this.#slots[0]!.rect;
    const last = this.#slots.at(-1)!.rect;
    const inside =
      x >= first.left - 12 &&
      x <= first.right + 12 &&
      y >= first.top - this.#step / 2 &&
      y <= Math.max(last.bottom + this.#step / 2, this.#reach);
    const dragged = this.#slots[this.#from]!;
    if (!inside) {
      if (this.#inside) this.#rest();
      this.#inside = false;
      return false;
    }
    this.#inside = true;
    dragged.element.dataset.lifted = "";

    // Where the row would land if let go decides the slot; the row itself
    // waits there.
    const index = slotFor(this.#bands, this.#from, y, this.#grab);
    dragged.element.style.transform =
      index === this.#from ? "" : `translateY(${(index - this.#from) * this.#step}px)`;
    this.#index = index;
    for (const [at, slot] of this.#slots.entries()) {
      if (at === this.#from) continue;
      const shift =
        at > this.#from && at <= index
          ? -this.#step
          : at < this.#from && at >= index
            ? this.#step
            : 0;
      slot.element.style.transform = shift === 0 ? "" : `translateY(${shift}px)`;
    }
    return true;
  }

  /** The slot the dragged row would take. */
  get slot() {
    return this.#index;
  }

  /**
   * The row whose box, before anything moved, holds the point. A lifted row
   * has travelled to its slot and the rows it passed have slid aside, so a hit
   * test of the moved DOM names a row that is no longer under the pointer.
   */
  rowAt(x: number, y: number): { element: HTMLElement; rect: DOMRect } | null {
    return (
      this.#slots.find(
        ({ rect }) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
      ) ?? null
    );
  }

  /** Where the drop lands: whether anything moved, and the tab it goes before. */
  target(): { changed: boolean; before: string | null } {
    if (!this.#inside || this.#index === this.#from) return { changed: false, before: null };
    // The first tab at or after the slot: a folder has no tab of its own to
    // stand before, so the drop lands before the next row that does.
    const others = this.#slots.filter((_, at) => at !== this.#from).slice(this.#index);
    for (const { element } of others) {
      const tab = element.dataset.astraTabId
        ? element
        : element.querySelector<HTMLElement>("[data-astra-tab-id]");
      if (tab?.dataset.astraTabId) return { changed: true, before: tab.dataset.astraTabId };
    }
    return { changed: true, before: null };
  }

  /** No reorder after all: everything slides back to where it was. */
  release() {
    const dragged = this.#slots[this.#from]!.element;
    dragged.style.transition = `transform ${duration("base")}ms ${easing("emphasized")}`;
    this.#rest();
    const done = () => this.clear();
    setTimeout(done, duration("base"));
  }

  /** The reordered list has arrived: drop the transforms without animating,
   *  after its motion has measured where every row was drawn. */
  clear() {
    for (const { element } of this.#slots) {
      element.style.transition = "none";
      element.style.transform = "";
      delete element.dataset.lifted;
    }
    requestAnimationFrame(() => {
      for (const { element } of this.#slots) element.style.transition = "";
    });
  }

  #rest() {
    for (const { element } of this.#slots) element.style.transform = "";
    delete this.#slots[this.#from]!.element.dataset.lifted;
  }
}
