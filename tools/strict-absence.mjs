#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The release/staged bundle may not carry the debug instrument (#120) or a
// Tauri runtime. This is the one scanner the stage audit, the contract suite
// and the release packaging paths all use.
//
//   node tools/strict-absence.mjs <dir> [<dir> ...]
//
// Exit 0 clean, 1 a forbidden token was found or a required path could not be
// inspected, 2 usage. Symlinks are followed because the dist tree links the
// overlay files into place and those links are exactly what `mach package`
// packs. A missing or unreadable root, subtree or file fails the audit; a
// clean verdict only means every required byte was read.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FORBIDDEN_TOKENS = ["ASTRA_STRICT", "__TAURI_INTERNALS__"];

const SKIP_DIRS = new Set([".git", "node_modules", "target"]);

function fail(pathname, error) {
  const reason = error instanceof Error ? error.message : String(error);
  throw new Error(`cannot inspect ${pathname}: ${reason}`);
}

function walk(root, dir, files, seen) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    fail(dir, error);
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, full, files, seen);
      continue;
    }
    if (entry.isFile()) {
      files.push(full);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    let real;
    try {
      real = statSync(full);
    } catch (error) {
      fail(full, error);
    }
    if (real.isDirectory()) {
      let canonical;
      try {
        canonical = realpathSync(full);
      } catch (error) {
        fail(full, error);
      }
      if (!seen.has(canonical)) {
        seen.add(canonical);
        walk(root, full, files, seen);
      }
    } else if (real.isFile()) {
      files.push(full);
    }
  }
}

export function findForbidden(root, tokens = FORBIDDEN_TOKENS) {
  const files = [];
  walk(root, root, files, new Set());
  const hits = [];
  for (const file of files) {
    let data;
    try {
      data = readFileSync(file);
    } catch (error) {
      fail(file, error);
    }
    for (const token of tokens) {
      if (data.includes(token)) {
        hits.push({ file: path.relative(root, file), token });
      }
    }
  }
  return hits;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const roots = process.argv.slice(2);
  if (roots.length === 0) {
    console.error("strict-absence: usage: node tools/strict-absence.mjs <dir> [<dir> ...]");
    process.exit(2);
  }
  let failed = false;
  for (const root of roots) {
    try {
      const hits = findForbidden(root);
      if (hits.length === 0) {
        console.log(`strict-absence: clean (${root})`);
        continue;
      }
      failed = true;
      for (const hit of hits.slice(0, 20)) {
        console.error(`strict-absence: ${path.join(root, hit.file)}: ${hit.token}`);
      }
      if (hits.length > 20) console.error(`strict-absence: ... ${hits.length - 20} more`);
    } catch (error) {
      failed = true;
      console.error(
        `strict-absence: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  process.exit(failed ? 1 : 0);
}
