#!/usr/bin/env bash
# tools/blocker-wiring-check.sh — D-42 blocker source-of-truth gate.
#
# Verifies, without a build:
#   1. patch headers + apply order + filename/Patch-Id agreement;
#   2. ASTRA-0004 lists every component file and its body creates the new files;
#   3. blocker/engine is byte-identical to the staged in-tree component
#      (source of truth wins over the generated patch/engine tree);
#   4. adblock pin == the vendored third_party crate version;
#   5. the XPCOM service/IDL/components.conf wiring exists and every method the
#      Host module calls is present;
#   6. shipped catalog/resources carry no Brave source, reward, telemetry,
#      analytics or P3A strings (factual `upstream` provenance may name Brave);
#   7. sync.py --check and the astra-blocker parity fixtures.
#
# Usage: tools/blocker-wiring-check.sh [ENGINE_DIR]
#   ENGINE_DIR defaults to <repo>/engine. Reads only — never writes there.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Repo venv python when present (.venv/bin/python on Linux,
# .venv/Scripts/python.exe on Windows Git-Bash), else system python3/python.
PYTHON="$(bash "$ROOT/tools/venv-python.sh" 2>/dev/null || true)"
[ -n "$PYTHON" ] || PYTHON="python3"
ENGINE_DIR="${1:-$ROOT/engine}"
P3="$ROOT/patches/ASTRA-0003-astra-blocker-gkrust.patch"
P4="$ROOT/patches/ASTRA-0004-astra-blocker-engine.patch"
P5="$ROOT/patches/ASTRA-0005-astra-blocker-hook.patch"
SRC="$ROOT/blocker/engine"
STAGED="$ENGINE_DIR/toolkit/components/astra_blocker_engine"
HOST="$ROOT/overlay/astra/host/Blocker.sys.mjs"
PASS=0; FAIL=0; SKIP=0

ok()   { PASS=$((PASS+1)); echo "PASS: $1"; }
bad()  { FAIL=$((FAIL+1)); echo "FAIL: $1"; }
# A prerequisite this checkout does not carry (gitignored reference clones) is
# not a regression: say so and keep going. Never used for a real assertion.
skip() { SKIP=$((SKIP+1)); echo "SKIP: $1"; }

[ -d "$ENGINE_DIR" ] || { echo "FAIL: ENGINE_DIR missing: $ENGINE_DIR"; exit 2; }

echo "== blocker-wiring-check (D-42) =="
echo "engine : $ENGINE_DIR"
echo "source : $SRC"

# 1. headers / order --------------------------------------------------------
# Git-Bash gives every text file CRLF endings, so a `sed` capture keeps a
# trailing \r, `sort` sorts on it and the series comparison can never match.
# Strip \r where a value is captured or compared, not on the whole input: the
# patch bodies must stay byte-identical for the diff checks below.
IDS=""
for p in "$P3" "$P4" "$P5"; do
  [ -f "$p" ] || { bad "missing patch $p"; continue; }
  hdr="$(awk '/^---$/{exit} {print}' "$p")"
  for f in Patch-Id Title Tier Upstream-Files Intent Risk Test Verified-On Removal-Plan; do
    echo "$hdr" | grep -qE "^$f: *[^ ]" || bad "$(basename "$p"): header '$f' missing/empty"
  done
  id="$(echo "$hdr" | sed -nE 's/^Patch-Id: *//p' | tr -d '\r')"
  case "$(basename "$p")" in "$id"-*|"$id".patch) ok "$(basename "$p"): filename matches $id";; *) bad "$(basename "$p"): filename/Patch-Id mismatch";; esac
  IDS="$IDS $id"
done
# Git-Bash resolves `sort` to C:\WINDOWS\system32\sort.exe, which terminates
# every line with CRLF, so the sorted side must be stripped *after* the sort as
# well as before it. The IDs are also captured without their own \r above.
ids_ordered="$(printf '%s\n' $IDS | tr -d '\r' | tr '\n' ' ')"
ids_sorted="$(printf '%s\n' $IDS | tr -d '\r' | sort | tr -d '\r' | tr '\n' ' ')"
[ "$ids_ordered" = "$ids_sorted" ] \
  && ok "patch series in Patch-Id order" || bad "patch series out of order:$IDS"

# 2. ASTRA-0004 covers the component ---------------------------------------
for f in Cargo.toml moz.build cbindgen.toml components.conf nsIAstraBlockerService.idl src/lib.rs AstraBlocker.h AstraBlocker.cpp AstraBlockerService.h AstraBlockerService.cpp; do
  grep -q "toolkit/components/astra_blocker_engine/$f" "$P4" \
    && ok "ASTRA-0004 Upstream-Files lists $f" || bad "ASTRA-0004 missing $f"
  awk '/^---$/{p=1} p' "$P4" | grep -q "b/toolkit/components/astra_blocker_engine/$f" \
    && ok "ASTRA-0004 body carries $f" || bad "ASTRA-0004 body missing $f"
done

# 3. source of truth == staged tree ----------------------------------------
if [ -d "$STAGED" ]; then
  if diff -qr "$SRC" "$STAGED" >/tmp/astra-blocker-diff.$$ 2>&1; then
    ok "blocker/engine == engine/toolkit/components/astra_blocker_engine"
  else
    bad "blocker/engine differs from the staged component (run `forge overlay`):"
    sed 's/^/      /' /tmp/astra-blocker-diff.$$ | head -20
  fi
  rm -f /tmp/astra-blocker-diff.$$
else
  bad "staged component missing: $STAGED (run `forge overlay`)"
fi

# 3b. patch body == source of truth ---------------------------------------
"$PYTHON" - "$ROOT" "$P4" <<'EOF' || FAIL=$((FAIL+1))
import re, sys
from pathlib import Path
root, patch = Path(sys.argv[1]), Path(sys.argv[2])
text = patch.read_text()
body = text.split("\n---\n", 1)[1]
bad = []
for chunk in re.split(r"(?m)^diff --git ", body)[1:]:
    lines = chunk.splitlines()
    match = re.search(r" b/(\S+)$", lines[0])
    if not match:
        continue
    target = match.group(1)
    if "new file mode" not in chunk:
        continue
    added = [line[1:] for line in lines if line.startswith("+") and not line.startswith("+++")]
    source = (root / "blocker" / "engine" / target.split("toolkit/components/astra_blocker_engine/", 1)[-1]).read_text().splitlines()
    if added != source:
        bad.append(target)
if bad:
    print("FAIL: ASTRA-0004 body is stale for: " + ", ".join(bad) + " (run `forge export`)")
    sys.exit(1)
print("PASS: ASTRA-0004 new-file bodies match blocker/engine")
EOF

# 4. dependency pin ---------------------------------------------------------
# Both files can be checked out with CRLF on Windows; compare the value only.
PIN="$(grep -E '^adblock *= ' "$SRC/Cargo.toml" | sed -nE 's/.*= *"=([^"]+)".*/\1/p' | tr -d '\r')"
VENDORED="$(grep -E '^version *=' "$ENGINE_DIR/third_party/rust/adblock/Cargo.toml" 2>/dev/null | head -1 | sed -nE 's/.*"([^"]+)".*/\1/p' | tr -d '\r')"
[ -n "$PIN" ] && [ "$PIN" = "$VENDORED" ] \
  && ok "adblock pin == vendored ($PIN)" || bad "adblock pin '$PIN' != vendored '$VENDORED'"

# 5. management seam --------------------------------------------------------
grep -q "nsIAstraBlockerService" "$SRC/nsIAstraBlockerService.idl" \
  && ok "nsIAstraBlockerService IDL present" || bad "IDL missing interface"
grep -q "@astra/blocker;1" "$SRC/components.conf" \
  && ok "components.conf registers @astra/blocker;1" || bad "components.conf contract id missing"
for method in installRules setResources setEnabled setSiteEnabled isSiteEnabled siteExceptions cosmeticFor stats resetStats; do
  grep -q "$method" "$HOST" && grep -q "$method" "$SRC/nsIAstraBlockerService.idl" \
    && ok "Host + IDL expose $method" || bad "Host/IDL method $method missing"
done
grep -qE "AstraBlocker::(ShouldBlockChannel|ApplyChannelAction)" "$ENGINE_DIR/netwerk/url-classifier/AsyncUrlChannelClassifier.cpp" \
  && ok "channel hook calls AstraBlocker" || bad "channel hook missing"

# 6. branding / telemetry in shipped data ----------------------------------
"$PYTHON" - "$ROOT" <<'EOF' || FAIL=$((FAIL+1))
import json, re, sys
from pathlib import Path
root = Path(sys.argv[1])
catalog = json.loads((root / "blocker/lists/catalog.json").read_text())
resources = json.loads((root / "blocker/resources/resources.json").read_text())
banned = re.compile(r"(?i)\b(?:brave|rewards|telemetry|p3a|analytics)\b")
# `astra-telemetry` is Astra's own supplemental block-list; its title names
# what it blocks, it is not a Brave source or a telemetry implementation.
ASTRA_OWNED = {"astra-telemetry"}
bad = []
for entry in catalog["lists"]:
    if entry.get("id") in ASTRA_OWNED:
        continue
    if banned.search(entry.get("title", "")) or banned.search(entry.get("source_url", "")):
        bad.append(entry.get("id", "?"))
    if "brave" in entry.get("source_url", "").lower():
        bad.append(entry.get("id", "?") + " (brave source)")
for resource in resources:
    name = resource.get("name", "")
    if banned.search(name) or name.startswith("brave-") or name.startswith("async-sugarcoat-"):
        bad.append(name)
if bad:
    print("FAIL: shipped blocker data still carries a banned brand/source: " + ", ".join(sorted(set(bad))))
    sys.exit(1)
# Regression: the uBO scriptlets are what make `##+js(...)` rules run at all.
# Without them YouTube's ad JSON is never pruned (script_len == 0).
required = {
    "json-prune.js",
    "json-prune-fetch-response.js",
    "json-prune-xhr-response.js",
    "trusted-replace-xhr-response.js",
    "safe-self.fn",
    "object-prune.fn",
}
missing = sorted(required - {row.get("name") for row in resources})
if missing:
    print("FAIL: resource bundle is missing uBO scriptlets: " + ", ".join(missing))
    sys.exit(1)
print(f"PASS: shipped catalog ({len(catalog['lists'])} lists) and resources ({len(resources)}) are Astra-clean")
EOF

# 7. data + parity ---------------------------------------------------------
# The reference clones (`folder_context/` in .gitignore) are what sync.py
# compares against. A clean checkout does not carry them, so an absent clone
# directory is a SKIP with its reason; a present one that disagrees is a FAIL.
if [ ! -d "$ROOT/folder_context" ]; then
  skip "sync.py --check (folder_context/ reference clones are not checked out)"
elif "$PYTHON" "$ROOT/blocker/tools/sync.py" --check >/dev/null 2>&1; then
  ok "sync.py --check (catalog/resources match the reference clones)"
else
  bad "sync.py --check failed (run $PYTHON blocker/tools/sync.py)"
fi
if cargo test -q -p astra-blocker >/tmp/astra-blocker-test.$$ 2>&1; then
  ok "crates/astra-blocker parity fixtures"
else
  bad "crates/astra-blocker parity fixtures failed"
  tail -20 /tmp/astra-blocker-test.$$ | sed 's/^/      /'
fi
rm -f /tmp/astra-blocker-test.$$

echo
summary="blocker-wiring-check: $([ "$FAIL" -eq 0 ] && echo PASS || echo FAIL) ($PASS passed, $FAIL failed"
[ "$SKIP" -gt 0 ] && summary="$summary, $SKIP skipped by environment"
echo "$summary)"
exit $([ "$FAIL" -eq 0 ] && echo 0 || echo 1)
