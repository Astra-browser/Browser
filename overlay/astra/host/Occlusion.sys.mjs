/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Window occlusion: a covered or off-screen window stops frame work, sampling
// and page input after a settle delay, then comes back in full on reveal. The
// decision is pure (`nextOcclusion`); the binding owns one listener set and one
// timer per window. State is memory only, so a private window writes nothing.

/** How long a window must stay covered before its pages are parked. */
export const OCCLUSION_SETTLE_MS = 300;

/**
 * Pure settle step. `since` is the instant the window first became covered
 * (null while it is visible). A covered window becomes inert only after
 * `settleMs`; a reveal is immediate and forgets the timer. Returning to
 * covered starts a fresh wait.
 */
export function nextOcclusion(
  { inert = false, since = null } = {},
  nowMs = 0,
  covered = false,
  settleMs = OCCLUSION_SETTLE_MS,
) {
  if (!covered) return { inert: false, since: null, pending: false };
  if (inert) return { inert: true, since, pending: false };
  const started = typeof since === "number" ? since : nowMs;
  if (nowMs - started >= settleMs) {
    return { inert: true, since: started, pending: false };
  }
  return { inert: false, since: started, pending: true };
}

/** Give focus back to an element that is still in the document. */
export function restoreFocus(target) {
  try {
    if (target?.isConnected && typeof target.focus === "function") {
      target.focus();
      return true;
    }
  } catch {
    // A detached or frozen element keeps focus where the engine left it.
  }
  return false;
}

/** True while the window is not on screen. Platform gaps read as visible. */
export function windowCovered(win) {
  try {
    if (win?.document?.hidden === true) return true;
    if (win?.windowState === 2) return true;
    if (win?.document?.documentElement?.getAttribute?.("sizemode") === "minimized") {
      return true;
    }
    const state = win?.occlusionState;
    if (typeof state === "number") {
      const visible = win?.OCCLUSION_STATE_VISIBLE;
      if (typeof visible === "number") return state !== visible;
    }
  } catch {
    // A window mid-teardown is treated as visible rather than parked.
  }
  return false;
}

/**
 * Bind one window. `apply(win, inert)` runs only on a change, `settleMs` and
 * the clock are injectable for the contract test. Returns the release function
 * and stores it on the window so a second mount cannot add a second observer.
 */
export function bindOcclusion(
  win,
  {
    apply = () => {},
    settleMs = OCCLUSION_SETTLE_MS,
    now = () => Date.now(),
  } = {},
) {
  if (!win || typeof win.addEventListener !== "function") return () => {};
  if (typeof win.__astraOcclusionRelease === "function") {
    return win.__astraOcclusionRelease;
  }
  let state = { inert: false, since: null, pending: false };
  let timer = null;
  let released = false;

  const clear = () => {
    if (timer !== null) {
      win.clearTimeout(timer);
      timer = null;
    }
  };

  const evaluate = () => {
    if (released) return;
    const next = nextOcclusion(state, now(), windowCovered(win), settleMs);
    if (next.inert !== state.inert) {
      state = next;
      apply(win, next.inert);
    } else {
      state = next;
    }
    clear();
    if (next.pending) {
      const delay = Math.max(0, settleMs - (now() - (next.since ?? now())));
      timer = win.setTimeout(() => {
        timer = null;
        evaluate();
      }, delay);
    }
  };

  const events = [
    "sizemodechange",
    "occlusionstatechange",
    "visibilitychange",
    "activate",
    "deactivate",
  ];
  for (const type of events) win.addEventListener(type, evaluate);
  const release = () => {
    if (released) return;
    released = true;
    clear();
    for (const type of events) {
      try {
        win.removeEventListener(type, evaluate);
      } catch {
        // The window is already gone.
      }
    }
    try {
      win.removeEventListener("unload", release);
    } catch {
      // The window is already gone.
    }
    try {
      delete win.__astraOcclusionRelease;
    } catch {
      // A frozen window object keeps the stale key; the listeners are gone.
    }
    if (state.inert) apply(win, false);
    state = { inert: false, since: null, pending: false };
  };
  try {
    win.addEventListener("unload", release, { once: true });
    win.__astraOcclusionRelease = release;
  } catch {
    // No expandos on this window; the caller still holds `release`.
  }
  evaluate();
  return release;
}
