#!/usr/bin/env node
// Worktree lifecycle for a disk-tight machine.
//
//   node tools/worktree.mjs create <path> <branch> [--base <ref>] [--share <rel>]
//   node tools/worktree.mjs remove <path> [--force]
//   node tools/worktree.mjs guard [--base <ref>] [--min-free-gb 15] [--json]
//
// create links every heavy, already-built tree with a junction (Windows) or
// directory symlink (POSIX) instead of copying or rebuilding it. remove deletes
// the worktree (never the branch) and its build output. guard fails when a
// merged worktree is still on disk, a registration dangles, a shareable tree is
// a real copy, or free space is below the floor. See D-82.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

const IS_WIN = process.platform === "win32";
const SHARED = ["node_modules", "ui/app/node_modules", "engine"];
const BUILD_OUTPUT = ["out", "dist", "target", "crates/target", "ui/app/.svelte-kit", "ui/app/build"];
const MERGED_SHARED = new Set(["node_modules", "engine", "ui/app/node_modules"]);

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitOk(args, cwd) {
  try {
    git(args, cwd);
    return true;
  } catch {
    return false;
  }
}

function die(message) {
  console.error(`worktree: ${message}`);
  process.exit(1);
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function repoRoot() {
  return resolve(git(["rev-parse", "--show-toplevel"]));
}

function parseFlags(argv) {
  const flags = { positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base") flags.base = argv[++i];
    else if (arg === "--min-free-gb") flags.minFreeGb = Number(argv[++i]);
    else if (arg === "--share") (flags.share ??= []).push(argv[++i]);
    else if (arg === "--force") flags.force = true;
    else if (arg === "--json") flags.json = true;
    else if (arg.startsWith("--")) die(`unknown flag ${arg}`);
    else flags.positional.push(arg);
  }
  return flags;
}

function linkShared(root, worktree, relatives) {
  for (const rel of relatives) {
    const source = join(root, rel);
    const link = join(worktree, rel);
    if (!existsSync(source) || existsSync(link)) continue;
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(source, link, IS_WIN ? "junction" : "dir");
    console.log(`linked ${rel} -> ${source}`);
  }
}

function create(flags) {
  const [path, branch] = flags.positional;
  if (!path || !branch) die("usage: create <path> <branch> [--base <ref>]");
  const target = resolve(path);
  const root = repoRoot();
  if (existsSync(target)) die(`${target} already exists`);
  const branchExists = gitOk(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root);
  if (branchExists) git(["worktree", "add", target, branch], root);
  else {
    const base = flags.base ?? "integration/d66-queue";
    if (!gitOk(["rev-parse", "--verify", "--quiet", base], root)) die(`base ${base} does not exist`);
    git(["worktree", "add", "-b", branch, target, base], root);
  }
  linkShared(root, target, [...SHARED, ...(flags.share ?? [])]);
  console.log(`worktree ${target} on ${branch}; shared trees linked, nothing rebuilt`);
}

function remove(flags) {
  const [path] = flags.positional;
  if (!path) die("usage: remove <path> [--force]");
  const target = resolve(path);
  const root = repoRoot();
  if (target === root) die("refusing to remove the main checkout");
  const registered = git(["worktree", "list", "--porcelain"], root)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => resolve(line.slice("worktree ".length)));
  if (!registered.includes(target)) {
    git(["worktree", "prune"], root);
    if (existsSync(target)) rmTree(target);
    console.log(`not registered; pruned and removed ${target}`);
    return;
  }
  if (existsSync(target)) {
    for (const rel of BUILD_OUTPUT) {
      const output = join(target, rel);
      if (existsSync(output) && !isLink(output)) rmTree(output);
    }
    const dirty = git(["-C", target, "status", "--porcelain"], root);
    if (dirty && !flags.force) {
      console.error(dirty);
      die(`${target} has uncommitted work; commit it, or pass --force after saving a patch`);
    }
  }
  git(["worktree", "remove", ...(flags.force ? ["--force"] : []), target], root);
  if (existsSync(target)) rmTree(target);
  git(["worktree", "prune"], root);
  console.log(`removed ${target}; branch kept`);
}

function linksUnder(path) {
  const found = [];
  const stack = [path];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(dir, entry.name);
      if (isLink(child)) found.push(child);
      else if (entry.isDirectory()) stack.push(child);
    }
  }
  return found;
}

function rmTree(path) {
  // Remove every junction/symlink first so the recursive delete below can only
  // ever walk the worktree's own tree, never a shared one it points at.
  for (const link of linksUnder(path)) {
    try {
      rmSync(link, { recursive: false, force: true });
    } catch {
      rmSync(link, { force: true });
    }
  }
  rmSync(path, { recursive: true, force: true });
}

function freeGb(path) {
  let probe = resolve(path);
  while (probe && !existsSync(probe)) probe = dirname(probe);
  try {
    const stats = statfsSync(probe);
    return (stats.bavail * stats.bsize) / 1024 ** 3;
  } catch {
    return Number.NaN;
  }
}

function guard(flags) {
  const root = repoRoot();
  const base = flags.base ?? (gitOk(["rev-parse", "--verify", "--quiet", "integration/d66-queue"], root) ? "integration/d66-queue" : "main");
  const minFree = Number.isFinite(flags.minFreeGb) ? flags.minFreeGb : 15;
  const entries = [];
  let current = null;
  for (const line of git(["worktree", "list", "--porcelain"], root).split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { path: resolve(line.slice(9)), branch: null, prunable: false };
      entries.push(current);
    } else if (current && line.startsWith("branch ")) current.branch = line.slice(7).replace("refs/heads/", "");
    else if (current && line.startsWith("prunable")) current.prunable = true;
  }

  const violations = [];
  const warnings = [];
  const rows = [];
  for (const entry of entries) {
    const isMain = entry.path === root;
    const exists = existsSync(entry.path);
    const head = exists ? git(["rev-parse", "HEAD"], entry.path) : null;
    const merged = head ? gitOk(["merge-base", "--is-ancestor", head, base], root) : false;
    const heavy = [];
    if (exists && !isMain) {
      for (const rel of MERGED_SHARED) {
        const candidate = join(entry.path, rel);
        if (existsSync(candidate) && !isLink(candidate)) heavy.push(rel);
      }
    }
    rows.push({ path: entry.path, branch: entry.branch, exists, merged, heavy, prunable: entry.prunable });
    if (!isMain && entry.prunable) violations.push(`${entry.path}: registered but missing; run git worktree prune`);
    if (!isMain && !exists) violations.push(`${entry.path}: directory is gone but the worktree is still registered; run git worktree prune`);
    if (!isMain && merged) violations.push(`${entry.path}: branch ${entry.branch} is merged into ${base}; delete the worktree (node tools/worktree.mjs remove "${entry.path}")`);
    if (heavy.length) violations.push(`${entry.path}: ${heavy.join(", ")} are real copies; share them instead of rebuilding`);
  }

  const volumes = new Map();
  for (const row of rows) {
    if (!row.exists) continue;
    const volume = row.path.slice(0, 2).toUpperCase();
    volumes.set(volume, Math.min(volumes.get(volume) ?? Infinity, freeGb(row.path)));
  }
  const repoFree = freeGb(root);
  for (const [volume, free] of volumes) {
    if (Number.isFinite(free) && free < minFree) violations.push(`${volume} has ${free.toFixed(1)} GB free; floor is ${minFree} GB`);
  }

  const scratch = join(root, ".scratch");
  if (existsSync(scratch)) {
    for (const entry of readdirSync(scratch, { withFileTypes: true })) {
      const candidate = join(scratch, entry.name);
      if (isLink(candidate)) continue;
      let ageDays;
      try {
        ageDays = (Date.now() - statSync(candidate).mtimeMs) / 86400000;
      } catch {
        continue;
      }
      if (ageDays > 14) warnings.push(`${candidate}: scratch untouched for ${ageDays.toFixed(0)} days`);
    }
  }
  for (const name of readdirSync(tmpdir())) {
    if (!/^(astra|security-f|t3-)/i.test(name)) continue;
    const candidate = join(tmpdir(), name);
    try {
      const ageDays = (Date.now() - statSync(candidate).mtimeMs) / 86400000;
      if (ageDays > 3) warnings.push(`${candidate}: temp entry untouched for ${ageDays.toFixed(0)} days`);
    } catch {
      /* vanished while listing */
    }
  }

  if (flags.json) {
    console.log(JSON.stringify({ base, minFreeGb: minFree, rows, violations, warnings }, null, 2));
  } else {
    console.log(`base ${base} | free ${repoFree.toFixed(1)} GB | floor ${minFree} GB`);
    for (const row of rows) {
      const state = row.path === root ? "main checkout" : !row.exists ? "missing" : row.merged ? "MERGED - delete it" : "active";
      console.log(`  ${row.path}  [${row.branch ?? "-"}]  ${state}${row.heavy.length ? `  unshared: ${row.heavy.join(",")}` : ""}`);
    }
    for (const warning of warnings) console.log(`  warn  ${warning}`);
    for (const violation of violations) console.log(`  FAIL  ${violation}`);
  }
  if (violations.length) process.exit(1);
  console.log("guard: clean");
}

const [verb, ...rest] = process.argv.slice(2);
const flags = parseFlags(rest);
if (verb === "create") create(flags);
else if (verb === "remove") remove(flags);
else if (verb === "guard") guard(flags);
else die("usage: worktree.mjs <create|remove|guard> ...");
