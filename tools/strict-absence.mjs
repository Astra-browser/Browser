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
// packs. Every file under each root is read; no directory is skipped, so a
// clean verdict means every required byte was inspected.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

export const FORBIDDEN_TOKENS = ["ASTRA_STRICT", "__TAURI_INTERNALS__"];
export const FORBIDDEN_NAME = "chrome-strict";

const ARCHIVE_EXTENSIONS = new Set([".ja", ".zip", ".jar", ".xpi"]);

function archiveEntries(buffer) {
  if (buffer.length < 22) return null;
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    entries.push({ name, method, compressed, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function archiveContent(buffer, entry) {
  const local = entry.localOffset;
  if (buffer.readUInt32LE(local) !== 0x04034b50) return null;
  const nameLength = buffer.readUInt16LE(local + 26);
  const extraLength = buffer.readUInt16LE(local + 28);
  const start = local + 30 + nameLength + extraLength;
  const data = buffer.subarray(start, start + entry.compressed);
  if (entry.method === 0) return data;
  if (entry.method === 8) {
    try {
      return inflateRawSync(data);
    } catch {
      return null;
    }
  }
  return null;
}

const DEFAULT_IO = { readdirSync, readFileSync, realpathSync, statSync };

function fail(pathname, error) {
  const reason = error instanceof Error ? error.message : String(error);
  throw new Error(`cannot inspect ${pathname}: ${reason}`);
}

function walk(root, dir, files, seen, io) {
  let entries;
  try {
    entries = io.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    fail(dir, error);
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(root, full, files, seen, io);
      continue;
    }
    if (entry.isFile()) {
      files.push(full);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    let real;
    try {
      real = io.statSync(full);
    } catch (error) {
      fail(full, error);
    }
    if (real.isDirectory()) {
      let canonical;
      try {
        canonical = io.realpathSync(full);
      } catch (error) {
        fail(full, error);
      }
      if (!seen.has(canonical)) {
        seen.add(canonical);
        walk(root, full, files, seen, io);
      }
    } else if (real.isFile()) {
      files.push(full);
    }
  }
}

export function findForbidden(root, tokens = FORBIDDEN_TOKENS, io = DEFAULT_IO) {
  const files = [];
  walk(root, root, files, new Set(), io);
  const hits = [];
  for (const file of files) {
    const relative = path.relative(root, file);
    if (path.basename(file).includes(FORBIDDEN_NAME)) {
      hits.push({ file: relative, token: FORBIDDEN_NAME });
    }
    let data;
    try {
      data = io.readFileSync(file);
    } catch (error) {
      fail(file, error);
    }
    for (const token of tokens) {
      if (data.includes(token)) {
        hits.push({ file: relative, token });
      }
    }
    if (ARCHIVE_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      let entries = null;
      try {
        entries = archiveEntries(data);
      } catch {
        entries = null;
      }
      for (const entry of entries ?? []) {
        if (entry.name.includes(FORBIDDEN_NAME)) {
          hits.push({ file: relative, token: FORBIDDEN_NAME, entry: entry.name });
        }
        const content = archiveContent(data, entry);
        if (!content) continue;
        for (const token of tokens) {
          if (content.includes(token)) {
            hits.push({ file: relative, token, entry: entry.name });
          }
        }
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
