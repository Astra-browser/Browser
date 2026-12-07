/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// Regression suite for the ast-grep rule engine (ADR-0001/0002, T-125). The
// rule fixtures and snapshots live in tools/ast-grep/tests and are run by
// `node tools/ast-grep/test.mjs`; this suite pins the wrapper-level behaviour
// the fixtures cannot express: the Svelte pre-pass, the language mapping and
// the finding set.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { check, finish } from "./lib/harness.mjs";
import { binaryName, extractSvelte, scanFiles } from "../../tools/ast-grep/scan.mjs";

try {
  binaryName();
} catch (error) {
  console.log(`SKIP ast_grep_rules: ${error.message}`);
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "ast-grep-rules-"));
function fixture(path, text) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const svelte = fixture(
  "src/Widget.svelte",
  [
    "<script lang=\"ts\">",
    "  const value: any = 1;",
    "</script>",
    "<p>{value as any}</p>",
    "<p>{value as unknown as Row}</p>",
    "{#if value as any}",
    "  <span>text</span>",
    "{/if}",
    "<!-- TODO: markup comment is not code -->",
    "",
  ].join("\n"),
);
const view = extractSvelte(readFileSync(svelte, "utf8"));
check("the Svelte script body reaches the TypeScript view", view.includes("const value: any = 1;"));
check("a markup expression reaches the TypeScript view", view.includes("value as any"));
check("the Svelte line count is preserved", view.split("\n").length === 10);
check("a block tag condition reaches the view", view.split("\n")[5].includes("value as any"));
check("a markup comment reaches the view as a comment", /\/\*[\s\S]*TODO: markup[\s\S]*\*\//.test(view));

const svelteFindings = scanFiles({ files: [svelte], rules: ["adr-0001-"] });
check(
  "an `any` in a Svelte script, markup and a block tag all fire",
  svelteFindings.filter((finding) => finding.rule === "any").length === 3 &&
    svelteFindings.some((finding) => finding.line === 2) &&
    svelteFindings.some((finding) => finding.line === 4) &&
    svelteFindings.some((finding) => finding.line === 6),
  JSON.stringify(svelteFindings),
);
check(
  "`as unknown as` in markup fires",
  svelteFindings.some((finding) => finding.rule === "as unknown as" && finding.line === 5),
  JSON.stringify(svelteFindings),
);

const generic = fixture("src/generic.ts", "type Row = Array<any>;\n");
const genericFindings = scanFiles({ files: [generic], rules: ["adr-0001-"] });
check("`any` inside a generic type argument fires", genericFindings.length === 1, JSON.stringify(genericFindings));

const directive = fixture("src/directive.ts", "// @ts-ignore\nexport const value: unknown = 1;\n");
check(
  "`@ts-ignore` fires",
  scanFiles({ files: [directive], rules: ["adr-0001-"] }).some((finding) => finding.rule === "@ts-ignore"),
);
const stringDirective = fixture("src/string.ts", 'export const note = "@ts-ignore";\n');
check(
  "the same words in a string do not fire",
  scanFiles({ files: [stringDirective], rules: ["adr-0001-"] }).length === 0,
);

const marker = fixture(
  "src/marker.ts",
  "// TODO(#125): tracked\n// TODO: untracked\nconst note = \"TODO\";\n",
);
const markerFindings = scanFiles({ files: [marker], rules: ["adr-0002-"] });
check(
  "only the unreferenced marker fires",
  markerFindings.length === 1 && markerFindings[0].rule === "unreferenced-marker" && markerFindings[0].line === 2,
  JSON.stringify(markerFindings),
);

const code = fixture("src/code.ts", "// this explains the code\n// const old = 1;\n");
const codeFindings = scanFiles({ files: [code], rules: ["adr-0002-"] });
check(
  "commented-out code fires and prose does not",
  codeFindings.length === 1 && codeFindings[0].rule === "commented-out-code" && codeFindings[0].line === 2,
  JSON.stringify(codeFindings),
);

const python = fixture("python/quoted.py", "# TODO: untracked\nvalue = \"# TODO: string\"\n");
const pythonFindings = scanFiles({ files: [python], rules: ["adr-0002-"] });
check(
  "a hash-language marker fires once",
  pythonFindings.length === 1 && pythonFindings[0].rule === "unreferenced-marker",
  JSON.stringify(pythonFindings),
);

finish("ast_grep_rules");
