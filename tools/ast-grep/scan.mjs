#!/usr/bin/env node
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
// Runs the ast-grep rules over an explicit file set. The wrappers
// (tools/no-any.mjs, tools/comment-rules.mjs) own discovery and reporting; this
// module owns the binary, the Svelte pre-pass and the finding shape.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TOOL = dirname(fileURLToPath(import.meta.url));
export const ROOT = dirname(dirname(TOOL));

const MARKER = /\b(?:TODO|FIXME|HACK|XXX|workaround|quick[-\s]?fix|for[-\s]now)\b/i;
const REFERENCE = /#\d+|https?:\/\/\S+|[\w./-]+\.md\b/;
const REGEX_PRECEDERS = "(,=:[!&|?{};+-*%~^<>";
const INLINE_IGNORE = new RegExp("ast-grep-" + "ignore", "i");
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "void",
  "yield",
  "await",
  "delete",
  "in",
  "of",
  "new",
  "instanceof",
  "throw",
  "else",
  "do",
]);

const RULE_LABELS = [
  ["adr-0001-no-any", "any"],
  ["adr-0001-ts-ignore", "@ts-ignore"],
  ["adr-0001-as-unknown-as", "as unknown as"],
  ["adr-0002-unreferenced-marker", "unreferenced-marker"],
  ["adr-0002-commented-out-code", "commented-out-code"],
];

export function label(ruleId) {
  const hit = RULE_LABELS.find(([prefix]) => ruleId.startsWith(prefix));
  return hit ? hit[1] : ruleId;
}

export function binaryName() {
  const names = process.platform === "win32" ? ["ast-grep.exe", "sg.exe"] : ["ast-grep", "sg"];
  const candidates = [process.env.AST_GREP_BIN];
  const bin = join(TOOL, "node_modules", ".bin");
  candidates.push(...names.map((name) => join(bin, name)));
  const packages = join(TOOL, "node_modules", "@ast-grep");
  try {
    for (const entry of readdirSync(packages)) {
      candidates.push(...names.map((name) => join(packages, entry, name)));
    }
  } catch {
    candidates.push(...names.map((name) => join(packages, "cli", name)));
  }
  candidates.push("sg", "ast-grep");
  for (const candidate of candidates.filter(Boolean)) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  throw new Error("ast-grep is not installed; run `npm ci --prefix tools/ast-grep`");
}

function findTag(source, name, from) {
  const pattern = new RegExp(`<${name}(?=[\\s/>])`, "ig");
  pattern.lastIndex = from;
  const match = pattern.exec(source);
  return match ? match.index : -1;
}

function tagEnd(source, open) {
  let quote = null;
  for (let at = open; at < source.length; at += 1) {
    const ch = source[at];
    if (quote) {
      if (ch === "\\") at += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === ">") return at;
  }
  return -1;
}

function htmlComments(source) {
  const ranges = [];
  let at = 0;
  while (at < source.length) {
    const comment = source.indexOf("<!--", at);
    const script = findTag(source, "script", at);
    const style = findTag(source, "style", at);
    const brace = source.indexOf("{", at);
    const next = Math.min(
      comment === -1 ? source.length : comment,
      script === -1 ? source.length : script,
      style === -1 ? source.length : style,
      brace === -1 ? source.length : brace,
    );
    if (next === source.length) break;
    if (next === comment) {
      const close = source.indexOf("-->", next + 4);
      ranges.push([next, close === -1 ? source.length : close + 3]);
      at = close === -1 ? source.length : close + 3;
      continue;
    }
    if (next === script || next === style) {
      const openEnd = tagEnd(source, next);
      if (openEnd === -1) {
        at = next + 1;
        continue;
      }
      const close = findTag(source, next === script ? "/script" : "/style", openEnd);
      if (close === -1) {
        at = next + 1;
        continue;
      }
      at = source.indexOf(">", close) + 1 || source.length;
      continue;
    }
    const end = closingBrace(source, next);
    at = end === -1 ? next + 1 : end + 1;
  }
  return ranges;
}

function inside(ranges, index) {
  return ranges.some(([a, b]) => index >= a && index < b);
}

function lineCommentStart(source, from, to) {
  let quote = null;
  let last = "";
  let lastWord = "";
  let lineComment = -1;
  for (let at = from; at < to; at += 1) {
    const ch = source[at];
    if (quote) {
      if (ch === "\\") at += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      last = ch;
      lastWord = "";
      continue;
    }
    if (ch === "/" && source[at + 1] === "/" && !/https?:$/.test(source.slice(Math.max(0, at - 6), at))) {
      lineComment = at;
      const newline = source.indexOf("\n", at + 2);
      if (newline === -1 || newline >= to) break;
      at = newline;
      last = "";
      lastWord = "";
      continue;
    }
    if (ch === "/" && source[at + 1] === "*") {
      const close = source.indexOf("*/", at + 2);
      at = close === -1 ? to : close + 1;
      continue;
    }
    if (ch === "/" && (last === "" || REGEX_PRECEDERS.includes(last) || REGEX_KEYWORDS.has(lastWord))) {
      at = skipRegex(source, at) - 1;
      last = "/";
      lastWord = "";
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = at + 1;
      while (end < to && /[\w$]/.test(source[end])) end += 1;
      lastWord = source.slice(at, end);
      last = source[end - 1];
      at = end - 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      last = ch;
      lastWord = "";
    }
  }
  return lineComment;
}

function commentBodies(source) {
  const bodies = [];
  let quote = null;
  let last = "";
  let lastWord = "";
  for (let at = 0; at < source.length; at += 1) {
    const ch = source[at];
    if (quote) {
      if (ch === "\\") at += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      last = ch;
      lastWord = "";
      continue;
    }
    if (ch === "/" && source[at + 1] === "/" && !/https?:$/.test(source.slice(Math.max(0, at - 6), at))) {
      const end = source.indexOf("\n", at);
      bodies.push(source.slice(at, end === -1 ? source.length : end));
      at = end === -1 ? source.length : end;
      continue;
    }
    if (ch === "/" && source[at + 1] === "*") {
      const end = source.indexOf("*/", at + 2);
      bodies.push(source.slice(at, end === -1 ? source.length : end + 2));
      at = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "#" && (at === 0 || /\s/.test(source[at - 1]))) {
      const end = source.indexOf("\n", at);
      bodies.push(source.slice(at, end === -1 ? source.length : end));
      at = end === -1 ? source.length : end;
      continue;
    }
    if (ch === "<" && source.startsWith("<!--", at)) {
      const end = source.indexOf("-->", at + 4);
      bodies.push(source.slice(at, end === -1 ? source.length : end + 3));
      at = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "/" && (last === "" || REGEX_PRECEDERS.includes(last) || REGEX_KEYWORDS.has(lastWord))) {
      at = skipRegex(source, at) - 1;
      last = "/";
      lastWord = "";
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = at + 1;
      while (end < source.length && /[\w$]/.test(source[end])) end += 1;
      lastWord = source.slice(at, end);
      last = source[end - 1];
      at = end - 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      last = ch;
      lastWord = "";
    }
  }
  return bodies;
}

function skipRegex(source, start) {
  let at = start + 1;
  let inClass = false;
  while (at < source.length) {
    const ch = source[at];
    if (ch === "\\") {
      at += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      at += 1;
      while (at < source.length && /[a-z]/i.test(source[at])) at += 1;
      return at;
    } else if (ch === "\n") return at;
    at += 1;
  }
  return at;
}

/** Index of the `}` that closes the `{` at `start`, or -1. */
function closingBrace(source, start) {
  const directive =
    /^\{\s*(?:#if|#each|#await|#key|#snippet|:else\s+if|:then|:catch|@html|@const|@debug|@render|@attach)\s+/.exec(
      source.slice(start),
    );
  let depth = directive ? 1 : 0;
  let quote = null;
  let last = directive ? "" : "{";
  let lastWord = "";
  for (let at = directive ? start + directive[0].length : start; at < source.length; at += 1) {
    const ch = source[at];
    if (quote) {
      if (ch === "\\") at += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      last = ch;
      lastWord = "";
      continue;
    }
    if (ch === "/" && source[at + 1] === "/" && !/https?:$/.test(source.slice(Math.max(0, at - 6), at))) {
      while (at < source.length && source[at] !== "\n") at += 1;
      continue;
    }
    if (ch === "/" && source[at + 1] === "*") {
      const close = source.indexOf("*/", at + 2);
      at = close === -1 ? source.length : close + 1;
      continue;
    }
    if (ch === "/" && last === "{" && /^\/[A-Za-z_][\w-]*\}/.test(source.slice(at))) {
      return source.indexOf("}", at);
    }
    if (ch === "/" && (last === "" || REGEX_PRECEDERS.includes(last) || REGEX_KEYWORDS.has(lastWord))) {
      at = skipRegex(source, at) - 1;
      last = "/";
      lastWord = "";
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return at;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = at + 1;
      while (end < source.length && /[\w$]/.test(source[end])) end += 1;
      lastWord = source.slice(at, end);
      last = source[end - 1];
      at = end - 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      last = ch;
      lastWord = "";
    }
  }
  return -1;
}

/**
 * A TypeScript view of a Svelte file at the same line numbers. Script bodies
 * are copied whole; markup expressions keep their inner code and get a `;` in
 * place of the closing brace; markup comments become block comments; a
 * `#snippet` becomes a function declaration; block tags and markup text stay
 * blank.
 */
export function extractSvelte(source) {
  const out = source.split("").map((ch) => (ch === "\n" || ch === "\r" ? ch : " "));
  const comments = htmlComments(source);
  const copy = (from, to) => {
    for (let at = from; at < to; at += 1) out[at] = source[at];
  };
  const scripts = [];
  let at = 0;
  while (at < source.length) {
    const open = findTag(source, "script", at);
    if (open === -1) break;
    if (inside(comments, open)) {
      at = open + 1;
      continue;
    }
    const openEnd = tagEnd(source, open);
    if (openEnd === -1) break;
    const close = findTag(source, "/script", openEnd);
    if (close === -1) break;
    const bodyStart = openEnd + 1;
    const bodyEnd = close;
    scripts.push([bodyStart, bodyEnd]);
    copy(bodyStart, bodyEnd);
    const lineStart = source.lastIndexOf("\n", bodyEnd - 1) + 1;
    const slash = lineCommentStart(source, bodyStart, bodyEnd);
    if (slash !== -1 && slash >= lineStart && slash < bodyEnd && bodyEnd + 1 < source.length) {
      out[slash] = "/";
      out[slash + 1] = "*";
      for (let index = slash + 2; index < bodyEnd; index += 1) {
        if (source[index] === "*" && source[index + 1] === "/") {
          out[index] = "*";
          out[index + 1] = " ";
          index += 1;
        }
      }
      out[bodyEnd] = "*";
      out[bodyEnd + 1] = "/";
    }
    at = source.indexOf(">", close) + 1 || source.length;
  }
  const expressions = [];
  at = 0;
  while (at < source.length) {
    if (source[at] !== "{" || inside(comments, at) || inside(scripts, at)) {
      at += 1;
      continue;
    }
    const end = closingBrace(source, at);
    if (end === -1) break;
    expressions.push([at, end]);
    at = end + 1;
  }
  const styles = [];
  at = 0;
  while (at < source.length) {
    const open = findTag(source, "style", at);
    if (open === -1) break;
    if (inside(comments, open) || inside(scripts, open) || inside(expressions, open)) {
      at = open + 1;
      continue;
    }
    const openEnd = tagEnd(source, open);
    if (openEnd === -1) break;
    const close = findTag(source, "/style", openEnd);
    if (close === -1) break;
    styles.push([openEnd + 1, close]);
    at = source.indexOf(">", close) + 1 || source.length;
  }
  for (const [open] of comments) {
    const close = source.indexOf("-->", open + 4);
    const bodyEnd = close === -1 ? source.length : close;
    for (let index = open + 4; index < bodyEnd; index += 1) {
      if (source[index] === "*" && source[index + 1] === "/") {
        out[index] = "*";
        out[index + 1] = " ";
        index += 1;
      } else {
        out[index] = source[index];
      }
    }
    out[open] = "/";
    out[open + 1] = "*";
    out[open + 2] = " ";
    out[open + 3] = " ";
    if (close !== -1) {
      out[close] = "*";
      out[close + 1] = "/";
      out[close + 2] = " ";
    }
  }
  for (const [start, end] of expressions) {
    if (inside(styles, start)) continue;
    const inner = source.slice(start + 1, end);
    const snippet = /^\s*#snippet\s+/.exec(inner);
    if (snippet) {
      const signature = start + 1 + snippet[0].length;
      if (signature < end) copy(signature, end);
      const prefix = "function ";
      for (let index = 0; index < prefix.length; index += 1) out[start + 1 + index] = prefix[index];
      out[end] = ";";
    } else {
      const directive =
        /^(\s*(?:#if|#each|#await|#key|:else\s+if|:then|:catch|@html|@const|@debug|@render|@attach)\s+)/.exec(inner);
      if (directive) {
        copy(start + 1 + directive[0].length, end);
        out[end] = ";";
      } else if (!/^\s*(?:[#:]|@[A-Za-z]|\/[A-Za-z_][\w-]*\s*$)/.test(inner)) {
        copy(start + 1, end);
        out[start] = " ";
        out[end] = ";";
      }
    }
  }
  return out.join("");
}

/** A CSS view of a Svelte file's `<style>` bodies at the same line numbers. */
export function extractSvelteStyle(source) {
  const out = source.split("").map((ch) => (ch === "\n" || ch === "\r" ? ch : " "));
  const comments = htmlComments(source);
  const ranges = [...comments];
  let at = 0;
  while (at < source.length) {
    const open = findTag(source, "script", at);
    if (open === -1) break;
    if (inside(comments, open)) {
      at = open + 1;
      continue;
    }
    const openEnd = tagEnd(source, open);
    if (openEnd === -1) break;
    const close = findTag(source, "/script", openEnd);
    if (close === -1) break;
    const bodyStart = openEnd + 1;
    const bodyEnd = close;
    ranges.push([bodyStart, bodyEnd]);
    at = source.indexOf(">", close) + 1 || source.length;
  }
  at = 0;
  while (at < source.length) {
    if (source[at] !== "{" || inside(ranges, at)) {
      at += 1;
      continue;
    }
    const end = closingBrace(source, at);
    if (end === -1) break;
    ranges.push([at, end]);
    at = end + 1;
  }
  const blocked = (index) => inside(ranges, index);
  let found = false;
  at = 0;
  while (at < source.length) {
    const open = findTag(source, "style", at);
    if (open === -1) break;
    if (blocked(open)) {
      const cover = ranges.find(([a, b]) => open >= a && open < b);
      at = cover ? cover[1] : open + 1;
      continue;
    }
    const openEnd = tagEnd(source, open);
    if (openEnd === -1) break;
    const close = findTag(source, "/style", openEnd);
    if (close === -1) break;
    const bodyStart = openEnd + 1;
    const bodyEnd = close;
    for (let index = bodyStart; index < bodyEnd; index += 1) out[index] = source[index];
    found = true;
    at = source.indexOf(">", close) + 1 || source.length;
  }
  return found ? out.join("") : null;
}

function chunks(items, size) {
  const out = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

/**
 * Scans `files` (absolute paths) with the rules whose ids start with one of
 * `rules`, returning `{ path, line, rule, text }` sorted by path and line.
 */
export function scanFiles({ files, rules, root = ROOT }) {
  const sg = binaryName();
  const base = join(ROOT, "sgconfig.yml");
  const wanted = (ruleId) => rules.some((prefix) => ruleId.startsWith(prefix));
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    if (commentBodies(source).some((body) => INLINE_IGNORE.test(body))) {
      throw new Error(`inline suppression is not allowed: ${relative(root, file)}`);
    }
  }
  const work = mkdtempSync(join(tmpdir(), "astra-ast-grep-"));
  try {
    const targets = files.flatMap((file, index) => {
      if (!file.endsWith(".svelte")) return [{ path: file, original: file }];
      const source = readFileSync(file, "utf8");
      const list = [{ path: join(work, `svelte-${index}.ts`), original: file }];
      writeFileSync(list[0].path, extractSvelte(source));
      if (
        rules.some((prefix) =>
          ["adr-0002-unreferenced-marker-css", "adr-0002-commented-out-code-css"].some((id) =>
            id.startsWith(prefix),
          ),
        )
      ) {
        const css = extractSvelteStyle(source);
        if (css !== null) {
          const path = join(work, `svelte-${index}.css`);
          writeFileSync(path, css);
          list.push({ path, original: file });
        }
      }
      return list;
    });
    for (const target of targets) {
      const info = statSync(target.path);
      if (info.size <= 3_000_000) continue;
      const lines = readFileSync(target.path, "utf8").split("\n").length;
      if (lines > 200_000) {
        throw new Error(`ast-grep skips ${target.path}: ${info.size} bytes and ${lines} lines`);
      }
    }
    const findings = [];
    for (const batch of chunks(targets, 120)) {
      const result = spawnSync(
        sg,
        ["scan", "-c", base, "--json=stream", "--no-ignore", "hidden", ...batch.map((item) => item.path)],
        { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      if (result.error || result.signal) {
        const detail = (result.stderr || "").trim() || result.error?.message || `signal ${result.signal}`;
        throw new Error(`ast-grep failed: ${detail}`);
      }
      const stderr = (result.stderr || "").trim();
      if (result.status === 0 && stderr && /\b(?:error|cannot|failed|no such file)\b/i.test(stderr)) {
        throw new Error(`ast-grep failed: ${stderr}`);
      }
      const output = (result.stdout || "").trim();
      const known = new Map(batch.map((item) => [resolve(item.path), item.original]));
      if (!output) {
        if (result.status !== 0) {
          throw new Error(`ast-grep failed: ${(result.stderr || "").trim() || `exit ${result.status}`}`);
        }
        continue;
      }
      for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let hit;
        try {
          hit = JSON.parse(line);
        } catch {
          throw new Error(`ast-grep produced non-JSON output: ${line.slice(0, 200)}`);
        }
        if (!wanted(hit.ruleId)) continue;
        const path = known.get(resolve(ROOT, hit.file));
        if (!path) continue;
        const display = relative(root, path).split(sep).join("/");
        if (hit.ruleId.startsWith("adr-0002-unreferenced-marker")) {
          const lines = (hit.lines || "").split(/\r?\n/);
          for (let index = 0; index < lines.length; index += 1) {
            const text = index === 0 ? lines[index].slice(hit.range.start.column) : lines[index];
            if (MARKER.test(text) && !REFERENCE.test(text)) {
              findings.push({
                path: display,
                line: hit.range.start.line + index + 1,
                rule: "unreferenced-marker",
                text: text.trim(),
              });
            }
          }
          continue;
        }
        findings.push({
          path: display,
          line: hit.range.start.line + 1,
          rule: label(hit.ruleId),
          text: (hit.lines || "").trim(),
        });
      }
    }
    findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule));
    const seen = new Set();
    return findings.filter((finding) => {
      const key = `${finding.path}:${finding.line}:${finding.rule}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
