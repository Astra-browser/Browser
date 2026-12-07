#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// #122: Rust is gated the same way TypeScript is. ADR-0001/ADR-0002 say a rule
// that lives in review is not a rule, so the lint set lives in the root
// Cargo.toml, every crate opts in, CI promotes warnings to errors, and this
// suite fails the build if any of those three pieces drift or if a crate root
// starts silencing the set wholesale.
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

const rust = block("rust");
const clippy = block("clippy");

check("Cargo.toml declares [workspace.lints.rust]", rust !== "");
check("Cargo.toml declares [workspace.lints.clippy]", clippy !== "");
check("unsafe code is denied", /^unsafe_code\s*=\s*"deny"/m.test(rust), rust);
check("the unused group is enabled", /^unused\s*=/m.test(rust), rust);
check("clippy::all is enabled", /^all\s*=/m.test(clippy), clippy);
check("clippy::pedantic is enabled", /^pedantic\s*=/m.test(clippy), clippy);

const allowed = [...clippy.matchAll(/^([a-z_]+)\s*=\s*"allow"/gm)].map((m) => m[1]).sort();
check(
  "only the two recorded pedantic rules are allowed",
  JSON.stringify(allowed) === JSON.stringify(["missing_errors_doc", "too_many_lines"]),
  JSON.stringify(allowed),
);
check(
  "each allow carries a reason in the same block",
  clippy.includes("ADR-0002"),
  clippy,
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

const job = ci.slice(ci.indexOf("  rust-lints:"));
check("CI registers a rust-lints job", job.startsWith("  rust-lints:"), ci.slice(0, 40));
check("CI formats the Rust tree", /cargo fmt --all --check/.test(job), job.slice(0, 600));
check(
  "CI denies every clippy warning",
  /cargo clippy --workspace --all-targets -- -D warnings/.test(job),
  job.slice(0, 600),
);
check("CI installs clippy and rustfmt", /rustup component add clippy rustfmt/.test(job), job.slice(0, 600));
check("CI does not cap or allow lints", !/--cap-lints|-A\s/.test(job), job.slice(0, 600));
check("TESTING.md names the Rust gate", /cargo clippy --workspace --all-targets/.test(testing));

summary("rust_lints");
process.exitCode = exitCode();
