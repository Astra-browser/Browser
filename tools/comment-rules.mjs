#!/usr/bin/env node
// Correction (ADR-0002): a fix is not stored in a comment. This check fails the
// build on three shapes the ADR forbids in first-party source:
//   1. `TODO`/`FIXME`/`HACK`/`XXX`, `workaround`, `quick fix` or `for now`
//      without a reference on the same line (`#123`, an http(s) URL, or a
//      `*.md` path that tracks the work).
//   2. a run of commented-out code.
//   3. a file more than 20% comment by non-blank lines, counting ordinary
//      comments and code only: documentation and licence lines are not
//      sediment and are excluded from both sides of the ratio.
// When it fails, delete the sediment, move the reasoning into a check or an ADR
// (ADR-0002), and reference the ticket that owns the remaining work. Do not add
// a baseline, a suppression or a wider scan.
//
// Density scope: a new file must not be more comment than code. Files that
// predate the rule are still measured and printed as debt, because the tree was
// written before D-66; they fail the day a change adds a file over the limit.
// `--density all` measures the whole tree (the debt report), `--density off`
// measures none. This is the trade-off recorded in D-69: no allowlist file
// exists, and no new file escapes. A missing base ref is a failure, not a skip.
//
// A comment is a `//`, `/* */`, `<!-- -->` or `#` comment outside a string.
// String state (including a multi-line template literal) carries across lines,
// so `//` inside a string is content, and a trailing comment after code is
// still a comment. Doc comments (`/** */`, `///`, `//!`) and licence headers
// do not count toward density; both still count for rules 1 and 2.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", ".svelte-kit", "coverage", "out", "target",
  "third_party", "other-licenses", "nsprpub", "engine", ".git", ".venv",
  "obj-astra-windows", "obj-astra-linux", "golden", ".scratch",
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
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    if (!entry.isFile()) continue;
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

function stripMarker(text) {
  return text
    .replace(/^<!--/, "")
    .replace(/^\/\*+/, "")
    .replace(/^\*+\/?/, "")
    .replace(/^\/\/+[!]?/, "")
    .replace(/^#+/, "")
    .replace(/-->$/, "")
    .replace(/\*\/$/, "")
    .trim();
}

function skipQuoted(line, start) {
  const quote = line[start];
  let index = start + 1;
  while (index < line.length) {
    if (line[index] === "\\") {
      index += 2;
      continue;
    }
    if (line[index] === quote) return index + 1;
    index += 1;
  }
  return line.length;
}

/** Index of the closing backtick at or after `start`, or -1 when it spans. */
function closeTemplate(line, start) {
  let index = start;
  while (index < line.length) {
    if (line[index] === "\\") {
      index += 2;
      continue;
    }
    if (line[index] === "`") return index;
    index += 1;
  }
  return -1;
}

/**
 * Scans one line, carrying comment and string state in and out. `sawCode` is
 * true when the line holds anything outside a comment (a string counts), and
 * `comment`/`text` describe the comment part even when code precedes it.
 */
function scanLine(raw, kind, state) {
  let index = 0;
  let sawCode = false;
  let comment = false;
  let doc = false;
  let text = "";
  let mode = state.mode;

  while (index < raw.length) {
    if (mode === "block" || mode === "blockDoc") {
      const end = raw.indexOf("*/", index);
      comment = true;
      doc = doc || mode === "blockDoc";
      const stop = end === -1 ? raw.length : end;
      text += ` ${stripMarker(raw.slice(index, stop))}`;
      if (end === -1) return { sawCode, comment, doc, text: text.trim(), mode };
      index = end + 2;
      mode = "code";
      continue;
    }
    if (mode === "html") {
      const end = raw.indexOf("-->", index);
      comment = true;
      const stop = end === -1 ? raw.length : end;
      text += ` ${stripMarker(raw.slice(index, stop))}`;
      if (end === -1) return { sawCode, comment, doc, text: text.trim(), mode };
      index = end + 3;
      mode = "code";
      continue;
    }
    if (mode === "template") {
      const close = closeTemplate(raw, index);
      sawCode = true;
      if (close === -1) return { sawCode, comment, doc, text: text.trim(), mode };
      index = close + 1;
      mode = "code";
      continue;
    }

    const char = raw[index];
    if (kind === "c") {
      if (char === "/" && raw[index + 1] === "/") {
        comment = true;
        doc = raw[index + 2] === "/" || raw[index + 2] === "!";
        text += ` ${stripMarker(raw.slice(index))}`;
        break;
      }
      if (char === "/" && raw[index + 1] === "*") {
        const isDoc = raw[index + 2] === "*";
        const end = raw.indexOf("*/", index + 2);
        comment = true;
        doc = doc || isDoc;
        const stop = end === -1 ? raw.length : end;
        text += ` ${stripMarker(raw.slice(index, stop))}`;
        if (end === -1) return { sawCode, comment, doc, text: text.trim(), mode: isDoc ? "blockDoc" : "block" };
        index = end + 2;
        continue;
      }
      if (char === "<" && raw.startsWith("<!--", index)) {
        const end = raw.indexOf("-->", index + 4);
        comment = true;
        const stop = end === -1 ? raw.length : end;
        text += ` ${stripMarker(raw.slice(index, stop))}`;
        if (end === -1) return { sawCode, comment, doc, text: text.trim(), mode: "html" };
        index = end + 3;
        continue;
      }
      if (char === '"' || char === "'") {
        sawCode = true;
        index = skipQuoted(raw, index);
        continue;
      }
      if (char === "`") {
        sawCode = true;
        const close = closeTemplate(raw, index + 1);
        if (close === -1) return { sawCode, comment, doc, text: text.trim(), mode: "template" };
        index = close + 1;
        continue;
      }
    } else if (char === "#" && (index === 0 || /\s/.test(raw[index - 1]))) {
      if (index === 0 && raw.startsWith("#!")) break;
      comment = true;
      text += ` ${stripMarker(raw.slice(index))}`;
      break;
    } else if (char === '"' || char === "'") {
      sawCode = true;
      index = skipQuoted(raw, index);
      continue;
    }
    if (!/\s/.test(char)) sawCode = true;
    index += 1;
  }
  return { sawCode, comment, doc, text: text.trim(), mode };
}

/** The leading comment block is a licence header when it carries the text. */
function licenceLines(lines) {
  let start = 0;
  while (start < lines.length && !lines[start].trim()) start += 1;
  if (start >= lines.length) return new Set();
  const first = lines[start].trim();
  let end = start;
  if (first.startsWith("/*")) {
    while (end < lines.length) {
      const closes = lines[end].includes("*/");
      end += 1;
      if (closes) break;
    }
  } else if (first.startsWith("//") || first.startsWith("#")) {
    const marker = first.startsWith("//") ? "//" : "#";
    while (end < lines.length && lines[end].trim().startsWith(marker)) end += 1;
  } else {
    return new Set();
  }
  const header = lines.slice(start, end).join("\n");
  if (!/This Source Code Form|SPDX-License-Identifier/i.test(header)) return new Set();
  const marked = new Set();
  for (let index = start; index < end; index += 1) marked.add(index);
  return marked;
}

/**
 * Classifies every line of a file. Returns, per line: the raw text, whether the
 * line holds a comment, whether that comment is documentation or part of the
 * licence header, and whether the line holds code.
 */
export function classify(source, kind) {
  const lines = source.split(/\r?\n/);
  const licence = licenceLines(lines);
  const state = { mode: "code" };
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (!raw.trim()) {
      out.push({ raw, blank: true, comment: false, doc: false, licence: false, code: false, text: "" });
      continue;
    }
    const scanned = scanLine(raw, kind, state);
    state.mode = scanned.mode;
    out.push({
      raw,
      blank: false,
      comment: scanned.comment,
      doc: scanned.doc,
      licence: licence.has(index),
      code: scanned.sawCode,
      text: scanned.text,
    });
  }
  return out;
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
    let sequence = [];
    const commit = () => {
      const starts = sequence.filter(item => CODE_START.test(item.text)).length;
      if (sequence.length >= 2 && starts >= 1) {
        findings.push({ path, line: sequence[0].index + 1, rule: "commented-out code", text: sequence[0].text });
      }
      sequence = [];
    };
    for (const item of run) {
      if (CODE_END.test(item.text)) sequence.push(item);
      else commit();
    }
    commit();
    run = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.comment || line.doc || line.code || !line.text) {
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
    if (line.blank || line.doc || line.licence) continue;
    nonBlank += 1;
    if (line.comment && !line.code) comment += 1;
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
  let added = null;
  let debt = 0;
  let scope = "density off";

  if (options.density !== "off") {
    const base = resolveBase(root, options.base);
    if (options.density === "added") {
      const hint = options.base || BASE_CANDIDATES.join(", ");
      if (base === null) {
        console.error(`comment-rules: density cannot run: no base ref (${hint}). Fetch it, pass --base, or pass --density off.`);
        process.exit(1);
      }
      added = addedFiles(root, base);
      if (added === null) {
        console.error(`comment-rules: density cannot run: no merge base with ${base}. Fetch it, pass --base, or pass --density off.`);
        process.exit(1);
      }
    }
    scope = options.density === "all" ? "density all" : `density added (base ${base})`;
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
