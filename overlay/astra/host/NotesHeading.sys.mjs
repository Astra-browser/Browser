/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The heading rule the Notes host, the editor's outline and the notes test
// server share (F-033, D-87): the same decision the retired lazy-capture
// expression made, as a scan that never backtracks, over a bounded line.
export const HEADING_LINE_MAX = 4096;

const WHITESPACE = /\s/u;

function isSpace(character) {
  return WHITESPACE.test(character);
}

/** The heading text of one line, or `null` when the line is not a heading. */
export function headingText(line) {
  if (typeof line !== "string" || line === "") return null;
  const text = line.length > HEADING_LINE_MAX ? line.slice(0, HEADING_LINE_MAX) : line;

  let at = 0;
  let indent = 0;
  while (at < text.length && indent < 3 && isSpace(text[at])) {
    at += 1;
    indent += 1;
  }

  let hashes = 0;
  while (at < text.length && hashes < 6 && text[at] === "#") {
    at += 1;
    hashes += 1;
  }
  if (hashes === 0 || at >= text.length || !isSpace(text[at])) return null;
  at += 1;
  while (at < text.length && isSpace(text[at])) at += 1;

  let end = text.length;
  while (end > at && isSpace(text[end - 1])) end -= 1;
  while (end > at && text[end - 1] === "#") end -= 1;
  while (end > at && isSpace(text[end - 1])) end -= 1;

  return text.slice(at, end);
}
