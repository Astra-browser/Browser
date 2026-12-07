#!/usr/bin/env node
// Correction (ADR-0002): a closed bug's regression test is a promise. This
// check stores each promise's hash in promises.lock and fails the build when
// the test is deleted, renamed, moved or changed, so a lane under pressure
// cannot loosen an assertion and land it green. The hash covers the test call
// and the titles of its enclosing describe blocks; whitespace, comments,
// trailing commas and quote style are normalised away, so a reformat passes.
//
// Repair a deliberate change in the same PR with `--add <issue> <file> <test>`
// or `--update <issue>`, never with a suppression flag. A promise that no
// longer holds is deleted with a reason in the PR. Deleting this check is an
// ADR-level decision, as for no-any and corrections.mjs.
//
// Usage:
//   node tools/promises.mjs
//   node tools/promises.mjs --add <issue> <file> <test>
//   node tools/promises.mjs --update <issue>
//   node tools/promises.mjs --root <dir>        (contract fixtures only)
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LOCK_NAME = "promises.lock";
const HEADER = "# issue\thash\tfile\ttest";
const CALL_KINDS = new Set(["describe", "it", "test", "check"]);
const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
const REGEX_DISALLOWED_PUNCT = new Set([")", "]", "}", "++", "--"]);
const REGEX_PREV_WORD = new Set([
  "return", "typeof", "instanceof", "case", "in", "new", "delete",
  "void", "throw", "do", "else", "yield", "await",
]);
const RESTRICTED = new Set(["return", "throw", "break", "continue", "yield"]);
const ASI_PREFIX = new Set(["++", "--"]);
const OPERATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=",
  "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
];

function decodeEscapes(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    i += 1;
    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "v") out += "\v";
    else if (next === "0") out += "\0";
    else if (next === "x") {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (next === "u" && raw[i + 1] === "{") {
      const end = raw.indexOf("}", i);
      out += String.fromCodePoint(Number.parseInt(raw.slice(i + 2, end), 16));
      i = end;
    } else if (next === "u") {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 1, i + 5), 16));
      i += 4;
    } else if (next === undefined) out += "\\";
    else if (next === "\n") continue;
    else out += next;
  }
  return out;
}

function readQuoted(source, start) {
  const quote = source[start];
  let i = start + 1;
  let raw = "";
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      raw += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === quote) return { end: i + 1, value: decodeEscapes(raw) };
    if (ch === "\n" || ch === "\r") break;
    raw += ch;
    i += 1;
  }
  throw new Error(`unterminated string at offset ${start}`);
}

function regexAllowedAfter(previous) {
  if (previous === null) return true;
  if (/^[A-Za-z_$]/.test(previous)) return REGEX_PREV_WORD.has(previous);
  if (REGEX_DISALLOWED_PUNCT.has(previous)) return false;
  return !/[0-9"'`]/.test(previous);
}

function skipInterpolation(source, i) {
  let depth = 1;
  let previous = null;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = readQuoted(source, i).end;
      previous = '"';
      continue;
    }
    if (ch === "`") {
      i = readTemplate(source, i).end;
      previous = "`";
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const newline = source.indexOf("\n", i);
      i = newline === -1 ? source.length : newline;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "/" && regexAllowedAfter(previous)) {
      i = readRegex(source, i);
      previous = ")";
      continue;
    }
    const operator = readOperator(source, i);
    if (operator) {
      previous = operator;
      i += operator.length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && IDENT_PART.test(source[end])) end += 1;
      previous = source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      previous = "{";
      i += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      previous = "}";
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    previous = ch;
    i += 1;
  }
  throw new Error("unterminated template interpolation");
}

function readTemplate(source, start) {
  let i = start + 1;
  const parts = [];
  let literal = "";
  let dynamic = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      literal += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      parts.push({ literal });
      return {
        end: i + 1,
        parts,
        value: dynamic ? null : decodeEscapes(parts[0].literal),
        text: source.slice(start, i + 1),
      };
    }
    if (ch === "$" && source[i + 1] === "{") {
      dynamic = true;
      parts.push({ literal });
      literal = "";
      const end = skipInterpolation(source, i + 2);
      parts.push({ expr: source.slice(i + 2, end - 1) });
      i = end;
      continue;
    }
    literal += ch;
    i += 1;
  }
  throw new Error(`unterminated template at offset ${start}`);
}

function regexAllowed(tokens) {
  const last = tokens[tokens.length - 1];
  if (!last) return true;
  if (last.type === "ident") return REGEX_PREV_WORD.has(last.text);
  if (last.type === "punct") return !REGEX_DISALLOWED_PUNCT.has(last.text);
  return false;
}

function readOperator(source, start) {
  for (const operator of OPERATORS) {
    if (source.startsWith(operator, start)) return operator;
  }
  return null;
}

function readRegex(source, start) {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i += 1;
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
      return i;
    } else if (ch === "\n") break;
    i += 1;
  }
  throw new Error(`unterminated regular expression at offset ${start}`);
}

function tokenize(source) {
  const tokens = [];
  let newline = false;
  const push = (token) => {
    if (newline) token.newlineBefore = true;
    newline = false;
    tokens.push(token);
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      if (ch === "\n" || ch === "\r") newline = true;
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
      newline = true;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) throw new Error(`unterminated comment at offset ${i}`);
      if (source.slice(i, end).includes("\n")) newline = true;
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const literal = readQuoted(source, i);
      push({ type: "string", value: literal.value, text: source.slice(i, literal.end) });
      i = literal.end;
      continue;
    }
    if (ch === "`") {
      const literal = readTemplate(source, i);
      push({ type: "template", value: literal.value, parts: literal.parts, text: literal.text });
      i = literal.end;
      continue;
    }
    if (ch === "/" && regexAllowed(tokens)) {
      const end = readRegex(source, i);
      push({ type: "regex", text: source.slice(i, end) });
      i = end;
      continue;
    }
    if (IDENT_START.test(ch)) {
      let end = i + 1;
      while (end < source.length && IDENT_PART.test(source[end])) end += 1;
      push({ type: "ident", text: source.slice(i, end) });
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[0-9A-Za-z_.]/.test(source[end])) end += 1;
      push({ type: "number", text: source.slice(i, end) });
      i = end;
      continue;
    }
    const operator = readOperator(source, i);
    if (operator) {
      push({ type: "punct", text: operator });
      i += operator.length;
      continue;
    }
    push({ type: "punct", text: ch });
    i += 1;
  }
  return tokens;
}

function matchParen(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "punct") continue;
    if (token.text === "(") depth += 1;
    else if (token.text === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function tokenLabel(token) {
  if (!token) return "(missing)";
  if (token.type === "string") return JSON.stringify(token.value);
  if (token.type === "template") return canonicalTemplate(token);
  return token.text;
}

function canonicalTemplate(token) {
  let out = "`";
  for (const part of token.parts) {
    if (part.literal !== undefined) {
      out += part.literal;
      continue;
    }
    const inner = tokenize(part.expr);
    out += "${" + canonical(inner, 0, inner.length - 1) + "}";
  }
  return out + "`";
}

function tokenText(token) {
  if (token.type === "string") return JSON.stringify(token.value);
  if (token.type === "template") return canonicalTemplate(token);
  return token.text;
}

function canonical(tokens, from, to) {
  const parts = [];
  let previous = null;
  for (let i = from; i <= to; i += 1) {
    const token = tokens[i];
    if (token.newlineBefore && previous) {
      const restricted = RESTRICTED.has(previous.text);
      const endsExpression =
        previous.type === "ident" ||
        previous.type === "number" ||
        previous.type === "string" ||
        previous.type === "template" ||
        previous.type === "regex" ||
        (previous.type === "punct" && (previous.text === ")" || previous.text === "]"));
      const startsPrefix =
        token.type === "punct" && ASI_PREFIX.has(token.text) && endsExpression;
      if (restricted || startsPrefix) parts.push("\n");
    }
    if (token.type === "punct" && token.text === ",") {
      const elision =
        previous === null ||
        (previous.type === "punct" && (previous.text === "[" || previous.text === ","));
      const next = tokens[i + 1];
      if (!elision && next && next.type === "punct" && ")]}".includes(next.text)) continue;
    }
    parts.push(tokenText(token));
    previous = token;
  }
  return parts.join(" ");
}

function collect(tokens, from, to, parents, out) {
  let i = from;
  while (i < to) {
    const token = tokens[i];
    if (token.type !== "ident" || !CALL_KINDS.has(token.text)) {
      i += 1;
      continue;
    }
    const receiver = tokens[i - 1];
    if (receiver && receiver.type === "punct" && (receiver.text === "." || receiver.text === "?.")) {
      i += 1;
      continue;
    }
    const open = i + 1;
    const openToken = tokens[open];
    if (!openToken || openToken.type !== "punct" || openToken.text !== "(") {
      i += 1;
      continue;
    }
    const close = matchParen(tokens, open);
    if (close === -1) {
      i += 1;
      continue;
    }
    const first = tokens[open + 1];
    const node = {
      kind: token.text,
      label: tokenLabel(first),
      name: first && (first.type === "string" || first.type === "template") ? first.value : null,
      open,
      close,
      describes: parents,
    };
    out.push(node);
    const innerParents = node.kind === "describe" ? [...parents, node.label] : parents;
    collect(tokens, open + 1, close, innerParents, out);
    i = close + 1;
  }
}

function promiseText(source, test) {
  const tokens = tokenize(source);
  const nodes = [];
  collect(tokens, 0, tokens.length, [], nodes);
  const matches = nodes.filter((node) => node.kind !== "describe" && node.name === test);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(`test name "${test}" is declared more than once`);
  }
  const node = matches[0];
  const lines = node.describes.map((label) => `describe ${label}`);
  lines.push(`${node.kind} ${canonical(tokens, node.open, node.close)}`);
  return lines.join("\n");
}

function hash(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function fail(message) {
  throw new Error(message);
}

function repoFile(root, file) {
  if (!file || path.isAbsolute(file)) fail(`expected a repository-relative file, got "${file}"`);
  const full = path.resolve(root, file);
  const relative = path.relative(root, full);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    fail(`"${file}" is outside ${root}`);
  }
  return relative.split(path.sep).join("/");
}

function lockFile(root) {
  return path.join(root, LOCK_NAME);
}

function safeField(value, label) {
  if (!value || /[\t\r\n]/.test(value)) {
    fail(`${label} must be non-empty and contain no tab or newline`);
  }
}

function readLock(root) {
  const file = lockFile(root);
  if (!existsSync(file)) fail(`${LOCK_NAME} is missing at ${file}`);
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  if (lines[0]?.trim() !== HEADER) {
    fail(`${LOCK_NAME} must start with: ${HEADER}`);
  }
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const raw = lines[i];
    if (raw.trim() === "") continue;
    const parts = raw.split("\t");
    if (parts.length !== 4) {
      fail(`${LOCK_NAME}:${i + 1}: expected 4 tab-separated fields, got ${parts.length}`);
    }
    const [issue, digest, filePath, test] = parts;
    if (!/^\d+$/.test(issue)) fail(`${LOCK_NAME}:${i + 1}: issue must be a number`);
    if (!/^[0-9a-f]{64}$/.test(digest)) fail(`${LOCK_NAME}:${i + 1}: hash must be 64 lowercase hex characters`);
    safeField(filePath, `${LOCK_NAME}:${i + 1}: file`);
    safeField(test, `${LOCK_NAME}:${i + 1}: test`);
    repoFile(root, filePath);
    rows.push({ issue, hash: digest, file: filePath, test });
  }
  const keys = new Set();
  for (const row of rows) {
    const key = `${row.issue}\t${row.file}\t${row.test}`;
    if (keys.has(key)) fail(`${LOCK_NAME}: duplicate promise #${row.issue} ${row.file} :: ${row.test}`);
    keys.add(key);
  }
  return rows;
}

function sortRows(rows) {
  return [...rows].sort((a, b) => {
    const byIssue = Number(a.issue) - Number(b.issue);
    if (byIssue !== 0) return byIssue;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.test === b.test) return 0;
    return a.test < b.test ? -1 : 1;
  });
}

function writeLock(root, rows) {
  const sorted = sortRows(rows);
  const body = sorted.map((row) => `${row.issue}\t${row.hash}\t${row.file}\t${row.test}`);
  const target = lockFile(root);
  const temp = `${target}.tmp`;
  writeFileSync(temp, `${[HEADER, ...body].join("\n")}\n`);
  renameSync(temp, target);
}

function exclusiveWrite(root, action) {
  const guard = `${lockFile(root)}.guard`;
  let handle;
  try {
    handle = openSync(guard, "wx");
  } catch {
    fail(`${LOCK_NAME} is being written by another process; delete ${guard} if it is stale`);
  }
  try {
    return action();
  } finally {
    closeSync(handle);
    unlinkSync(guard);
  }
}

function computeHash(root, file, test) {
  const full = path.join(root, file);
  if (!existsSync(full)) fail(`${file} does not exist`);
  const text = promiseText(readFileSync(full, "utf8"), test);
  if (text === null) fail(`no test named "${test}" in ${file}`);
  return hash(text);
}

function verify(root, rows) {
  const problems = [];
  const cache = new Map();
  for (const row of rows) {
    let source = cache.get(row.file);
    if (source === undefined) {
      const full = path.join(root, row.file);
      if (!existsSync(full)) {
        problems.push(`#${row.issue}: ${row.file} is missing`);
        cache.set(row.file, null);
        continue;
      }
      source = readFileSync(full, "utf8");
      cache.set(row.file, source);
    }
    if (source === null) continue;
    let text;
    try {
      text = promiseText(source, row.test);
    } catch (error) {
      problems.push(`#${row.issue}: ${row.file} :: ${error.message}`);
      continue;
    }
    if (text === null) {
      problems.push(
        `#${row.issue}: "${row.test}" is missing from ${row.file} (deleted, renamed or moved); ` +
          `for a deliberate rename or move, delete this row and --add the new identity`,
      );
      continue;
    }
    if (hash(text) !== row.hash) {
      problems.push(
        `#${row.issue}: "${row.test}" changed in ${row.file} (assertion or describe chain); ` +
          `run --update ${row.issue} only for a deliberate correction`,
      );
    }
  }
  if (problems.length) {
    console.error(`promises: FAILED (${problems.length} broken promise${problems.length === 1 ? "" : "s"})`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(`\nFix the test or record the deliberate change with --update <issue> in this PR.`);
    process.exit(1);
  }
  console.log(`promises: clean (${rows.length} locked test${rows.length === 1 ? "" : "s"})`);
}

function run() {
  const argv = process.argv.slice(2);
  let root = ROOT;
  let add = null;
  let update = undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      root = path.resolve(argv[i + 1] ?? "");
      i += 1;
    } else if (arg === "--add") {
      add = [argv[i + 1], argv[i + 2], argv[i + 3]];
      i += 3;
    } else if (arg === "--update") {
      update = argv[i + 1];
      i += 1;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (add) {
    const [issue, file, test] = add;
    if (!/^\d+$/.test(issue ?? "") || !file || !test) {
      fail("usage: --add <issue> <file> <test>");
    }
    exclusiveWrite(root, () => {
      const rows = existsSync(lockFile(root)) ? readLock(root) : [];
      const relative = repoFile(root, file);
      safeField(relative, "file");
      safeField(test, "test name");
      const digest = computeHash(root, relative, test);
      const conflict = rows.find((row) => row.file === relative && row.test === test);
      if (conflict && conflict.issue !== issue) {
        fail(`"${test}" in ${relative} is already locked to #${conflict.issue}`);
      }
      const next = rows.filter(
        (row) => !(row.issue === issue && row.file === relative && row.test === test),
      );
      next.push({ issue, hash: digest, file: relative, test });
      writeLock(root, next);
      console.log(`promises: locked #${issue} ${relative} :: ${test}`);
    });
    return;
  }

  if (update !== undefined) {
    if (!/^\d+$/.test(update ?? "")) fail("usage: --update <issue>");
    exclusiveWrite(root, () => {
      const rows = readLock(root);
      const matching = rows.filter((row) => row.issue === update);
      if (matching.length === 0) fail(`no promises are locked to #${update}`);
      for (const row of matching) {
        row.hash = computeHash(root, row.file, row.test);
      }
      writeLock(root, rows);
      console.log(`promises: updated ${matching.length} promise${matching.length === 1 ? "" : "s"} for #${update}`);
    });
    return;
  }

  verify(root, readLock(root));
}

try {
  run();
} catch (error) {
  console.error(`promises: ${error.message}`);
  process.exit(1);
}
