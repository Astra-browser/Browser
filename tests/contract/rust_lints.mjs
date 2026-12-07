#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// #122: Rust is gated the same way TypeScript is. ADR-0001/ADR-0002 say a rule
// that lives in review is not a rule, so the lint set lives in the root
// Cargo.toml, every crate opts in, CI promotes warnings to errors, and this
// suite fails the build if any of those three pieces drift, weaken or move. It
// checks each required lint's effective level (table form included), not just
// the presence of a key, and reads the CI commands from the `rust-lints` job
// itself so a step moved to another job fails.
import fs from "node:fs";
import path from "node:path";
import { ROOT, check, exitCode, summary } from "./lib/harness.mjs";

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

const manifest = read("Cargo.toml");
const ci = read(".github/workflows/ci-fast.yml");
const testing = read("docs/astra/TESTING.md");

const members = [...manifest.matchAll(/"crates\/([a-z0-9-]+)"/g)].map((m) => m[1]);
check("the workspace lists its member crates", members.length === 12, `${members.length}`);

const block = (name) => {
  const start = manifest.indexOf(`[workspace.lints.${name}]`);
  if (start < 0) return "";
  const rest = manifest.slice(start + 1);
  const end = rest.search(/\n\[/);
  return end < 0 ? rest : rest.slice(0, end);
};

/** key -> effective level, accepting `key = "warn"` and table form. */
const levels = (text) => {
  const out = new Map();
  const entry =
    /^([A-Za-z0-9_]+)\s*=\s*(?:"(allow|warn|deny)"|\{[^}]*?\blevel\s*=\s*"(allow|warn|deny)")/gm;
  for (const match of text.matchAll(entry)) out.set(match[1], match[2] || match[3]);
  return out;
};

const rust = block("rust");
const clippy = block("clippy");
const rustLevels = levels(rust);
const clippyLevels = levels(clippy);

check("Cargo.toml declares [workspace.lints.rust]", rust !== "");
check("Cargo.toml declares [workspace.lints.clippy]", clippy !== "");

const requiredRust = {
  unsafe_code: "deny",
  unused: "warn",
  missing_debug_implementations: "warn",
  rust_2018_idioms: "warn",
};
for (const [lint, want] of Object.entries(requiredRust)) {
  check(
    `rust lint ${lint} is ${want}`,
    rustLevels.get(lint) === want,
    `${lint}=${rustLevels.get(lint) ?? "absent"}`,
  );
}

const requiredClippy = { all: "warn", pedantic: "warn" };
for (const [lint, want] of Object.entries(requiredClippy)) {
  check(
    `clippy lint ${lint} is ${want}`,
    clippyLevels.get(lint) === want,
    `${lint}=${clippyLevels.get(lint) ?? "absent"}`,
  );
}

const allowed = [...rustLevels, ...clippyLevels]
  .filter(([, level]) => level === "allow")
  .map(([lint]) => lint)
  .sort();
check(
  "only the two recorded pedantic rules are allowed",
  JSON.stringify(allowed) === JSON.stringify(["missing_errors_doc", "too_many_lines"]),
  JSON.stringify(allowed),
);
check("each allow carries a reason in the same manifest", manifest.includes("ADR-0002"));
check(
  "the allowed rules are explained in a comment",
  clippy.split(/\r?\n/).some((line) => line.trim().startsWith("#")),
);

for (const crate of members) {
  const rel = `crates/${crate}/Cargo.toml`;
  const text = exists(rel) ? read(rel) : "";
  check(`${crate} opts into the workspace lints`, /^\[lints\]\r?\nworkspace = true$/m.test(text), rel);
}

const rustFiles = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel);
    else if (entry.name.endsWith(".rs") && rel.split(path.sep).includes("src")) rustFiles.push(rel);
  }
};
for (const crate of members) walk(path.join(ROOT, "crates", crate, "src"));

const blanket = rustFiles.filter((rel) => /^#!\[(allow|expect)\(/m.test(fs.readFileSync(rel, "utf8")));
check(
  "no crate root silences a lint wholesale",
  blanket.length === 0,
  blanket.map((rel) => path.relative(ROOT, rel)).join(", "),
);

const jobStart = ci.search(/^  rust-lints:\s*$/m);
check("CI registers a rust-lints job", jobStart >= 0, ci.slice(0, 40));
const after = jobStart < 0 ? "" : ci.slice(jobStart);
const nextJob = after.slice(1).search(/^  \S[^\n]*:\s*$/m);
const job = nextJob < 0 ? after : after.slice(0, nextJob + 1);
check("CI formats the Rust tree in the job", /cargo fmt --all --check/.test(job), job.slice(0, 400));
check(
  "CI denies every clippy warning in the job",
  /cargo clippy --workspace --all-targets -- -D warnings/.test(job),
  job.slice(0, 400),
);
check("CI installs clippy and rustfmt in the job", /rustup component add clippy rustfmt/.test(job));
check("CI does not cap or allow lints", !/--cap-lints|(^|\s)-A\s/m.test(job), job.slice(0, 400));
check("TESTING.md names the Rust gate", /cargo clippy --workspace --all-targets/.test(testing));

summary("rust_lints");
process.exitCode = exitCode();
