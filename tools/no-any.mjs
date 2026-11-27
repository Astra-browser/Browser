#!/usr/bin/env node
// Correction (ADR-0002): ADR-0001 bans the token `any`, the directive
// `@ts-ignore` and the phrase `as unknown as` in first-party TypeScript. This
// check makes that ban a build failure instead of a review note. When it fails,
// fix the shape at the boundary (typed adapter, schema or type guard over
// `unknown`); do not widen the scan, add a baseline or suppress a line.
//
// Scan (§ADR-0001): `ui/**/*.{ts,tsx,svelte}`, minus build output and
// dependencies. Comments and string literals are blanked before the `any` and
// `as unknown as` match so prose cannot trip it; `@ts-ignore` is matched in the
// comment view because it only exists there.
//
// Generated-file exceptions, by exact path, all generated and never edited:
// - `bindings.ts` is Tauri Specta output (see ui/app/AGENTS.md, brand-lint).
// - `shared/i18n/runtime.d.ts` is emitted by `paraglide-js compile` (gitignored).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCAN_ROOT = join(ROOT, "ui");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".svelte-kit", "coverage"]);
const EXTENSIONS = new Set([".ts", ".tsx", ".svelte"]);
const GENERATED = new Set([
  "ui/app/src/shared/ipc/bindings.ts",
  "ui/app/src/shared/i18n/runtime.d.ts",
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

/**
 * Two views of the source, both the same length as it. `code` has comments,
 * strings, templates and regex literals blanked; `comments` keeps comments but
 * blanks the other three. Interpolation code inside a template stays visible in
 * both.
 */
function views(source) {
  const code = [...source];
  const comments = [...source];
  const blank = (chars, at) => {
    if (chars[at] !== "\n") chars[at] = " ";
  };
  const blankBoth = (at) => {
    blank(code, at);
    blank(comments, at);
  };
  const n = source.length;
  // Where to return after a nested template interpolation closes.
  const stack = [];
  let mode = "code";
  let depth = 0;
  let lastSignificant = "";
  let i = 0;

  const startsRegex = () =>
    lastSignificant === "" || "(,=:[!&|?{};+-*%~^<>".includes(lastSignificant);

  while (i < n) {
    const ch = source[i];
    if (mode === "line") {
      if (ch === "\n") mode = "code";
      else blank(code, i);
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (ch === "*" && source[i + 1] === "/") {
        blank(code, i);
        blank(code, i + 1);
        i += 2;
        mode = "code";
        continue;
      }
      blank(code, i);
      i += 1;
      continue;
    }
    if (mode === "html") {
      if (ch === "-" && source.startsWith("-->", i)) {
        blank(code, i);
        blank(code, i + 1);
        blank(code, i + 2);
        i += 3;
        mode = "code";
        continue;
      }
      blank(code, i);
      i += 1;
      continue;
    }
    if (mode === "single" || mode === "double") {
      if (ch === "\\") {
        blankBoth(i);
        blankBoth(i + 1);
        i += 2;
        continue;
      }
      blankBoth(i);
      i += 1;
      if ((mode === "single" && ch === "'") || (mode === "double" && ch === '"'))
        mode = "code";
      continue;
    }
    if (mode === "template") {
      if (ch === "\\") {
        blankBoth(i);
        blankBoth(i + 1);
        i += 2;
        continue;
      }
      if (ch === "`") {
        blankBoth(i);
        i += 1;
        mode = "code";
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        blankBoth(i);
        blankBoth(i + 1);
        stack.push(depth);
        depth = 0;
        i += 2;
        mode = "code";
        lastSignificant = "{";
        continue;
      }
      blankBoth(i);
      i += 1;
      continue;
    }
    // mode === "code"
    if (ch === "<" && source.startsWith("<!--", i)) {
      blank(code, i);
      blank(code, i + 1);
      blank(code, i + 2);
      blank(code, i + 3);
      i += 4;
      mode = "html";
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      blank(code, i);
      blank(code, i + 1);
      i += 2;
      mode = "line";
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      blank(code, i);
      blank(code, i + 1);
      i += 2;
      mode = "block";
      continue;
    }
    if (ch === "'" || ch === '"') {
      blankBoth(i);
      mode = ch === "'" ? "single" : "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      blankBoth(i);
      mode = "template";
      i += 1;
      continue;
    }
    if (ch === "/" && startsRegex()) {
      // A regex literal: blank it up to its closing slash and flags.
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (source[j] === "[") inClass = true;
        else if (source[j] === "]") inClass = false;
        else if (source[j] === "/" && !inClass) {
          j += 1;
          while (j < n && /[a-z]/i.test(source[j])) j += 1;
          break;
        } else if (source[j] === "\n") break;
        j += 1;
      }
      for (let k = i; k < j; k += 1) blankBoth(k);
      i = j;
      lastSignificant = "/";
      continue;
    }
    if (stack.length) {
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        if (depth === 0) {
          depth = stack.pop();
          i += 1;
          mode = "template";
          lastSignificant = "}";
          continue;
        }
        depth -= 1;
      }
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
    i += 1;
  }
  return { code: code.join(""), comments: comments.join("") };
}

const RULES = [
  { name: "any", pattern: /(?<!\.)\bany\b/g, view: "code" },
  { name: "as unknown as", pattern: /as\s+unknown\s+as/g, view: "code" },
  { name: "@ts-ignore", pattern: /@ts-ignore/g, view: "comments" },
];

const findings = [];
for (const file of walk(SCAN_ROOT)) {
  const path = relative(ROOT, file).split(sep).join("/");
  if (GENERATED.has(path)) continue;
  const source = readFileSync(file, "utf8");
  const seen = views(source);
  const lineStarts = [0];
  for (let i = 0; i < source.length; i += 1) if (source[i] === "\n") lineStarts.push(i + 1);
  const lineOf = (at) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  for (const rule of RULES) {
    const text = seen[rule.view];
    for (const match of text.matchAll(rule.pattern)) {
      findings.push({ path, line: lineOf(match.index), rule: rule.name });
    }
  }
}

if (findings.length) {
  console.error(`no-any: FAILED (${findings.length} violation${findings.length === 1 ? "" : "s"})`);
  for (const finding of findings) console.error(`  ${finding.path}:${finding.line}  ${finding.rule}`);
  console.error("Fix the boundary (typed adapter, schema or type guard), not the scan.");
  process.exit(1);
}
console.log("no-any: clean");
