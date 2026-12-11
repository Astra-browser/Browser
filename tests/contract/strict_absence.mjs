#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The release bundle must not carry the debug instrument (#120). This is the
// check the claim "debug only" rests on: a token in the staged chrome bundle
// fails, and the stage writer refuses to produce one without the build flag.
//
// The hashed app bundle is git-ignored and absent in a fresh checkout, so the
// suite scans whatever is staged (the tracked files always, the generated
// bundle when a build exists). The stage audit is the same check at the point
// the bundle is produced.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { FORBIDDEN_NAME, findForbidden } from "../../tools/strict-absence.mjs";
import { check, finish } from "./lib/harness.mjs";

const BUNDLE = path.join("overlay", "astra", "chrome");
const APP = path.join(BUNDLE, "app");
const STRICT_TOKEN = "ASTRA_STRICT";
const TAURI_TOKEN = "__TAURI_INTERNALS__";

function filesUnder(root) {
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function deflatedZip(name, text) {
  const nameBytes = Buffer.from(name);
  const raw = Buffer.from(text);
  const data = deflateRawSync(raw);
  const crc = crc32(raw);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBytes.length, 12);
  eocd.writeUInt32LE(local.length + nameBytes.length + data.length, 16);
  return Buffer.concat([local, nameBytes, data, central, nameBytes, eocd]);
}

check("the staged chrome tree exists", existsSync(BUNDLE), BUNDLE);
const bundleFiles = filesUnder(BUNDLE);
check("the staged chrome tree is not empty", bundleFiles.length > 0, `${bundleFiles.length} files`);

const generated = existsSync(path.join(APP, "browser-chrome.html"));
console.warn(
  generated
    ? "strict_absence: scanning the generated app bundle beside the tracked files"
    : "strict_absence: no generated app bundle in this checkout; the stage audit covers it",
);

const strictHits = findForbidden(BUNDLE).filter((hit) => hit.token === STRICT_TOKEN);
check(
  "the staged bundle contains no debug-instrument token",
  strictHits.length === 0,
  strictHits.slice(0, 5).map((hit) => hit.file).join(", "),
);

const tauriHits = findForbidden(BUNDLE).filter((hit) => hit.token === TAURI_TOKEN);
check(
  "the staged bundle contains no Tauri runtime reference",
  tauriHits.length === 0,
  tauriHits.slice(0, 5).map((hit) => hit.file).join(", "),
);

const strictChunks = bundleFiles.filter((file) => path.basename(file).includes("chrome-strict"));
check(
  "the staged bundle carries no debug-instrument chunk",
  strictChunks.length === 0,
  strictChunks.slice(0, 5).join(", "),
);

const stageWriter = readFileSync(path.join("ui", "app", "scripts", "stage-chrome.mjs"), "utf8");
check(
  "release staging refuses a bundle that carries the instrument",
  stageWriter.includes("VITE_ASTRA_STRICT") && stageWriter.includes(STRICT_TOKEN),
);

const packagers = [
  readFileSync(path.join("tools", "package-release.sh"), "utf8"),
  readFileSync(path.join("tools", "package-windows.ps1"), "utf8"),
  readFileSync(path.join("tools", "package-alpha.sh"), "utf8"),
];
check(
  "every release packaging path runs the absence audit",
  packagers.every((text) => text.replaceAll("\\", "/").includes("tools/strict-absence.mjs")),
);
const linuxAuditLine =
  packagers[0].split(/\r?\n/).find((line) => line.includes("strict-absence.mjs")) ?? "";
const windowsAuditLine =
  packagers[1].split(/\r?\n/).find((line) => line.includes("strict-absence.mjs")) ?? "";
const alphaAuditLine =
  packagers[2].split(/\r?\n/).find((line) => line.includes("strict-absence.mjs")) ?? "";
check(
  "Linux packaging audits the selected dist",
  linuxAuditLine.includes("$DIST/bin") && !linuxAuditLine.includes("overlay"),
);
check(
  "Windows packaging audits the staged payload",
  windowsAuditLine.includes("$app") &&
    !windowsAuditLine.includes("$Dist") &&
    !windowsAuditLine.includes("overlay"),
);
check(
  "distro packaging audits the stage it consumes",
  alphaAuditLine.includes("$STAGE") && !alphaAuditLine.includes("overlay"),
);
check(
  "portable packaging invalidates the previous stage before its audit",
  packagers[0].includes('rm -rf "$RELEASE/stage"'),
);
check(
  "portable packaging holds an exclusive stage lock",
  packagers[0].includes("flock -x 9"),
);
check(
  "distro packaging holds a shared stage lock",
  packagers[2].includes("flock -s 9"),
);
const windowsLines = packagers[1].split(/\r?\n/);
const manifestAssignIndex = windowsLines.findIndex(
  (line) => line.includes("$manifest = Join-Path") && line.includes("windows-package.json"),
);
const manifestRemoveIndex = windowsLines.findIndex(
  (line, index) => index > manifestAssignIndex && line.includes("Remove-Item $manifest"),
);
const stagingIndex = windowsLines.findIndex((line) => line.includes("== staging"));
const stageRootRemoveIndex = windowsLines.findIndex((line) =>
  line.includes("Remove-Item $stageRoot"),
);
check(
  "Windows packaging withdraws the manifest before changing the stage",
  manifestAssignIndex !== -1 &&
    manifestRemoveIndex > manifestAssignIndex &&
    stageRootRemoveIndex > manifestRemoveIndex &&
    stagingIndex > stageRootRemoveIndex,
);
const auditIndex = windowsLines.findIndex((line) => line.includes("strict-absence.mjs"));
const failIndex = windowsLines.findIndex(
  (line, index) => index > auditIndex && line.includes("$LASTEXITCODE -ne 0"),
);
const throwIndex = windowsLines.findIndex(
  (line, index) => index > failIndex && line.includes("staged release payload"),
);
const stageCleanupIndex = windowsLines.findIndex(
  (line, index) =>
    index > failIndex && index < throwIndex && line.includes("Remove-Item $stageRoot"),
);
check(
  "Windows packaging removes a rejected stage before throwing",
  auditIndex !== -1 &&
    failIndex > auditIndex &&
    stageCleanupIndex > failIndex &&
    throwIndex > stageCleanupIndex,
);
check(
  "Windows packaging uses a process-held lock",
  packagers[1].includes("System.Threading.Mutex") &&
    packagers[1].includes("WaitOne(0)") &&
    packagers[1].includes("ReleaseMutex"),
);
check(
  "Windows mutex is keyed to the resolved output path",
  packagers[1].includes("$fullOut = $release.FullName") &&
    packagers[1].includes("$Out.ToLowerInvariant()"),
);
check(
  "Windows packaging keeps a drive-root output path absolute",
  packagers[1].includes("$fullOut -match '^[A-Za-z]:"),
);
const guardedReleases = (
  packagers[1].match(/if \(\$mutexOwned\) \{ \$mutex\.ReleaseMutex\(\)/g) || []
).length;
const allReleases = (packagers[1].match(/ReleaseMutex/g) || []).length;
check(
  "Windows packaging guards both lock releases with ownership",
  guardedReleases === 2 && allReleases === 2,
);
check(
  "Linux packaging audits the extracted payload",
  packagers[0].includes('node "$ROOT/tools/strict-absence.mjs" "$APP"'),
);

const fixture = mkdtempSync(path.join(os.tmpdir(), "astra-strict-absence-"));
try {
  mkdirSync(path.join(fixture, "assets"));
  writeFileSync(path.join(fixture, "assets", "clean.js"), "export const value = 1;\n");
  writeFileSync(path.join(fixture, "assets", "dirty.js"), `const flag = "${STRICT_TOKEN}";\n`);
  const fixtureHits = findForbidden(fixture).filter((hit) => hit.token === STRICT_TOKEN);
  check(
    "the absence scan fails on an introduced reference",
    fixtureHits.length === 1 && fixtureHits[0].file === path.join("assets", "dirty.js"),
    fixtureHits.map((hit) => hit.file).join(", "),
  );

  writeFileSync(path.join(fixture, "assets", "chrome-strict-stale.js"), "export {};\n");
  const nameHits = findForbidden(fixture).filter((hit) => hit.token === FORBIDDEN_NAME);
  check(
    "the absence scan rejects a chrome-strict filename",
    nameHits.length === 1 &&
      nameHits[0].file === path.join("assets", "chrome-strict-stale.js"),
    nameHits.map((hit) => hit.file).join(", "),
  );

  writeFileSync(
    path.join(fixture, "assets", "omni.ja"),
    deflatedZip("chrome/app/assets/app.js", `const flag = "${STRICT_TOKEN}";`),
  );
  const archiveHits = findForbidden(fixture).filter(
    (hit) =>
      hit.file === path.join("assets", "omni.ja") &&
      hit.token === STRICT_TOKEN &&
      hit.entry === "chrome/app/assets/app.js",
  );
  check(
    "the absence scan inspects compressed chrome resources",
    archiveHits.length === 1,
    archiveHits.map((hit) => hit.entry ?? "").join(", "),
  );

  let missingRootFailed = false;
  try {
    findForbidden(path.join(fixture, "missing"));
  } catch {
    missingRootFailed = true;
  }
  check("the absence scan fails on a missing root", missingRootFailed);

  let uninspectableRootFailed = false;
  try {
    findForbidden(path.join(fixture, "assets", "clean.js"));
  } catch {
    uninspectableRootFailed = true;
  }
  check("the absence scan fails on a root it cannot inspect", uninspectableRootFailed);

  const realIo = { readdirSync, readFileSync, realpathSync, statSync };
  const unreadableFileIo = {
    ...realIo,
    readFileSync: (file) => {
      if (String(file).endsWith("clean.js")) throw new Error("EACCES: permission denied");
      return readFileSync(file);
    },
  };
  let unreadableFileFailed = false;
  try {
    findForbidden(fixture, undefined, unreadableFileIo);
  } catch (error) {
    unreadableFileFailed =
      String(error).includes("cannot inspect") && String(error).includes("EACCES");
  }
  check("the absence scan fails on an unreadable file", unreadableFileFailed);

  const unreadableDirIo = {
    ...realIo,
    readdirSync: (dir, options) => {
      if (String(dir).endsWith(`${path.sep}assets`)) throw new Error("EACCES: permission denied");
      return readdirSync(dir, options);
    },
  };
  let unreadableDirFailed = false;
  try {
    findForbidden(fixture, undefined, unreadableDirIo);
  } catch (error) {
    unreadableDirFailed =
      String(error).includes("cannot inspect") && String(error).includes("EACCES");
  }
  check("the absence scan fails on an unreadable subtree", unreadableDirFailed);

  const missingCli = spawnSync(
    process.execPath,
    [path.join("tools", "strict-absence.mjs"), path.join(fixture, "missing")],
    { encoding: "utf8" },
  );
  check(
    "the absence CLI exits nonzero for a missing root",
    missingCli.status === 1 && (missingCli.stderr ?? "").includes("cannot inspect"),
    `status ${missingCli.status}`,
  );

  for (const dir of ["node_modules", "target", ".git"]) {
    mkdirSync(path.join(fixture, dir), { recursive: true });
    writeFileSync(path.join(fixture, dir, "dirty.js"), `const flag = "${STRICT_TOKEN}";\n`);
  }
  const skippedDirs = findForbidden(fixture).filter((hit) => hit.token === STRICT_TOKEN);
  check(
    "the absence scan inspects every directory",
    ["node_modules", "target", ".git"].every((dir) =>
      skippedDirs.some((hit) => hit.file.startsWith(`${dir}${path.sep}`)),
    ),
  );
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

finish("strict_absence");
