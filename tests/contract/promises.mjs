#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// Regression suite for tools/promises.mjs (ADR-0002): a closed bug's locked
// test must fail the build when deleted, renamed, moved or weakened, and must
// stay quiet when only whitespace, comments, trailing commas or quote style
// change. Every fixture is a throwaway root, removed before the suite exits.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT, check, finish } from "./lib/harness.mjs";

const TOOL = join(ROOT, "tools", "promises.mjs");
const HEADER = "# issue\thash\tfile\ttest\n";
const roots = [];

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "promises-contract-"));
  roots.push(root);
  writeFileSync(join(root, "promises.lock"), HEADER);
  for (const [name, text] of Object.entries(files)) {
    const full = join(root, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

function run(root, args = []) {
  return spawnSync(process.execPath, [TOOL, "--root", root, ...args], { encoding: "utf8" });
}

const output = (result) => `${result.stdout}${result.stderr}`;

const BASE = `import { describe, it } from "node:test";

describe("bookmarks", () => {
  it("renames a bookmark", () => {
    const moved = move(bookmark, folder);
    check("the bookmark moved", moved.parent === folder, "folder");
  });
});
`;

const REFORMATTED = `import { describe, it } from "node:test";

// formatting only: comments, spacing, quotes and trailing commas
describe('bookmarks', () => {
  it(
    'renames a bookmark',
    () => {
      const moved = move( bookmark, folder );
      check(
        'the bookmark moved',
        moved.parent === folder,
        'folder',
      );
    },
  );
});
`;

const LOOSENED = BASE.replace("moved.parent === folder", "moved.parent !== null");
const RENAMED = BASE.replace('"renames a bookmark"', '"moves a bookmark"');
const MOVED = BASE.replace('describe("bookmarks"', 'describe("folders"');
const DELETED = `import { describe, it } from "node:test";

describe("bookmarks", () => {
  it("adds a bookmark", () => {
    check("added", true);
  });
});
`;

function locked(source = BASE, name = "renames a bookmark") {
  const root = fixture({ "tests/a.mjs": source });
  const added = run(root, ["--add", "118", "tests/a.mjs", name]);
  return { root, added };
}

const empty = fixture({});
const emptyRun = run(empty);
check("an empty lock passes", emptyRun.status === 0, output(emptyRun));
check("an empty lock reports zero promises", /0 locked tests/.test(emptyRun.stdout), output(emptyRun));

const first = locked();
check("--add records a promise", first.added.status === 0, output(first.added));

const lockText = readFileSync(join(first.root, "promises.lock"), "utf8");
check(
  "the lock row is issue, hash, file and test, tab separated",
  /^118\t[0-9a-f]{64}\ttests\/a\.mjs\trenames a bookmark$/m.test(lockText),
  lockText,
);

const clean = run(first.root);
check("one recorded promise verifies", clean.status === 0, output(clean));
check("the clean run counts the promise", /1 locked test/.test(clean.stdout), output(clean.stdout));
check(
  "a successful write leaves no guard or temp file",
  !existsSync(join(first.root, "promises.lock.guard")) &&
    !existsSync(join(first.root, "promises.lock.tmp")),
);

const guarded = locked();
writeFileSync(join(guarded.root, "promises.lock.guard"), "");
const guardedBefore = readFileSync(join(guarded.root, "promises.lock"), "utf8");
const guardedRun = run(guarded.root, ["--add", "118", "tests/a.mjs", "renames a bookmark"]);
check("a held write guard refuses --add", guardedRun.status === 1, output(guardedRun));
check(
  "a refused guarded --add leaves the lock unchanged",
  readFileSync(join(guarded.root, "promises.lock"), "utf8") === guardedBefore,
);
rmSync(join(guarded.root, "promises.lock.guard"));
const guardedRetry = run(guarded.root, ["--add", "118", "tests/a.mjs", "renames a bookmark"]);
check("the same enrollment succeeds after the guard is gone", guardedRetry.status === 0, output(guardedRetry));

const reformat = locked();
writeFileSync(join(reformat.root, "tests/a.mjs"), REFORMATTED);
const reformatted = run(reformat.root);
check("a reformat keeps the promise", reformatted.status === 0, output(reformatted));

const TEMPLATE = [
  'describe("templates", () => {',
  '  it("adds one", () => {',
  '    check("template value", `${value + 1}` === "2");',
  "  });",
  "});",
  "",
].join("\n");
const TEMPLATE_REFORMATTED = TEMPLATE.replace("${value + 1}", "${value  +  1}");
const template = locked(TEMPLATE, "adds one");
check("a template promise locks", template.added.status === 0, output(template.added));
writeFileSync(join(template.root, "tests/a.mjs"), TEMPLATE_REFORMATTED);
const templateRun = run(template.root);
check("a reformat inside a template substitution keeps the promise", templateRun.status === 0, output(templateRun));

const REGEX_TEMPLATE = [
  'describe("templates", () => {',
  '  it("regex braces", () => {',
  '    check("matches", `${/}/.test(value)}` === "false");',
  "  });",
  "});",
  "",
].join("\n");
const regexTemplate = locked(REGEX_TEMPLATE, "regex braces");
check("a regex with a brace inside a template locks", regexTemplate.added.status === 0, output(regexTemplate.added));
const regexTemplateRun = run(regexTemplate.root);
check("the regex template promise verifies", regexTemplateRun.status === 0, output(regexTemplateRun));

const AWAIT = [
  'describe("awaits", () => {',
  '  it("waits", async () => {',
  "    const value = await load();",
  '    check("value", value === 1);',
  "  });",
  "});",
  "",
].join("\n");
const AWAIT_SPLIT = AWAIT.replace("await load", "await\n      load");
const awaiting = locked(AWAIT, "waits");
writeFileSync(join(awaiting.root, "tests/a.mjs"), AWAIT_SPLIT);
const awaitRun = run(awaiting.root);
check("a line break after await keeps the promise", awaitRun.status === 0, output(awaitRun));

const INCREMENT = [
  'describe("increments", () => {',
  '  it("counts", () => {',
  "    let x = 0;",
  "    let y = 0;",
  "    x",
  "    ++y;",
  '    check("counter value", x === 0 && y === 1);',
  "  });",
  "});",
  "",
].join("\n");
const INCREMENT_VARIANT = INCREMENT.replace("    x\n    ++y;", "    x++\n    y;");
const increment = locked(INCREMENT, "counts");
check("an increment promise locks", increment.added.status === 0, output(increment.added));
writeFileSync(join(increment.root, "tests/a.mjs"), INCREMENT_VARIANT);
const incrementRun = run(increment.root);
check("moving ++ across a line break changes the promise", incrementRun.status === 1, output(incrementRun));

const ASSIGN = [
  'describe("assigns", () => {',
  '  it("assigns", () => {',
  "    let y = 0;",
  "    const value = ++y;",
  '    check("assign value", value === 1);',
  "  });",
  "});",
  "",
].join("\n");
const ASSIGN_SPLIT = ASSIGN.replace("const value = ++y", "const value =\n      ++y");
const assign = locked(ASSIGN, "assigns");
check("an increment assignment locks", assign.added.status === 0, output(assign.added));
writeFileSync(join(assign.root, "tests/a.mjs"), ASSIGN_SPLIT);
const assignRun = run(assign.root);
check("a line break before a prefix increment keeps the promise", assignRun.status === 0, output(assignRun));

const OPERATOR_TEMPLATE = [
  'describe("templates", () => {',
  '  it("division after increment", () => {',
  '    check("template value", `${x++ / 2}` === "1.5");',
  "  });",
  "});",
  "",
].join("\n");
const operatorTemplate = locked(OPERATOR_TEMPLATE, "division after increment");
check("an operator inside a template substitution locks", operatorTemplate.added.status === 0, output(operatorTemplate.added));
const operatorTemplateRun = run(operatorTemplate.root);
check("the operator template promise verifies", operatorTemplateRun.status === 0, output(operatorTemplateRun));

function operatorSource(condition) {
  return [
    'describe("operators", () => {',
    '  it("bounded", () => {',
    `    ${condition}`,
    "  });",
    "});",
    "",
  ].join("\n");
}

const operators = locked(
  operatorSource('check("operator bound", n + ++m <= limit);'),
  "bounded",
);
check("an operator-bound promise locks", operators.added.status === 0, output(operators.added));
const operatorSample = run(operators.root);
check("the operator-bound promise verifies", operatorSample.status === 0, output(operatorSample));
writeFileSync(
  join(operators.root, "tests/a.mjs"),
  operatorSource('check("operator bound", n++ + m <= limit);'),
);
const operatorRun = run(operators.root);
check("re-bound operators change the promise", operatorRun.status === 1, output(operatorRun));

const elision = locked(
  operatorSource('check("operator bound", actual.length <= [].length);'),
  "bounded",
);
writeFileSync(
  join(elision.root, "tests/a.mjs"),
  operatorSource('check("operator bound", actual.length <= [,].length);'),
);
const elisionRun = run(elision.root);
check("an array elision changes the promise", elisionRun.status === 1, output(elisionRun));

const RETURNS = [
  'describe("returns", () => {',
  '  it("returns", () => { return check("valid", valid); });',
  "});",
  "",
].join("\n");
const RETURNS_SPLIT = RETURNS.replace("return check", "return\n    check");
const asi = locked(RETURNS, "returns");
writeFileSync(join(asi.root, "tests/a.mjs"), RETURNS_SPLIT);
const asiRun = run(asi.root);
check("a line break after return changes the promise", asiRun.status === 1, output(asiRun));

const DIVISION = [
  'describe("division", () => {',
  '  it("halves", () => {',
  "    const of = 4;",
  '    check("ratio", of / 2 === 2);',
  "  });",
  "});",
  "",
].join("\n");
const division = locked(DIVISION, "halves");
check("a division after an identifier named of locks", division.added.status === 0, output(division.added));
const divisionRun = run(division.root);
check("the division promise verifies", divisionRun.status === 0, output(divisionRun));

const member = locked();
writeFileSync(
  join(member.root, "tests/a.mjs"),
  BASE.replace('it("renames a bookmark"', 'disabled.it("renames a bookmark"'),
);
const memberRun = run(member.root);
check("a member callee no longer counts as the locked test", memberRun.status === 1, output(memberRun));

const TITLES = [
  'describe("titles", () => {',
  '  it("line\\nbreak", () => { check("ok", true); });',
  '  it("tab\\there", () => { check("ok", true); });',
  "});",
  "",
].join("\n");
for (const [label, name] of [
  ["newline", "line\nbreak"],
  ["tab", "tab\there"],
]) {
  const unsafe = fixture({ "tests/a.mjs": TITLES });
  const unsafeRun = run(unsafe, ["--add", "118", "tests/a.mjs", name]);
  check(`--add refuses a test name with a ${label}`, unsafeRun.status === 1, output(unsafeRun));
  check(
    `a refused ${label} --add leaves the lock untouched`,
    readFileSync(join(unsafe, "promises.lock"), "utf8") === HEADER,
  );
}

const loosened = locked();
writeFileSync(join(loosened.root, "tests/a.mjs"), LOOSENED);
const loosenedRun = run(loosened.root);
check("a loosened assertion fails", loosenedRun.status === 1, output(loosenedRun));
check("the failure names the changed promise", /changed/.test(loosenedRun.stderr), output(loosenedRun));

const renamed = locked();
writeFileSync(join(renamed.root, "tests/a.mjs"), RENAMED);
const renamedRun = run(renamed.root);
check("a renamed test fails", renamedRun.status === 1, output(renamedRun));
check("the failure names the missing test", /missing/.test(renamedRun.stderr), output(renamedRun));

const moved = locked();
writeFileSync(join(moved.root, "tests/a.mjs"), MOVED);
const movedRun = run(moved.root);
check("a test moved to another describe fails", movedRun.status === 1, output(movedRun));

const deleted = locked();
writeFileSync(join(deleted.root, "tests/a.mjs"), DELETED);
const deletedRun = run(deleted.root);
check("a deleted test fails", deletedRun.status === 1, output(deletedRun));

const gone = locked();
rmSync(join(gone.root, "tests/a.mjs"));
const goneRun = run(gone.root);
check("a deleted file fails", goneRun.status === 1, output(goneRun));
check("the failure names the missing file", /tests\/a\.mjs is missing/.test(goneRun.stderr), output(goneRun));

const repaired = locked();
writeFileSync(join(repaired.root, "tests/a.mjs"), LOOSENED);
check("the deliberate change is red before --update", run(repaired.root).status === 1);
const update = run(repaired.root, ["--update", "118"]);
check("--update records the deliberate change", update.status === 0, output(update));
const afterUpdate = run(repaired.root);
check("the promise verifies after --update", afterUpdate.status === 0, output(afterUpdate));

const unknown = fixture({ "tests/a.mjs": BASE });
const unknownRun = run(unknown, ["--add", "118", "tests/a.mjs", "no such test"]);
check("--add refuses a test that does not exist", unknownRun.status === 1, output(unknownRun));
check("the refusal names the test", /no test named "no such test"/.test(unknownRun.stderr), output(unknownRun));

const noRegistry = fixture({ "tests/a.mjs": BASE });
rmSync(join(noRegistry, "promises.lock"));
const noRegistryRun = run(noRegistry, ["--add", "118", "tests/a.mjs", "no such test"]);
check("a refused --add on a missing registry fails", noRegistryRun.status === 1, output(noRegistryRun));
check(
  "a refused --add does not create the registry",
  !existsSync(join(noRegistry, "promises.lock")),
);

const repository = spawnSync(process.execPath, [TOOL], { cwd: ROOT, encoding: "utf8" });
check("the repository lock verifies", repository.status === 0, output(repository));

for (const root of roots) rmSync(root, { recursive: true, force: true });

finish("promises");
