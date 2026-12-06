#!/usr/bin/env node
// Regression check for a stale `faster/install_dist_bin` (ADR-0002).
//
// Encodes issue #61: a UI rebuild changes the hashed asset names in
// `overlay/astra/chrome/app`, `forge overlay` stages them into
// `engine/astra`, but `mach build faster` can keep an install manifest from a
// previous backend run. Make then recurses into a directory that no longer
// exists and fails on an unrelated path.
//
// The check is pure file inspection: every `chrome/astra/app/**` source the
// manifest names must exist, and the app-asset set must match what `jar.mn`
// registers. A stale manifest fails; a regenerated one passes.
//
// Usage:
//   node tools/build/faster-manifest-check.mjs [--self-test]
//   ASTRA_OBJDIR=... node tools/build/faster-manifest-check.mjs
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEP = "\u001f";
const APP_DEST = "chrome/astra/content/astra/app/";

export function parseManifest(text) {
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split(SEP);
    if (parts.length < 3) continue;
    records.push({ kind: parts[0], dest: parts[1], src: parts[2] });
  }
  return records;
}

function walk(dir, base = "", out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(join(dir, entry.name), rel, out);
    else out.push(rel);
  }
  return out;
}

export function jarAppFiles(jarText) {
  const begin = jarText.indexOf("# BEGIN CHROME APP");
  const end = jarText.indexOf("# END CHROME APP");
  if (begin === -1 || end === -1 || end < begin) throw new Error("jar.mn CHROME APP block missing");
  const files = new Set();
  for (const line of jarText.slice(begin, end).split("\n")) {
    const match = /^\s*content\/astra\/app\/(\S+)\s+\(chrome\/app\/(\S+)\)\s*$/.exec(line);
    if (match) files.add(match[1]);
  }
  return files;
}

export function checkManifest({ manifest, appDir, jarText, exists = existsSync, files }) {
  const problems = [];
  const appFiles = new Set(files ?? walk(appDir));
  const jarFiles = jarAppFiles(jarText);
  const manifestApp = new Set();
  for (const record of manifest) {
    if (!record.dest.startsWith(APP_DEST)) continue;
    manifestApp.add(record.dest.slice(APP_DEST.length));
    if (!exists(record.src)) problems.push(`missing source: ${record.src} (installs ${record.dest})`);
  }
  for (const file of manifestApp) {
    if (!appFiles.has(file)) problems.push(`manifest installs ${file}, not present in the staged app`);
  }
  for (const file of appFiles) {
    if (!manifestApp.has(file)) problems.push(`staged app has ${file}, absent from the install manifest`);
  }
  for (const file of jarFiles) {
    if (!appFiles.has(file)) problems.push(`jar.mn registers ${file}, absent from the staged app`);
  }
  for (const file of appFiles) {
    if (!jarFiles.has(file)) problems.push(`staged app has ${file}, unregistered in jar.mn`);
  }
  return [...new Set(problems)];
}

function objdirFromMozconfig(root) {
  if (process.env.ASTRA_OBJDIR) return resolve(process.env.ASTRA_OBJDIR);
  const engine = join(root, "engine");
  const name = process.platform === "win32" ? "mozconfig.windows" : "mozconfig.linux";
  const path = join(root, "out", name);
  if (!existsSync(path)) return null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*mk_add_options\s+MOZ_OBJDIR=(.+)\s*$/.exec(line);
    if (match) {
      // Generated mozconfigs keep the placeholder; relative paths are
      // relative to the engine source, not the caller's working directory.
      return resolve(engine, match[1].trim().replaceAll("@TOPSRCDIR@", engine));
    }
  }
  return null;
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "astra-manifest-check-"));
  try {
    const appDir = join(dir, "app");
    mkdirSync(join(appDir, "assets"), { recursive: true });
    writeFileSync(join(appDir, "assets/a.js"), "export {};\n");
    const jarText = [
      "# BEGIN CHROME APP",
      "  content/astra/app/assets/a.js (chrome/app/assets/a.js)",
      "# END CHROME APP",
    ].join("\n");
    const clean = checkManifest({
      manifest: parseManifest(`1${SEP}${APP_DEST}assets/a.js${SEP}${join(appDir, "assets/a.js")}\n`),
      appDir,
      jarText,
    });
    const stale = checkManifest({
      manifest: parseManifest(
        `1${SEP}${APP_DEST}assets/old-HASH.js${SEP}${join(appDir, "assets/old-HASH.js")}\n`,
      ),
      appDir,
      jarText,
    });
    const mozRoot = join(dir, "repo");
    mkdirSync(join(mozRoot, "out"), { recursive: true });
    for (const name of ["mozconfig.windows", "mozconfig.linux"]) {
      writeFileSync(
        join(mozRoot, "out", name),
        "mk_add_options MOZ_OBJDIR=@TOPSRCDIR@/obj-astra-test\n",
      );
    }
    const resolvedObjdir = objdirFromMozconfig(mozRoot);
    const expectedObjdir = join(mozRoot, "engine", "obj-astra-test");
    const objdirOk = resolvedObjdir === expectedObjdir;
    const ok = clean.length === 0 && stale.length > 0 && objdirOk;
    console.log(
      `${ok ? "PASS" : "FAIL"} self-test: clean=${clean.length} stale=${stale.length} ` +
        `objdir=${resolvedObjdir}`,
    );
    return ok ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const args = new Set(process.argv.slice(2));
if (args.has("--self-test")) process.exit(selfTest());

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const objdir = objdirFromMozconfig(root);
if (!objdir) {
  console.log("SKIP: no objdir configured (run forge config --os <os>)");
  process.exit(2);
}
const manifestPath = join(objdir, "faster", "install_dist_bin");
const appDir = join(root, "engine", "astra", "chrome", "app");
const jarPath = join(root, "engine", "astra", "jar.mn");
for (const [label, path] of [
  ["install manifest", manifestPath],
  ["staged app", appDir],
  ["jar.mn", jarPath],
]) {
  if (!existsSync(path)) {
    console.log(`SKIP: ${label} absent at ${path}`);
    process.exit(2);
  }
}

const problems = checkManifest({
  manifest: parseManifest(readFileSync(manifestPath, "utf8")),
  appDir,
  jarText: readFileSync(jarPath, "utf8"),
});
if (problems.length) {
  console.error(`FAIL: faster install manifest is stale (${problems.length} problem(s))`);
  for (const problem of problems.slice(0, 20)) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log("PASS: faster install manifest matches the staged app and every source exists");
