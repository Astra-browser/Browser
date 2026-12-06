#!/usr/bin/env node
// Golden-capture contract: F-003. The capture server serves only regular files
// beneath its dist root. A request path is decoded, resolved, and refused when
// the lexical or the real (symlink-resolved) path escapes the root.
//
// Usage: node tests/contract/golden_capture_containment.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only. `serve.ts` is loaded through Node's
// type stripping, which is why DEV_SETUP.md pins Node >= 24.
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, finish } from "./lib/harness.mjs";
import {
  routeRequest,
  resolveAssetPath,
} from "../../tools/golden-capture/serve.ts";

const work = mkdtempSync(path.join(tmpdir(), "astra-f003-"));
const root = path.join(work, "dist");
mkdirSync(path.join(root, "assets"), { recursive: true });
writeFileSync(path.join(root, "golden.html"), "<!doctype html>");
writeFileSync(path.join(root, "assets", "app.js"), "console.log(1)");

const inside = (pathname) => resolveAssetPath(root, pathname);
const routed = (pathname) => routeRequest(root, pathname).status;

try {
  // The handler's own decision is the resolver's; both answer the payloads.
  check("the handler serves golden.html", routed("/") === 200);
  check("the handler serves a nested asset", routed("/assets/app.js") === 200);
  check(
    "the handler refuses the F-003 payload",
    routed("/%2e%2e%2fcapture.ts") === 404,
  );
  check(
    "the handler refuses a plain parent segment",
    routed("/../capture.ts") === 404,
  );
  check(
    "the handler refuses a NUL byte",
    routed("/golden.html%00.png") === 404,
  );

  // The served tree still resolves.
  check(
    "root maps to golden.html",
    inside("/")?.requestPath === "/golden.html",
  );
  check("a direct asset resolves", inside("/golden.html")?.file !== undefined);
  check(
    "a nested asset resolves",
    inside("/assets/app.js")?.file !== undefined,
  );

  // The F-003 payload: an encoded slash after encoded dot segments. URL parsing
  // leaves this intact, decodeURIComponent makes it `../`, and the old handler
  // joined it straight out of dist.
  check(
    "encoded-slash parent segment is refused",
    inside("/%2e%2e%2fcapture.ts") === null,
  );
  check("plain parent segment is refused", inside("/../capture.ts") === null);
  check(
    "encoded dot segment with a plain slash is refused",
    inside("/%2e%2e/capture.ts") === null,
  );
  check(
    "repeated parent segments are refused",
    inside("/..%2f..%2fcapture.ts") === null,
  );
  check(
    "an encoded backslash parent segment is refused",
    inside("/%2e%2e%5ccapture.ts") === null,
  );
  check("a NUL byte is refused", inside("/golden.html%00.png") === null);
  check("malformed percent-encoding is refused", inside("/%E0%A4%A") === null);
  check(
    "a missing file in the root does not resolve",
    inside("/capture.ts") === null,
  );

  // Links are resolved before the containment decision. A directory link is a
  // junction on Windows, which needs no elevation, so this row runs there.
  const outsideDir = path.join(work, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(path.join(outsideDir, "secret.txt"), "outside\n");
  let linked = false;
  try {
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outsideDir, path.join(root, "escape-dir"), kind);
    symlinkSync(path.join(root, "assets"), path.join(root, "alias-dir"), kind);
    linked = true;
  } catch (error) {
    console.log(`SKIP link escape (${error?.code ?? "unavailable"})`);
  }
  if (linked) {
    check(
      "a directory link that leaves the root is refused",
      inside("/escape-dir/secret.txt") === null,
    );
    check(
      "an encoded parent segment cannot reach a linked name",
      inside("/%2e%2e%2fescape-dir/secret.txt") === null,
    );
    check(
      "an in-root directory link still resolves",
      inside("/alias-dir/app.js")?.file !== undefined,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

finish("golden_capture_containment");
