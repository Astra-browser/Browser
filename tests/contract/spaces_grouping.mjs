#!/usr/bin/env node
// Spaces grouping contract (#24): smart grouping into Spaces is refused, and the
// refusal is the thing that has to stay enforced. Upstream's `SmartTabGrouping`
// is an `AIFeature` over ML engines, embeddings and a topic model, and its only
// entry point is the native tab-group editor panel. D-65 keeps every engine AI
// subsystem inert and SCOPE rule 2 keeps the native tab UI out, so a group can
// never become a Space and no Astra surface may reach that pipeline. Each check
// below fails on the regression that would turn this refusal into a hidden AI
// call or a second tab interface.
//
// Usage: node tests/contract/spaces_grouping.mjs
// Exit 0 on PASS, 1 on FAIL. Stdlib only.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, check, passed, failed } from "./lib/harness.mjs";
import { loadManifest } from "./lib/manifest.mjs";

const { COMMAND_MANIFEST } = await loadManifest();
const { EVENTS } = await import(
  pathToFileURL(path.join(ROOT, "ui", "packages", "bridge", "src", "proto.ts")).href
);

const WITHOUT_DIRS = new Set(["node_modules", "dist", "out", "coverage"]);
const SOURCE_EXT = /\.(?:mjs|js|cjs|ts|svelte)$/u;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!WITHOUT_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (SOURCE_EXT.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const PRODUCT_ROOTS = ["overlay/astra", "ui/app/src", "ui/packages/bridge/src"];
const PRODUCT = PRODUCT_ROOTS.flatMap((rel) => walk(path.join(ROOT, rel)));
const UI = walk(path.join(ROOT, "ui", "app", "src"));
const rel = (file) => path.relative(ROOT, file).replaceAll("\\", "/");

function naming(pattern, files = PRODUCT) {
  return files
    .filter((file) => pattern.test(fs.readFileSync(file, "utf8")))
    .map(rel);
}

// === No product path reaches the smart grouping pipeline =====================
for (const [what, pattern] of [
  ["the smart grouping manager", /SmartTabGrouping/u],
  ["the auto-grouping suggestions module", /AutoTabGroupingSuggestions/u],
  ["a smart-group preference", /browser\.tabs\.groups\.smart/u],
  ["the ML runtime switch", /browser\.ml\.enable/u],
  ["the Smart Window switch", /browser\.smartwindow/u],
]) {
  const hits = naming(pattern);
  check(`no product source names ${what}`, hits.length === 0, hits.join(" "));
}

const cfg = fs.readFileSync(path.join(ROOT, "overlay", "astra", "mozilla.cfg"), "utf8");
for (const pref of [
  "browser.tabs.groups.smart",
  "browser.ml.enable",
  "browser.smartwindow",
]) {
  check(
    `mozilla.cfg leaves ${pref} at its shipping default`,
    !cfg.includes(pref),
  );
}

// The engine half of the refusal is ASTRA-0022 (D-65). If a rebase drops these
// guards, the patch text stops carrying them, and the model pipeline reopens.
const patch = fs.readFileSync(
  path.join(ROOT, "patches", "ASTRA-0022-astra-inert-native-surfaces.patch"),
  "utf8",
);
check(
  "ASTRA-0022 still refuses every ML engine",
  patch.includes("ML_ENGINE_SUPPRESSED") &&
    patch.includes("ML engines are not available in Astra."),
);
check(
  "ASTRA-0022 still suppresses the auto-grouping preload",
  patch.includes("AUTO_TAB_GROUPING_PRELOAD_SUPPRESSED"),
);

// === The live refusal row still exists ======================================
// A refusal is only as good as the row that proves it, and the row's verdict is
// a classification: the ML guard's refusal, never "something threw". Every
// assertion below is pinned as its own expression, so deleting one is a failure
// rather than a field name that still appears elsewhere in the file.
const probe = fs.readFileSync(
  path.join(ROOT, "tools", "marionette-probe", "native-surfaces-probe.py"),
  "utf8",
);
const ROW_ASSERTIONS = [
  'rows["ai.autoTabGroupingSuggest"]',
  "AutoTabGroupingSuggestions.buildProposals",
  'const ML_REFUSAL = "ML engines are not available in Astra.";',
  "[suggestError, suggestCause].includes(ML_REFUSAL)",
  '(ai_suggest.get("candidates") or 0) > 0',
  'ai_suggest.get("refused") is True',
  'ai_suggest.get("timedOut") is False',
  'ai_suggest.get("proposals") is None',
  'suggest_after.get("groupsUnchanged") is True',
  'suggest_after.get("groupMenuOpen") is False',
  'suggest_after.get("windowDelta") == 0',
  'suggest_after.get("aiAttributesBefore") == ""',
  'suggest_after.get("aiAttributes") == ""',
];
const missingAssertions = ROW_ASSERTIONS.filter((line) => !probe.includes(line));
check(
  "the live grouping row keeps every assertion",
  missingAssertions.length === 0,
  missingAssertions.join(" | "),
);
check(
  "the live grouping row never accepts an arbitrary error as the refusal",
  !probe.includes('ai_suggest.get("error") is not None'),
);

// === No grouping surface exists =============================================
const groupCommands = COMMAND_MANIFEST.filter((entry) => /group/u.test(entry.name));
const groupNames = groupCommands.map((entry) => entry.name).sort();
check(
  "the only group commands are the four manual tab-group verbs",
  JSON.stringify(groupNames) ===
    JSON.stringify([
      "tab_group_collapse",
      "tab_group_create",
      "tab_group_list",
      "tab_group_ungroup",
    ]),
  groupNames.join(" "),
);
check(
  "every group command is a routed, manual verb",
  groupCommands.every((entry) => entry.state === "routed" && entry.name.startsWith("tab_group_")),
);
check(
  "no command asks the engine for a grouping suggestion",
  COMMAND_MANIFEST.every((entry) => !/suggest|smart|cluster/u.test(entry.name)),
);
check(
  "no event channel carries group or suggestion state",
  EVENTS.every((channel) => !/group|suggest/u.test(channel)),
);
check(
  "no surface binding asks for a suggestion",
  naming(/suggest/iu, [
    path.join(ROOT, "ui", "app", "src", "shared", "ipc", "surfaces.ts"),
  ]).length === 0,
);

const groupCallers = naming(/\b(?:createTabGroup|collapseTabGroup|ungroupTabs)\b/u, UI).sort();
check(
  "grouping is only the manual tab-list action",
  JSON.stringify(groupCallers) ===
    JSON.stringify([
      "ui/app/src/app/browser/tab-menu.ts",
      "ui/app/src/features/tabs/components/TabList.svelte",
      "ui/app/src/shared/ipc/surfaces.ts",
    ]),
  groupCallers.join(" "),
);

// The bridge wrapper and its test doubles mention the verb; the call sites are
// what would grow a third one.
const spaceCreators = naming(/\bcreateSpace\b/u, UI)
  .filter((file) => !/\/tests\/|\.test\./u.test(file))
  .filter((file) => !file.endsWith("ui/app/src/domain/tabs/tabs.svelte.ts"))
  .sort();
check(
  "a Space is only created by a person, never by a grouping result",
  JSON.stringify(spaceCreators) ===
    JSON.stringify([
      "ui/app/src/features/settings/components/sections/SpacesPage.svelte",
      "ui/app/src/features/tabs/lib/space-flow.svelte.ts",
    ]),
  spaceCreators.join(" "),
);

const hostSpaceCreators = naming(/\bcreateSpace\b/u, walk(path.join(ROOT, "overlay", "astra", "host")))
  .map((file) => path.basename(file))
  .sort();
check(
  "only the tabs model and a new profile mint a Space",
  JSON.stringify(hostSpaceCreators) === JSON.stringify(["Profiles.sys.mjs", "Tabs.sys.mjs"]),
  hostSpaceCreators.join(" "),
);

// === A group never becomes a Space =========================================
const groupModule = fs.readFileSync(
  path.join(ROOT, "overlay", "astra", "host", "TabGroups.sys.mjs"),
  "utf8",
);
check(
  "a native group still refuses to span spaces",
  groupModule.includes("space_mismatch") && /userContextId/u.test(groupModule),
);
check(
  "the group module never moves a tab into a Space",
  !/moveTabToSpace|space_id|__spacesState|createSpace/u.test(groupModule),
);

// A Space is a container, so a tab pushed into another Space would keep its own
// partition while the model called it a different space. The clone path is the
// only crossing, and it re-opens the document in the target container.
const clone = fs.readFileSync(
  path.join(ROOT, "overlay", "astra", "host", "SpaceClone.sys.mjs"),
  "utf8",
);
check(
  "crossing spaces re-opens the document in the target container",
  /setUserContextId/u.test(clone) && /__spaceUserContextId/u.test(clone),
);

console.log(`\nspaces_grouping: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
