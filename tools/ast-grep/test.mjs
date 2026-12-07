/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
// Runs the committed ast-grep fixtures and snapshots (sgconfig.yml testConfigs).
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { binaryName, ROOT } from "./scan.mjs";

const result = spawnSync(binaryName(), ["test", "-c", join(ROOT, "sgconfig.yml")], {
  cwd: ROOT,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
