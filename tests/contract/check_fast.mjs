#!/usr/bin/env node
// Contract for `check:fast` (tools/check-fast.mjs): the changed set is real,
// an unresolvable set fails loudly, previous failures are re-checked even when
// untouched, and the fast tier can never be the only gate.
//
// Usage: node tests/contract/check_fast.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ChangeSetError,
  groupFiles,
  mergeFailures,
  rememberFailures,
  resolveChangedFiles,
} from "../../tools/lib/check-fast.mjs";
import { ROOT, check, checkEqual, finish } from "./lib/harness.mjs";

function git(cwd, args) {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=Contract", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

function makeRepo(branch = "main") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "check-fast-"));
  git(dir, ["init", "-q", "-b", branch]);
  return dir;
}

function commit(dir, message) {
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", message]);
}

function failure(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

const dirs = [];
try {
  const repo = makeRepo();
  dirs.push(repo);
  writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
  commit(repo, "base");
  git(repo, ["checkout", "-q", "-b", "feature"]);
  writeFileSync(path.join(repo, "b.ts"), "export const b = 2;\n");
  commit(repo, "committed on the branch");
  writeFileSync(path.join(repo, "a.ts"), "export const a = 2;\n");
  writeFileSync(path.join(repo, "c.ts"), "export const c = 3;\n");
  writeFileSync(path.join(repo, "café.ts"), "export const cafe = 4;\n");

  const changed = resolveChangedFiles({ cwd: repo, base: "main" });
  checkEqual(
    "changed set is committed + modified + untracked since the merge base",
    changed.files,
    ["a.ts", "b.ts", "c.ts", "café.ts"],
  );
  checkEqual("changed set names the current branch", changed.branch, "feature");
  checkEqual("changed set records the base ref", changed.base, "main");

  git(repo, ["checkout", "-q", "--detach"]);
  const detached = failure(() => resolveChangedFiles({ cwd: repo, base: "main" }));
  check("detached HEAD fails loudly", detached instanceof ChangeSetError, String(detached));

  git(repo, ["checkout", "-q", "feature"]);
  const missingBase = failure(() => resolveChangedFiles({ cwd: repo, base: "no-such-ref" }));
  check("a missing base ref fails loudly", missingBase instanceof ChangeSetError, String(missingBase));

  const noDefaultBase = makeRepo("trunk");
  dirs.push(noDefaultBase);
  writeFileSync(path.join(noDefaultBase, "x.ts"), "export const x = 1;\n");
  commit(noDefaultBase, "only trunk");
  const noBase = failure(() => resolveChangedFiles({ cwd: noDefaultBase }));
  check(
    "no origin/main or main fails instead of checking everything or nothing",
    noBase instanceof ChangeSetError,
    String(noBase),
  );
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

checkEqual(
  "changed files come first and the previous run's failures are re-added",
  mergeFailures(["old.ts", "same.ts"], ["same.ts", "new.ts"]),
  ["same.ts", "new.ts", "old.ts"],
);
checkEqual(
  "remembered failures that no longer exist are dropped",
  mergeFailures(["gone.ts", "keep.ts"], [], { exists: (file) => file !== "gone.ts" }),
  ["keep.ts"],
);
const manyChanged = Array.from({ length: 510 }, (_, index) => `file${index}.ts`);
checkEqual(
  "every changed file is kept even past the remembered-failure cap",
  mergeFailures([], manyChanged).length,
  manyChanged.length,
);
checkEqual(
  "the stored failure list is bounded",
  rememberFailures(["a.ts", "b.ts", "c.ts", "d.ts"], { max: 3 }),
  ["a.ts", "b.ts", "c.ts"],
);
checkEqual(
  "paths keep leading/trailing whitespace and literal backslashes",
  mergeFailures([], [" spaced.ts", "dir\\file.ts "]),
  [" spaced.ts", "dir\\file.ts "],
);

const groups = groupFiles([
  "ui/app/src/x.ts",
  "ui/app/src/y.svelte",
  "ui/app/src/z.css",
  "ui/app/vite.config.ts",
  "overlay/astra/host/Thing.sys.mjs",
  "tools/thing.mjs",
]);
checkEqual("typecheck takes app sources only", groups.typecheck, [
  "ui/app/src/x.ts",
  "ui/app/src/y.svelte",
]);
checkEqual("node typecheck takes the app's root tsconfig files", groups.nodeTypecheck, [
  "ui/app/vite.config.ts",
]);
checkEqual("eslint takes app script and svelte sources", groups.eslint, [
  "ui/app/src/x.ts",
  "ui/app/src/y.svelte",
  "ui/app/vite.config.ts",
]);
checkEqual("stylelint takes app css and svelte sources", groups.stylelint, [
  "ui/app/src/y.svelte",
  "ui/app/src/z.css",
]);
checkEqual("no-any takes only ui script and svelte sources", groups.noAny, [
  "ui/app/src/x.ts",
  "ui/app/src/y.svelte",
  "ui/app/vite.config.ts",
]);
check("corrections takes non-ui source", groups.corrections.includes("overlay/astra/host/Thing.sys.mjs"));
check("corrections takes app css", groups.corrections.includes("ui/app/src/z.css"));

const packageJson = JSON.parse(readFileSync(path.join(ROOT, "ui", "app", "package.json"), "utf8"));
checkEqual(
  "check:fast is wired to the changed-file runner",
  packageJson.scripts["check:fast"],
  "node ../../tools/check-fast.mjs",
);

const workflowDir = path.join(ROOT, ".github", "workflows");
for (const name of readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file))) {
  const commands = readFileSync(path.join(workflowDir, name), "utf8").replace(/^\s*#.*$/gm, "");
  check(
    `workflow ${name} never runs the fast tier`,
    !/check:fast/.test(commands),
    "check:fast must stay a local dev-loop script",
  );
}
const fullCheck = /@astra\/frame\s+check(?![\w:-])/;
for (const runner of ["full-suite.sh", "full-suite.ps1"]) {
  const text = readFileSync(path.join(ROOT, "tools", "perf", runner), "utf8");
  check(
    `the exact full frame check stays registered in ${runner}`,
    fullCheck.test(text),
    "the fast tier must never replace the full gate",
  );
}

finish("check_fast");
