#!/usr/bin/env node
// Contract for `check:fast` (tools/check-fast.mjs): the changed set is real,
// an unresolvable set fails loudly, previous failures are re-checked even when
// untouched, and the fast tier can never be the only gate.
//
// Usage: node tests/contract/check_fast.mjs
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ChangeSetError,
  classifyTargets,
  fileOperand,
  groupFiles,
  mergeFailures,
  nearestExisting,
  readFailuresState,
  rememberFailures,
  resolveChangedFiles,
  resolveContainedFile,
  resolveWithinRoot,
  truncationWarning,
  writeFailuresState,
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

let diffFilterChecked = false;
const fakeRun = (args) => {
  const command = args.join(" ");
  if (command === "symbolic-ref -q --short HEAD") {
    return { status: 0, stdout: "feature\n", stderr: "" };
  }
  if (args[0] === "rev-parse") return { status: 0, stdout: "abc\n", stderr: "" };
  if (args[0] === "merge-base") return { status: 0, stdout: "abc\n", stderr: "" };
  if (args[0] === "diff") {
    diffFilterChecked = args.includes("--diff-filter=ACMRT");
    return { status: 0, stdout: "", stderr: "" };
  }
  if (args[0] === "ls-files") return { status: 0, stdout: "", stderr: "" };
  return { status: 1, stdout: "", stderr: "unexpected command" };
};
resolveChangedFiles({ cwd: ".", base: "main", run: fakeRun });
check("the changed-file diff includes tracked type changes", diffFilterChecked);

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

const runnerPath = path.join(ROOT, "tools", "check-fast.mjs");
const runnerSource = readFileSync(runnerPath, "utf8");
check(
  "the runner starts with the hashbang and no BOM",
  runnerSource.startsWith("#!/usr/bin/env node"),
  "a BOM before the hashbang breaks the executable entrypoint",
);
const parse = spawnSync(process.execPath, ["--check", runnerPath], { encoding: "utf8" });
check("the runner parses without executing its checks", parse.status === 0, parse.stderr);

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

const stateDir = mkdtempSync(path.join(os.tmpdir(), "check-fast-state-"));
try {
  const stateFile = path.join(stateDir, "failures.json");
  const fiveHundred = Array.from({ length: 500 }, (_, index) => `src/f${index}.ts`);
  const full = writeFailuresState(stateFile, fiveHundred);
  checkEqual("a 500-entry checkpoint fits the store cap", {
    remembered: full.remembered.length,
    dropped: full.dropped,
  }, { remembered: 500, dropped: 0 });
  checkEqual("a 500-entry checkpoint reads back untruncated", readFailuresState(stateFile).truncated, false);
  const over = writeFailuresState(stateFile, [...fiveHundred, "src/extra.ts"]);
  checkEqual("a 501-entry checkpoint caps and records the drop", {
    remembered: over.remembered.length,
    dropped: over.dropped,
  }, { remembered: 500, dropped: 1 });
  const read = readFailuresState(stateFile);
  checkEqual("the truncated checkpoint reads back as truncated", read.truncated, true);
  check(
    "a truncated checkpoint warns the next run",
    truncationWarning(read.truncated).includes("WARNING"),
  );
  const brokenFile = path.join(stateDir, "broken.json");
  writeFileSync(brokenFile, "{ not json");
  const broken = readFailuresState(brokenFile);
  check(
    "a malformed checkpoint is an error, not a first run",
    broken.error === true && broken.missing === false,
  );
  const absent = readFailuresState(path.join(stateDir, "absent.json"));
  check(
    "a missing checkpoint is distinguished from an unusable one",
    absent.missing === true && absent.error === false,
  );
  writeFailuresState(stateFile, ["src/failed.ts", "src/pending.ts"]);
  const next = readFailuresState(stateFile);
  check("an intermediate checkpoint keeps a pending retry", next.failures.includes("src/pending.ts"));
  check(
    "the next invocation targets the pending retry",
    mergeFailures(next.failures, ["src/changed.ts"]).includes("src/pending.ts"),
  );
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}

const guardRoot = mkdtempSync(path.join(os.tmpdir(), "check-fast-guard-"));
const outsideDir = mkdtempSync(path.join(os.tmpdir(), "check-fast-outside-"));
try {
  const inside = path.join(guardRoot, "inside.ts");
  writeFileSync(inside, "export const inside = 1;\n");
  const outside = path.join(outsideDir, "outside.ts");
  writeFileSync(outside, "export const outside = 1;\n");
  check("a selective path inside the root resolves", resolveWithinRoot(guardRoot, inside) !== null);
  check("a selective path outside the root is refused", resolveWithinRoot(guardRoot, outside) === null);
  check(
    "a missing selective path is refused",
    resolveWithinRoot(guardRoot, path.join(guardRoot, "missing.ts")) === null,
  );
  check(
    "a contained regular file is accepted",
    resolveContainedFile(guardRoot, inside) !== null,
  );
  const dotdotName = path.join(guardRoot, "..probe.py");
  writeFileSync(dotdotName, "pass\n");
  check(
    "a contained name starting with two dots is accepted",
    resolveContainedFile(guardRoot, dotdotName) !== null,
  );
  checkEqual("a leading option marker is escaped as a file operand", fileOperand("--probe.ts"), "./--probe.ts");
  const insideRelative = path.relative(guardRoot, inside);
  const outsideRelative = path.relative(guardRoot, outside);
  const classified = classifyTargets(guardRoot, [insideRelative, outsideRelative]);
  check("the runner keeps a contained target", classified.checked.includes(insideRelative));
  check("the runner refuses an out-of-root target", classified.refused.includes(outsideRelative));
  checkEqual("one refused target fails the containment step", classified.refused.length, 1);
  check(
    "the passing control has no refused targets",
    classifyTargets(guardRoot, [insideRelative]).refused.length === 0,
  );
  const checkpointFile = path.join(guardRoot, "checkpoint.json");
  writeFailuresState(checkpointFile, classified.refused);
  check(
    "a refused target is retained for the next run",
    readFailuresState(checkpointFile).failures.includes(outsideRelative),
  );
  check(
    "a file outside the root is refused as a contained file",
    resolveContainedFile(guardRoot, outside) === null,
  );
  const escape = path.join(guardRoot, "escape");
  symlinkSync(outsideDir, escape, process.platform === "win32" ? "junction" : "dir");
  check("a selective directory link that leaves the root is refused", resolveWithinRoot(guardRoot, escape) === null);
  check(
    "a directory link is not accepted as a contained file",
    resolveContainedFile(guardRoot, escape) === null,
  );
  check(
    "a missing checkpoint path resolves to the nearest ancestor inside the root",
    resolveWithinRoot(guardRoot, nearestExisting(path.join(guardRoot, "missing", "check-fast"))) !== null,
  );
  const outLink = path.join(guardRoot, "out");
  symlinkSync(outsideDir, outLink, process.platform === "win32" ? "junction" : "dir");
  check(
    "a checkpoint whose output directory leaves the root is refused",
    resolveWithinRoot(guardRoot, nearestExisting(path.join(outLink, "check-fast"))) === null,
  );
} finally {
  rmSync(guardRoot, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
}

finish("check_fast");
