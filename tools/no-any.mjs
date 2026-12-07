#!/usr/bin/env node
// Correction (ADR-0002): ADR-0001 bans the token `any`, the directive
// `@ts-ignore` and the phrase `as unknown as` in first-party TypeScript. This
// check makes that ban a build failure instead of a review note. When it fails,
// fix the shape at the boundary (typed adapter, schema or type guard over
// `unknown`); do not widen the scan, add a baseline or suppress a line.
//
// Scan (§ADR-0001): `ui/**/*.{ts,tsx,svelte}`, minus build output and
// dependencies, or only the paths given on the command line (`check:fast`
// passes its changed set). Comments and string literals are blanked before the
// `any` and `as unknown as` match so prose cannot trip it; `@ts-ignore` is
// matched in the comment view because it only exists there.
//
// Generated-file exceptions, by exact path, all generated and never edited:
// - `bindings.ts` is Tauri Specta output (see ui/app/AGENTS.md, brand-lint).
// - `shared/i18n/*.d.ts` is emitted by `paraglide-js compile` (gitignored).
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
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

/**
 * Blanks Svelte markup, keeping `<script>` bodies and `{…}` expressions. Markup
 * text has no quoting semantics, so letting the JS lexer see an apostrophe in
 * prose used to blank the rest of the file. The result has the same length.
 */
function maskSvelte(source) {
  const out = [...source];
  const blank = (from, to) => {
    for (let at = from; at < to; at += 1) if (out[at] !== "\n") out[at] = " ";
  };
  const n = source.length;
  const lower = source.toLowerCase();
  let i = 0;
  while (i < n) {
    const scriptAt = lower.indexOf("<script", i);
    const braceAt = source.indexOf("{", i);
    const next = Math.min(scriptAt === -1 ? n : scriptAt, braceAt === -1 ? n : braceAt);
    blank(i, next);
    if (next === n) break;
    if (next === scriptAt) {
      const openEnd = source.indexOf(">", scriptAt) + 1;
      if (openEnd === 0) break;
      blank(scriptAt, openEnd);
      const closeAt = lower.indexOf("</script", openEnd);
      const closeEnd = closeAt === -1 ? n : source.indexOf(">", closeAt) + 1;
      blank(closeAt === -1 ? n : closeAt, closeEnd);
      i = closeEnd;
      continue;
    }
    let depth = 0;
    let quote = null;
    let at = next;
    for (; at < n; at += 1) {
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
        if (depth === 0) {
          at += 1;
          break;
        }
      }
    }
    i = at;
  }
  return out.join("");
}

/**
 * Two views of the source, both the same length as it. `code` has comments,
 * strings, templates and regex literals blanked; `comments` keeps comments but
 * blanks the other three. Interpolation code inside a template stays visible in
 * both.
 */
function views(source, isSvelte) {
  if (isSvelte) source = maskSvelte(source);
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
  let lastWord = "";
  let i = 0;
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

  const startsRegex = () =>
    lastSignificant === "" ||
    "(,=:[!&|?{};+-*%~^<>".includes(lastSignificant) ||
    REGEX_KEYWORDS.has(lastWord);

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
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[\w$]/.test(source[end])) end += 1;
      lastWord = source.slice(i, end);
      lastSignificant = source[end - 1];
      i = end;
      continue;
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
    i += 1;
  }
  return { code: code.join(""), comments: comments.join("") };
}

const RULES = [
  { name: "any", pattern: /(?<!\.)\bany\b(?!\s*:)/g, view: "code" },
  { name: "as unknown as", pattern: /as\s+unknown\s+as/g, view: "code" },
  { name: "@ts-ignore", pattern: /@ts-ignore/g, view: "comments" },
];

const findings = [];
const arguments_ = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
let targets;
if (arguments_.length) {
  const scanRoot = realpathSync(SCAN_ROOT);
  targets = [];
  for (const argument of arguments_) {
    const target = isAbsolute(argument) ? argument : join(ROOT, argument);
    let real;
    try {
      real = realpathSync(target);
    } catch {
      continue;
    }
    const boundary = relative(scanRoot, real);
    if (boundary !== "" && (boundary.startsWith("..") || isAbsolute(boundary))) continue;
    const info = statSync(real);
    if (info.isFile()) {
      const dot = real.lastIndexOf(".");
      if (dot !== -1 && EXTENSIONS.has(real.slice(dot))) targets.push(real);
    } else if (info.isDirectory()) {
      targets.push(...walk(real));
    }
  }
} else {
  targets = walk(SCAN_ROOT);
}
for (const file of targets) {
  const path = relative(ROOT, file).split(sep).join("/");
  if (GENERATED.has(path)) continue;
  const source = readFileSync(file, "utf8");
  const seen = views(source, path.endsWith(".svelte"));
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
