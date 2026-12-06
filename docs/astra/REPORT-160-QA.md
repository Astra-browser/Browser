# Astra on Firefox 160.0.1 — verification report

**Status at time of writing: NO BINARY, NO EXE, NOTHING MERGED. No live verification has run.**

This report exists so the morning does not rest on optimism. Every section below
says what was proven and what was not.

## 1. Work completed and pushed

Branch `feat/firefox-160-base`, identical on GitLab and GitHub.

| Item | State | Evidence |
|---|---|---|
| Base pinned to Firefox **160.0.1** | done | `upstream.toml`; tarball + `.asc` both HTTP 200 |
| Astra version **0.2.770** | done | `branding/astra.toml`; `upstream_pin` contract 10/10 |
| Engine source at 160.0.1 | done | `engine/browser/config/version.txt` = `160.0.1`, 485,672 files |
| 21-patch series applied | done | `forge import`: 21 classified, `conflicts: 0` |
| 153 build preserved | done | `D:\astra-build\astra-153\dist` (runnable) |
| Decisions recorded | D-58, D-59, D-60, D-61 pending | `docs/astra/DECISIONS.md` |
| Contract suites (source only, no browser) | 75/77 pass, 1 skip, 1 pre-existing red | `out/contract-branch.log` |

Patches rebased to intent: `0005` (anchor moved), `0008` (`promptBrowser`
rename), `0016` (reduced to one cast — upstream fixed the other four sites),
`0003` (keeps both `etp_engine` and `astra_blocker_engine`), `0013`
(Picture-in-Picture merged onto upstream's suppression), `0021`
(`CHROME_LOCATIONBAR` removed upstream).

## 2. Bugs found in this repository (all real, all fixed)

| # | Bug | Impact |
|---|---|---|
| 1 | `forge build` passed `cmd.exe` one quoted argument | Windows build never started |
| 2 | First fix let `start-shell -c` run bare `bash` | **build "succeeded" in 18 s having built nothing** |
| 3 | `forge config` wrote backslashed `MOZ_OBJDIR` | built into `D:/astra-buildobject-160-windows` |
| 4 | `forge config` skipped the WASI sysroot | `Cannot find wasi headers` |
| 5 | `adblock 0.12.1` had no cargo-vet audit | vendoring refused; `no matching package named adblock` |
| 6 | Branding ships `astra.ico`, Mozilla hardcodes `firefox.ico`/`pbmode.ico` | icon link errors |
| 7 | Tarball ships **no `node.exe`** | newtab webpack cannot run |
| 8 | `full-suite.ps1 -Build` omitted `--jobs 2` | violates the OOM rule |

Items 1–8 are what a clean clone hits on 160. `setup-windows.ps1` now records
the cargo-vet exemption and runs `forge import` before building; `forge config`
now normalises the objdir and finds WASI. Items 6 and 7 are **not** yet fixed in
the repo.

## 3. Hardware reality (measured, not guessed)

Six out-of-memory failures, at `-j7`, `-j7`, `-j2`, `-j2`, and with LTO off:

| Config | Result |
|---|---|
| `-j7` full LTO + debug symbols | `LLVM ERROR: out of memory` at 67 min |
| `-j2` full LTO + debug symbols | `rustc-LLVM ERROR: out of memory` at 65 min |
| `-j2` no LTO + debug symbols | clang **and** rustc OOM simultaneously at 42 min |
| `-j2` **thin LTO**, no debug symbols | **`gkrust` built in 15 min** ✅ |

`--enable-lto=thin` + `--disable-debug-symbols` is the working profile on this
machine. Consequence: no PDB symbols, so native crash stacks will not
symbolicate to source lines. Recorded as D-61 when the build completes.

## 4. Not verified — explicitly

- **No `firefox.exe`.** Build currently blocked on the newtab webpack bundle.
- **No installer.** `package-windows.ps1` aborts without `firefox.exe` + `astra-core.exe`.
- **No UI/UX pass, no performance numbers, no leak measurement, no security review.** All of these require the browser to exist.
- **No merge.** Merging an unbuilt branch would be indefensible.

## 5. Where it stopped, exactly

```
Exception: .../third_party/node/node_modules/webpack/bin/webpack.js failed with exit code 1
  target: browser/extensions/newtab/data/content/.deps/vendor.bundle.js.stub
```

Running the **same webpack invocation by hand succeeds** (`rc=0`, both
`vendor.bundle.js` and `activity-stream.bundle.js` emitted). So the failure is
environmental to the build, and Firefox's agent-aware output filter suppresses
the child's stderr — which is why the cause is not yet visible. A temporary
patch to `build-newtab-bundles.py` now captures and prints that stderr.

## 6. What the morning needs

1. Read the captured webpack stderr from `out/fetch-logs/build-160q.log`.
2. Fix that, rebuild — `gkrust` and all C++ objects are cached, so cycles are minutes.
3. `firefox.exe --version` must print `160.0.1`.
4. `package-windows.ps1 -Installer` → `Astra-0.2.770-windows-x86_64-setup.exe`.
5. Install, launch the installed copy, then run 76 contracts + 67 probes,
   interval-capture UI pass, `run_all.py` benchmarks, leak sampling, security gates.

## 7. What cannot be promised, in any report

- **"No memory leaks"** is not provable. Reportable: RSS growth across N cycles.
- **A security audit** is a human discipline with a threat model. Reportable:
  the repo's own security gates, plus findings in code this rebase touched.
- **"Everything tested"** means 67 probes and 76 suites. Nothing more.
