# Astra — agent instructions

## Start here

Read `docs/astra/SCOPE.md` before changing anything: it is the scope contract and
overrides assumptions from older docs. Current work, task locks and the remaining
wiring backlog live in `docs/astra/STATE.md`. Why the code looks the way it does
is in `docs/astra/DECISIONS.md`, as numbered `D-nn` entries.

## Working rules

- Build the UI and the route → host module → engine path it needs. A surface is
  done when it works in the running browser, not when it renders.
- Astra's UI answers every action; Firefox's own menu, dialog, window, tabbox and
  context menu stay suppressed.
- Empty states, mock data, disabled actions, `unknown_command` and unrouted
  commands are bugs when a reachable backend exists.
- Extending a wire type means extending the generated bindings, the route table
  and the contract tests, then recording the change in `STATE.md` and a `D-nn`
  row.
- Keep contexts isolated (private windows record nothing; each window owns its
  model), and tear down every listener, observer, timer and retained page
  reference.
- Verify with contract/unit tests plus a live Marionette probe of the packaged
  dev build for anything visual, interactive or engine-backed.
- Iterate with `bun run --filter @astra/frame check:fast`, which applies the
  frame's rules to the files changed since `origin/main` plus the last run's
  failures. It never replaces the full `bun run --filter @astra/frame check`:
  run that before a commit, a PR, or any change to exports, tests or messages.
  That full check is not a CI job yet; it runs through `tools/perf/full-suite.*`
  and is required manually (the CI job is deferred in `STATE.md`). CI never
  runs `check:fast`.
- Report what works, how it was verified, and what is still deferred.

## Where to look

| Need | File |
|---|---|
| Scope contract (authoritative) | `docs/astra/SCOPE.md` |
| Task state, locks, wiring backlog | `docs/astra/STATE.md` |
| Decisions and rationale | `docs/astra/DECISIONS.md` |
| Run, rebuild, probe the dev build | `docs/astra/DEV_SETUP.md` |
| Test and performance gates | `docs/astra/TESTING.md` |
| Full documentation index | `docs/README.md` |
| UI implementation rules | `ui/app/AGENTS.md` |
| Engine and patch rules | `engine/AGENTS.md` |
| Issue tracker, triage labels, domain docs | `docs/agents/` |

## Standing project rules

- Use Context7 for library/framework docs; Firecrawl for web research.
- Keep changes inside the current task's file scope; do not touch another
  agent's locked task or branch (`docs/astra/STATE.md`).
- **Never delete a branch.** Leave every branch in place, local and remote,
  including merged, superseded and empty ones. Deleting is only allowed when
  the owner names that exact branch and asks for it in that turn.
- One logical change per commit, conventional-commit prefixes.
- Never run the engine build without `--jobs 2` (OOM risk).
- Brand lint, state check and the contract suites must stay green.
- **Closed-bug promises.** `node tools/promises.mjs` fails when a test locked in
  `promises.lock` is deleted, renamed, moved or weakened. Add a closed bug with
  `--add`; repair a changed assertion with `--update`. A rename or move changes
  the test's identity, so delete that stale row and `--add` the new name/path in
  the same PR, with the reason.
- **Worktrees are incremental, never rebuilt from the bottom up (D-82).** Create
  one with `node tools/worktree.mjs create <path> <branch> --base <ref>`: it
  links `engine`, `node_modules` and the dependency trees with a junction
  instead of copying or installing them. Only the files the task changes and the
  artifacts it must rebuild stay real in the worktree.
- **A worktree is deleted the moment its work is merged (D-82).** `node
  tools/worktree.mjs remove <path>` deletes the build output, the tree and the
  registration in one step, and never the branch. No finished, abandoned or
  "just in case" worktree stays on disk; unpushed work is saved as a patch in
  `.scratch/` first. Delete the temp and probe dirs the run created in the same
  pass.
- **Disk is a gate (D-82).** `node tools/worktree.mjs guard` must pass before a
  task starts and after each merge: it fails on a merged worktree still on
  disk, a dangling registration, a shareable tree that is a real copy, and under
  15 GB free. Never start work under that floor, and never let a worktree action
  touch the main checkout or its engine build.

## Engineering standards (binding, D-66)

The four errand engineering standards are adopted project-wide and are
mandatory here, not advisory. They are also in the global
`C:\Users\Rem\.config\opencode\AGENTS.md`; source of record is
`D:\errand\docs\adr\0001`–`0004`. Where a rule can be a check, the check is the
rule (ADR-0002 applied to itself).

- **No `any` (ADR-0001).** `any`, `@ts-ignore` and `as unknown as` are banned in
  all first-party TypeScript, `ui/**` included, in every position. Use `unknown`
  at an untrusted boundary and narrow it with a schema or type guard. Keep the
  strictest compiler settings the code passes. A violation must fail
  `typecheck`/the check suite; if no check expresses it, add one in the same
  change rather than relying on review.
- **Corrections become checks (ADR-0002).** Fix a mistake with a check that
  fails the build, a type/schema that makes it uncompilable, or a restructure,
  in that order. Never a new prose paragraph and never a comment. No
  unreferenced TODO/FIXME/HACK/workaround/quick-fix/for-now language, no
  commented-out code, and no file more than 20% comment by non-blank lines
  (engine comments still follow `engine/AGENTS.md`'s strict-minimum rule).
  Never weaken, delete or rewrite a failing check, contract or probe row to make
  a change pass: a red probe row is evidence, and editing it is a failed ticket.
- **Human undo authority (ADR-0003).** Where Astra has an undo/cleanup path,
  authorise it by the user's action/session, not by a capability that may have
  expired, been denied or been revoked. Use the same host/engine seam as the
  forward action and record the outcome (applied/mismatched/failed).
- **Trust settles on read (ADR-0004).** Where Astra has a trust/verdict model, a
  read may settle state only when no scheduler exists and the read is the only
  trigger that keeps the visible verdict truthful. Record it as a trade-off,
  keep the pure verdict separate from the trigger, and test both. If a
  scheduler is added, move the trigger in the same change.

## Agent skills

### Issue tracker

Issues live in **Kaneo** (`https://issues.kyoikse.uno`, MCP server `kaneo`) and
non-security ones are mirrored to GitHub `Astra-browser/Browser`. Kaneo is the
source of truth: create or classify there first, then mirror outward. Security
work exists only on the private `Astra Security` board and never reaches GitHub.
See `docs/agents/issue-tracker.md` and the binding policy at
`C:\Users\Rem\.config\opencode\PROJECT_MANAGEMENT.md`.

- Board ids: `Astra Browser` `d6k9vxt16nl99um2e8a7cx6k`,
  `Astra Security` `hyvvqk0dodc05kzmt0r4u7ek` (both workspace-private).
- Sync: `node C:\Users\Rem\.config\opencode\kaneo-sync\sync.js status|pull|push`.
- Pace bulk Kaneo work at ~1 request/700 ms; the API key allows 100 per minute
  and returns 401 when exhausted.

### Triage labels

Five canonical roles, label strings identical on both hosts. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root, decisions in `docs/astra/DECISIONS.md`. See `docs/agents/domain.md`.
