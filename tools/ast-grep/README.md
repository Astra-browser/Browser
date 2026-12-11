# ast-grep rule engine

The ADR-0001 and ADR-0002 checks (no `any`, `@ts-ignore`, `as unknown as`,
unreferenced fix markers, commented-out code) live here as ast-grep rules.
`sgconfig.yml` at the repository root wires them.

Install the pinned binary once per checkout (no engine build):

```sh
npm ci --prefix tools/ast-grep
```

Run the rules and their fixtures:

```sh
node tools/no-any.mjs
git fetch origin main:refs/remotes/origin/main
node tools/comment-rules.mjs --base origin/main
node tools/ast-grep/test.mjs
```

`comment-rules.mjs` defaults to a density scope against a base ref. Pass
`--base <the branch this change targets>` (fetch it into
`refs/remotes/<remote>/<branch>` first), or `--density off` to skip the ratio
while keeping the marker and commented-out-code rules. The report-only density
job uses `--density all --shapes off`, which does not load the ast-grep scanner.

`tools/comment-rules.mjs` keeps the 20% comment-density ratio because it is a
per-file ratio, not an AST shape. Everything else is an ast-grep rule with a
firing and a non-firing fixture plus a committed snapshot.
