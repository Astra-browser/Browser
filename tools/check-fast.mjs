#!/usr/bin/env node
// `check:fast` — the dev-loop tier: the same rules as `bun run --filter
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
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChangeSetError,
  MAX_REMEMBERED_FAILURES,
  groupFiles,
  mergeFailures,
  rememberFailures,
  resolveChangedFiles,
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

function readPreviousFailures() {
  try {
    const parsed = JSON.parse(readFileSync(STATE, "utf8"));
    const failures = Array.isArray(parsed?.failures)
      ? parsed.failures.filter((file) => typeof file === "string")
      : [];
    return { failures, truncated: parsed?.truncated === true };
  } catch {
    return { failures: [], truncated: false };
  }
}

function writeFailures(files) {
  mkdirSync(dirname(STATE), { recursive: true });
  const unique = [...new Set(files.filter((file) => typeof file === "string" && file))];
  const bounded = rememberFailures(unique);
  const dropped = unique.length - bounded.length;
  const temporary = `${STATE}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(
    temporary,
    `${JSON.stringify({ version: 1, failures: bounded, truncated: dropped > 0 }, null, 2)}\n`,
  );
  renameSync(temporary, STATE);
  return { remembered: bounded, dropped };
}

function clearFailures() {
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
  return files.map((file) => file.slice("ui/app/".length));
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

  const previousState = readPreviousFailures();
  const previous = previousState.failures;
  if (previousState.truncated) {
    console.error(
      "check-fast: WARNING: the previous checkpoint was truncated; some remembered failures were not stored",
    );
  }
  const targets = mergeFailures(previous, resolution.files, {
    exists: (file) => existsSync(join(ROOT, file)),
  });

  console.log(
    `check-fast: ${resolution.files.length} changed since ${resolution.base} ` +
      `(merge-base ${resolution.mergeBase.slice(0, 12)}), ${targets.length} to check` +
      (previous.length ? `, ${previous.length} remembered` : ""),
  );

  if (targets.length === 0) {
    clearFailures();
    console.log("check-fast: PASS (nothing to check)");
    return;
  }

  const groups = groupFiles(targets);
  const steps = [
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
      run: () => runNode(join(ROOT, "tools", "no-any.mjs"), groups.noAny, ROOT),
    },
    {
      name: "corrections",
      files: groups.corrections,
      run: () => runNode(join(ROOT, "tools", "corrections.mjs"), groups.corrections, ROOT),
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
      const checkpoint = writeFailures([...failedFiles, ...pending]);
      if (checkpoint.dropped > 0) {
        console.error(
          `check-fast: checkpoint dropped ${checkpoint.dropped} retr${checkpoint.dropped === 1 ? "y" : "ies"} (cap ${MAX_REMEMBERED_FAILURES})`,
        );
      }
      console.error(`check-fast: ${step.name} FAILED`);
    }
  }

  if (failedGroups > 0) {
    const { remembered, dropped } = writeFailures([...failedFiles]);
    const stored =
      dropped > 0
        ? `${remembered.length} of ${failedFiles.size} failures stored (cap ${MAX_REMEMBERED_FAILURES})`
        : `${failedFiles.size} file${failedFiles.size === 1 ? "" : "s"} remembered for the next run`;
    console.error(
      `\ncheck-fast: FAIL (${failedGroups} group${failedGroups === 1 ? "" : "s"}); ${stored}`,
    );
    process.exit(1);
  }

  clearFailures();
  console.log("\ncheck-fast: PASS");
}

main();
