#!/usr/bin/env bash
# Full verification: contracts, UI checks, every live browser probe, then the
# performance benches. Headed (private Weston display), never headless.
#
# Usage: tools/perf/full-suite.sh [--skip-build] [--skip-live] [--skip-perf]
#
#   --skip-build   re-use the current build
#   --skip-live    contracts + UI checks + lint/state only (no browser)
#   --skip-perf    skip the benchmark pass
#
# Exit 0 when every gate passes; a probe that cannot run in this environment
# (media audio has no device, no ffmpeg) exits 2 and is reported as SKIP, not
# failure. A contract suite that cannot run (sidecar stub not built) is a SKIP
# with its reason, never a PASS.
#
# On Windows this script hands over to tools/perf/full-suite.ps1: the Linux
# runner needs a Wayland compositor (tools/perf/hidden-display.sh), and
# Git-Bash has neither weston nor /tmp.
#
# Results are written to out/full-suite-<UTC stamp>/ (override: ASTRA_SUITE_OUT).
set -uo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    if command -v pwsh >/dev/null 2>&1; then
      echo "full-suite: Windows host, using tools/perf/full-suite.ps1"
      exec pwsh -NoProfile -File tools/perf/full-suite.ps1 "$@"
    elif command -v powershell >/dev/null 2>&1; then
      echo "full-suite: Windows host, using tools/perf/full-suite.ps1"
      exec powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/full-suite.ps1 "$@"
    fi
    echo "full-suite: Windows host needs pwsh or powershell for the Windows runner" >&2
    exit 3
    ;;
esac

# Repo venv python when present (.venv/bin/python on Linux,
# .venv/Scripts/python.exe on Windows Git-Bash), else system python3/python.
PYTHON="$(bash "$ROOT/tools/venv-python.sh" 2>/dev/null || true)"
[ -n "$PYTHON" ] || PYTHON="python3"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${ASTRA_SUITE_OUT:-$ROOT/out/full-suite-$STAMP}"
mkdir -p "$OUT"
echo "results: $OUT"

# Firefox 160's Marionette chrome context requires this on the browser process;
# the suite exports it once for every probe and contract check it launches.
export MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1

fail=0
skip=0

skip_build=0
skip_perf=0
skip_live=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) skip_build=1 ;;
    --skip-perf) skip_perf=1 ;;
    --skip-live) skip_live=1 ;;
    --help|-h)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "full-suite: unknown argument $arg" >&2
      exit 2
      ;;
  esac
done

if [ "$skip_build" -eq 0 ]; then
  echo "== build: UI bundles + overlay + engine"
  (cd ui && bun run --filter @astra/shell-hello build && bun run --filter @astra/frame build:chrome) || exit 1
  (cd forge/astra-forge && cargo run -q -- overlay && cargo run -q -- build --faster) || exit 1
fi

# The suite list comes from run-all.mjs, which globs the directory. There is no
# second list to drift: a suite that exists is discovered. This runner still
# owns the per-suite log and result row.
echo "== contracts"
CONTRACTS=()
while IFS= read -r t; do
  [ -n "$t" ] && CONTRACTS+=("$t")
done < <(node tests/contract/run-all.mjs --list)
if [ "${#CONTRACTS[@]}" -eq 0 ]; then
  echo "FAIL no contract suites discovered by tests/contract/run-all.mjs"
  fail=1
fi
for t in "${CONTRACTS[@]}"; do
  if [ ! -f "tests/contract/$t.mjs" ]; then
    echo "FAIL contract suite missing: $t"
    fail=1
    continue
  fi
  node "tests/contract/$t.mjs" >"$OUT/contract-$t.log" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "PASS $t"
  elif [ "$rc" -eq 2 ]; then
    why="$(grep -m1 "SKIP" "$OUT/contract-$t.log" || true)"
    echo "SKIP $t (${why:-exit 2 (environment)}; $OUT/contract-$t.log)"
    skip=$((skip+1))
  else
    echo "FAIL $t (see $OUT/contract-$t.log)"
    fail=1
  fi
done

echo "== UI checks"
if command -v bun >/dev/null 2>&1; then
  (cd ui && bun run --filter @astra/frame check) || fail=1
else
  echo "SKIP bun check (bun not installed)"
  skip=$((skip+1))
fi
if node --test ui/shell/src >"$OUT/shell-unit.log" 2>&1; then
  echo "PASS shell unit"
else
  echo "FAIL shell unit (see $OUT/shell-unit.log)"
  fail=1
fi

if [ "$skip_live" -eq 1 ]; then
  echo "== live probes: skipped (--skip-live)"
else
  echo "== live probes"
  # Registered probes are the ones that were green on the current build. The
  # stale ones (search/tabs/sidebar/bar/utility-bar/window-radius expectations,
  # ffmpeg fixtures) are listed in out/audit/findings/probes.md; register each
  # again only after it is repaired, never to make the run look complete.
  PROBES=(
    "shell_app_chrome:tests/contract/shell_app_chrome.py:none"
    "stage:tools/perf/stress/gbrowser_stage_probe.py:none"
    "tabs:tools/perf/stress/gbrowser_tabs_probe.py:none"
    "p43:tools/perf/stress/gbrowser_p43_probe.py:none"
    "multiwindow:tools/perf/stress/gbrowser_multiwindow_probe.py:none"
    "multi_window_isolation:tools/marionette-probe/multi-window-isolation-probe.py:outdir"
    "downloads_lifecycle:tools/marionette-probe/downloads-lifecycle-probe.py:outdir"
    "downloads_history:tools/marionette-probe/downloads-history-probe.py:outdir"
    "gallery:tools/marionette-probe/gallery-probe.py:outdir"
    "tab_order:tools/marionette-probe/tab-order-probe.py:outdir"
    "keyboard:tools/marionette-probe/keyboard-probe.py:outdir"
    "tabs_churn:tools/marionette-probe/tabs-churn-probe.py:outdir"
    "split_view:tools/marionette-probe/split-view-probe.py:dirs"
    "edge_matrix:tools/marionette-probe/edge-matrix.py:dirs"
    "sessionstore:tools/perf/stress/sessionstore_probe.py:none"
    "containers_space:tools/perf/stress/containers_space_probe.py:none"
    "containers_private:tools/perf/stress/containers_private_move_probe.py:none"
    "native_nav:tools/perf/stress/native_nav_probe.py:none"
    "native_windows:tools/perf/stress/native_windows_probe.py:none"
    "permissions_store:tools/perf/stress/permissions_store_probe.py:none"
    "permission_prompt:tools/perf/stress/permission_prompt_probe.py:none"
    "webrtc:tools/perf/stress/webrtc_permission_probe.py:none"
    "metadata_restore:tools/perf/stress/metadata_restore_probe.py:none"
    "metadata_owner:tools/perf/stress/metadata_owner_probe.py:none"
    "page_source:tools/perf/stress/page_source_probe.py:none"
    "certificate:tools/perf/stress/certificate_probe.py:none"
    "http_auth:tools/perf/stress/http_auth_probe.py:none"
    "media:tools/perf/stress/media_player_probe.py:none"
    "now_playing:tools/marionette-probe/now-playing-probe.py:none"
    "media_card:tools/marionette-probe/media-card-probe.py:none"
    "pip_player:tools/marionette-probe/pip-player-probe.py:none"
    "pip_foreground:tools/marionette-probe/pip-foreground-probe.py:none"
    "pip_space_state:tools/marionette-probe/pip-space-state-probe.py:none"
    "webext:tools/perf/stress/webext_probe.py:none"
    "webext_prompt:tools/perf/stress/webext_prompt_probe.py:none"
    "webext_action:tools/perf/stress/webext_action_probe.py:none"
    "webext_ui:tools/perf/stress/webext_ui_probe.py:none"
    "passkeys:tools/marionette-probe/passkeys-probe.py:outdir"
    "devtools:tools/perf/stress/devtools_probe.py:none"
    "devtools_window:tools/marionette-probe/devtools-window-probe.py:none"
    "first_load:tools/perf/stress/first_load_probe.py:none"
    "settings_native:tools/marionette-probe/settings-native-probe.py:outdir"
    "settings_restart:tools/marionette-probe/settings-restart-probe.py:outdir"
    "settings_audit:tools/marionette-probe/settings-audit-probe.py:outdir"
    "settings_parity:tools/marionette-probe/settings-parity-probe.py:outdir"
    "blocker:tools/marionette-probe/blocker-probe.py:none"
    "blocker_lifecycle:tools/marionette-probe/blocker-refresh-probe.py:none"
    "superadblock:tools/marionette-probe/superadblock-probe.py:none"
    "adblocktester:tools/marionette-probe/adblocktester-probe.py:none"
    "shields:tools/marionette-probe/shields-probe.py:none"
    "fingerprint:tools/marionette-probe/fingerprint-probe.py:none"
    "tabs_settings:tools/marionette-probe/tabs-settings-probe.py:outdir"
    "material_zoom_home:tools/marionette-probe/material-zoom-home-probe.py:outdir"
    "profiles_switch:tools/marionette-probe/profiles-switch-probe.py:outdir"
    "bar:tools/marionette-probe/bar-probe.py:none"
    "address_home:tools/marionette-probe/address-home-probe.py:none"
    "search_theme:tools/marionette-probe/search-theme-probe.py:outdir"
    "window_radius:tools/marionette-probe/window-radius-probe.py:none"
    "fullscreen:tools/marionette-probe/fullscreen-probe.py:none"
    "reader_mode:tools/marionette-probe/reader-mode-probe.py:none"
    "native_surfaces:tools/marionette-probe/native-surfaces-probe.py:dirs"
    "owner_report:tools/marionette-probe/owner-report-probe.py:outdir"
    "sidebar_shield:tools/marionette-probe/sidebar-shield-probe.py:outdir"
    "sidebar_restart:tools/marionette-probe/sidebar-restart-probe.py:outdir"
    "sidebar_card_head:tools/marionette-probe/sidebar-card-head-probe.py:none"
    "surface_park:tools/marionette-probe/surface-park-probe.py:none"
    "surface_registry:tools/marionette-probe/surface-registry-probe.py:none"
    "notes:tools/marionette-probe/notes-probe.py:dirs"
    "theme:tools/marionette-probe/theme-probe.py:outdir"
    "version:tools/marionette-probe/version-probe.py:none"
    "work_off:tools/marionette-probe/work-off-probe.py:dirs"
    "tab_switch_seam:tools/marionette-probe/tab-switch-seam-probe.py:dirs"
    "tab_reassert:tools/marionette-probe/tab-reassert-probe.py:outdir"
    "popup_window:tools/marionette-probe/popup-window-probe.py:outdir"
    "extension_entry:tools/marionette-probe/extension-entry-probe.py:outdir"
    "sidebar_strip:tools/marionette-probe/sidebar-strip-probe.py:outdir"
    "chrome_ext:tools/perf/stress/chrome_ext_probe.py:outdir"
    "real_extensions:tools/perf/stress/real_extensions_probe.py:outdir"
    "extension_bench:tools/perf/stress/extension_bench.py:outdir"
    "corpus:tools/perf/stress/extension_corpus_probe.py:outdir"
  )
  for entry in "${PROBES[@]}"; do
    name="${entry%%:*}"
    rest="${entry#*:}"
    mode="${rest##*:}"
    path="${rest%:*}"
    profile="$OUT/profiles/$name"
    evidence="$OUT/evidence/$name"
    rm -rf "$profile"
    mkdir -p "$profile" "$evidence"
    argv=()
    case "$mode" in
      dirs) argv=("$profile" "$evidence") ;;
      outdir) argv=("$evidence") ;;
      none) ;;
      *) echo "full-suite: probe $name has unknown argument mode $mode" >&2; exit 1 ;;
    esac
    start=$SECONDS
    ASTRA_METADATA_AUTODETECT=1 timeout 420 tools/perf/hidden-display.sh "$PYTHON" "$path" \
      ${argv[@]+"${argv[@]}"} \
      >"$OUT/probe-$name.json" 2>"$OUT/probe-$name.err"
    rc=$?
    if [ "$rc" -eq 2 ]; then
      echo "SKIP $name (environment; $((SECONDS-start))s)"
      skip=$((skip+1))
    elif [ "$rc" -eq 124 ]; then
      echo "FAIL $name (timeout 420s; $OUT/probe-$name.err)"
      fail=1
    elif [ "$rc" -ne 0 ]; then
      echo "FAIL $name (rc=$rc, $((SECONDS-start))s; $OUT/probe-$name.json)"
      fail=1
    else
      echo "PASS $name ($((SECONDS-start))s)"
    fi
  done
fi

if [ "$skip_perf" -eq 0 ] && [ "$skip_live" -eq 0 ]; then
  echo "== performance benches"
  if ! "$PYTHON" tools/perf/run_all.py --runs 1 --out "$ROOT/out/perf-full-suite" 2>&1 \
    | tee "$OUT/perf.log" | tail -12; then
    echo "WARN performance benches reported a failure (see $OUT/perf.log)"
  fi
fi

echo "== lint/state"
"$PYTHON" tools/state-check.py || fail=1
bash tools/brand-lint.sh || fail=1

if [ "$fail" -ne 0 ]; then
  echo "FULL SUITE: FAIL (results in $OUT)"
  exit 1
fi
echo "FULL SUITE: PASS (${skip} skipped by environment; results in $OUT)"
