#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// Regression suite for tools/comment-rules.mjs (ADR-0002). Each check names the
// mistake the gate must keep catching; the fixtures are written to a temporary
// root so the real tree is never the input.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ROOT,
  check,
  summary,
  exitCode,
} from "./lib/harness.mjs";

const TOOL = join(ROOT, "tools", "comment-rules.mjs");

const roots = [];
process.on("exit", () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "comment-rules-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

function run(root, args = []) {
  return spawnSync(process.execPath, [TOOL, "--root", root, ...args], {
    encoding: "utf8",
  });
}

const report = (result) => `${result.stdout}${result.stderr}`;

const clean = run(fixture({ "src/a.ts": "export const a = 1;\n" }), ["--density", "off"]);
check("a tree with no fix comment passes", clean.status === 0, report(clean));

const todo = run(fixture({ "src/a.ts": "// TODO: finish this\nexport const a = 1;\n" }), [
  "--density",
  "off",
]);
check("an unreferenced TODO fails", todo.status === 1, report(todo));
check("the failure names the rule and line", /a\.ts:1\s+unreferenced fix comment/.test(report(todo)), report(todo));

for (const [label, text] of [
  ["an issue reference", "// TODO(#30): decide the gate\n"],
  ["a URL reference", "// TODO: see https://example.test/plan\n"],
  ["a doc path reference", "// HACK: docs/astra/STATE.md owns it\n"],
]) {
  const result = run(fixture({ "src/a.ts": `${text}export const a = 1;\n` }), ["--density", "off"]);
  check(`a TODO with ${label} passes`, result.status === 0, report(result));
}

const phrasing = run(
  fixture({
    "src/a.ts": "// this is a quick fix for now\nexport const a = 1;\n",
  }),
  ["--density", "off"],
);
check("unreferenced quick-fix/for-now language fails", phrasing.status === 1, report(phrasing));

const productCopy = run(
  fixture({
    "src/a.ts": 'export const label = "Astra AI is paused for now.";\n',
  }),
  ["--density", "off"],
);
check("the same words in a string literal are not a comment", productCopy.status === 0, report(productCopy));

const docComment = run(
  fixture({
    "src/a.ts": "/**\n * TODO(#30) survives in a doc comment\n */\nexport const a = 1;\n",
  }),
  ["--density", "off"],
);
check("a referenced TODO inside a doc comment passes", docComment.status === 0, report(docComment));

const deadBlock = run(
  fixture({
    "src/a.js": "// const before = load();\n// const after = save(before);\nexport const a = 1;\n",
  }),
  ["--density", "off"],
);
check("a commented-out code block fails", deadBlock.status === 1, report(deadBlock));
check("the failure names commented-out code", /commented-out code/.test(report(deadBlock)), report(deadBlock));

const prose = run(
  fixture({
    "src/a.js": "// forgetData: false keeps jars (rename-then-recreate flow).\nexport const a = 1;\n",
  }),
  ["--density", "off"],
);
check("a prose line that starts like code does not fail", prose.status === 0, report(prose));

const heavy = Array.from({ length: 4 }, (_, index) => `// explanation line ${index}`).join("\n");
const density = run(fixture({ "src/a.ts": `${heavy}\nexport const a = 1;\n` }), ["--density", "all"]);
check("a new file over 20% comments fails density", density.status === 1, report(density));

const light = run(
  fixture({ "src/a.ts": "// one note\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n" }),
  ["--density", "all"],
);
check("a file at or under 20% comments passes density", light.status === 0, report(light));

const documented = run(
  fixture({
    "src/a.ts": [
      "/* This Source Code Form is subject to the terms of the Mozilla Public",
      " * License, v. 2.0. If a copy of the MPL was not distributed with this",
      " * file, You can obtain one at http://mozilla.org/MPL/2.0/. */",
      "/** The exported value, documented rather than explained. */",
      "/** Another documented member. */",
      "export const a = 1;",
    ].join("\n"),
  }),
  ["--density", "all"],
);
check("licence and doc comments do not count toward density", documented.status === 0, report(documented));

const python = run(
  fixture({ "tool.py": "# TODO: unbounded retry\nprint('x')\n" }),
  ["--density", "off"],
);
check("the rule reaches hash comments", python.status === 1, report(python));

const mozconfig = run(
  fixture({ "config/mozconfig.windows": "# TODO: verify the flag\nac_add_options --enable-release\n" }),
  ["--density", "off"],
);
check("a mozconfig file is scanned as hash comments", mozconfig.status === 1, report(mozconfig));

const generated = run(
  fixture({
    "ui/app/src/shared/ipc/bindings.ts": Array.from(
      { length: 6 },
      (_, index) => `// generated line ${index}`,
    ).join("\n"),
  }),
  ["--density", "all"],
);
check("generated bindings are excluded", generated.status === 0, report(generated));

const trailing = run(
  fixture({ "src/a.ts": "export const a = 1; // TODO: finish this\nexport const b = 2;\n" }),
  ["--density", "off"],
);
check("a TODO in a trailing comment after code fails", trailing.status === 1, report(trailing));

const template = run(
  fixture({
    "src/a.ts": 'const text = `\n// TODO: not a comment, string content\n`;\nexport const a = 1;\n',
  }),
  ["--density", "off"],
);
check("a // line inside a multi-line template is string content", template.status === 0, report(template));

const licenceTodo = run(
  fixture({
    "src/a.ts": [
      "// This Source Code Form is subject to the terms of the Mozilla Public",
      "// TODO: finish this",
      "export const a = 1;",
    ].join("\n"),
  }),
  ["--density", "off"],
);
check("a fix comment inside the licence header is still refused", licenceTodo.status === 1, report(licenceTodo));

const prefixedDeadBlock = run(
  fixture({
    "src/a.js": "// Old implementation\n// const before = load();\n// const after = save(before);\nexport const a = 1;\n",
  }),
  ["--density", "off"],
);
check("dead code after a prose line still fails", prefixedDeadBlock.status === 1, report(prefixedDeadBlock));

const diluted = run(
  fixture({
    "src/a.ts": [
      "/** Documented member one. */",
      "/** Documented member two. */",
      "/** Documented member three. */",
      "/** Documented member four. */",
      "// ordinary note",
      "export const a = 1;",
    ].join("\n"),
  }),
  ["--density", "all"],
);
check("doc lines do not dilute the density denominator", diluted.status === 1, report(diluted));

const noBase = run(fixture({ "src/a.ts": "export const a = 1;\n" }), ["--base", "origin/does-not-exist"]);
check("an unresolvable density base fails instead of skipping", noBase.status === 1, report(noBase));
check("the failure names density and the base", /density cannot run/.test(report(noBase)), report(noBase));

const workflows = run(
  fixture({ ".github/workflows/x.yml": "# TODO: unreferenced\nname: x\n" }),
  ["--density", "off"],
);
check("workflow YAML under .github is scanned", workflows.status === 1, report(workflows));

const svelteComment = run(
  fixture({ "src/a.svelte": "<!-- TODO: unreferenced -->\n<div></div>\n" }),
  ["--density", "off"],
);
check("a Svelte markup comment is scanned", svelteComment.status === 1, report(svelteComment));

const shellTrailing = run(
  fixture({ "src/a.sh": 'echo "a # b" # TODO: unreferenced\n' }),
  ["--density", "off"],
);
check("a hash starts a comment only outside a shell string", shellTrailing.status === 1, report(shellTrailing));

const shellString = run(
  fixture({ "src/a.sh": 'echo "a # b" # note\n' }),
  ["--density", "off"],
);
check("a harmless trailing shell note passes", shellString.status === 0, report(shellString));

const unknown = spawnSync(process.execPath, [TOOL, "--nope"], { encoding: "utf8" });
check("an unknown flag is a usage error", unknown.status !== 0, report(unknown));

const relativeParent = mkdtempSync(join(tmpdir(), "comment-rules-cwd-"));
roots.push(relativeParent);
mkdirSync(join(relativeParent, "tree", "src"), { recursive: true });
writeFileSync(join(relativeParent, "tree", "src", "a.ts"), "// TODO: unreferenced\n");
const relativeRoot = spawnSync(process.execPath, [TOOL, "--root", "tree", "--density", "off"], {
  cwd: relativeParent,
  encoding: "utf8",
});
check(
  "a relative --root is resolved from the caller's cwd",
  relativeRoot.status === 1 && /src\/a\.ts:1\s+unreferenced fix comment/.test(report(relativeRoot)),
  report(relativeRoot),
);
mkdirSync(join(relativeParent, "clean", "src"), { recursive: true });
writeFileSync(join(relativeParent, "clean", "src", "a.ts"), "export const a = 1;\n");
const relativeClean = spawnSync(process.execPath, [TOOL, "--root", "clean", "--density", "off"], {
  cwd: relativeParent,
  encoding: "utf8",
});
check("a clean relative --root succeeds", relativeClean.status === 0, report(relativeClean));

const shapesOff = run(fixture({ "src/a.ts": "// TODO: unreferenced\n" }), ["--density", "off", "--shapes", "off"]);
check("--shapes off skips the ast-grep scanner", shapesOff.status === 0, report(shapesOff));

for (const root of roots) rmSync(root, { recursive: true, force: true });

summary("comment_rules");
process.exitCode = exitCode();
