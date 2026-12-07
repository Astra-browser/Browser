#!/usr/bin/env node
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
// Runs the ast-grep rules over an explicit file set. The wrappers
// (tools/no-any.mjs, tools/comment-rules.mjs) own discovery and reporting; this
// module owns the binary, the Svelte pre-pass and the finding shape.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TOOL = dirname(fileURLToPath(import.meta.url));
export const ROOT = dirname(dirname(TOOL));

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

/** Index of the `}` that closes the `{` at `start`, or -1. */
function closingBrace(source, start) {
  let depth = 0;
  let quote = null;
  for (let at = start; at < source.length; at += 1) {
    const ch = source[at];
    if (quote) {
      if (ch === "\\") at += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return -1;
}

/**
 * A TypeScript view of a Svelte file at the same line numbers. Script bodies
 * are copied whole; markup expressions keep their inner code and get a `;` in
 * place of the closing brace; markup comments become block comments; block
 * tags and markup text stay blank.
 */
export function extractSvelte(source) {
  const out = Array.from(source, (ch) => (ch === "\n" || ch === "\r" ? ch : " "));
  const lower = source.toLowerCase();
  const ranges = [];
  const copy = (from, to) => {
    for (let at = from; at < to; at += 1) out[at] = source[at];
  };
  for (const tag of ["script", "style"]) {
    let at = 0;
    while (at < source.length) {
      const open = lower.indexOf(`<${tag}`, at);
      if (open === -1) break;
      const openEnd = source.indexOf(">", open);
      if (openEnd === -1) break;
      const close = lower.indexOf(`</${tag}`, openEnd);
      const bodyStart = openEnd + 1;
      const bodyEnd = close === -1 ? source.length : close;
      ranges.push([bodyStart, bodyEnd]);
      if (tag === "script") copy(bodyStart, bodyEnd);
      at = close === -1 ? source.length : source.indexOf(">", close) + 1 || source.length;
    }
  }
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf("<!--", at);
    if (open === -1) break;
    const close = source.indexOf("-->", open + 4);
    const bodyEnd = close === -1 ? source.length : close;
    copy(open + 4, bodyEnd);
    out[open] = "/";
    out[open + 1] = "*";
    out[open + 2] = " ";
    out[open + 3] = " ";
    if (close !== -1) {
      out[close] = "*";
      out[close + 1] = "/";
      out[close + 2] = " ";
    }
    ranges.push([open, close === -1 ? source.length : close + 3]);
    at = close === -1 ? source.length : close + 3;
  }
  const blocked = (index) => ranges.some(([a, b]) => index >= a && index < b);
  at = 0;
  while (at < source.length) {
    if (source[at] !== "{" || blocked(at)) {
      at += 1;
      continue;
    }
    const end = closingBrace(source, at);
    if (end === -1) break;
    const inner = source.slice(at + 1, end);
    const directive =
      /^(\s*(?:#if|#each|#await|#key|#snippet|:else\s+if|:then|:catch|@html|@const|@debug|@render)\s+)/.exec(
        inner,
      );
    if (directive) {
      copy(at + 1 + directive[0].length, end);
      out[end] = ";";
    } else if (!/^\s*[#/:@]/.test(inner)) {
      copy(at + 1, end);
      out[at] = " ";
      out[end] = ";";
    }
    at = end + 1;
  }
  return out.join("");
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
  const work = mkdtempSync(join(tmpdir(), "astra-ast-grep-"));
  try {
    const targets = files.map((file, index) => {
      if (!file.endsWith(".svelte")) return { path: file, original: file };
      const temp = join(work, `svelte-${index}.ts`);
      writeFileSync(temp, extractSvelte(readFileSync(file, "utf8")));
      return { path: temp, original: file };
    });
    const findings = [];
    for (const batch of chunks(targets, 120)) {
      const result = spawnSync(
        sg,
        ["scan", "-c", base, "--json=stream", "--no-ignore", "hidden", ...batch.map((item) => item.path)],
        { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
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
        if (!rules.some((prefix) => hit.ruleId.startsWith(prefix))) continue;
        const path = known.get(resolve(ROOT, hit.file));
        if (!path) continue;
        findings.push({
          path: relative(root, path).split(sep).join("/"),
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
