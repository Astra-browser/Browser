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
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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

function findToken(root, token) {
  const hits = [];
  for (const file of filesUnder(root)) {
    if (readFileSync(file).includes(token)) hits.push(path.relative(root, file));
  }
  return hits;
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

const strictHits = findToken(BUNDLE, STRICT_TOKEN);
check(
  "the staged bundle contains no debug-instrument token",
  strictHits.length === 0,
  strictHits.slice(0, 5).join(", "),
);

const tauriHits = findToken(BUNDLE, TAURI_TOKEN);
check(
  "the staged bundle contains no Tauri runtime reference",
  tauriHits.length === 0,
  tauriHits.slice(0, 5).join(", "),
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

const fixture = mkdtempSync(path.join(os.tmpdir(), "astra-strict-absence-"));
try {
  mkdirSync(path.join(fixture, "assets"));
  writeFileSync(path.join(fixture, "assets", "clean.js"), "export const value = 1;\n");
  writeFileSync(path.join(fixture, "assets", "dirty.js"), `const flag = "${STRICT_TOKEN}";\n`);
  const fixtureHits = findToken(fixture, STRICT_TOKEN);
  check(
    "the absence scan fails on an introduced reference",
    fixtureHits.length === 1 && fixtureHits[0] === path.join("assets", "dirty.js"),
    fixtureHits.join(", "),
  );
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

finish("strict_absence");
