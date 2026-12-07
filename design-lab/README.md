# Astra design laboratory

This lab audits the installed Windows build and explores a sidebar-first browser design. The audit runs against Astra 0.2.770, built from `712cc6f9` with Gecko 160.0.1. The working checkout is `98e6f586`. Treat source paths as navigation aids and the executable as the authority for observed behavior.

- [Progress](PROGRESS.md)
- [Coverage and evidence](COVERAGE.md)
- [Runtime navigation and findings](audit/findings.md)
- [Competitive analysis](research/competitive-analysis.md), [primary research](research/primary-evidence.md), and [design systems](research/design-systems.md)
- [Workflow hypotheses](strategy/workflows.md), [design philosophy](strategy/philosophy.md), and [three design directions](strategy/directions.md)
- [Design system](design-system/system.md) and [visual tokens](design-system/tokens.json)
- [Prototype](prototype/index.html) and [validation results](validation/results.json)
- [Review and release blockers](validation/design-review.md) and [production mapping](handoff/implementation-plan.md)
- [Handoff summary](handoff/final-report.md)

From the repository root, repeat the audit with an installed package.

```powershell
python design-lab/audit/capture.py "$env:LOCALAPPDATA/Programs/Astra/firefox.exe"
python design-lab/audit/inventory.py
```

The harness creates isolated profiles and serves its own synthetic page on loopback. Add `--record` when FFmpeg is on PATH to capture the sidebar transition. Keep screenshots and the generated runtime inventory together so the steps, state, and viewport stay traceable.

## Launch the prototype

```powershell
Start-Process (Resolve-Path design-lab/prototype/index.html).Path
```

The local prototype needs no server. It opens with a synthetic research session. Use **Direction** below the page to compare the three sidebar architectures and **State explorer** for narrow-density, appearance, accessibility and long-list states. Actions change the in-memory browsing model. Reloading resets this model. The `.test` addresses serve synthetic documents within the prototype. The Downloads example generates a sample text file.

```powershell
python design-lab/validation/check.py "$env:LOCALAPPDATA/Programs/Astra/firefox.exe"
```

The article illustration is [estuary.webp](prototype/estuary.webp), generated with the built-in image tool and compressed for the lab. [Image prompt and scenario notes](prototype/SCENARIO.md)
