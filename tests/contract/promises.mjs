#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// Regression suite for tools/promises.mjs (ADR-0002): a closed bug's locked
// test must fail the build when deleted, renamed, moved or weakened, and must
// stay quiet when only whitespace, comments, trailing commas or quote style
// change. Every fixture is a throwaway root, removed before the suite exits.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function locked() {
  const root = fixture({ "tests/a.mjs": BASE });
  const added = run(root, ["--add", "118", "tests/a.mjs", "renames a bookmark"]);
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

const reformat = fixture({ "tests/a.mjs": REFORMATTED });
run(reformat, ["--add", "118", "tests/a.mjs", "renames a bookmark"]);
const reformatted = run(reformat);
check("a reformat keeps the promise", reformatted.status === 0, output(reformatted));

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

const repository = spawnSync(process.execPath, [TOOL], { cwd: ROOT, encoding: "utf8" });
check("the repository lock verifies", repository.status === 0, output(repository));

for (const root of roots) rmSync(root, { recursive: true, force: true });

finish("promises");
