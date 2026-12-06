#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Notes heading contract (F-033).
//
// What this catches: a heading matcher that backtracks over a line no caller
// bounds. A page-controlled title (`#`, a long whitespace run, one character,
// another run) made `/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/u` re-partition the run
// at every offset, synchronously in the host; a 16 KB title did not finish in
// 30 s on the base. The editor's `outline` and the test server kept their own
// copies of the same expression, so a fix in one place left the other.
//
// The rule now lives in `overlay/astra/host/NotesHeading.sys.mjs`, a scan that
// reads each character at most twice, and this suite pins three things:
//
//   - one decision: the host, the editor's outline and the test server all
//     import that module and hold no heading expression of their own
//   - the same answer: over an exhaustive short corpus of `#`, whitespace,
//     line terminators and text, the scan agrees with the expression it replaced
//   - bounded work: the adversarial title above, at 64 KB, finishes well inside
//     a bound the old expression missed by orders of magnitude
//
// Usage: node tests/contract/notes_heading.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { ROOT, HOST, UI, check, passed, failed } from "./lib/harness.mjs";

const { headingText, HEADING_LINE_MAX } = await import(
  pathToFileURL(path.join(HOST, "NotesHeading.sys.mjs")).href
);
const { Notes, __resetNotesForTests } = await import(
  pathToFileURL(path.join(HOST, "Notes.sys.mjs")).href
);
__resetNotesForTests();

/** The expression this rule replaced, kept here as the specification the scan
 *  must keep agreeing with. It is only ever run on short, non-adversarial
 *  lines: its cost on a long one is the defect, not a fixture. */
const SPEC = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/u;

/** The old heading expression, which no caller may carry again. */
const RETIRED = /\^\\s\{0,3\}#\{1,6\}\\s\+\(/u;

/** The old marker prefix, which the preview path also kept a copy of. */
const RETIRED_MARKER = /\^\\s\{0,3\}#\{1,6\}\\s\+/u;

const SOURCES = [
  ["the host's describe", path.join(HOST, "Notes.sys.mjs")],
  ["the editor's outline", path.join(UI, "app/src/domain/notes/outline.ts")],
  ["the test server", path.join(UI, "app/src/shared/testing/notes/server.ts")],
];

// === One decision: every caller imports the shared module ==================
for (const [name, file] of SOURCES) {
  const source = await readFile(file, "utf8");
  const specifier = /["']([^"']*NotesHeading\.sys\.mjs)["']/u.exec(source)?.[1] ?? null;
  check(`${name} imports the shared heading rule`, specifier !== null);
  check(`${name} keeps no heading expression of its own`, !RETIRED.test(source));
  check(`${name} keeps no heading marker expression of its own`, !RETIRED_MARKER.test(source));
  let resolved = false;
  if (specifier !== null) {
    const target = specifier.startsWith(".") ? path.resolve(path.dirname(file), specifier) : null;
    resolved = target !== null && (await stat(target).catch(() => null)) !== null;
    check(`${name}'s import names a file on disk`, resolved, specifier);
  }
  check(
    `${name}'s import is the host's module`,
    specifier !== null && path.basename(specifier) === "NotesHeading.sys.mjs",
  );
}

// === The same answer: the scan agrees with the expression it replaced ======
{
  const cases = [
    "# Title",
    "## Title ##",
    "#  spaced  #  ",
    "  # Two",
    "   # Three",
    "    # Not a heading",
    "####### Seven",
    "#\tTabbed",
    "# Title#",
    "#",
    "# ",
    "# #",
    "#  #  ",
    "#\u00a0Non-breaking",
    "   ",
    "",
    "text",
    "##a",
    "##\u3000ideographic",
    "# a # b",
    "# a#b#  ",
    "\t# tab indent",
    "#\n",
    "# a\rb",
    "# a\u2028b",
    "# a\r",
    "# \r a",
  ];
  let agree = true;
  let detail = "";
  for (const line of cases) {
    const expected = SPEC.exec(line)?.[1] ?? null;
    const actual = headingText(line);
    if (actual !== expected) {
      agree = false;
      detail = `${JSON.stringify(line)}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`;
      break;
    }
  }
  check("the scan matches the retired expression on its own cases", agree, detail);

  // Every string up to four characters over the alphabet the rule reads.
  const alphabet = ["#", " ", "\t", "x", "\u00a0", "\r", "\u2028"];
  const lines = [""];
  for (let length = 1; length <= 4; length += 1) {
    const before = lines.filter((line) => line.length === length - 1);
    for (const head of before) {
      for (const character of alphabet) lines.push(head + character);
    }
  }
  let exhaustive = true;
  let firstDiff = "";
  for (const line of lines) {
    const expected = SPEC.exec(line)?.[1] ?? null;
    if (headingText(line) !== expected) {
      exhaustive = false;
      firstDiff = JSON.stringify(line);
      break;
    }
  }
  check(
    `the scan matches the retired expression over ${lines.length} short lines`,
    exhaustive,
    firstDiff,
  );

  // The bound really is applied: a tail past it cannot reach the heading, and
  // a heading longer than it is cut at it.
  check(
    "text past the bound cannot reach the heading",
    headingText(`# a${" ".repeat(100_000)}z`) === "a",
    JSON.stringify(headingText(`# a${" ".repeat(100_000)}z`)),
  );
  check(
    "a heading longer than the bound is cut at it",
    headingText(`# ${"a".repeat(HEADING_LINE_MAX * 2)}`).length === HEADING_LINE_MAX - 2,
    String(headingText(`# ${"a".repeat(HEADING_LINE_MAX * 2)}`).length),
  );
}

// === Bounded work: the adversarial title finishes ==========================
{
  const n = 32 * 1024;
  const adversarial = `#${" ".repeat(n)}x${" ".repeat(n)}z`;
  check("the adversarial title is longer than the bound", adversarial.length > HEADING_LINE_MAX);

  const runs = [];
  for (let run = 0; run < 3; run += 1) {
    const started = performance.now();
    headingText(adversarial);
    runs.push(performance.now() - started);
  }
  const best = Math.min(...runs);
  check(
    "one adversarial heading is read inside 250 ms",
    best < 250,
    `${best.toFixed(2)} ms for ${adversarial.length} characters`,
  );

  // The sink that burned: a page title becomes a note heading the host names.
  const markdown = `${adversarial}\n\nbody`;
  const started = performance.now();
  const created = await Notes.call({
    profile: "00000000000000000000000021",
    call: { kind: "create", request_id: "f033", markdown },
  });
  const elapsed = performance.now() - started;
  check(
    "creating a note from the adversarial title answers inside 1000 ms",
    elapsed < 1000,
    `${elapsed.toFixed(2)} ms for ${markdown.length} characters`,
  );
  check(
    "creating a note from the adversarial title still answers a summary",
    created?.response?.kind === "applied" && typeof created.response.summary?.title === "string",
    JSON.stringify(created?.response?.kind),
  );
}

console.log(`\nnotes_heading: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
