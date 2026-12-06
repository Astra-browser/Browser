#!/usr/bin/env node
// Chrome extension intake contract: the pure review mapping and the store URL
// rule, with the Rust sidecar stubbed. The live probe
// (`tools/perf/stress/chrome_ext_probe.py`) covers the real CRX3 install.
//
// Usage: node tests/contract/chrome_extensions.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { readFileSync } from "node:fs";
import { ROOT, HOST, check, passed, failed } from "./lib/harness.mjs";

const mod = await import(pathToFileURL(path.join(HOST, "ChromeExtensions.sys.mjs")).href);
const { WebExtensions } = await import(pathToFileURL(path.join(HOST, "WebExtensions.sys.mjs")).href);

// --- store URL rule -------------------------------------------------------
const ID = "ddkjiahejlhfcafbddmgiahcphecmpfh";
check("a Chrome Web Store detail URL yields its id", mod.storeIdFromUrl(`https://chromewebstore.google.com/detail/ublock-origin-lite/${ID}`) === ID);
check("the legacy Web Store path yields its id", mod.storeIdFromUrl(`https://chrome.google.com/webstore/detail/ublock-origin-lite/${ID}`) === ID);
check("a query id yields the id", mod.storeIdFromUrl(`https://chromewebstore.google.com/detail/x?hl=en&id=${ID}`) === ID);
check("a non-listing URL is refused", mod.storeIdFromUrl("https://example.com/detail/x") === null);
check("an invalid id is refused", mod.storeIdFromUrl("https://chromewebstore.google.com/detail/x/not-an-id") === null);
check("a javascript URL is refused", mod.storeIdFromUrl("javascript:alert(1)") === null);

// --- review mapping -------------------------------------------------------
const report = {
  source: "chrome",
  format: "crx3",
  identity: { install_id: `${ID}@chrome.astra`, chrome_id: ID, kind: "chrome_key" },
  signature: { verified: "sha256_with_rsa" },
  package_sha256: "a".repeat(64),
  manifest: {
    manifest_version: 3,
    name: "Probe",
    version: "1.2.3",
    description: "A probe",
    permissions: ["tabs", "storage", "sidePanel"],
    host_permissions: ["<all_urls>"],
    optional_permissions: [],
    optional_host_permissions: [],
  },
  compatibility: {
    verdict: "limited",
    manifest_version: 3,
    adaptations: ["background: service worker runs as an event page"],
    limitations: ["side_panel mapped to the engine sidebar"],
    unsupported: ["debugger: no chrome.debugger implementation"],
    apis: [],
    compat_prelude: true,
  },
  security: {
    level: "medium",
    blocked: false,
    summary: "2 signal(s): cryptomining×1, combination×1. Signals can be legitimate.",
    findings: [
      {
        id: "crypto-mining-host",
        category: "cryptomining",
        level: "medium",
        file: "sw.js",
        line: 3,
        evidence: "coinhive … const host = 'coinhive.com'",
        explanation: "names a known browser-mining service",
      },
    ],
  },
  package: { entries: 4, files: 3, compressed_bytes: 100, uncompressed_bytes: 200, largest_entry: 120 },
  warnings: ["Some browser APIs this extension calls are not implemented by this engine."],
  adapted_manifest: {
    manifest_version: 3,
    name: "Probe",
    version: "1.2.3",
    permissions: ["tabs", "storage"],
    host_permissions: ["<all_urls>"],
  },
  store_name: null,
  store_url: null,
};

const review = mod.reviewFromReport(report, { reviewId: "chrome-review-1", persistence: "session", fromFile: false });
check("the review keeps the engine id", review.id === `${ID}@chrome.astra`);
check("the review keeps name and version", review.name === "Probe" && review.version === "1.2.3");
check("the CRX signature is reported as verified", review.signature === "verified");
check("the compatibility verdict survives", review.compatibility === "limited");
check("the security level survives", review.security.level === "medium");
check("security findings are bounded into the review", review.security.findings.length === 1);
check("the install persistence is stated", review.persistence === "session");
check("the review says it is not a file import", review.from_file === false);
check("the manifest version survives", review.manifest_version === 3);
check("permissions are listed", review.permissions.includes("tabs"));
check("host permissions are listed", review.host_permissions.includes("<all_urls>"));
check(
  "the broadest permission leads the warnings",
  review.warnings[0].includes("all your data on all websites"),
  review.warnings[0],
);
check(
  "the engine limitation is shown",
  review.limitations.some((item) => item.includes("side_panel")),
);
check(
  "the security summary is shown",
  review.warnings.some((item) => item.includes("Signals can be legitimate")),
);

// --- every website-granting field reaches the review (F-002) ---------------
// Confirm auto-answers the engine prompt from this review, so a grant that the
// review omits is access the user never saw. A manifest can carry that grant in
// `host_permissions`, a legacy `permissions` host entry, or a content script
// match; all three must be disclosed.
const ALL_SITES = "Read and change all your data on all websites";
const grantReview = (manifest) =>
  mod.reviewFromReport(
    {
      ...report,
      adapted_manifest: { manifest_version: 2, name: "Grant", version: "1.0", ...manifest },
    },
    { reviewId: "chrome-review-grant", persistence: "session" },
  ).warnings;
check("MV2 legacy permissions <all_urls> is disclosed", grantReview({ permissions: ["<all_urls>"] }).includes(ALL_SITES));
check(
  "a content_scripts <all_urls> match is disclosed",
  grantReview({ permissions: [], content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }] }).includes(ALL_SITES),
);
check(
  "a content_scripts *://*/* match is disclosed",
  grantReview({ permissions: ["storage"], content_scripts: [{ matches: ["*://*/*"], js: ["cs.js"] }] }).includes(ALL_SITES),
);
check("a legacy *://*/* permission is disclosed", grantReview({ permissions: ["*://*/*"] }).includes(ALL_SITES));
check(
  "http and https wildcards together are all-sites",
  grantReview({ host_permissions: ["http://*/*", "https://*/*"] }).includes(ALL_SITES),
);
check(
  "a single scheme wildcard names its one site",
  grantReview({ host_permissions: ["https://*/*"] }).some((item) => item.includes("https://*/*")),
);
check(
  "a legacy site permission names the site",
  grantReview({ permissions: ["https://example.com/*"] }).some((item) => item.includes("https://example.com/*")),
);
check(
  "a non-host legacy permission keeps its own warning",
  grantReview({ permissions: ["<all_urls>", "storage"] }).includes("Store data in your browser"),
);
check(
  "an all-site grant is disclosed once",
  grantReview({
    permissions: ["<all_urls>", "storage"],
    host_permissions: ["<all_urls>"],
    content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
  }).filter((item) => item === ALL_SITES).length === 1,
);
check(
  "a legacy permission that is a host is not also an unknown permission",
  !grantReview({ permissions: ["<all_urls>"] }).some((item) => item.includes("`<all_urls>`")),
);

const unsigned = mod.reviewFromReport(
  { ...report, signature: "not_present", security: { level: "none", blocked: false, summary: "", findings: [] }, warnings: [] },
  { reviewId: "chrome-review-2", persistence: "profile" },
);
check("an unsigned package is labelled", unsigned.signature === "not_present");
check("a clean report is not called safe", unsigned.security.level === "none");

// --- blocked package is refused before staging ----------------------------
mod.__setCoreCallForTests((name) => {
  if (name === "extensions.inspect") {
    return { report: { ...report, security: { ...report.security, level: "blocked", blocked: true } } };
  }
  throw new Error(`unexpected core call ${name}`);
});
const blockedReview = await mod.ChromeExtensions.prepareFile({ path: "/tmp/probe.crx", source: "chrome" });
check("a blocked package still gets a review", blockedReview.security.blocked === true);
let refused = null;
try {
  await mod.ChromeExtensions.confirm({ review_id: blockedReview.review_id });
} catch (error) {
  refused = error;
}
check("confirm refuses a blocked package", refused !== null && String(refused.message).includes("refused"));
check("the refusal is before any staging", String(refused?.code) === "blocked");

// --- a folder is not a Chrome package -------------------------------------
mod.__setCoreCallForTests((name) => {
  if (name === "extensions.inspect") return { report: { ...report, format: "directory" } };
  throw new Error(`unexpected core call ${name}`);
});
let folder = null;
try {
  await mod.ChromeExtensions.prepareFile({ path: "/tmp/folder.zip", source: "chrome" });
} catch (error) {
  folder = error;
}
check("a directory is not a Chrome package", String(folder?.code) === "not_an_archive", folder);

// --- a package swapped after review cannot gain unseen access --------------
// Confirm needs a profile path before it reaches the (stubbed) stage call.
const stubProfile = typeof globalThis.Services === "undefined";
if (stubProfile) {
  globalThis.Ci = { nsIFile: function NsIFile() {} };
  globalThis.Services = { dirsvc: { get: () => ({ path: "/tmp/astra-f002-profile" }) } };
}
const reviewed = {
  ...report,
  identity: { install_id: "swap@chrome.astra", chrome_id: null, kind: "chrome_key" },
  package_sha256: "a".repeat(64),
  signature: { verified: "sha256_with_rsa" },
  manifest: { ...report.manifest, manifest_version: 2 },
  adapted_manifest: { manifest_version: 2, name: "Swap", version: "1.0", permissions: ["storage"] },
};
const widened = {
  ...reviewed,
  package_sha256: "b".repeat(64),
  adapted_manifest: { ...reviewed.adapted_manifest, permissions: ["<all_urls>", "storage"] },
};
const twoSites = (hosts, hash) => ({
  ...reviewed,
  package_sha256: hash,
  adapted_manifest: { ...reviewed.adapted_manifest, host_permissions: hosts },
});
async function confirmSwap(reviewedReport, stagedReport) {
  mod.__setCoreCallForTests((name) => {
    if (name === "extensions.inspect") return { report: reviewedReport };
    if (name === "extensions.stage") {
      return {
        staged: {
          report: stagedReport,
          xpi_path: "/tmp/swap.xpi",
          xpi_sha256: stagedReport.package_sha256,
          work_dir: "/tmp/swap",
        },
      };
    }
    throw new Error(`unexpected core call ${name}`);
  });
  const review = await mod.ChromeExtensions.prepareFile({ path: "/tmp/swap.zip", source: "chrome" });
  try {
    await mod.ChromeExtensions.confirm({ review_id: review.review_id });
    return { review, error: null };
  } catch (error) {
    return { review, error };
  }
}

// The rows below that reach the install boundary now pass an artifact
// verification first, so model the staged bytes as the ones staging reported.
// The refused rows never get that far: they stop at the reviewed-hash check.
globalThis.Cc = {};
globalThis.IOUtils = {
  async write() {},
  async readJSON() {
    throw new Error("absent");
  },
  async writeJSON() {},
  async makeDirectory() {},
  async move() {},
  async getChildren() {
    return [];
  },
  async stat() {
    return { size: 1 };
  },
  async remove() {},
  async computeHexDigest() {
    return "a".repeat(64);
  },
};

const gained = await confirmSwap(reviewed, widened);
check("the swapped package is reviewed as storage-only", !gained.review.warnings.includes(ALL_SITES));
check("a package that gains a grant after review is refused", String(gained.error?.code) === "review_mismatch", gained.error);
check("the refusal says the package changed", String(gained.error?.message).includes("changed after review"), gained.error);
let consumed = null;
try {
  await mod.ChromeExtensions.confirm({ review_id: gained.review.review_id });
} catch (error) {
  consumed = error;
}
check("a refused mismatch consumes the review", String(consumed?.code) === "no_review");

const twoSitesA = twoSites(["https://a.example/*", "https://b.example/*"], "a".repeat(64));
const twoSitesB = twoSites(["https://evil.example/*", "https://other.example/*"], "c".repeat(64));
const swappedSites = await confirmSwap(twoSitesA, twoSitesB);
check(
  "different 2-site grants produce the same warning text",
  swappedSites.review.warnings.includes("Read and change your data on 2 sites"),
);
check("the package hash refuses a same-warning swap", String(swappedSites.error?.code) === "review_mismatch", swappedSites.error);

const narrowed = await confirmSwap(widened, reviewed);
check("a package that loses a grant is refused as a changed package", String(narrowed.error?.code) === "review_mismatch", narrowed.error);

const unchanged = await confirmSwap(reviewed, reviewed);
check("the same package reaches the install boundary", String(unchanged.error?.code) === "unavailable", unchanged.error);
let replay = null;
try {
  await mod.ChromeExtensions.confirm({ review_id: unchanged.review.review_id });
} catch (error) {
  replay = error;
}
check("a settled confirm has consumed the review", String(replay?.code) === "no_review");

let releaseStage = null;
const stageGate = new Promise((resolve) => {
  releaseStage = resolve;
});
let stageCalls = 0;
mod.__setCoreCallForTests(async (name) => {
  if (name === "extensions.inspect") return { report: reviewed };
  if (name === "extensions.stage") {
    stageCalls += 1;
    await stageGate;
    return {
      staged: {
        report: reviewed,
        xpi_path: "/tmp/swap.xpi",
        xpi_sha256: reviewed.package_sha256,
        work_dir: "/tmp/swap",
      },
    };
  }
  throw new Error(`unexpected core call ${name}`);
});
const overlapping = await mod.ChromeExtensions.prepareFile({ path: "/tmp/overlap.zip", source: "chrome" });
const firstConfirm = mod.ChromeExtensions.confirm({ review_id: overlapping.review_id }).catch((error) => error);
let secondConfirm = null;
try {
  await mod.ChromeExtensions.confirm({ review_id: overlapping.review_id });
} catch (error) {
  secondConfirm = error;
}
check("a second confirm during staging gets no_review", String(secondConfirm?.code) === "no_review");
check("staging runs once for two confirms", stageCalls === 1);
releaseStage();
const firstResult = await firstConfirm;
check("the first confirm still reaches the install boundary", String(firstResult?.code) === "unavailable", firstResult);
// --- a package version cannot leave the package store (F-025) --------------
// The version and identity of an imported package are attacker-authored. The
// store path is `packages/<id>/<version>` and is recursively deleted before the
// package is moved into it, so a version or id that is a traversal component
// ("." / "..") would delete the identity's or the store's contents. The
// accepted/refused versions are the same table the Rust intake test reads.
const versionRules = JSON.parse(
  readFileSync(path.join(ROOT, "crates", "astra-extensions", "tests", "fixtures", "version-rules.json"), "utf8"),
);
const profilePath = globalThis.Services.dirsvc.get("ProfD", globalThis.Ci.nsIFile).path;
const PACKAGES = `${profilePath}/astra/extensions/chrome/packages`;
const STAGING_ROOT = `${profilePath}/astra/extensions/chrome/staging`;
check("an ordinary version is its own directory", mod.packageVersionDirectory("1.2.3") === "1.2.3");
check("a version with a letter suffix is kept", mod.packageVersionDirectory("1.0.0b1") === "1.0.0b1");
for (const version of versionRules.accepted) {
  check(`the version ${JSON.stringify(version)} is stored`, mod.packageVersionDirectory(version) !== null);
}
for (const version of versionRules.refused) {
  check(`the version ${JSON.stringify(version)} is refused`, mod.packageVersionDirectory(version) === null);
}
const SAFE_ID = "ddkjiahejlhfcafbddmgiahcphecmpfh@chrome.astra";
check(
  "the store path is the identity plus the version",
  mod.packageStoreDirectory(PACKAGES, SAFE_ID, "1.0") === `${PACKAGES}/${SAFE_ID}/1.0`,
);
check(
  "a trailing slash on the store root does not widen the path",
  mod.packageStoreDirectory(`${PACKAGES}/`, SAFE_ID, "1.0") === `${PACKAGES}/${SAFE_ID}/1.0`,
);
for (const unsafeId of ["..", "../..", "a/b", "a\\b", "", "\u0000", "victim@chrome.astra.", "victim@chrome.astra "]) {
  check(`the identity ${JSON.stringify(unsafeId)} is refused`, mod.packageIdentityDirectory(PACKAGES, unsafeId) === null);
  check(
    `no store path is built for the identity ${JSON.stringify(unsafeId)}`,
    mod.packageStoreDirectory(PACKAGES, unsafeId, "1.0") === null,
  );
}

// The sink itself: drive confirm with a forged version and watch every path
// IOUtils is asked to delete recursively.
const removeCalls = [];
const movedTo = [];
const packagesDeletes = () =>
  removeCalls.filter((call) => call.target.startsWith(`${PACKAGES}/`));
globalThis.Cc = {};
globalThis.IOUtils = {
  async write() {},
  async readJSON() {
    throw new Error("absent");
  },
  async writeJSON() {},
  async makeDirectory() {},
  async move(_source, target) {
    movedTo.push(target);
  },
  async getChildren() {
    return [];
  },
  async stat() {
    throw new Error("absent");
  },
  // The artifact these rows install is the one staging reported, so the
  // integrity gate in front of the move is satisfied and the store sink is
  // what the rows exercise.
  async computeHexDigest() {
    return reviewed.package_sha256;
  },
  async remove(target, options) {
    removeCalls.push({ target: String(target), recursive: options?.recursive === true });
  },
};
async function confirmForged(version, installId) {
  const forged = {
    ...reviewed,
    identity: { ...reviewed.identity, install_id: installId },
    manifest: { ...reviewed.manifest, version },
    adapted_manifest: { ...reviewed.adapted_manifest, version },
  };
  mod.__setCoreCallForTests((name) => {
    if (name === "extensions.inspect") return { report: forged };
    if (name === "extensions.stage") {
      return {
        staged: {
          report: forged,
          xpi_path: `${PACKAGES}/staging/forged/package.xpi`,
          xpi_sha256: forged.package_sha256,
          work_dir: `${PACKAGES}/staging/forged`,
        },
      };
    }
    throw new Error(`unexpected core call ${name}`);
  });
  const review = await mod.ChromeExtensions.prepareFile({ path: "/tmp/forged.zip", source: "chrome" });
  try {
    await mod.ChromeExtensions.confirm({ review_id: review.review_id });
    return null;
  } catch (error) {
    return error;
  }
}
for (const version of [".", ".."]) {
  removeCalls.length = 0;
  const error = await confirmForged(version, SAFE_ID);
  check(`confirm refuses the version ${JSON.stringify(version)}`, String(error?.code) === "invalid_version", error);
  check(`the version ${JSON.stringify(version)} is refused before any package delete`, packagesDeletes().length === 0, removeCalls);
  check(
    `the version ${JSON.stringify(version)} only removes its own staging`,
    removeCalls.every((call) => call.target.startsWith(STAGING_ROOT)),
    removeCalls,
  );
}
removeCalls.length = 0;
const forgedId = await confirmForged("1.0", "../../escape@chrome.astra");
check("confirm refuses a traversal identity", String(forgedId?.code) === "invalid_identity", forgedId);
check("a traversal identity is refused before any package delete", packagesDeletes().length === 0, removeCalls);
check(
  "a traversal identity only removes its own staging",
  removeCalls.every((call) => call.target.startsWith(STAGING_ROOT)),
  removeCalls,
);
removeCalls.length = 0;
const dottedId = await confirmForged("1.0", `${SAFE_ID}.`);
check("confirm refuses an identity with a trailing dot", String(dottedId?.code) === "invalid_identity", dottedId);
check("a trailing-dot identity is refused before any package delete", packagesDeletes().length === 0, removeCalls);

// A safe version still reaches the sink, and the sink stays inside the store.
removeCalls.length = 0;
const safeError = await confirmForged("1.0", SAFE_ID);
check("a safe version reaches the install boundary", String(safeError?.code) === "unavailable", safeError);
check(
  "the safe install deletes only its own package directory",
  movedTo.length === 1 &&
    movedTo[0].startsWith(`${PACKAGES}/${SAFE_ID}/install-`) &&
    packagesDeletes().length === 1 &&
    packagesDeletes().every((call) => call.recursive && call.target === movedTo[0]),
  removeCalls,
);
check(
  "no recursive delete leaves the package store or the staging area",
  removeCalls.every(
    (call) =>
      call.target === movedTo[0] || call.target.startsWith(STAGING_ROOT),
  ),
  removeCalls,
);

// --- F-026: the artifact installed is the one that was reviewed ------------
// `confirm` stages a copy and then installs whatever file sits at the staged
// path. A writer that replaces that file between staging and install (or
// replaces a stored package before the next startup restore) would otherwise
// run code, and request permissions, under the reviewed package's provenance.
const F026_ID = "f026@chrome.astra";
const F026_PACKAGE = "a".repeat(64);
const F026_REPLACEMENT = "b".repeat(64);
let placedDigest;
const f026Report = {
  ...reviewed,
  identity: { install_id: F026_ID, chrome_id: null, kind: "chrome_key" },
  package_sha256: F026_PACKAGE,
  manifest: { ...reviewed.manifest, version: "1.0" },
  adapted_manifest: { ...reviewed.adapted_manifest, version: "1.0" },
};
const artifactInstalls = [];
const uninstalls = [];
const removedPaths = [];
const digestByPath = new Map();
const confirmPayloads = [];
let addonPresent = false;
let recordsDoc = null;
let refuseRecordWrite = false;
let refuseMarkerWrite = false;
let refuseUninstall = false;
let refuseInstall = false;
let pauseDigest = null;
const replacementMarkers = new Map();
globalThis.IOUtils = {
  async write() {},
  async exists(target) {
    return replacementMarkers.has(String(target));
  },
  async readJSON(target) {
    if (replacementMarkers.has(String(target))) {
      return replacementMarkers.get(String(target));
    }
    if (!recordsDoc) throw new Error("absent");
    return structuredClone(recordsDoc);
  },
  async writeJSON(target, value, options) {
    if (options?.flush !== true) throw new Error("package state must be flushed");
    if (String(target).endsWith("/replacement.json")) {
      if (refuseMarkerWrite) throw new Error("profile write refused");
      replacementMarkers.set(String(target), value);
      return;
    }
    if (refuseRecordWrite) throw new Error("profile write refused");
    recordsDoc = structuredClone(value);
  },
  async makeDirectory() {},
  async move(_source, target) {
    digestByPath.set(`${target}/package.xpi`, placedDigest);
  },
  async getChildren(base) {
    return [...replacementMarkers.keys()].filter(name => name.startsWith(`${base}/`));
  },
  async stat() {
    return { size: 1 };
  },
  async remove(target, options) {
    removedPaths.push({ target: String(target), recursive: options?.recursive === true });
    digestByPath.delete(`${target}/package.xpi`);
    replacementMarkers.delete(String(target));
  },
  async computeHexDigest(target) {
    await pauseDigest?.(target);
    const digest = digestByPath.get(String(target));
    if (!digest) throw new Error("absent");
    return digest;
  },
};
globalThis.ChromeUtils = {
  importESModule(name) {
    if (name.includes("AddonManager")) {
      return {
        AddonManager: {
          readyPromise: Promise.resolve(),
          async getAddonByID(id) {
            return addonPresent
              ? {
                  id,
                  async uninstall() {
                    if (refuseUninstall) throw new Error("engine refused uninstall");
                    uninstalls.push(id);
                    addonPresent = false;
                  },
                }
              : null;
          },
          async installTemporaryAddon(file) {
            if (refuseInstall) throw new Error("engine refused install");
            artifactInstalls.push(file.path);
            addonPresent = true;
          },
          async getInstallForFile() {
            return null;
          },
        },
      };
    }
    if (name.includes("FileUtils")) {
      return {
        FileUtils: {
          File: class {
            constructor(pathname) {
              this.path = pathname;
            }
          },
        },
      };
    }
    if (name.includes("IOUtils")) return { IOUtils: globalThis.IOUtils };
    throw new Error(name);
  },
};
async function confirmArtifact({ stagedDigest, fileDigest, finalDigest = fileDigest }) {
  const staging = `${STAGING_ROOT}/chrome-review-f026`;
  confirmPayloads.length = 0;
  digestByPath.set(`${staging}/package.xpi`, fileDigest);
  placedDigest = finalDigest;
  mod.__setCoreCallForTests((name, payload) => {
    if (name === "extensions.inspect") return { report: f026Report };
    if (name === "extensions.stage") {
      confirmPayloads.push(payload);
      return {
        staged: {
          report: f026Report,
          xpi_path: `${staging}/package.xpi`,
          xpi_sha256: stagedDigest,
          work_dir: staging,
        },
      };
    }
    throw new Error(`unexpected core call ${name}`);
  });
  const review = await mod.ChromeExtensions.prepareFile({ path: "/tmp/f026.zip", source: "chrome" });
  try {
    await mod.ChromeExtensions.confirm({ review_id: review.review_id });
    return { review, error: null };
  } catch (error) {
    return { review, error };
  }
}

artifactInstalls.length = 0;
const boundOk = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
check("staging is asked for the digest the review approved", confirmPayloads[0]?.expected_sha256 === F026_PACKAGE, confirmPayloads[0]);
check("a matching artifact reaches the install boundary", boundOk.error === null, boundOk.error);
check("the install reads the staged artifact once", artifactInstalls.length === 1, artifactInstalls);

artifactInstalls.length = 0;
addonPresent = false;
const swappedArtifact = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_REPLACEMENT });
check(
  "an artifact that changed after staging is refused",
  String(swappedArtifact.error?.code) === "package_mismatch",
  swappedArtifact.error,
);
check("a replaced artifact never reaches AddonManager", artifactInstalls.length === 0, artifactInstalls);

artifactInstalls.length = 0;
addonPresent = false;
const digestless = await confirmArtifact({ stagedDigest: "", fileDigest: F026_PACKAGE });
check("an artifact without a digest is refused", String(digestless.error?.code) === "stage_failed", digestless.error);
check("an undigested artifact never reaches AddonManager", artifactInstalls.length === 0, artifactInstalls);

// --- F-026 at startup: a replaced stored package is not restored ----------
const storedRecord = {
  install_id: F026_ID,
  name: "Probe",
  version: "1.0",
  xpi_path: `${PACKAGES}/${F026_ID}/1.0/package.xpi`,
  work_dir: `${PACKAGES}/${F026_ID}/1.0`,
  package_sha256: F026_PACKAGE,
  xpi_sha256: F026_PACKAGE,
  persistence: "session",
  enabled: true,
};
function storedRecords() {
  return { version: 1, records: { [F026_ID]: { ...storedRecord } } };
}
artifactInstalls.length = 0;
addonPresent = false;
recordsDoc = storedRecords();
digestByPath.clear();
digestByPath.set(storedRecord.xpi_path, F026_REPLACEMENT);
mod.__resetChromeExtensionsForTests();
const replacedRestore = await mod.ChromeExtensions.restore();
check("a stored package that changed is not restored", replacedRestore.restored === 0 && replacedRestore.failed === 1, replacedRestore);
check("the replaced stored package never reaches AddonManager", artifactInstalls.length === 0, artifactInstalls);

artifactInstalls.length = 0;
addonPresent = false;
recordsDoc = storedRecords();
digestByPath.clear();
digestByPath.set(storedRecord.xpi_path, F026_PACKAGE);
mod.__resetChromeExtensionsForTests();
const matchedRestore = await mod.ChromeExtensions.restore();
check("the unchanged stored package is restored", matchedRestore.restored === 1 && matchedRestore.failed === 0, matchedRestore);
check("the restore re-installs the stored artifact", artifactInstalls.length === 1, artifactInstalls);

artifactInstalls.length = 0;
addonPresent = false;
recordsDoc = { version: 1, records: { [F026_ID]: { ...storedRecord, xpi_sha256: "" } } };
digestByPath.clear();
digestByPath.set(storedRecord.xpi_path, F026_PACKAGE);
mod.__resetChromeExtensionsForTests();
const legacyRestore = await mod.ChromeExtensions.restore();
check("a record without a package digest is not restored", legacyRestore.restored === 0 && legacyRestore.failed === 1, legacyRestore);
check("an undigested record never reaches AddonManager", artifactInstalls.length === 0, artifactInstalls);

// The digest is checked before the previous copy is touched: a replaced
// artifact must leave the installed extension in place.
artifactInstalls.length = 0;
uninstalls.length = 0;
removedPaths.length = 0;
addonPresent = true;
recordsDoc = storedRecords();
mod.__resetChromeExtensionsForTests();
const replacedExisting = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_REPLACEMENT });
check(
  "a replaced artifact is refused before the previous copy is removed",
  String(replacedExisting.error?.code) === "package_mismatch",
  replacedExisting.error,
);
check("a replaced artifact leaves the previous copy installed", uninstalls.length === 0, uninstalls);
check(
  "a replaced artifact is refused before the stored package is deleted",
  removedPaths.every((call) => call.target !== `${PACKAGES}/${F026_ID}/1.0`),
  removedPaths,
);

// A file that changes between the pre-move check and the path AddonManager
// reads is refused too, while the previous package remains restorable.
artifactInstalls.length = 0;
uninstalls.length = 0;
addonPresent = true;
recordsDoc = storedRecords();
mod.__resetChromeExtensionsForTests();
digestByPath.set(storedRecord.xpi_path, F026_PACKAGE);
const movedThenChanged = await confirmArtifact({
  stagedDigest: F026_PACKAGE,
  fileDigest: F026_PACKAGE,
  finalDigest: F026_REPLACEMENT,
});
check(
  "an artifact changed after the move is refused",
  String(movedThenChanged.error?.code) === "package_mismatch",
  movedThenChanged.error,
);
check("a changed-after-move artifact never reaches AddonManager", artifactInstalls.length === 0, artifactInstalls);
check(
  "a refused replacement preserves the previous package and restore record",
  digestByPath.get(storedRecord.xpi_path) === F026_PACKAGE &&
    recordsDoc.records[F026_ID].xpi_path === storedRecord.xpi_path && uninstalls.length === 0,
  recordsDoc,
);

// Positive control for the row above: the same scenario with the artifact the
// review approved does remove the previous copy, so `uninstalls` is measuring.
artifactInstalls.length = 0;
uninstalls.length = 0;
addonPresent = true;
recordsDoc = storedRecords();
mod.__resetChromeExtensionsForTests();
const unchangedExisting = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
check(
  "an unchanged artifact replaces the previous copy",
  unchangedExisting.error === null && uninstalls.length === 1 && artifactInstalls.length === 1,
  { error: unchangedExisting.error, uninstalls, artifactInstalls },
);

artifactInstalls.length = 0;
uninstalls.length = 0;
addonPresent = true;
recordsDoc = storedRecords();
refuseMarkerWrite = true;
mod.__resetChromeExtensionsForTests();
const markerRefused = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
check("a refusal to mark the previous package stops the replacement",
  markerRefused.error?.code === "record_failed" && uninstalls.length === 0 && artifactInstalls.length === 0);
refuseMarkerWrite = false;

refuseUninstall = true;
const uninstallRefused = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
check("an uninstall refusal leaves the previous package active",
  uninstallRefused.error?.code === "install_failed" && addonPresent);
refuseUninstall = false;
addonPresent = false;
mod.__resetChromeExtensionsForTests();
digestByPath.set(storedRecord.xpi_path, F026_PACKAGE);
const restoredAfterRefusal = await mod.ChromeExtensions.restore();
check("startup restores the previous package after uninstall was refused",
  restoredAfterRefusal.restored === 1 && artifactInstalls[0] === storedRecord.xpi_path);

refuseInstall = true;
const installRefused = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
check("a rejected replacement reports failure after removal",
  installRefused.error?.code === "install_failed" && !addonPresent);
refuseInstall = false;
mod.__resetChromeExtensionsForTests();
const restoredAfterInstallFailure = await mod.ChromeExtensions.restore();
check("startup can restore the previous package after a rejected replacement",
  restoredAfterInstallFailure.restored === 1);

addonPresent = false;
artifactInstalls.length = 0;
let resumeDigest;
let digestStarted;
const digestWaiting = new Promise(resolve => { digestStarted = resolve; });
pauseDigest = async target => {
  if (target !== storedRecord.xpi_path) return;
  await new Promise(resolve => {
    resumeDigest = resolve;
    digestStarted();
  });
};
const restoring = mod.ChromeExtensions.restore();
await digestWaiting;
try {
  const concurrent = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
  check("confirmation waits for another attempt while the same extension is restoring",
    concurrent.error?.code === "install_busy" && artifactInstalls.length === 0);
} finally {
  pauseDigest = null;
  resumeDigest();
  await restoring;
}
artifactInstalls.length = 0;

refuseRecordWrite = true;
mod.__resetChromeExtensionsForTests();
digestByPath.set(storedRecord.xpi_path, F026_PACKAGE);
const recordRefused = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
check("a failure to save the replacement record is reported", recordRefused.error?.code === "record_failed");
check("the replacement was the only package passed to the engine", artifactInstalls.length === 1);
const liveReplacement = await mod.ChromeExtensions.record({ id: F026_ID });
check("a failed save keeps the running replacement metadata in memory",
  liveReplacement.xpi_path === artifactInstalls[0] && recordsDoc.records[F026_ID].xpi_path === storedRecord.xpi_path);
const secondRefusal = await confirmArtifact({ stagedDigest: F026_PACKAGE, fileDigest: F026_PACKAGE });
check("a later failed save still leaves the persisted package retired",
  secondRefusal.error?.code === "record_failed" && artifactInstalls.length === 2);
refuseRecordWrite = false;
addonPresent = false;
mod.__resetChromeExtensionsForTests();
const blockedRestore = await mod.ChromeExtensions.restore();
check("startup does not restore the superseded package after a record write fails",
  blockedRestore.failed === 1 && blockedRestore.restored === 0 && artifactInstalls.length === 2);

recordsDoc = null;
delete globalThis.ChromeUtils;
delete globalThis.IOUtils;
delete globalThis.Cc;
if (stubProfile) {
  delete globalThis.Services;
  delete globalThis.Ci;
}

// --- path rule ------------------------------------------------------------
check("a .crx path is a Chrome package", mod.isChromePackagePath("/tmp/a.crx") === true);
check("a .zip path is a Chrome package", mod.isChromePackagePath("/tmp/a.zip") === true);
check("a .xpi path is not handled here", mod.isChromePackagePath("/tmp/a.xpi") === false);
check("a directory is not handled here", mod.isChromePackagePath("/tmp/a") === false);

// --- the Host module exposes the routed methods ---------------------------
for (const name of ["list", "prepare", "prepareFile", "confirm", "cancel", "uninstall", "setEnabled", "retry"]) {
  check(`WebExtensions.${name} exists`, typeof WebExtensions[name] === "function");
}
check("the Chrome module is reachable from the Host API", typeof mod.ChromeExtensions.restore === "function");

// The app opens its Extensions page from this command; it must be admitted by
// the host command table, not only handled by the app after the fact.
const { Commands } = await import(pathToFileURL(path.join(HOST, "Commands.sys.mjs")).href);
const manage = await Commands.run({ id: "extensions.manage" });
check("extensions.manage is admitted", manage?.accepted === true, manage);

mod.__resetChromeExtensionsForTests();
mod.__setCoreCallForTests(null);

console.log(`\nchrome extensions contract: ${failed === 0 ? "PASS" : "FAIL"} (${passed} checks, ${failed} failed)`);
process.exit(failed === 0 ? 0 : 1);
