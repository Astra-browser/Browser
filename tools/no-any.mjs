/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// Correction (ADR-0002): ADR-0001 bans the token `any`, the directive
// `@ts-ignore` and the phrase `as unknown as` in first-party TypeScript. The
// rules are ast-grep rules under `tools/ast-grep/rules` (ADR-0001 group), so a
// type annotation, a generic argument and a Svelte script body are all parsed
// rather than matched as text. This file discovers the UI sources (or only the
// paths given on the command line, which `check:fast` uses) and reports the
// findings; it holds no pattern of its own.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ROOT, scanFiles } from "./ast-grep/scan.mjs";

const SCAN_ROOT = join(ROOT, "ui");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".svelte-kit", "coverage"]);
const EXTENSIONS = new Set([".ts", ".tsx", ".svelte"]);
const GENERATED = new Set([
  "ui/app/src/shared/ipc/bindings.ts",
  "ui/app/src/shared/i18n/messages.d.ts",
  "ui/app/src/shared/i18n/registry.d.ts",
  "ui/app/src/shared/i18n/runtime.d.ts",
  "ui/app/src/shared/i18n/server.d.ts",
]);

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...walk(full));
      continue;
    }
    const dot = entry.name.lastIndexOf(".");
    if (dot !== -1 && EXTENSIONS.has(entry.name.slice(dot))) files.push(full);
  }
  return files;
}

function contained(target) {
  try {
    const real = realpathSync(target);
    const rel = relative(resolve(SCAN_ROOT), real);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)) ? real : null;
  } catch {
    return null;
  }
}

const args = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
let files;
if (args.length) {
  const targets = [];
  for (const arg of args) {
    const real = contained(isAbsolute(arg) ? arg : join(ROOT, arg));
    if (!real) continue;
    const info = statSync(real);
    if (info.isFile()) {
      const dot = real.lastIndexOf(".");
      if (dot !== -1 && EXTENSIONS.has(real.slice(dot))) targets.push(real);
    } else if (info.isDirectory()) {
      targets.push(...walk(real).filter((file) => contained(file) !== null));
    }
  }
  files = targets;
} else {
  files = walk(SCAN_ROOT);
}
files = files.filter((file) => !GENERATED.has(relative(ROOT, file).split(sep).join("/")));
const findings = scanFiles({ files, rules: ["adr-0001-"] });

if (findings.length) {
  console.error(`no-any: FAILED (${findings.length} violation${findings.length === 1 ? "" : "s"})`);
  for (const finding of findings) console.error(`  ${finding.path}:${finding.line}  ${finding.rule}`);
  console.error("Fix the boundary (typed adapter, schema or type guard), not the scan.");
  process.exit(1);
}
console.log("no-any: clean");
