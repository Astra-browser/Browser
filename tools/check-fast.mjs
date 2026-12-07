#!/usr/bin/env node
// `check:fast` — the dev-loop tier: the same rules as `bun run --filter
// @astra/frame check`, applied only to the files changed since the merge base
// with origin/main, plus the files that failed the previous run.
//
// This tier never replaces the full gate. It is never wired into CI: `.github/
// workflows/ci-fast.yml` runs the full `@astra/frame check` (typecheck, lint,
// stylelint, prettier, knip, unit tests), so a local narrow run cannot turn CI
// green. Use `check:fast` while iterating; run the full check before a commit
// that touches more than one file, before a PR, and whenever a check here
// cannot express itself per file (knip, vitest, i18n compile).
//
// A changed set that cannot be resolved (detached HEAD, missing base ref) is a
// hard failure, never "check everything" and never "check nothing". The rules
// are unchanged; only the file list shrinks. Previous failures live in
// out/check-fast/failures.json (gitignored), are capped, and are cleared the
// moment a run passes.
//
// Usage:
//   bun run --filter @astra/frame check:fast
//   node tools/check-fast.mjs [--base=<ref>]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChangeSetError,
  MAX_REMEMBERED_FAILURES,
  groupFiles,
  mergeFailures,
  resolveChangedFiles,
} from "./lib/check-fast.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP = join(ROOT, "ui", "app");
const STATE = join(ROOT, "out", "check-fast", "failures.json");
const TEMP_TSCONFIG = join(APP, "tsconfig.check-fast.json");

const BIN = {
  eslint: join(APP, "node_modules", "eslint", "bin", "eslint.js"),
  prettier: join(APP, "node_modules", "prettier", "bin", "prettier.cjs"),
  stylelint: join(APP, "node_modules", "stylelint", "bin", "stylelint.mjs"),
  svelteCheck: join(APP, "node_modules", "svelte-check", "bin", "svelte-check"),
  tsc: join(APP, "node_modules", "typescript", "bin", "tsc6"),
};

function parseArgs(argv) {
  let base;
  for (const arg of argv) {
    if (arg.startsWith("--base=")) base = arg.slice("--base=".length);
  }
  return { base };
}

function readPreviousFailures() {
  try {
    const parsed = JSON.parse(readFileSync(STATE, "utf8"));
    if (!Array.isArray(parsed?.failures)) return [];
    return parsed.failures.filter((file) => typeof file === "string");
  } catch {
    return [];
  }
}

function writeFailures(files) {
  mkdirSync(dirname(STATE), { recursive: true });
  const bounded = files.slice(0, MAX_REMEMBERED_FAILURES);
  writeFileSync(STATE, `${JSON.stringify({ version: 1, failures: bounded }, null, 2)}\n`);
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

function writeSubsetTsconfig(typecheckFiles) {
  const include = new Set(["globals.d.ts", "src/vite-env.d.ts"]);
  for (const file of typecheckFiles) include.add(file.slice("ui/app/".length));
  writeFileSync(
    TEMP_TSCONFIG,
    `${JSON.stringify({ extends: "./tsconfig.json", include: [...include] }, null, 2)}\n`,
  );
}

function typecheckSubset(typecheckFiles) {
  writeSubsetTsconfig(typecheckFiles);
  try {
    return runNode(
      BIN.svelteCheck,
      ["--tsconfig", "./tsconfig.check-fast.json", "--fail-on-warnings"],
      APP,
    );
  } finally {
    unlinkSync(TEMP_TSCONFIG);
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

  const previous = readPreviousFailures();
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
  let failedGroups = 0;
  for (const step of steps) {
    if (step.files.length === 0) continue;
    console.log(`\ncheck-fast: ${step.name} (${step.files.length} file${step.files.length === 1 ? "" : "s"})`);
    const status = step.run();
    if (status !== 0) {
      failedGroups += 1;
      for (const file of step.files) failedFiles.add(file);
      console.error(`check-fast: ${step.name} FAILED`);
    }
  }

  if (failedGroups > 0) {
    writeFailures([...failedFiles]);
    console.error(
      `\ncheck-fast: FAIL (${failedGroups} group${failedGroups === 1 ? "" : "s"}); ` +
        `${failedFiles.size} file${failedFiles.size === 1 ? "" : "s"} remembered for the next run`,
    );
    process.exit(1);
  }

  clearFailures();
  console.log("\ncheck-fast: PASS");
}

main();
