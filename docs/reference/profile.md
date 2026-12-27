# The profile — `PIPELINE.md`

Generated once by `/cohorte-setup` at the repo root, kept current by `/cohorte-update`. The
**single place** the pipeline reads for everything stack-specific — the installed core is
generic and references this file by section. **Machine block first, prose after**: the fenced
`yaml pipeline-profile` block is the deterministic contract commands parse and branch on; the
prose sections carry conventions agents read (baked into their rendered files).

The full field-by-field reference lives in the repo:
[`profile/schema/profile-block.md`](https://github.com/plica-app/cohorte/blob/main/profile/schema/profile-block.md)
(installed as `<core>/pipeline/schema/profile-block.md`). The rest of the rulebook — spec status,
kanban, reconcile, workflows, … — is one file per topic under
[`profile/schema/`](https://github.com/plica-app/cohorte/tree/main/profile/schema), indexed by
`profile/SCHEMA.md`; each command cites only the file it needs. This page summarizes each block and its
consumers.

## Machine block

### Identity & repo

```yaml
name: MyApp
one_liner: what this product is
ui_language: French            # language of ALL user-facing copy — review enforces it
package_manager: pnpm
vcs: { host: github, remote: acme/myapp, default_branch: main, feature_branch_prefix: feature/,
       patch_branch_prefix: fix/ }
repo: { layout: monorepo, workspace_tool: turborepo }
```

`vcs.default_branch` is the diff base for reviews and the PR base; the branch prefix drives the
isolation scripts and `/cohorte-ship`. `patch_branch_prefix` is the same for a `kind: patch` spec
(`/cohorte-spec` on a bug) — optional, and a profile that predates it falls back to `fix/`.

### Code retrieval

```yaml
retrieval:
  provider: serena             # serena | graphify | none
```

A value, not a boolean — switching provider later is a one-line change + re-wiring. `serena`
(default): live LSP symbol navigation, no index; registered as a **project-scope MCP server**
(committed `.mcp.json`) with a PATH-proof launcher so it survives GUI launches with a bare PATH.
`graphify`: persistent tree-sitter knowledge graph (needs indexing + rescans). Agents are told to
prefer the provider's MCP tools over grep-and-read; `/cohorte-check` runs the four-step health check
(CLI resolvable, registered, gitignored, actually connected).

### Surfaces

```yaml
surfaces:
  - key: backend
    path: apps/api               # the ONLY tree this surface's agent may touch
    label: backend (AdonisJS)
    agent: backend               # rendered as backend.md in the runtime's agents dir
    tools: [Read, Write, Edit, Bash, PowerShell, Grep, Glob, mcp__serena]   # PowerShell: the only shell on Windows without Git Bash
    model: sonnet                # sonnet (default) | haiku (mechanical) | inherit (rare)
    test_cmd: pnpm --filter api test
    test_quiet_cmd: pnpm --filter api test --reporter=dot
    lint_cmd: pnpm --filter api lint
    lint_quiet_cmd: pnpm --filter api lint --quiet
    format_cmd: pnpm --filter api format
    typecheck_cmd: pnpm --filter api exec tsc --noEmit
    build_cmd: ""
    uses_design: false
```

One entry per independently-implemented area; `/cohorte-build` dispatches one implementer per entry, in
parallel. The list **grows automatically**: `/cohorte-build` §1.5 adds a surface (and renders its agent)
when a spec touches an unowned tree, or splits a proven bottleneck into specialized sub-surfaces
— shared code always gets its own single-owner surface, and the metrics file is the required
evidence before any split. The `*_quiet_cmd` fields are the bridled forms agents actually run
(see [Token economy](/guide/token-economy)).

### Contract

```yaml
contract:
  enabled: true
  mechanism: shared-types-zod    # openapi | protobuf | json-schema | none
  path: packages/shared-types/src
  ext: ts
  index: packages/shared-types/src/index.ts
  authored_by: lead              # NEVER the implementer agents
```

The only cross-surface sync channel. `enabled: false` ⇒ spec §5 prose is the contract.

### Release notes

```yaml
release_notes:
  enabled: true
  tool: changesets               # none
  dir: .changeset
  filename: "<feature_id>.md"
  anchor_package: shared-types   # a fixed/lockstep group propagates the bump from this one key
  language: French
  forbid_levels: [major]         # e.g. while the product is 0.y.z
  empty_cmd: "pnpm changeset --empty"
  ci_job: changeset
  guidance: |
    major = the deploy needs an operator action; minor = a user-visible capability;
    patch = fix/perf/refactor with no change of use.
```

The per-feature note a versioning tool consumes. `/cohorte-ship` §2b has the **lead** write it before
dispatching the release agent, so it lands inside the release commit — picking the bump is project
policy, not a git ritual. Set this whenever CI fails a PR that lacks a note (Changesets' `changeset`
job): without it the ship "succeeds" — PR opened, kanban card **Shipped** — on a red check.
`enabled: false` ⇒ the step is a silent no-op.

### Repo-wide commands

```yaml
commands:
  install: pnpm install
  dev: pnpm dev
  lint: pnpm lint
  lint_quiet: pnpm lint --quiet
  format: pnpm format
  typecheck: pnpm check-types
  test: pnpm test
  test_quiet: pnpm test --reporter=dot   # what the /cohorte-review preflight runs
  migrate: "cd apps/api && node ace migration:run"
  make_migration: "cd apps/api && node ace make:migration"
  generate: "pnpm openapi:generate"      # optional: regenerates generated files (OpenAPI document, client, snapshots)
```

`generate` is named to the fix stage when a merge of the default branch into a feature conflicts: generated
files are regenerated with it, never hand-merged (see [Parallel features](/guide/parallel-features)).

### Runtime verification, security scans, ownership

```yaml
commands:
  dev: pnpm dev
  dev_ready: http://localhost:5173     # or a probe command — empty ⇒ /cohorte-verify stays off
  smoke: pnpm test:smoke
  e2e: pnpm exec playwright test
  migrate_down: "cd apps/api && node ace migration:rollback"
  security:                            # run by the review preflight, after typecheck/lint/tests
    - pnpm audit --prod --audit-level=high
verify:
  db: local                            # shared ⇒ migrations refused unless each worktree has its own DB
ownership:
  enforce: true                        # the gate denies a surface agent's writes outside its tree
  shared_writable: [pnpm-lock.yaml]    # files any surface may write
surfaces:
  - key: api
    owns_also: [packages/api-client]   # extra paths this surface may write
```

See `profile/schema/verify.md`, `profile/schema/preflight.md` §Security scans and
[Gate & permissions](/reference/gate) §Surface ownership.

### The ticket's dev server and local env (1.5.6)

```yaml
local_env:                             # files nobody commits: written where missing, main checkout and worktrees
  - path: apps/api/.dev.vars
    vars: { DEV_LOGIN: "1", MAIL_TRANSPORT: log, SESSION_SECRET: "{random}" }   # {random}: a fresh secret
verify:
  dev_server:                          # what verify starts — {port} is a free port per ticket
    command: "pnpm dev --port {port}"
    ready: "http://localhost:{port}/"
    port: 5180                         # the first port tried
  e2e_env:                             # given to the dev server and the e2e; {log} = the dev server's log
    MY_E2E_MAIL_LOG: "{log}"
    MY_E2E_PORT: "{port}"
  surfaces:
    web: { base_url: "http://localhost:{port}", paths: [/login], routes: "apps/web/src/routes/{route}.tsx" }
```

COH-52: with these, the main checkout no longer needs a `.dev.vars` for a worktree to get one, the e2e gets the
port and the mail log it needs, and verify captures the routes the diff touched (or that the design brief names)
at 360 px and desktop. A declared `commands.e2e` always runs; a failing one is a verify FAIL. When the e2e passes and
every route rendered at 360 px, the engine ticks the spec's main-flow and mobile-first DoD items itself, so CP3 no
longer asks "ship anyway?" for them. See `profile/schema/verify.md`.

### Project kind

```yaml
project:
  kind: web        # web | api | cli | library | mobile | data | other — absent ⇒ web
```

Detected by `/cohorte-setup` and confirmed with you. The kind picks the spec's default
Definition of Done, which review checks apply (mobile-first and the design step only where there is
a UI; API compatibility for libraries and APIs; idempotency and backfills for data pipelines…) and
whether the design step runs. The per-kind tables live in `profile/schema/project-kinds.md`.

### RBAC & design

```yaml
rbac: { enabled: true, hierarchy: [super-admin, admin, editor, member] }
design:
  enabled: true
  provider: figma                # claude-design | none
  mcp_server: figma              # the .mcp.json entry the stages read designs through
  design_system_project: <id>    # the UI-kit source of truth
  design_project: none           # legacy fallback only — feature links carry their own project
  snapshot_dir: apps/web/design-reference
  direction: design-to-code
  ui_kit_path: apps/web/src/components/ui
  tokens_path: apps/web/src/index.css
```

`rbac.enabled` turns on the role personas in `/cohorte-ticket`, and the authz audit in `/cohorte-review`. See [Design system](/guide/design-system) for the design
block.

`design.mcp_server` names the entry of the repo's `.mcp.json` the stages read designs through — their only
design access: every run of the flow loads that file's servers and nothing else (no claude.ai connector, no
server of your own configuration). Default `figma` for `provider: figma`: `cohorte sync` writes the entry
(Figma's remote server, `https://mcp.figma.com/mcp`) and allows its read tools; you sign in once with
`claude mcp login figma`. `claude-design` has no default — name the entry of the server that serves your
pages. A design surface lists that server's read tools in `surfaces[].tools`, as `mcp__<entry>__<tool>`.
`cohorte doctor`'s **Design system** row is red while any of this is missing, with the command that fixes it.

### Isolation

```yaml
isolation:
  enabled: true
  unit: git-worktree
  db_per_worktree: true
  db_name_pattern: "myapp_<id>"
  port_base: { api: 3333, web: 5173 }
  compose_file: docker-compose.yml
  registry: .worktrees/slots.tsv
```

Drives the rendered `scripts/new-feature.cjs` / `remove-feature.cjs` — see
[Parallel features](/guide/parallel-features).

### Gate

```yaml
gate:
  default_branch: main          # always the same value as vcs.default_branch — cohorte doctor warns otherwise
  deny:  ["node ace migration:fresh", "node ace db:wipe", …]   # hard-blocked, any branch
  ask:   ["node ace migration:run", "psql", …]                 # confirm, any branch
  ask_on_default_branch: ["git commit", "git push", "git merge", "git rebase", "git reset", "docker compose"]
  preflight: { enabled: true, agents: [cohorte-review], max_age_minutes: 30 }
```

See [Gate & permissions](/reference/gate) for how the project gate (`.claude/hooks/cohorte-gate.py`) enforces this.

### Autopilot (1.5)

```yaml
autopilot:
  block_after_first_round: high   # critical | high | medium — in a review after a fix round, what still blocks; the rest is parked (security always blocks)
  review_budget_usd: 10           # the fix → review loop's cost before CP2 says "not converging" (0: no cap)
  max_escalation: 1               # models above a stage's own a retry may climb (0–3; 0: never)
  pr_fix_rounds: 2                # fix rounds pushed to an open PR whose checks are red before CP2 says it stops (0–5; 0: never)
  web: true                       # the lead, build, review, fix and verify may read the web (WebFetch, WebSearch) without asking
```

Optional, every key too. Below the threshold, findings go to the report's Deferred block (listed at CP3). See
[the company flow](/guide/company-flow).

`pr_fix_rounds` is the cap of the loop **after the PR**: when a job of the open PR fails, a fix round repairs it and
is pushed to the same PR ([what happens](/guide/company-flow#after-the-pr-its-checks-go-red)). Default 2: one round
for the failure, one for what the CI shows next once the first is fixed (a compiler that stops at its first error, a
fix made from the log of an OS the runs do not have). Still red after that, it is not a mechanical failure any more:
CP2 says it stops, and `continue` there gives the same budget again. `0` turns the loop off — a red PR rests as it
is, and `cohorte merge` refuses it. The per-machine dials — the model of each role, the merge method
(`squash` | `merge` | `rebase`), the review rounds, the decider's votes — are not in the profile: they live in
`~/.claude/cohorte-ui/settings/<project>.json`.

### Tickets

```yaml
tickets:
  provider: jira                  # markdown (Obsidian or local notes, the default) | jira
  jira:
    project: COH                  # the Jira project key
    site: acme                    # acme.atlassian.net
    model: sonnet                 # optional: the model of the session that talks to Jira (default sonnet)
```

Where the team's epics and tickets live; Jira is reached through your own Atlassian MCP server. See
[Tickets](tickets.md).

### Migrations numbering (1.5.4)

```yaml
migrations:
  dir: apps/api/migrations   # where numbered migrations live (default: migrations/ when it exists)
  pattern: "NNNN_*.sql"      # 1.5.5: which files are migrations — the run of N is the number, * any text
  naming: sequential         # sequential (0004_x.sql) | timestamp (20261216120000_x.sql: never renumbered)
```

Optional, and stack-independent. When a sibling ticket merges, cohorte merges the default branch into every open
feature (COH-48). If both sides added a migration with the same number (`0004_*` on main and on the feature), the
feature's **own** new migrations are renamed (`git mv`) to the next free numbers, in their order, with the same
width, and their old names are replaced in the files the feature changed. Main's migrations never move. With
`naming: timestamp` nothing is renumbered; with no `migrations` block and no `migrations/` folder, nothing at all.

`pattern` (1.5.5, COH-50) narrows what counts as a migration (`NNNN_*.sql` leaves `README.md` or a `.ts` helper
alone; `VN__*.sql` reads Flyway's `V12__x.sql`). Without it, a file name starting with a number followed by `_`,
`.` or `-` is one. The same check runs **at CP3 approve, before the push**, on a branch that already contains the
default branch: a clash is renamed, committed with the work, recorded as a `sync` stage, and verify runs again
before the ship starts on that approval. While several tickets are open, each build and fix brief **reserves** a
number for its ticket — the next free one past the default branch's highest and the siblings' (kept on each
feature as `migrationSlot`) — so parallel builds do not both write `0009_*` in the first place.

## Prose sections

- **Conventions** — terse, rule-shaped, per surface (`### Shared`, `### Surface: <key>`).
  Baked into each rendered agent at render time; review audits against them. **This is where
  you customize agents** — never by editing the agent files, which reconcile regenerates.
- **Testing** — the TDD contract per surface (what a test must cover, DB isolation).
- **Design brief note** — feeds `/cohorte-spec` §8 and the design step.
- **Personas** — the `/cohorte-ticket` panel; one per RBAC role when enabled.

## Reconcile — how the profile survives core upgrades

Every generated artifact is a deterministic function of *(current core template × profile
data)*. `/cohorte-update` therefore reconciles instead of regenerating: new fields are topped
up at their documented defaults (batched question only for genuine human decisions), agent files
are re-rendered (refreshing baked conventions), `settings.json`/`gate-config.json` are patched
additively, capability wiring is health-checked and repaired, the global config is seeded if
absent, and the kanban board is synced. Your values are never overwritten; the prose sections
are never touched. Re-running `/cohorte-setup` stays possible but is only *needed* when the
stack itself changes in ways `/cohorte-build` can't auto-grow (package-manager or contract-mechanism
swap).
