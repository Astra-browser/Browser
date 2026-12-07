/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// Regression suite for the ast-grep rule engine (ADR-0001/0002, T-125). The
// rule fixtures and snapshots live in tools/ast-grep/tests and are run by
// `node tools/ast-grep/test.mjs`; this suite pins the wrapper-level behaviour
// the fixtures cannot express: the Svelte pre-pass, the language mapping and
// the finding set.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { check, finish } from "./lib/harness.mjs";
import { binaryName, extractSvelte, scanFiles } from "../../tools/ast-grep/scan.mjs";

try {
  binaryName();
} catch (error) {
  console.error(`FAIL ast_grep_rules: ${error.message}`);
  process.exit(1);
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

const double = fixture(
  "src/double.ts",
  'const a = value as unknown as Row;\nconst b = value as /* boundary */ unknown as Row;\nconst c = "as unknown as" as const;\n',
);
const doubleFindings = scanFiles({ files: [double], rules: ["adr-0001-"] });
check(
  "a comment between the assertions does not hide the double assertion",
  doubleFindings.filter((finding) => finding.rule === "as unknown as").length === 2 &&
    !doubleFindings.some((finding) => finding.line === 3),
  JSON.stringify(doubleFindings),
);

const mixed = fixture(
  "src/mixed.ts",
  "/*\n * TODO(#125): repair parser\n * FIXME: remove temporary retry loop\n */\n",
);
const mixedFindings = scanFiles({ files: [mixed], rules: ["adr-0002-"] });
check(
  "a reference on one marker does not exempt the next marker line",
  mixedFindings.length === 1 && mixedFindings[0].line === 3,
  JSON.stringify(mixedFindings),
);

const imports = fixture(
  "src/imports.ts",
  "// import { first } from './first';\n// export { first };\n",
);
check(
  "commented-out imports and exports fire",
  scanFiles({ files: [imports], rules: ["adr-0002-"] }).length === 2,
);

const proseBlock = fixture(
  "src/prose.ts",
  "/*\n * This explains the parser.\n * const old = 1;\n */\n",
);
check(
  "commented-out code after prose inside a block comment fires",
  scanFiles({ files: [proseBlock], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "commented-out-code",
  ),
);

const styled = fixture("src/Styled.svelte", "<style>\n  /* TODO: remove this */\n</style>\n");
check(
  "a Svelte style comment reaches the ADR-0002 scan",
  scanFiles({ files: [styled], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker" && finding.line === 2,
  ),
);

const emoji = fixture(
  "src/Emoji.svelte",
  "\u{1F600}\n<script lang=\"ts\">\nconst value: any = 1;\n</script>\n",
);
const emojiFindings = scanFiles({ files: [emoji], rules: ["adr-0001-"] });
check(
  "a supplementary character before the script keeps the reported line",
  emojiFindings.some((finding) => finding.rule === "any" && finding.line === 3),
  JSON.stringify(emojiFindings),
);

const regex = fixture(
  "src/Regex.svelte",
  "<p>{/[}]/.test(value) /* TODO: remove this */}</p>\n",
);
const regexFindings = scanFiles({ files: [regex], rules: ["adr-0002-"] });
check(
  "a regex literal brace does not end the expression before its comment",
  regexFindings.some((finding) => finding.rule === "unreferenced-marker"),
  JSON.stringify(regexFindings),
);

const snippet = fixture("src/Snippet.svelte", "{#snippet cell(item: any)}<p>{item}</p>{/snippet}\n");
const snippetFindings = scanFiles({ files: [snippet], rules: ["adr-0001-"] });
check(
  "a typed Svelte snippet parameter fires",
  snippetFindings.some((finding) => finding.rule === "any" && finding.line === 1),
  JSON.stringify(snippetFindings),
);

const multiline = fixture(
  "src/Multiline.svelte",
  "{#snippet cell(\n  item: any\n)}<p>{item}</p>{/snippet}\n<p>{value as any}</p>\n",
);
const multilineFindings = scanFiles({ files: [multiline], rules: ["adr-0001-"] });
check(
  "a multiline snippet keeps later line numbers",
  multilineFindings.some((finding) => finding.rule === "any" && finding.line === 2) &&
    multilineFindings.some((finding) => finding.rule === "any" && finding.line === 4),
  JSON.stringify(multilineFindings),
);

const closing = fixture("src/Closing.svelte", "{#if ok}{/if}\n<p>{value as any}</p>\n");
check(
  "a closing directive does not stop the scan",
  scanFiles({ files: [closing], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 2,
  ),
);

const styleString = fixture(
  "src/StyleString.svelte",
  '<script lang="ts">\nconst markup = "<style>/* TODO: not a comment */</style>";\n</script>\n<style>\n/* TODO: remove this */\n</style>\n',
);
const styleFindings = scanFiles({ files: [styleString], rules: ["adr-0002-"] });
check(
  "a style-like string in a script is not a CSS marker",
  styleFindings.length === 1 && styleFindings[0].line === 5,
  JSON.stringify(styleFindings),
);

const trailing = fixture("src/trailing.ts", 'const ticket = "#123"; // TODO: remove this\n');
check(
  "a reference in code does not suppress a trailing marker",
  scanFiles({ files: [trailing], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker" && finding.line === 1,
  ),
);

const regexDirective = fixture(
  "src/RegexDirective.svelte",
  "<p>{/abc[}]/.test(value) /* TODO: remove this */}</p>\n",
);
check(
  "a regex literal starting with a letter is not a closing directive",
  scanFiles({ files: [regexDirective], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker",
  ),
);

const styleExpr = fixture(
  "src/StyleExpr.svelte",
  "<p>{'<style>/* TODO: example */</style>'}</p>\n<style>\n/* TODO: real */\n</style>\n",
);
const styleExprFindings = scanFiles({ files: [styleExpr], rules: ["adr-0002-"] });
check(
  "style-like text in a markup expression is not CSS",
  styleExprFindings.length === 1 && styleExprFindings[0].line === 3,
  JSON.stringify(styleExprFindings),
);

for (const spaces of ["       ", "              "]) {
  const file = fixture(
    `src/Snippet-${spaces.length}.svelte`,
    `{#snippet cell(${spaces}\n  item: any\n)}<p>{item}</p>{/snippet}\n`,
  );
  const findings = scanFiles({ files: [file], rules: ["adr-0001-"] });
  check(
    `snippet tokens stay on their source line (${spaces.length} spaces)`,
    findings.some((finding) => finding.rule === "any" && finding.line === 2),
    JSON.stringify(findings),
  );
}

const offset = fixture(
  "src/Offset.svelte",
  `${"\u0130".repeat(10)}\n<script lang="ts">\nconst value: any = 1;\n</script>\n<style>\n/* TODO: style */\n</style>\n`,
);
const offsetFindings = scanFiles({ files: [offset], rules: ["adr-0001-", "adr-0002-"] });
check(
  "lowercase offsets do not shift the script or style findings",
  offsetFindings.some((finding) => finding.rule === "any" && finding.line === 3) &&
    offsetFindings.some((finding) => finding.rule === "unreferenced-marker" && finding.line === 6),
  JSON.stringify(offsetFindings),
);

const custom = fixture("src/Custom.svelte", "<script-card>\n  const value: any = 1;\n</script-card>\n");
check(
  "a custom element whose name starts with script is not a script body",
  scanFiles({ files: [custom], rules: ["adr-0001-"] }).length === 0,
);

const terminal = fixture(
  "src/Terminal.svelte",
  '<script lang="ts">const value = 1; // setup</script><p>{value as any}</p>\n',
);
check(
  "a terminal script line comment does not consume a markup expression",
  scanFiles({ files: [terminal], rules: ["adr-0001-"] }).some((finding) => finding.rule === "any"),
);

const terminator = fixture("src/Terminator.svelte", "<!-- close */ TODO: remove this -->\n");
check(
  "an internal comment terminator does not hide the marker",
  scanFiles({ files: [terminator], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker",
  ),
);

const newlineSnippet = fixture("src/NewlineSnippet.svelte", "{#snippet cell(item: any)}\n<p>{item}</p>\n");
check(
  "a snippet followed by a newline still exposes its parameter type",
  scanFiles({ files: [newlineSnippet], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 1,
  ),
);

const closingMarker = fixture(
  "src/ClosingMarker.svelte",
  "{#if ok}{/if}<p>{value /* TODO: remove this */}</p>\n",
);
check(
  "a closing directive does not hide a following marker",
  scanFiles({ files: [closingMarker], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker",
  ),
);

const commentStyle = fixture("src/CommentStyle.svelte", "<!-- <style> -->\n<p>{value as any}</p>\n");
check(
  "a style tag mentioned in a comment does not swallow later markup",
  scanFiles({ files: [commentStyle], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 2,
  ),
);

const regexTerminal = fixture(
  "src/RegexTerminal.svelte",
  '<script lang="ts">const re = /https?:\\/\\//; const v: any = 1;</script>\n',
);
check(
  "a // inside a regex on the terminal script line is not a comment",
  scanFiles({ files: [regexTerminal], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any",
  ),
);

const terminatorScript = fixture(
  "src/TerminatorScript.svelte",
  "<script>// explanation */ TODO: remove this</script>\n",
);
check(
  "a script line comment with */ still reports the marker",
  scanFiles({ files: [terminatorScript], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker",
  ),
);

const commentString = fixture(
  "src/CommentString.svelte",
  '<script>const s = "<!--";</script><style>\n/* TODO: real */\n</style>\n',
);
check(
  "a <!-- inside a script string does not block style extraction",
  scanFiles({ files: [commentString], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker" && finding.line === 2,
  ),
);

const ignoreToken = "ast-grep-" + "ignore";
const suppressed = fixture("src/suppressed.ts", `// ${ignoreToken}\nconst value: any = 1;\n`);
let rejected = false;
try {
  scanFiles({ files: [suppressed], rules: ["adr-0001-"] });
} catch {
  rejected = true;
}
check("an inline ast-grep suppression is rejected", rejected);

const quotedAttributes = fixture(
  "src/QuotedAttributes.svelte",
  '<script lang="ts" generics="T extends Record<string, unknown>">const value: any = 1;</script>\n',
);
check(
  "a tag terminator inside quoted attributes is skipped",
  scanFiles({ files: [quotedAttributes], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any",
  ),
);

const styleInScript = fixture(
  "src/StyleInScript.svelte",
  '<script>const text = "<style>";</script><p>{value as any}</p><style>p { color: red }</style>\n',
);
check(
  "a style tag in a script string does not mask later markup",
  scanFiles({ files: [styleInScript], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 1,
  ),
);

check(
  "a narrower marker prefix still scans Svelte style comments",
  scanFiles({ files: [styled], rules: ["adr-0002-unreferenced-marker"] }).some(
    (finding) => finding.rule === "unreferenced-marker" && finding.line === 2,
  ),
);

const blockState = fixture(
  "src/BlockState.svelte",
  '<script lang="ts">\n/* explanation\n// explanation */ const value: any = 1;</script>\n',
);
check(
  "a block comment opened on a previous line is not rewritten as a line comment",
  scanFiles({ files: [blockState], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 3,
  ),
);

const markupComment = fixture(
  "src/MarkupComment.svelte",
  '<script>const s = "<!-- */";</script>\n<!-- TODO: remove -->\n',
);
check(
  "only validated markup comments are emitted",
  scanFiles({ files: [markupComment], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker" && finding.line === 2,
  ),
);

const earlierComment = fixture(
  "src/EarlierComment.svelte",
  '<script lang="ts">\n// setup\nconst value = 1; // end</script><p>{value as any}</p>\n',
);
check(
  "an earlier line comment does not hide a terminal one",
  scanFiles({ files: [earlierComment], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 3,
  ),
);

const expressionStyle = fixture(
  "src/ExpressionStyle.svelte",
  "<p>{'<style>'}</p><p>{value as any}</p><style>p { color: red }</style>\n",
);
check(
  "a style wrapper in an expression does not hide intervening markup",
  scanFiles({ files: [expressionStyle], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 1,
  ),
);

const ifRegex = fixture(
  "src/IfRegex.svelte",
  "{#if /[}]/.test(value) && (value as any)}ok{/if}\n",
);
check(
  "a regex in a block condition does not stop the scan",
  scanFiles({ files: [ifRegex], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 1,
  ),
);

const attach = fixture(
  "src/Attach.svelte",
  "<div {@attach setup /* TODO: remove this */}></div>\n",
);
check(
  "an attachment payload is scanned for markers",
  scanFiles({ files: [attach], rules: ["adr-0002-"] }).some(
    (finding) => finding.rule === "unreferenced-marker" && finding.line === 1,
  ),
);

const cssString = fixture(
  "src/CssString.svelte",
  '<style>p::before { content: "<!-- TODO: nope -->"; }</style>\n',
);
check(
  "a CSS string is not a TypeScript comment",
  scanFiles({ files: [cssString], rules: ["adr-0002-"] }).length === 0,
);

const cssUrl = fixture(
  "src/CssUrl.svelte",
  "<style>p { background: url(https://example.test/x); }</style><p>{value as any}</p>\n",
);
check(
  "a CSS URL does not stop expression scanning",
  scanFiles({ files: [cssUrl], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 1,
  ),
);

const ignoreString = fixture(
  "src/IgnoreString.ts",
  'export const name = "ast-grep-" + "ignore";\n',
);
check(
  "suppression text in a string is not rejected",
  scanFiles({ files: [ignoreString], rules: ["adr-0001-"] }).length === 0,
);

const fakeScript = fixture(
  "src/FakeScript.svelte",
  "<!-- <script> -->\n<!-- TODO: remove -->\n<script>const value: any = 1;</script>\n",
);
const fakeScriptFindings = scanFiles({ files: [fakeScript], rules: ["adr-0001-", "adr-0002-"] });
check(
  "a script tag in a comment does not hide real comments",
  fakeScriptFindings.some((finding) => finding.rule === "unreferenced-marker" && finding.line === 2) &&
    fakeScriptFindings.some((finding) => finding.rule === "any" && finding.line === 3),
  JSON.stringify(fakeScriptFindings),
);

const commentInExpression = fixture(
  "src/CommentInExpression.svelte",
  "<p>{'<!-- TODO: nope -->'}</p>\n",
);
check(
  "a comment in a markup expression is not a markup comment",
  scanFiles({ files: [commentInExpression], rules: ["adr-0002-"] }).length === 0,
);

const templateIgnore = fixture("src/TemplateIgnore.ts", "const t = `${/* ast-grep-ignore */ 1}`;\n");
let templateRejected = false;
try {
  scanFiles({ files: [templateIgnore], rules: ["adr-0001-"] });
} catch {
  templateRejected = true;
}
check("a suppression comment inside a template interpolation is rejected", templateRejected);

const apostrophe = fixture("src/Apostrophe.ts", "Don't use this // ast-grep-ignore\n");
let apostropheRejected = false;
try {
  scanFiles({ files: [apostrophe], rules: ["adr-0001-"] });
} catch {
  apostropheRejected = true;
}
check("an apostrophe before a suppression comment does not hide it", apostropheRejected);

const styleScript = fixture(
  "src/StyleScript.svelte",
  "<style>p::before { content: '<script>const value: any = 1;</script>'; }</style>\n",
);
check(
  "a script tag inside a style string is not a script body",
  scanFiles({ files: [styleScript], rules: ["adr-0001-"] }).length === 0,
);

const attributeComment = fixture(
  "src/AttributeComment.svelte",
  '<div title="<!--"></div><p>{value as any}</p>\n',
);
check(
  "a comment opener inside an attribute is not a comment",
  scanFiles({ files: [attributeComment], rules: ["adr-0001-"] }).some(
    (finding) => finding.rule === "any" && finding.line === 1,
  ),
);

process.on("exit", () => rmSync(root, { recursive: true, force: true }));
rmSync(root, { recursive: true, force: true });
finish("ast_grep_rules");
