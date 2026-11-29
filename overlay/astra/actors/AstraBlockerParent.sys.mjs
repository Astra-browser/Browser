/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Parent half of the page blocker. The child asks for the selectors and
// scriptlet payload of its document; the engine lookup is synchronous and
// lives in the parent process. Nothing is cached here: the cache belongs to
// the native engine and is keyed by URL.

// Nothing on this path may trust the page with size: it controls both how many
// class/id names a document carries and how long one of them is. Filter-list
// tokens are short, so a candidate past the cap cannot match a rule and is
// dropped before it is copied or re-serialized here.
const MAX_TOKENS = 512;
const MAX_TOKEN_LENGTH = 256;
// The link picks the URL's size, and every lookup re-sends it. A cosmetic rule
// keys on the host, which sits at the front, so a capped URL still answers the
// lookup; past a few KB the extra bytes carry no matching information.
const MAX_URL_LENGTH = 8192;

/** The URL as the engine may see it: bounded, and still scheme-checked after. */
export function boundedUrl(value) {
  if (typeof value !== "string") return "";
  return value.length > MAX_URL_LENGTH
    ? value.slice(0, MAX_URL_LENGTH)
    : value;
}

export function tokens(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    if (value.length > MAX_TOKEN_LENGTH) continue;
    out.push(value);
    if (out.length >= MAX_TOKENS) break;
  }
  return out;
}

export class AstraBlockerParent extends JSWindowActorParent {
  async receiveMessage(message) {
    if (message.name !== "astra-blocker-cosmetic") return null;
    let enabled = true;
    let cosmetic = true;
    let scriptlets = true;
    try {
      enabled = Services.prefs.getBoolPref("astra.blocker.enabled", true);
      cosmetic = Services.prefs.getBoolPref("astra.blocker.cosmetic", true);
      scriptlets = Services.prefs.getBoolPref("astra.blocker.scriptlets", true);
    } catch {
      // Defaults are on.
    }
    if (!enabled || (!cosmetic && !scriptlets)) {
      return { selectors: [], script: "", procedural: [], enabled: false };
    }

    const data = message.data ?? {};
    const url = boundedUrl(data.url);
    if (!/^https?:/iu.test(url)) {
      return { selectors: [], script: "", procedural: [] };
    }
    try {
      const service = Cc["@astra/blocker;1"].getService(
        Ci.nsIAstraBlockerService,
      );
      const classes = tokens(data.classes);
      const ids = tokens(data.ids);
      const parsed = JSON.parse(
        service.cosmeticFor(
          url,
          JSON.stringify(classes),
          JSON.stringify(ids),
        ) || "{}",
      );
      return {
        selectors:
          cosmetic && Array.isArray(parsed.selectors) ? parsed.selectors : [],
        script:
          scriptlets && typeof parsed.script === "string" ? parsed.script : "",
        procedural:
          cosmetic && Array.isArray(parsed.procedural) ? parsed.procedural : [],
      };
    } catch {
      return { selectors: [], script: "", procedural: [] };
    }
  }
}
