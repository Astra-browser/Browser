#!/usr/bin/env node
// Correction (ADR-0002): a fix is not stored in a comment. This check fails the
// build on three shapes the ADR forbids in first-party source:
//   1. `TODO`/`FIXME`/`HACK`/`XXX`, `workaround`, `quick fix` or `for now`
//      without a reference on the same line (`#123`, an http(s) URL, or a
//      `*.md` path that tracks the work).
//   2. a run of commented-out code.
//   3. a file more than 20% comment by non-blank lines.
// When it fails, delete the sediment, move the reasoning into a check or an ADR
// (ADR-0002), and reference the ticket that owns the remaining work. Do not add
// a baseline, a suppression or a wider scan.
//
// Density scope: a new file must not be more comment than code. Files that
// predate the rule are still measured and printed as debt, because the tree was
// written before D-66; they fail the day a change adds a file over the limit.
// `--density all` measures the whole tree (the debt report), `--density off`
// measures none. This is the recorded trade-off in D-66: no allowlist file
// exists, and no new file escapes.
//
// A comment is a `//`, `/* */`, `<!-- -->` or `#` comment. Doc comments
// (`/** */`, `///`, `//!`) are documentation of the interface, not sediment;
// licence headers are legal text. Neither counts toward density. Both still
// count for rules 1 and 2.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", ".svelte-kit", "coverage", "out", "target",
  "third_party", "other-licenses", "nsprpub", "engine", ".git", ".venv",
  "obj-astra-windows", "obj-astra-linux", "golden",
]);
const SKIP_PREFIXES = ["patches/", "tests/golden/"];
// The check names the patterns it forbids, so it is exempt from its own scan.
const SELF = "tools/comment-rules.mjs";
const GENERATED = new Set([
  "ui/app/src/shared/ipc/bindings.ts",
  "ui/app/src/shared/i18n/messages.d.ts",
  "ui/app/src/shared/i18n/registry.d.ts",
  "ui/app/src/shared/i18n/runtime.d.ts",
  "ui/app/src/shared/i18n/server.d.ts",
]);

const C_LIKE = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".svelte", ".rs", ".css"]);
const HASH = new Set([".py", ".sh", ".ps1", ".yml", ".yaml", ".toml", ".mk"]);
const HASH_NAMES = ["mozconfig"];

const FIX_WORDS = /\b(?:TODO|FIXME|HACK|XXX|workaround|quick[- ]fix|for[- ]now)\b/i;
const REFERENCE = /(?:#\d+|https?:\/\/\S+|[\w./-]+\.md\b)/;
const CODE_START =
  /^(?:(?:const|let|var|function|class|import|export|return|if|for|while|switch|case|try|catch|else|await|new|throw|this\.|window\.|document\.)\b|def |pub fn|fn |use |impl |struct |enum |mod |#\[)/;
const CODE_END = /[;{}(]$|^[})]+[;,]?$|^\]/;

function language(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot);
  if (C_LIKE.has(ext)) return "c";
  if (HASH.has(ext)) return "hash";
  if (HASH_NAMES.some(prefix => name.startsWith(prefix))) return "hash";
  return null;
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    if (language(entry.name)) out.push(full);
  }
  return out;
}

function relativePath(root, file) {
  return relative(root, file).split(sep).join("/");
}

function isSkipped(path) {
  if (path === SELF) return true;
  if (GENERATED.has(path)) return true;
  return SKIP_PREFIXES.some(prefix => path.startsWith(prefix));
}

/**
 * Classifies every line of a file. Returns, per line: the raw text, whether the
 * line holds a comment, whether that comment is documentation, and whether the
 * line holds code.
 */
export function classify(source, kind) {
  const lines = source.split(/\r?\n/);
  const cLike = kind === "c";
  const out = [];
  let block = null; // "doc" | "plain"
  let html = false;
  let licence = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const line = raw.trim();
    if (!line) {
      out.push({ raw, blank: true, comment: false, doc: false, code: false, text: "" });
      continue;
    }
    if (index < 6 && /This Source Code Form|SPDX-License-Identifier/i.test(line)) licence = 3;
    const inLicence = licence > 0;
    if (licence > 0) licence -= 1;

    let comment = false;
    let doc = false;
    let code = false;
    let text = "";

    if (block) {
      comment = true;
      doc = block === "doc";
      text = stripMarker(line);
      if (line.includes("*/")) block = null;
    } else if (html) {
      comment = true;
      text = stripMarker(line);
      if (line.includes("-->")) html = false;
    } else if (cLike) {
      if (line.startsWith("<!--")) {
        comment = true;
        text = stripMarker(line);
        if (!line.includes("-->", 4)) html = true;
      } else if (line.startsWith("/**")) {
        comment = true;
        doc = true;
        text = stripMarker(line);
        if (!line.includes("*/", 3)) block = "doc";
      } else if (line.startsWith("/*")) {
        comment = true;
        text = stripMarker(line);
        if (!line.includes("*/", 2)) block = "plain";
      } else if (/^\/\/[/!]/.test(line)) {
        comment = true;
        doc = true;
        text = stripMarker(line);
      } else if (line.startsWith("//")) {
        comment = true;
        text = stripMarker(line);
      } else {
        code = true;
      }
    } else if (line.startsWith("#") && !line.startsWith("#!") && !line.startsWith("#[")) {
      comment = true;
      text = stripMarker(line);
    } else {
      code = true;
    }

    if (inLicence) {
      comment = false;
      doc = false;
      code = false;
      text = "";
    }
    out.push({ raw, blank: false, comment, doc, code, text });
  }
  return out;
}

function stripMarker(line) {
  return line
    .replace(/^<!--/, "")
    .replace(/^\/\*+/, "")
    .replace(/^\*+\/?/, "")
    .replace(/^\/\/+[!]?/, "")
    .replace(/^#+/, "")
    .replace(/-->$/, "")
    .replace(/\*\/$/, "")
    .trim();
}

export function fixComments(path, lines) {
  const findings = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.comment || !FIX_WORDS.test(line.text)) continue;
    if (REFERENCE.test(line.text)) continue;
    findings.push({ path, line: index + 1, rule: "unreferenced fix comment", text: line.text });
  }
  return findings;
}

export function commentedOutCode(path, lines) {
  const findings = [];
  let run = [];
  const flush = () => {
    const codeLines = run.filter(item => CODE_START.test(item.text));
    // Two adjacent statement lines, each terminated like code, are a dead
    // block. One match is prose that happens to start a line the same way.
    const terminated = run.every(item => CODE_END.test(item.text));
    if (codeLines.length >= 2 && terminated) {
      findings.push({ path, line: run[0].index + 1, rule: "commented-out code", text: run[0].text });
    }
    run = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.comment || line.doc || !line.text) {
      flush();
      continue;
    }
    run.push({ index, text: line.text });
  }
  flush();
  return findings;
}

export function density(path, lines) {
  let nonBlank = 0;
  let comment = 0;
  for (const line of lines) {
    if (line.blank) continue;
    nonBlank += 1;
    if (line.comment && !line.doc) comment += 1;
  }
  return { path, comment, nonBlank, ratio: nonBlank ? comment / nonBlank : 0 };
}

const BASE_CANDIDATES = [
  process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null,
  "origin/feat/firefox-160-base",
  "github/feat/firefox-160-base",
].filter(Boolean);

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function resolveBase(root, requested) {
  const candidates = requested ? [requested] : BASE_CANDIDATES;
  for (const candidate of candidates) {
    try {
      git(root, ["rev-parse", "--verify", `${candidate}^{commit}`]);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function addedFiles(root, base) {
  let mergeBase;
  try {
    mergeBase = git(root, ["merge-base", base, "HEAD"]);
  } catch {
    return null;
  }
  const tracked = git(root, ["diff", "--name-only", "--diff-filter=A", mergeBase]).split("\n");
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n");
  return new Set([...tracked, ...untracked].filter(Boolean));
}

function parseArgs(argv) {
  const options = { root: ROOT, density: "added", base: "", report: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--root") options.root = argv[++index];
    else if (flag === "--base") options.base = argv[++index];
    else if (flag === "--density") options.density = argv[++index];
    else if (flag === "--report") options.report = true;
    else throw new Error(`comment-rules: unknown argument ${flag}`);
  }
  if (!["added", "all", "off"].includes(options.density)) {
    throw new Error(`comment-rules: --density takes added|all|off, got ${options.density}`);
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  const root = options.root;
  const files = walk(root).sort();
  const findings = [];
  let debt = 0;

  let added = null;
  let scope = "density off";
  if (options.density !== "off") {
    const base = resolveBase(root, options.base);
    added = options.density === "all" || base === null ? null : addedFiles(root, base);
    if (options.density === "added" && base === null) {
      console.error("comment-rules: density SKIP (no base ref; pass --base)");
      added = new Set();
    }
    if (options.density === "added" && added === null) {
      console.error(`comment-rules: density SKIP (no merge base with ${base ?? "the base branch"}; pass --base)`);
      added = new Set();
    }
    scope = options.density === "all" ? "density all" : `density added (base ${base ?? "none"})`;
  }

  for (const file of files) {
    const path = relativePath(root, file);
    if (isSkipped(path)) continue;
    const lines = classify(readFileSync(file, "utf8"), language(path));
    findings.push(...fixComments(path, lines));
    findings.push(...commentedOutCode(path, lines));
    if (options.density === "off") continue;
    const row = density(path, lines);
    if (row.ratio <= 0.2) continue;
    if (options.density === "all" || added.has(path)) {
      findings.push({ path, line: 0, rule: "comment density", text: `${row.comment}/${row.nonBlank} lines (${Math.round(row.ratio * 100)}%)` });
    } else {
      debt += 1;
    }
  }

  if (findings.length && !options.report) {
    console.error(`comment-rules: FAILED (${findings.length} violation${findings.length === 1 ? "" : "s"})`);
    for (const finding of findings) {
      console.error(`  ${finding.path}${finding.line ? `:${finding.line}` : ""}  ${finding.rule}  ${finding.text}`);
    }
    console.error("Delete the sediment or reference the ticket; do not widen the scan.");
    process.exit(1);
  }
  if (options.report) {
    for (const finding of findings) {
      console.log(`${finding.path}${finding.line ? `:${finding.line}` : ""}  ${finding.rule}  ${finding.text}`);
    }
  }
  console.log(
    `comment-rules: clean (${files.length} files scanned, ${scope}, ${debt} pre-existing density files untouched)`
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
