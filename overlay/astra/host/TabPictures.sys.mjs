/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Bounded tab-picture store for unloaded tabs. A picture is a reduced JPEG
// data URL captured before the tab's content browser is dropped; the encoded
// copy is what the UI paints, and a smaller decoded set is kept warm for the
// surface that is looking at it. Private tabs never reach this store.

export const PICTURE_SCALE = 0.25;
export const PICTURE_QUALITY = 0.7;
export const PICTURE_MAX_WIDTH = 480;
export const PICTURE_MAX_HEIGHT = 300;
export const ENCODED_PICTURE_CAP = 32;
export const DECODED_PICTURE_CAP = 8;
export const PICTURE_BYTE_CAP = 8 * 1024 * 1024;
export const CAPTURE_DEADLINE_MS = 2000;

const XHTML_NS = "http://www.w3.org/1999/xhtml";
let lastCaptureError = "";

export function pictureCaptureError() {
  return lastCaptureError;
}

export function clearPictureCaptureError() {
  lastCaptureError = "";
}

/** Canvas pixels for one page, at the reduced scale and inside both caps. */
export function picturePixels(width, height) {
  const sourceWidth = Number.isFinite(width) && width > 0 ? width : 1280;
  const sourceHeight = Number.isFinite(height) && height > 0 ? height : 800;
  const scaledWidth = Math.round(sourceWidth * PICTURE_SCALE);
  const clampedWidth = Math.min(PICTURE_MAX_WIDTH, Math.max(1, scaledWidth));
  const scaledHeight = Math.round(clampedWidth * (sourceHeight / sourceWidth));
  return {
    width: clampedWidth,
    height: Math.min(PICTURE_MAX_HEIGHT, Math.max(1, scaledHeight)),
  };
}

/** A picture is accepted only as an image data URL the UI can paint. */
export function isPicture(encoded) {
  return typeof encoded === "string" && encoded.startsWith("data:image/");
}

export function createPictureStore({
  encoded_cap = ENCODED_PICTURE_CAP,
  decoded_cap = DECODED_PICTURE_CAP,
  byte_cap = PICTURE_BYTE_CAP,
} = {}) {
  const entries = new Map();
  let bytes = 0;
  let decoded = 0;
  let evicted = 0;
  let useSeq = 0;

  function dropDecoded(id) {
    const entry = entries.get(id);
    if (!entry?.decoded) return false;
    entry.decoded = false;
    decoded -= 1;
    return true;
  }

  function forget(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    bytes -= entry.bytes;
    if (entry.decoded) decoded -= 1;
    entries.delete(id);
    return true;
  }

  function evictDecoded() {
    while (decoded > decoded_cap) {
      let oldest = null;
      for (const [id, entry] of entries) {
        if (!entry.decoded) continue;
        if (!oldest || entry.used < oldest.used) oldest = { id, used: entry.used };
      }
      if (!oldest) break;
      dropDecoded(oldest.id);
    }
  }

  function evictEncoded() {
    while (entries.size > encoded_cap || bytes > byte_cap) {
      let oldest = null;
      for (const [id, entry] of entries) {
        if (!oldest || entry.used < oldest.used) oldest = { id, used: entry.used };
      }
      if (!oldest) break;
      forget(oldest.id);
      evicted += 1;
    }
  }

  return {
    /** Store the encoded picture for a tab; a newer picture replaces the old. */
    put(id, encoded, { window_id = "", decoded: resident = false } = {}) {
      if (typeof id !== "string" || id === "" || !isPicture(encoded)) return false;
      forget(id);
      entries.set(id, {
        id,
        window_id,
        encoded,
        bytes: encoded.length,
        decoded: resident === true,
        used: ++useSeq,
      });
      bytes += encoded.length;
      if (resident === true) decoded += 1;
      evictEncoded();
      evictDecoded();
      return true;
    },

    get(id) {
      const entry = entries.get(id);
      if (!entry) return null;
      entry.used = ++useSeq;
      return entry.encoded;
    },

    has(id) {
      return entries.has(id);
    },

    /** Keep this picture's decoded copy resident, evicting the oldest one. */
    markDecoded(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      if (entry.decoded) {
        entry.used = ++useSeq;
        return true;
      }
      entry.decoded = true;
      entry.used = ++useSeq;
      decoded += 1;
      evictDecoded();
      return true;
    },

    releaseDecoded(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      entry.used = ++useSeq;
      return dropDecoded(id);
    },

    delete(id) {
      return forget(id);
    },

    deleteWindow(window_id) {
      let removed = 0;
      for (const [id, entry] of [...entries]) {
        if (entry.window_id === window_id && forget(id)) removed += 1;
      }
      return removed;
    },

    clear() {
      entries.clear();
      bytes = 0;
      decoded = 0;
      evicted = 0;
    },

    stats() {
      return {
        encoded: entries.size,
        encoded_bytes: bytes,
        decoded,
        evicted,
        encoded_cap,
        decoded_cap,
        byte_cap,
      };
    },
  };
}

export const pictures = createPictureStore();

export function pictureFor(id) {
  return pictures.get(id);
}

export function dropPicture(id) {
  return pictures.delete(id);
}

export function dropWindowPictures(window_id) {
  return pictures.deleteWindow(window_id);
}

export function pictureStats() {
  return pictures.stats();
}

export function __resetPicturesForTests() {
  pictures.clear();
}

/** Resolve `task` or null after `deadlineMs`; the timer is always cleared.
 *  On timeout the caller's token is cancelled so late work can bail out. */
export function withDeadline(
  task,
  deadlineMs = CAPTURE_DEADLINE_MS,
  token = null,
  onTimeout = null,
) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (token) token.cancelled = true;
      try {
        onTimeout?.();
      } catch {
        // A closed window must not break the pass.
      }
      resolve(null);
    }, Math.max(1, Number(deadlineMs) || CAPTURE_DEADLINE_MS));
    Promise.resolve(task).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/**
 * Capture one reduced page picture through the engine's thumbnail actor.
 * Returns null when there is no window, no live page, no canvas support, or
 * the capture crosses the deadline.
 */
export async function capturePicture(
  win,
  browser,
  { deadline_ms = CAPTURE_DEADLINE_MS, onSettled = null, onTimeout = null } = {},
) {
  lastCaptureError = "";
  const settle = () => {
    try {
      onSettled?.();
    } catch {
      // A closed window must not break the pass.
    }
  };
  if (!win?.document) {
    lastCaptureError = "no_window";
    settle();
    return null;
  }
  if (!browser) {
    lastCaptureError = "no_browser";
    settle();
    return null;
  }
  if (!browser.browsingContext) {
    lastCaptureError = "no_browsing_context";
    settle();
    return null;
  }
  if (!browser.browsingContext.currentWindowGlobal) {
    lastCaptureError = "no_live_page";
    settle();
    return null;
  }
  const CU = win.ChromeUtils ?? globalThis.ChromeUtils;
  if (!CU) {
    lastCaptureError = "no_chromeutils";
    settle();
    return null;
  }

  const token = { cancelled: false };
  const task = (async () => {
    try {
      const actor = browser.browsingContext.currentWindowGlobal.getActor("Thumbnails");
      const info = await actor.sendQuery("Browser:Thumbnail:ContentInfo");
      if (token.cancelled) return null;
      const pixels = picturePixels(info?.width, info?.height);
      const canvas = win.document.createElementNS(XHTML_NS, "canvas");
      canvas.width = pixels.width;
      canvas.height = pixels.height;
      try {
        if (token.cancelled) return null;
        const { PageThumbs } = CU.importESModule("resource://gre/modules/PageThumbs.sys.mjs");
        const captured = await PageThumbs.captureTabPreviewThumbnail(browser, canvas);
        if (!captured || token.cancelled) {
          lastCaptureError = "empty_capture";
          return null;
        }
        const encoded = canvas.toDataURL("image/jpeg", PICTURE_QUALITY);
        if (!isPicture(encoded)) {
          lastCaptureError = "not_an_image";
          return null;
        }
        return encoded;
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    } catch (error) {
      lastCaptureError = String(error?.message ?? error);
      return null;
    }
  })();

  const tracked = task.finally(() => {
    try {
      onSettled?.();
    } catch {
      // A closed window must not break the pass.
    }
  });
  return withDeadline(tracked, deadline_ms, token, onTimeout);
}
