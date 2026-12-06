#!/usr/bin/env node
// Correction (ADR-0002): a correction is a check, a type or a restructure, never
// a prose paragraph and never a comment. This check makes three of that ADR's
// rules fail the build:
//
//   1. unreferenced TODO / FIXME / HACK / XXX / workaround / quick-fix /
//      for-now language in a comment. "Referenced" means the marker is followed
//      by a parenthesised owner or ticket, e.g. `TODO(#33)`, `FIXME(P4-T08)`,
//      `TODO(windows-port)`, or by `: <url>` / `#<number>`.
//   2. commented-out code, matched conservatively: a comment body that is a
//      statement (declaration keyword with punctuation, assignment, call, or a
//      bare closing brace) rather than prose.
//   3. a file whose comment lines exceed 20% of its non-blank lines.
//
// When this fails, delete the comment (the fix belongs in a check, a type or an
// ADR), or reference the marker to the ticket that owns it. Do not widen the
// scan, add a baseline or suppress a line.
//
// Scan: first-party source under ui, crates, forge, tests, tools, overlay,
// passkeys, blocker and config. Excluded: docs (prose), patches (upstream
// Firefox diffs, not our comments), vendored/generated trees, and the exact
// generated files tools/no-any.mjs also excludes. This file is exempt from its
// own rules because it must name the patterns they forbid; see ADR-0002.
//
// Usage: node tools/corrections.mjs [path ...]
// With no path it scans the repository roots above.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCAN_ROOTS = [
  "ui", "crates", "forge", "tests", "tools", "overlay", "passkeys", "blocker", "config", "setup.sh",
];
const EXTENSIONS = new Set([
  ".ts", ".tsx", ".mjs", ".js", ".cjs", ".svelte", ".css", ".rs", ".py", ".sh", ".ps1",
]);
const SKIP_DIRS = new Set([
  "node_modules", "target", "dist", "build", ".svelte-kit", "coverage", "out", ".git",
  "vendor", "obj-astra-linux", "obj-astra-windows",
]);
const EXEMPT_FILES = new Set([
  "tools/corrections.mjs",
  // Generated, never edited (same list as tools/no-any.mjs).
  "ui/app/src/shared/ipc/bindings.ts",
  "ui/app/src/shared/i18n/messages.d.ts",
  "ui/app/src/shared/i18n/registry.d.ts",
  "ui/app/src/shared/i18n/runtime.d.ts",
  "ui/app/src/shared/i18n/server.d.ts",
]);
const DENSITY_LIMIT = 0.2;

const MARKER = /\b(TODO|FIXME|HACK|XXX|workaround|quick[-\s]?fix|for[-\s]now)\b/i;
const REFERENCE = /^(?:\s*\([^)]+\)|\s*:\s*(?:https?:\/\/\S+|#\d+|\S+\.(?:md|py|mjs|sh)))/;

// Conservative: a comment body is commented-out code only when it is a
// complete, statement-shaped line. Prose that happens to start with a keyword
// ("for the fewest turns…", "while the items…") or a formula ("rank = 10 * …")
// is deliberately not matched, so the finding stays trustworthy.
const CODE_BODY = [
  /^(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=/,
  /^(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/,
  /^(?:export\s+)?(?:default\s+)?class\s+[A-Za-z_$][\w$]*(?:\s+extends\b|\s*\{)/,
  /^(?:pub\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*\s*[<(]/,
  /^impl(?:\s+<[^>]*>)?\s+[A-Za-z_]/,
  /^(?:pub\s+)?struct\s+[A-Za-z_]\w*(?:\s*[<({;])/,
  /^use\s+[A-Za-z_][\w:]*\s*;/,
  /^def\s+[A-Za-z_]\w*\s*\(/,
  /^class\s+[A-Za-z_]\w*(?:\([^)]*\))?\s*:/,
  /^(?:if|for|while|switch|catch)\s*\([^)]*\)\s*[{:]?$/,
  /^return\s+[^;]+;$/,
  /^[A-Za-z_$][\w$.]*\s*\([^)]*\)\s*;$/,
  /^(?:self|this)\.[\w.]+\s*=/,
  /^[A-Za-z_$][\w$]*\s*=\s*[^=].*;$/,
  /^[}\])];$/,
];

function walk(target, files) {
  let info;
  try {
    info = statSync(target);
  } catch {
    return;
  }
  if (info.isFile()) {
    files.push(target);
    return;
  }
  let entries;
  try {
    entries = readdirSync(target, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) walk(join(target, entry.name), files);
      continue;
    }
    if (EXTENSIONS.has(extname(entry.name))) files.push(join(target, entry.name));
  }
}

const stripMarkers = (raw) =>
  raw
    .replace(/^\s*(?:\/\/+|<!--|\/\*+|\*+)/, "")
    .replace(/(?:\*\/|-->)\s*$/, "")
    .trim();

/** Index where a comment opens in one line, skipping quoted strings. */
function commentStart(text, allowLine, hash) {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (hash) {
      if (ch === '"' || ch === "'" || ch === "`") {
        i = skipQuote(text, i);
        continue;
      }
      if (ch === "#") {
        const before = text.slice(0, i);
        const shellRule = before === "" || /\s$/.test(before);
        if (shellRule) return { at: i, block: false };
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipQuote(text, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") return { at: i, block: true };
    if (
      allowLine &&
      ch === "/" &&
      text[i + 1] === "/" &&
      (i === 0 || /[\s;{}(),]/.test(text[i - 1]))
    ) {
      return { at: i, block: false };
    }
    i += 1;
  }
  return null;
}

function skipQuote(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return i;
}

/**
 * Comment lines of a file. Each entry carries its 1-based line number and the
 * comment body with the marker removed. Strings are skipped, so a URL or a
 * quoted `#` cannot open a comment; in Svelte only `<script>`, `<style>` and
 * `<!-- -->` content counts, never markup text.
 */
function commentLines(file, source) {
  const ext = extname(file);
  const lines = source.split(/\r?\n/);
  const comments = [];
  const hash = ext === ".py" || ext === ".sh" || ext === ".ps1";
  const push = (line, body) => comments.push({ line, body: stripMarkers(body) });

  if (hash) {
    let inDoc = null;
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i].trim();
      if (inDoc) {
        if (text.endsWith(inDoc)) inDoc = null;
        continue;
      }
      const found = commentStart(text, false, true);
      if (found) push(i + 1, text.slice(found.at));
      const doc = text.match(/^[rubfRUBF]*("""|''')/);
      if (doc && !text.slice(doc[0].length).includes(doc[1])) inDoc = doc[1];
    }
    return comments;
  }

  const allowLine = ext !== ".css";
  const rust = ext === ".rs";
  const svelte = ext === ".svelte";
  let region = svelte ? "markup" : "code";
  let block = false;
  let depth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    let text = lines[i];

    if (block) {
      if (region === "markup") {
        push(i + 1, text.trim());
        if (text.includes("-->")) block = false;
        continue;
      }
      push(i + 1, text.trim());
      if (rust) {
        depth += (text.match(/\/\*/g) ?? []).length;
        depth -= (text.match(/\*\//g) ?? []).length;
        if (depth <= 0) block = false;
      } else if (text.includes("*/")) {
        block = false;
      }
      continue;
    }

    if (region === "markup") {
      const open = text.indexOf("<!--");
      if (open !== -1) {
        const raw = text.slice(open);
        push(i + 1, raw);
        if (!raw.includes("-->")) block = true;
        continue;
      }
      const script = text.indexOf("<script");
      const style = text.indexOf("<style");
      if (script !== -1) {
        region = "script";
        text = text.slice(script + "<script".length);
      } else if (style !== -1) {
        region = "style";
        text = text.slice(style + "<style".length);
      } else {
        continue;
      }
    }
    if (region === "script" && text.includes("</script")) {
      text = text.slice(0, text.indexOf("</script"));
      region = "markup";
    }
    if (region === "style" && text.includes("</style")) {
      text = text.slice(0, text.indexOf("</style"));
      region = "markup";
    }

    const lineComments = region === "style" ? false : region === "script" ? true : allowLine;
    const found = commentStart(text, lineComments, false);
    if (!found) continue;
    push(i + 1, text.slice(found.at));
    if (found.block) {
      if (rust) {
        depth =
          (text.slice(found.at).match(/\/\*/g) ?? []).length -
          (text.slice(found.at).match(/\*\//g) ?? []).length;
        block = depth > 0;
      } else {
        block = !text.slice(found.at).includes("*/");
      }
    }
  }
  return comments;
}

const files = [];
const args = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
if (args.length) {
  for (const arg of args) walk(arg, files);
} else {
  for (const root of SCAN_ROOTS) walk(join(ROOT, root), files);
}

const findings = [];
for (const file of files) {
  const path = relative(ROOT, file).split(sep).join("/");
  if (EXEMPT_FILES.has(path)) continue;
  const source = readFileSync(file, "utf8");
  const lines = source.split(/\r?\n/);
  const nonBlank = lines.filter((line) => line.trim() !== "").length;
  const comments = commentLines(file, source);

  for (const comment of comments) {
    const marker = comment.body.match(MARKER);
    if (marker) {
      const ref = comment.body.slice(marker.index + marker[0].length);
      if (!REFERENCE.test(ref)) {
        findings.push({ path, line: comment.line, rule: "unreferenced-marker", detail: marker[0] });
      }
    }
    const body = comment.body.replace(/^\s*[*]+/, "").trim();
    if (body && CODE_BODY.some((pattern) => pattern.test(body))) {
      findings.push({ path, line: comment.line, rule: "commented-out-code", detail: body.slice(0, 80) });
    }
  }

  if (nonBlank > 0 && comments.length / nonBlank > DENSITY_LIMIT) {
    findings.push({
      path,
      line: 1,
      rule: "comment-density",
      detail: `${comments.length}/${nonBlank} = ${((comments.length / nonBlank) * 100).toFixed(1)}%`,
    });
  }
}

if (findings.length) {
  const byRule = new Map();
  for (const finding of findings) {
    if (!byRule.has(finding.rule)) byRule.set(finding.rule, []);
    byRule.get(finding.rule).push(finding);
  }
  console.error(`corrections: FAILED (${findings.length} violation${findings.length === 1 ? "" : "s"})`);
  for (const [rule, list] of byRule) {
    console.error(`\n${rule} (${list.length}):`);
    for (const finding of list) console.error(`  ${finding.path}:${finding.line}  ${finding.detail}`);
  }
  console.error("\nDelete the comment or move the reasoning to a check, a type or an ADR.");
  process.exit(1);
}
console.log("corrections: clean");
