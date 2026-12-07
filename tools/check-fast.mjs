#!/usr/bin/env node
// `check:fast` â€” the dev-loop tier: the same rules as `bun run --filter
// @astra/frame check`, applied only to the files changed since the merge base
// with `origin/main` (or local `main` when there is no remote), plus the files
// that failed the previous run.
//
// This tier never replaces the full gate. It is never wired into CI; the full
// `@astra/frame check` (typecheck, lint, stylelint, prettier, knip, unit tests)
// is not a CI job yet: it runs through tools/perf/full-suite.sh|.ps1 and must
// be run manually before a PR. A local narrow run can therefore never turn CI
// green. Use `check:fast` while iterating; run the full check before a commit
// that touches more than one file, before a PR, and whenever a check here
// cannot express itself per file (knip, vitest, i18n compile).
//
// A changed set that cannot be resolved (detached HEAD, missing base ref) is a
// hard failure, never "check everything" and never "check nothing". The rules
// are unchanged; only the file list shrinks. Previous failures live in
// out/check-fast/failures.json (gitignored), are capped only when stored, and
// are cleared the moment a run passes.
//
// Usage:
//   bun run --filter @astra/frame check:fast
//   node tools/check-fast.mjs [--base=<ref>]     # or CHECK_FAST_BASE=<ref>
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChangeSetError,
  MAX_REMEMBERED_FAILURES,
  fileOperand,
  groupFiles,
  mergeFailures,
  nearestExisting,
  readFailuresState,
  resolveChangedFiles,
  resolveContainedFile,
  resolveWithinRoot,
  truncationWarning,
  writeFailuresState,
} from "./lib/check-fast.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP = join(ROOT, "ui", "app");
const STATE = join(ROOT, "out", "check-fast", "failures.json");

const BIN = {
  eslint: join(APP, "node_modules", "eslint", "bin", "eslint.js"),
  prettier: join(APP, "node_modules", "prettier", "bin", "prettier.cjs"),
  stylelint: join(APP, "node_modules", "stylelint", "bin", "stylelint.mjs"),
  svelteCheck: join(APP, "node_modules", "svelte-check", "bin", "svelte-check"),
  tsc: join(APP, "node_modules", "typescript", "bin", "tsc6"),
};

function parseArgs(argv) {
  let base = process.env.CHECK_FAST_BASE || undefined;
  for (const arg of argv) {
    if (arg.startsWith("--base=")) base = arg.slice("--base=".length);
  }
  return { base };
}

function checkpointGuard() {
  const probe = nearestExisting(dirname(STATE));
  if (!resolveWithinRoot(ROOT, probe)) {
    console.error(`check-fast: refusing checkpoint outside the checkout: ${STATE}`);
    process.exit(1);
  }
}

function checkpointFileGuard() {
  if (existsSync(STATE) && !resolveContainedFile(ROOT, STATE)) {
    console.error(`check-fast: refusing checkpoint file outside the checkout: ${STATE}`);
    process.exit(1);
  }
}

function readCheckpoint() {
  checkpointGuard();
  checkpointFileGuard();
  const state = readFailuresState(STATE);
  if (state.error) {
    console.error(`check-fast: cannot read checkpoint ${STATE}; refusing to pass or replace it`);
    process.exit(1);
  }
  return state;
}

function writeCheckpoint(files) {
  checkpointGuard();
  checkpointFileGuard();
  return writeFailuresState(STATE, files);
}

function clearCheckpoint() {
  checkpointGuard();
  checkpointFileGuard();
  rmSync(STATE, { force: true });
}

function runNode(script, args, cwd) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) {
    console.error(`check-fast: cannot run ${script}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

function appRelative(files) {
  return files.map((file) => fileOperand(file.slice("ui/app/".length)));
}

function typecheckSubset(typecheckFiles) {
  const temporary = join(APP, `tsconfig.check-fast.${process.pid}.${randomUUID()}.json`);
  const include = new Set(["globals.d.ts", "src/vite-env.d.ts"]);
  for (const file of typecheckFiles) include.add(file.slice("ui/app/".length));
  writeFileSync(
    temporary,
    `${JSON.stringify({ extends: "./tsconfig.json", include: [...include] }, null, 2)}\n`,
  );
  try {
    return runNode(
      BIN.svelteCheck,
      ["--tsconfig", `./${basename(temporary)}`, "--fail-on-warnings"],
      APP,
    );
  } finally {
    unlinkSync(temporary);
  }
}

function main() {
  const { base } = parseArgs(process.argv.slice(2));
  for (const [name, path] of Object.entries(BIN)) {
    if (!existsSync(path)) {
      console.error(
        `check-fast: ${name} is not installed (${path}); run \`bun install\` in ui/ first`,
      );
      process.exit(1);
    }
  }

  let resolution;
  try {
    resolution = resolveChangedFiles({ cwd: ROOT, base });
  } catch (error) {
    if (error instanceof ChangeSetError) {
      console.error(`check-fast: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  const previousState = readCheckpoint();
  const previous = previousState.failures;
  const warning = truncationWarning(previousState.truncated);
  if (warning) console.error(warning);
  const targets = mergeFailures(previous, resolution.files, {
    exists: (file) => existsSync(join(ROOT, file)),
  });

  console.log(
    `check-fast: ${resolution.files.length} changed since ${resolution.base} ` +
      `(merge-base ${resolution.mergeBase.slice(0, 12)}), ${targets.length} to check` +
      (previous.length ? `, ${previous.length} remembered` : ""),
  );

  if (targets.length === 0) {
    clearCheckpoint();
    console.log("check-fast: PASS (nothing to check)");
    return;
  }

  const groups = groupFiles(targets);
  const refusedTargets = targets.filter(
    (file) => resolveContainedFile(ROOT, join(ROOT, file)) === null,
  );
  const correctionsFiles = groups.corrections.filter(
    (file) => resolveContainedFile(ROOT, join(ROOT, file)) !== null,
  );
  const steps = [
    {
      name: "containment",
      files: refusedTargets,
      run: () => {
        console.error(
          `check-fast: refusing targets that are not contained regular files: ${refusedTargets.join(", ")}`,
        );
        return 1;
      },
    },
    {
      name: "typecheck",
      files: groups.typecheck,
      run: () => typecheckSubset(groups.typecheck),
    },
    {
      name: "typecheck:node",
      files: groups.nodeTypecheck,
      run: () => runNode(BIN.tsc, ["--project", "tsconfig.node.json"], APP),
    },
    {
      name: "eslint",
      files: groups.eslint,
      run: () =>
        runNode(
          BIN.eslint,
          ["--no-warn-ignored", "--max-warnings", "0", ...appRelative(groups.eslint)],
          APP,
        ),
    },
    {
      name: "stylelint",
      files: groups.stylelint,
      run: () => runNode(BIN.stylelint, appRelative(groups.stylelint), APP),
    },
    {
      name: "prettier",
      files: groups.prettier,
      run: () => runNode(BIN.prettier, ["--check", ...appRelative(groups.prettier)], APP),
    },
    {
      name: "no-any",
      files: groups.noAny,
      run: () => runNode(join(ROOT, "tools", "no-any.mjs"), groups.noAny.map(fileOperand), ROOT),
    },
    {
      name: "corrections",
      files: correctionsFiles,
      run: () =>
        runNode(join(ROOT, "tools", "corrections.mjs"), correctionsFiles.map(fileOperand), ROOT),
    },
  ];

  const failedFiles = new Set();
  const pending = new Set(previous);
  let failedGroups = 0;
  for (const step of steps) {
    if (step.files.length === 0) continue;
    console.log(`\ncheck-fast: ${step.name} (${step.files.length} file${step.files.length === 1 ? "" : "s"})`);
    const status = step.run();
    for (const file of step.files) pending.delete(file);
    if (status !== 0) {
      failedGroups += 1;
      for (const file of step.files) failedFiles.add(file);
      const checkpoint = writeCheckpoint([...failedFiles, ...pending]);
      if (checkpoint.dropped > 0) {
        console.error(
          `check-fast: checkpoint dropped ${checkpoint.dropped} retr${checkpoint.dropped === 1 ? "y" : "ies"} (cap ${MAX_REMEMBERED_FAILURES})`,
        );
      }
      console.error(`check-fast: ${step.name} FAILED`);
    }
  }

  if (failedGroups > 0) {
    const { remembered, dropped } = writeCheckpoint([...failedFiles]);
    const stored =
      dropped > 0
        ? `${remembered.length} of ${failedFiles.size} failures stored (cap ${MAX_REMEMBERED_FAILURES})`
        : `${failedFiles.size} file${failedFiles.size === 1 ? "" : "s"} remembered for the next run`;
    console.error(
      `\ncheck-fast: FAIL (${failedGroups} group${failedGroups === 1 ? "" : "s"}); ${stored}`,
    );
    process.exit(1);
  }

  clearCheckpoint();
  console.log("\ncheck-fast: PASS");
}

main();
