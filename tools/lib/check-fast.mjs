/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pure helpers for `check:fast` (tools/check-fast.mjs): work out which files a
// dev-loop run must check, carry the previous run's failures forward, and map
// files onto the tools that can accept a file list. Kept separate from the CLI
// so tests/contract/check_fast.mjs can exercise them without spawning tools.
//
// A changed set that cannot be resolved is an error, never an empty set: an
// empty set would report PASS while checking nothing.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/** A changed set that cannot be computed (detached HEAD, missing base ref). */
export class ChangeSetError extends Error {}

/** Run one git command. Injected in tests; the CLI uses the real binary. */
export function defaultRun(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function gitOrThrow(run, cwd, args, reason) {
  const result = run(args, cwd);
  if (result.status !== 0) {
    const detail = result.stderr.trim();
    throw new ChangeSetError(
      `${reason}: git ${args.join(" ")} failed${detail ? ` (${detail})` : ""}`,
    );
  }
  return result.stdout;
}

/** The branch the fast tier diffs from: origin/main, else main, else an error. */
export function resolveBaseRef(run, cwd) {
  for (const candidate of ["origin/main", "main"]) {
    const result = run(["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], cwd);
    if (result.status === 0) return candidate;
  }
  throw new ChangeSetError(
    "no base ref: neither origin/main nor main resolves; set CHECK_FAST_BASE to a real ref",
  );
}

/**
 * Files touched since the merge base with `base`, plus untracked files.
 * Throws ChangeSetError when the set cannot be computed.
 */
export function resolveChangedFiles({ cwd, base, run = defaultRun }) {
  const branch = run(["symbolic-ref", "-q", "--short", "HEAD"], cwd);
  if (branch.status !== 0 || !branch.stdout.trim()) {
    throw new ChangeSetError(
      "detached HEAD: the fast tier needs a branch to diff against; check out a branch",
    );
  }
  const baseRef = base || resolveBaseRef(run, cwd);
  gitOrThrow(
    run,
    cwd,
    ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`],
    `missing base ref ${baseRef}`,
  );
  const mergeBase = gitOrThrow(
    run,
    cwd,
    ["merge-base", baseRef, "HEAD"],
    `no merge base with ${baseRef}`,
  ).trim();
  const tracked = gitOrThrow(
    run,
    cwd,
    ["diff", "--name-only", "-z", "--diff-filter=ACMRT", mergeBase, "--"],
    "changed-file diff failed",
  );
  const untracked = gitOrThrow(
    run,
    cwd,
    ["ls-files", "-z", "--others", "--exclude-standard", "--"],
    "untracked-file listing failed",
  );
  const files = new Set();
  for (const file of [...tracked.split("\0"), ...untracked.split("\0")]) {
    if (file) files.add(file);
  }
  return {
    branch: branch.stdout.trim(),
    base: baseRef,
    mergeBase,
    files: [...files].sort(),
  };
}

/** Upper bound on remembered failures, so the state file cannot grow forever. */
export const MAX_REMEMBERED_FAILURES = 500;

/**
 * Changed files plus the previous run's failures, in that order, deduped and
 * limited to files that still exist. Every changed file is kept: the run must
 * never omit a file because of the remembered-failure budget.
 */
export function mergeFailures(previous, changed, { exists } = {}) {
  const kept = [];
  const seen = new Set();
  for (const file of [...changed, ...previous]) {
    const path = typeof file === "string" ? file : "";
    if (!path || seen.has(path)) continue;
    if (exists && !exists(path)) continue;
    seen.add(path);
    kept.push(path);
  }
  return kept;
}

/** The stored failure list, capped so the state file cannot grow forever. */
export function rememberFailures(files, { max = MAX_REMEMBERED_FAILURES } = {}) {
  const kept = [];
  const seen = new Set();
  for (const file of files) {
    const path = typeof file === "string" ? file : "";
    if (!path || seen.has(path)) continue;
    seen.add(path);
    kept.push(path);
    if (kept.length >= max) break;
  }
  return kept;
}

/** Read the checkpoint; `truncated` records that the store cap dropped retries. */
export function readFailuresState(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const missing = error?.code === "ENOENT";
    return { failures: [], truncated: false, missing, error: !missing };
  }
  try {
    const parsed = JSON.parse(text);
    const failures = Array.isArray(parsed?.failures)
      ? parsed.failures.filter((entry) => typeof entry === "string" && entry)
      : [];
    return { failures, truncated: parsed?.truncated === true, missing: false, error: false };
  } catch {
    return { failures: [], truncated: false, missing: false, error: true };
  }
}

/**
 * Publish the checkpoint by writing a unique temporary file in the same
 * directory and renaming it over the target, so a concurrent reader never sees
 * a partial list.
 */
export function writeFailuresState(file, files) {
  mkdirSync(dirname(file), { recursive: true });
  const unique = [...new Set(files.filter((entry) => typeof entry === "string" && entry))];
  const remembered = rememberFailures(unique);
  const dropped = unique.length - remembered.length;
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(
    temporary,
    `${JSON.stringify({ version: 1, failures: remembered, truncated: dropped > 0 }, null, 2)}\n`,
  );
  renameSync(temporary, file);
  return { remembered, dropped };
}

/** The next-run warning when the checkpoint lost retries to the cap. */
export function truncationWarning(truncated) {
  return truncated
    ? "check-fast: WARNING: the previous checkpoint was truncated; some remembered failures were not stored"
    : "";
}

/** The real path of `target` when it is inside `root`, else `null`. */
export function resolveWithinRoot(root, target) {
  let realRoot;
  let realTarget;
  try {
    realRoot = realpathSync(root);
    realTarget = realpathSync(target);
  } catch {
    return null;
  }
  const inside = relative(realRoot, realTarget);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  return realTarget;
}

/** Prefix a relative path so a tool reads it as a file operand, not an option. */
export function fileOperand(file) {
  return file.startsWith("./") ? file : `./${file}`;
}

/** Split targets into contained regular files and everything the runner must refuse. */
export function classifyTargets(root, files) {
  const checked = [];
  const refused = [];
  for (const file of files) {
    if (resolveContainedFile(root, join(root, file))) checked.push(file);
    else refused.push(file);
  }
  return { checked, refused };
}

/** The real path of `target` when it is a regular file inside `root`, else `null`. */
export function resolveContainedFile(root, target) {
  const real = resolveWithinRoot(root, target);
  if (!real) return null;
  try {
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

/** The nearest ancestor of `target` that exists (the target itself when it does). */
export function nearestExisting(target) {
  let probe = target;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return probe;
    probe = parent;
  }
  return probe;
}

const ESLINT_EXT = /\.(?:js|mjs|cjs|ts|tsx|svelte)$/;
const STYLE_EXT = /\.(?:css|svelte)$/;
const PRETTIER_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|svelte|css|json|md|html|ya?ml)$/;
const ANY_EXT = /\.(?:ts|tsx|svelte)$/;
const CORRECTION_EXT = /\.(?:ts|tsx|mjs|js|cjs|svelte|css|rs|py|sh|ps1)$/;

/** Map repository-relative paths onto the tool buckets that accept a file list. */
export function groupFiles(files) {
  const inApp = (file) => file.startsWith("ui/app/");
  const inAppSrc = (file) => file.startsWith("ui/app/src/");
  return {
    typecheck: files.filter((file) => inAppSrc(file) && ANY_EXT.test(file)),
    nodeTypecheck: files.filter((file) => /^ui\/app\/[^/]+\.ts$/.test(file)),
    eslint: files.filter((file) => inApp(file) && ESLINT_EXT.test(file)),
    stylelint: files.filter((file) => inAppSrc(file) && STYLE_EXT.test(file)),
    prettier: files.filter((file) => inApp(file) && PRETTIER_EXT.test(file)),
    noAny: files.filter((file) => file.startsWith("ui/") && ANY_EXT.test(file)),
    corrections: files.filter((file) => CORRECTION_EXT.test(file)),
  };
}
