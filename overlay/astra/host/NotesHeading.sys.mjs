/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The heading rule the Notes host, the editor's outline and the notes test
// server share (F-033, D-87): a scan over a bounded line, never backtracking.
export const HEADING_LINE_MAX = 4096;

const WHITESPACE = /\s/u;

/** The characters `.` refuses: a first line holding one is not a heading. */
const LINE_TERMINATOR = /[\r\u2028\u2029]/u;

function isSpace(character) {
  return WHITESPACE.test(character);
}

/** The index just past a heading marker, or -1 when the line has none. */
function markerEnd(line) {
  let at = 0;
  let indent = 0;
  while (at < line.length && indent < 3 && isSpace(line[at])) {
    at += 1;
    indent += 1;
  }
  let hashes = 0;
  while (at < line.length && hashes < 6 && line[at] === "#") {
    at += 1;
    hashes += 1;
  }
  if (hashes === 0 || at >= line.length || !isSpace(line[at])) return -1;
  at += 1;
  while (at < line.length && isSpace(line[at])) at += 1;
  return at;
}

/** The heading text of one line, or `null` when the line is not a heading. */
export function headingText(line) {
  if (typeof line !== "string" || line === "") return null;
  const text =
    line.length > HEADING_LINE_MAX ? line.slice(0, HEADING_LINE_MAX) : line;
  const start = markerEnd(text);
  if (start === -1) return null;

  let end = text.length;
  while (end > start && isSpace(text[end - 1])) end -= 1;
  while (end > start && text[end - 1] === "#") end -= 1;
  while (end > start && isSpace(text[end - 1])) end -= 1;

  const captured = text.slice(start, end);
  return LINE_TERMINATOR.test(captured) ? null : captured;
}

/** The line without its heading marker, unchanged when it has none. */
export function withoutHeadingMarker(line) {
  if (typeof line !== "string" || line === "") return line;
  const start = markerEnd(line);
  return start === -1 ? line : line.slice(start);
}

