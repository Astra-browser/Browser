# Issue tracker: Kaneo (canonical) + GitHub (public mirror)

Issues for Astra live in **Kaneo**, workspace `Astra Browser's Workspace` on
`https://issues.kyoikse.uno`. Agents reach it through the `kaneo` MCP server
(`tools.kaneo.*`). GitHub `Astra-browser/Browser` is the public surface for
non-security work only. The binding policy is
`C:\Users\Rem\.config\opencode\PROJECT_MANAGEMENT.md`.

## Boards

| Board | ID | Holds |
|---|---|---|
| `Astra Browser` | `d6k9vxt16nl99um2e8a7cx6k` | bugs, features, perf, UX, docs, refactors, non-security regressions |
| `Astra Security` | `hyvvqk0dodc05kzmt0r4u7ek` | everything security-related, private |

Both are workspace-private (`isPublic: false`). Never raise the visibility of
`Astra Security`, and never create a security task on `Astra Browser`.

## Source of truth

- Kaneo is authoritative. A GitHub issue is a mirror, never the origin.
- Every mirrored task carries its GitHub URL in a `### GitHub record` footer, and
  every mirrored GitHub issue carries its Kaneo task id.
- On a conflict Kaneo wins; the GitHub side is corrected, while genuine
  external contributions are copied into Kaneo rather than overwritten.

## Working with issues

- **Create**: create the task in Kaneo first (`create_task`), then mirror with
  `node C:\Users\Rem\.config\opencode\kaneo-sync\sync.js push`. Never create a
  GitHub-only issue.
- **Read**: `get_task` / `list_tasks`, or `get_task_by_ticket_id` with a key such
  as `ASTRA-12`.
- **Status**: `list_project_columns` gives the column slugs `update_task_status`
  accepts; `to-do` → `in-progress` → `in-review` → `done`.
- **Comment**: `create_task_comment`.
- **Labels**: workspace labels (`list_workspace_labels`), mirrored by name from
  GitHub during `pull`.
- **Close**: move to `done`, then close the GitHub mirror if one exists.
- **Import from GitHub**: `node ...\sync.js pull`, which routes security-titled
  issues to the private board.

## Security issues

- Titles matching `^security` or carrying the `security-fix` label are security.
- They live only in `Astra Security`. No GitHub issue, no public label, no public
  comment, no public log.
- Uncertainty means private until the owner reviews it.
- Removal from GitHub is requested from the owner with evidence; the GitHub API
  cannot delete issues, so removal is a web-UI action (issue → ⋯ → Delete issue)
  or a repository visibility change. See section 11 of the policy file.

## Legacy: GitLab

GitLab `kyoiske/astra` was the canonical tracker before the Kaneo migration.
New issues are no longer filed there. Existing GitLab issues are **not** yet
migrated — treat them as read-only history until the owner decides whether they
are imported into Kaneo or closed in place.

## Pull requests / merge requests as a request surface

**MRs/PRs as a request surface: no.**

## When a skill says "publish to the issue tracker"

Create the Kaneo task on `Astra Browser` (or `Astra Security` when classified
private), then mirror it to GitHub with `sync.js push`.
