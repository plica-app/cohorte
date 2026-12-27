# Commands

Every slash command the core installs, in pipeline order. **Model pins:** mechanical commands pin
`model: sonnet` in their frontmatter so orchestration turns never bill at the session model;
interactive commands (`/cohorte-ticket`, `/cohorte-plan`, `/cohorte-spec`, `/cohorte-setup`, `/cohorte-learn`) deliberately inherit the session
model — their value is the conversation.

| Command | Model | Role |
| --- | --- | --- |
| `/cohorte-setup` | inherit | Detect stack → interview → generate profile + agents. Once per project. |
| `/cohorte-ticket [request \| paste]` | inherit | The product owner: triages raw material (email, trace, thread), challenges the idea, proposes epics and tickets as `cohorte-ticket` blocks — never about code. |
| `/cohorte-plan <ticket>` | inherit | The lead: frames a validated ticket with the developer, writes the spec, posts the CP1 plan, freezes on approval. Company flow. |
| `/cohorte-spec` | inherit | Freeze the spec + contract; a bug ⇒ a short patch spec (`kind: patch`, Mode P); also applies review returns (Mode B). |
| `/cohorte-build <id> [--readiness-only]` | sonnet | Readiness verdict, then author the contract and dispatch one implementer per surface, parallel; folds the spec's effect on the product into `PRODUCT.md`. `--readiness-only` stops after the verdict. |
| `/cohorte-review <id>` | sonnet | Preflight, staged diff, one reviewer per touched surface, merged verdict. |
| `/cohorte-fix <id>` | sonnet | Apply a report; re-dispatch only the surfaces with findings. |
| `/cohorte-fleet plan\|status\|sync` | sonnet | Several features in parallel: overlap matrix, merge order, one worktree each, post-merge rebase sweep. |
| `/cohorte-verify <id>` | sonnet | Run the app: migrations (+ down-then-up), dev server + ready probe, smoke/e2e, screenshots; ticks only evidenced `· runtime` DoD items; `verify.json`. |
| `/cohorte-ship <id>` | sonnet | `ship-check.cjs` (verdict, freshness, readiness, preflight, runtime, DoD), human confirm, release agent, CI watch, `merged` reconcile, teardown. |
| `/cohorte-audit [target]` | sonnet | Mechanical gates + convention/TDD audit → prioritized backlog; proposes its top items as tickets. |
| `/cohorte-journal <id> [merged\|abandoned]` | sonnet | Write the feature's journal entries (findings, red checks, corrections, contested decisions) as counted motifs. |
| `/cohorte-product` | sonnet | Write `PRODUCT.md`: what the product does, in business language, from the code. |
| `/cohorte-learn [last <n> \| all]` | inherit | Count the journal's motifs, turn repeating ones into ratified §Conventions rules (stable ids), flag ineffective rules, re-render the agents. |
| `/cohorte-update` | sonnet | `cohorte update`, `cohorte sync` this repo, reconcile its generated files. |
| `/cohorte-check` | sonnet | Diagnose the whole installation; exact fix per failure. |

---

## The company flow commands

The flow verbs run these themselves — see [The company flow](/guide/company-flow). In a plain Claude Code
session they drive the same state through the CLI verbs below: `/cohorte-ticket` files the tickets the
requester confirms, `/cohorte-plan` takes the ticket and starts the autopilot on approval, `/cohorte-spec <ticket id>`
adopts the spec it froze.

- **`/cohorte-ticket [request]`** — a business conversation. Asks about need, value, frequency, scope; never
  code. Reads `PRODUCT.md` and the existing tickets to avoid duplicates. Each ticket it proposes is a
  ` ```cohorte-ticket ` JSON block (`ref`, `title`, `type`, `need`, `value`, `criteria`, `outOfScope`,
  `priority`, `size`, `parent`); the flow turns it into a draft ticket waiting for CP0. In a plain
  session it files the ones the requester confirms with `cohorte ticket create --status validate`.
  Otherwise read-only.
- **`/cohorte-plan <ticket>`** — framing with the developer. Proposes an approach and asks the decisions
  the developer must own (by class), writes `specs/<ticket>.md` as a draft from `/cohorte-spec`'s
  doctrine, checks the spec holds together (every criterion has a task, nothing beyond the scope, no clash
  with the conventions, decisions or `PRODUCT.md` — its `coherence` list, never a block; the engine adds the
  design files no stage can open, and a step no background stage may run: commit, push, start a workflow), posts a
  ` ```cohorte-plan ` block for CP1, and freezes on `CP1 APPROVED`. In a plain session
  it reads the ticket with `cohorte ticket show`, takes it with `cohorte take <id> --no-lead`, and on the
  developer's approval freezes and runs `cohorte checkpoint <id> approve --detach`.
- **`/cohorte-journal <id> [merged|abandoned]`** — the feature's journal: one entry per pattern worth
  counting, in `specs/journal/<date>-<id>.md` of the main checkout (never under `.claude/`), reusing existing motifs.
## The flow verbs (`cohorte …`)

The company flow from the terminal — on the flow's state (`~/.claude/cohorte-ui/`, the project's
tracker), the same state the Claude Code commands drive. Every verb takes `--project <path>` (default: the repo of the
current folder; a feature worktree counts as its repo), `--json` (the result on stdout, progress on
stderr) and `--no-interactive` (never ask, even at a terminal). A person's decisions — `ticket move`, `ticket
create` to the backlog, CP3 `approve`/`correct`, CP2 `reframe`/`defer`, `abandon`, `merge`, `take-over` — need a
terminal (stdin a TTY; exit 5 from a pipe). How the person confirms depends on where they are: the one-shot verbs
(`cohorte checkpoint`, `merge`, `take-over`, `ticket move`, `ticket create`) ask for a typed `yes`; at the
checkpoint prompt of `cohorte autopilot <id>` (`approve | correct | abandon [note]:`) the word typed is the
decision, with no second question; `cohorte run` asks `yes` before a CP3 ship, an abandon and a merge; in
[the screen](/guide/tui) it is the key, then `y` (an abandon is typed `yes` in the terminal). CP1 `approve`/`correct`, CP2 `continue`/`correct` and
`lead` may come from a pipe with `--note "<the developer's words>"`. An agent of a cohorte run (`COHORTE_RUN_ID` set) may only read.

| Verb | Does |
| --- | --- |
| `cohorte` (or `cohorte tui`) | at a terminal: [the screen](/guide/tui) over the flow — every ticket, what waits on you, the live log, and the verbs below as keys. In a pipe, in CI, for an agent or outside a cohorte project: `cohorte` alone prints the usage (exit 0); `cohorte tui` says why the screen cannot open and exits 1 |
| `cohorte ticket list [--status S]` | the tickets with their feature's phase, and the specs a plain session wrote that the flow does not follow yet |
| `cohorte ticket show <id>` | a ticket and its feature (phase, checkpoint, stages, driver) |
| `cohorte ticket create --title T [--body-file F \| --need …] [--type epic\|feature\|bug\|tech] [--criteria C]… [--value] [--out-of-scope X]… [--priority] [--size] [--parent ID] [--depends-on ID]… [--requester] [--key KEY] [--status validate]` | to the backlog (a tech ticket), or `--status validate` for the requester's CP0; `--key` links an issue that already exists in the tracker |
| `cohorte ticket move <id> <status>` | `validate` → `backlog`/`rejected` is CP0; any other move edits the note and the card |
| `cohorte ticket pull [--epic KEY]` | the team's tracker into the local store (an epic and its tickets; keys kept) — see [Tickets](tickets.md) |
| `cohorte ticket push <id>` | one ticket to the team's tracker (its key is kept) |
| `cohorte ticket ask "<need>" [--detach]` | the product owner writes the ticket with you: its question stops its turn (`--detach`: it runs in the background), the tickets it writes are filed `validate` (CP0) and sent to your tracker — what `n` does in [the screen](/guide/tui) |
| `cohorte ticket ask --to RUN --note TEXT [--detach]` | your answer to its question, or a change to the tickets it wrote: its next turn |
| `cohorte ticket ask --drop RUN` | drop the conversation (no ticket is filed) |
| `cohorte take <id> [--no-lead]` | worktree + feature record (id = ticket id), then the lead frames it → CP1. `--no-lead`: the calling session is the lead |
| `cohorte lead <id> --note TEXT` | reply to the lead, print its next turn |
| `cohorte checkpoint <id> <action> [--note TEXT]` | CP1 `approve` `correct` `abandon` · CP2 `continue` `correct` `reframe` `abandon` (at the CP2 of a PR's red checks, `continue` and `correct` start the fix round pushed to the same PR) — `defer` too when the review is not converging (the open findings are parked, then verify and CP3) or when CP2 names an item no stage can do (it stays open until CP3, the rest goes on), and no `continue` on a security BLOCK (correct or abandon) · CP3 `approve` `correct` `abandon`; then follows what it started. `correct` and `reframe` need your words: typed at a terminal without `--note`, the verb asks for them (one line; an empty one changes nothing), then for the `yes` where one is due. With `--detach`, the decision is recorded in the terminal and what it starts — the ship, the fix, the lead's turn of a `reframe` — runs in the background |
| `cohorte autopilot <id>` | build → review → fix → verify in the terminal: a line per stage, the decider's decisions, CP2/CP3 and handed-over questions asked here. On a feature at its PR it reads the PR: merged, it closes the ticket; **its checks red on a job that failed**, it writes what failed to `specs/reports/<id>.pr-checks.md` and starts the fix round pushed to the same PR — or opens the CP2 (`pr-checks`) that asks first ([after the PR](/guide/company-flow#after-the-pr-its-checks-go-red)) |
| `cohorte autopilot <id> --follow` / `--status` | attach to a detached drive (its log, its questions asked here) / where it stands |
| `cohorte autopilot <id> --pause` / `--cancel` / `--resume` | stop at CP2 when the stage in flight ends / stop it now / go on from that CP2 (CP2 `continue`; from a pipe, with `--note`), or withdraw a pause not applied yet — see [JSON](json.md) |
| `cohorte merge <id>` | `gh pr merge --squash` (the project's merge method), then the journal; the feature is done. A PR behind main takes main first (1.6.5): clean, it is pushed and merges once its checks are green again; a conflict starts a fix stage, then review → verify → CP3. Red checks are refused, with what to do: answer the CP2 they opened (`cohorte checkpoint <id> continue`), or `cohorte autopilot <id>`, which reads what failed |
| `cohorte adopt <id>` | a frozen (or further) spec in a feature worktree, with no feature record, joins the flow at the phase its files say — CP2, CP3, PR — its ticket linked or created (one only in the main checkout is refused) |
| `cohorte take-over <id>` | clear a stuck lease (a driver that hung, or a pid the OS reused); a feature left mid-run opens CP2 |
| `cohorte run <epic\|id…> [--parallel N] [--detach]` | the orchestrator: an epic's tickets (those whose `parent` is it), or the ids given, in dependency order (a loop is refused, named); each taken in a detached drive (the lead frames it → CP1), at most N in flight (default 2); a dependent starts once what it depends on is **merged**: its branch starts from the default branch. What waits on you (CP1–CP3, a handed-over question, a reply to the lead, a merge) is asked here, grouped; with no terminal nothing is asked and it exits 2 once its drives rest. Re-running it resumes |
| `cohorte watch [--all] [--interval MS] [--once] --json` | one NDJSON line per change — features, stages, checkpoints, tickets, what waits on a person — until stopped; writes nothing — see [JSON](json.md) |
| `cohorte run [<epic\|id…>] --status` / `--pause` \| `--cancel` \| `--resume` | the run's plan and where each ticket stands (the latest run with no ids), with each ticket's autonomy — decisions by type, permission asks, rounds, cost, time waiting on you — and a run line against the target of 4 decisions, 0 permissions; when nobody drives the run, a `! no orchestrator` line says why and the command that starts it again / applied to every ticket of the run; after `--pause` or `--cancel` no other ticket starts until `--resume` (`--resume` leaves a security CP2 alone) |

`cohorte run … --detach` runs the orchestrator itself in the background. It stays until every ticket has ended: it
starts what becomes ready as you answer elsewhere (`cohorte checkpoint`, `cohorte autopilot <id>`, a host app), and
closes a ticket whose PR you merged on the forge. It answers nothing for you. `--pause` holds it, `--cancel` ends it.

**Updating cohorte while a run is going.** `npm i -g @plica/cohorte` replaces the code under an orchestrator that
stays for hours. It notices (the content of the installed package changed, and has been at rest for a few seconds —
a reinstall of the same code changes nothing) and, between two ticks of its loop, hands the run to a fresh process of
the new version: the same tickets, `--parallel`, log and terminal, the pause left as it is. No ticket is cancelled, no
checkpoint is answered; one event line says it (`cohorte was updated to X — the run goes on with it`). A version that
does not start leaves the run with the one it has, and says so. A detached drive (`--detach`, or a ticket of the run)
does the same between two stages: the stage in flight ends as it is, the next one is started by a fresh drive.

**A run nobody drives is never silent.** `cohorte run --status` says `! no orchestrator`, why, and how to start it
again (`orchestrator` in `--json`). When the orchestrator is gone and you did not ask for that — killed, a crash, a
reboot, its terminal closed — the next decision on one of its tickets (`checkpoint`, `lead`, `autopilot`, `merge`,
`take`, `run --resume`, or the same from the screen) starts it again in the background and says so. What you
stopped yourself stays stopped, and the decision says it in one line instead: `--cancel`, `--pause`, Ctrl-C at its
terminal. A run started without a terminal (a pipe, a script) ends by design once its drives rest: it is said too,
and moves when it is run again — `cohorte run <epic> --detach` leaves an orchestrator in the background.

`--detach` (on `take`, `lead`, `checkpoint`, `autopilot`, `merge`, `adopt`) runs the verb in a background
process that holds the feature until its next checkpoint and logs to `~/.claude/cohorte-ui/drives/`;
its questions wait for `--follow`. A permission a background stage would ask for is refused with its
reason and the run goes on without it — `cohorte autopilot <id> --status` lists them under "Denied in the
background"; only an ask the gate itself raises (a gate `ask` pattern, a settings `ask` rule) still parks the
feature at CP2, answered with `cohorte autopilot <id>` in a terminal. Exit codes: `0` nothing waits on you, `2` a checkpoint or the lead waits
on you, `3` a question was parked (the feature is at CP2), `4` another process drives the feature, `5` a
person's decision refused here (no terminal, or an agent), `1` an error, `130` stopped with Ctrl-C or SIGTERM
(a foreground driving verb first stops what it runs: a stage of the autopilot in flight rests the feature at
CP2 — `continue` resumes — while a lead's turn leaves it in framing and an approved ship stays approved;
`cohorte run` leaves its drives running).

A person-only decision typed at a terminal with `--detach` (CP3 `approve`/`correct`, CP2
`continue`/`correct`/`defer`, `merge`) is recorded there, and the stage it starts (the ship, the fix, the
review → verify, the merge) runs in the background drive — never in that terminal, which may close. A question
a stage asked and nobody answered before its drive stopped or died is kept on the feature:
`cohorte autopilot <id>` typed in a terminal asks it, with its options, before the CP2 it opened (so does
`--follow` with no drive running), and the answer — or a CP2 `--note`, handed over with it — reaches
the stage when it resumes (COH-47).

## `/cohorte-setup`

One-time per project, interactive, driven by step files (`templates/steps/setup/01…05`):
**detect** the stack read-only → **interview only the gaps** (surfaces + model tiers, quiet
command variants, contract mechanism, UI language, RBAC, design, retrieval provider, isolation,
gate patterns, personas; optional kanban link) → **show the
draft** → **write & render** (`PIPELINE.md`, one agent per surface with baked conventions,
`gate-config.json` incl. the preflight block, `settings.json` permissions, the gate + pointer +
gitignore entries via `cohorte sync`, retrieval wiring with health check, isolation scripts, optional CI workflow) → **report**. Everything it generates goes into
*this repo* — never into `~/.claude`.

## `/cohorte-ticket [request | paste]`

The product owner, for anyone — the business or the developer. Pasted raw material (an email, a stack
trace, a thread) is triaged first: **bug**, **feature**, both (split), or **neither** (it stops). It
challenges the idea with a short panel (user · sceptic · simplifier · every role), never talks about
code, reads `PRODUCT.md` (`/cohorte-product`) to know what exists, and proposes **epics** and tickets in
the canonical format ([tickets](tickets.md)) as `cohorte-ticket` blocks: need, value, business criteria,
out of scope, `parent` epic, `dependsOn`. It files the ones the person confirms with
`cohorte ticket create --status validate`; the requester validates them (CP0) — never the agent.

## `/cohorte-spec [paste]`

**A ticket id as input:** reads the ticket (`cohorte ticket show`), reuses its id as the feature id and
its criteria as the DoD, and links the frozen spec to the flow with `cohorte adopt`.
**Mode A (new spec):** takes the ticket (or a description), keeps its id, enforces
the ≤ ~300-line size budget (proposes a feature split past it), walks the template section by
section — §5 CONTRACT to zero-further-questions precision — authors the design brief to
`specs/design/<id>.md` (UI features), freezes with `status: frozen` (postcondition-checked).
**Mode B (review return):** appends findings to `## Remediation`, updates §5 if the contract
must change, sets `status: in-review`, routes to `/cohorte-build`.
**Mode P (a bug):** a triage, not an interview — three questions (repro · expected behaviour · blast
radius), it locates the cause itself, and freezes `specs/patch-<slug>.md` (or the bug ticket's id) from
`templates/patch.template.md` with `kind: patch` and a ~60-line budget; its regression test replaces the
contract. Multi-surface is allowed; a fix needing **new** contract surface is a feature ⇒ Mode A. Then the
unchanged `/cohorte-build` → `/cohorte-review` → `/cohorte-fix`* → `/cohorte-ship`. See
[`profile/schema/spec-status.md`](https://github.com/plica-app/cohorte/blob/main/profile/schema/spec-status.md) for where `kind: patch` changes behaviour.

## `/cohorte-build <id>`

§1 loads the spec selectively (status grep first, then only front-matter/§5/tasks/Remediation);
routes to `/cohorte-fix` when only open non-contract items remain; design gate for UI features.
§1.5 **auto-reconciles surfaces** (new tree ⇒ new agent; clean bottleneck ⇒ split proposal —
rendered immediately per the shared procedure, plus one line in `specs/_decisions.md`).
§1.6 scores **readiness** — contract completeness · surface coverage · named dependencies exist ·
residual ambiguity · design links — and writes `specs/reports/<id>.readiness.json`
(`READY`/`RESERVATIONS`/`NOT-READY` + `gaps[]`). **`NOT-READY` stops the build with zero agents
spawned** (go patch the spec); `RESERVATIONS` proceeds, each gap inlined into the affected surface's
dispatch as a flagged assumption. Under the autopilot only an `ambiguity` or `risk` gap opens a CP2 after the
first build, its reason naming the gap; a skipped mechanical step (`rollback-check` not run) is never a gap. Costs no extra agent — the lead already holds the spec.
§2 authors the contract (postcondition:
file exists). §3 dispatches all implementers in one message, byte-stable prompts, variable slots
last. §3.5 does the **roll call**: a surface that returned no handoff is dead, not clean — retried once alone
(byte-identical prompt), then marked `dead`, its tree verified with its own quiet commands rather than
spoken for. §4 integrates handoffs, appends the batch metrics line (`ok|error|dead`, written even on an
incomplete batch), writes `specs/reports/<id>.build.json` (`dead[]` — the driver's
channel), recommends `/cohorte-review`, and a `/clear`.

## `/cohorte-review <id>`

§0 preflight. §1 one `git diff --stat`, paths grouped by surface (shared remainder attached to
the most relevant surface), full patch staged per touched surface. §2 one reviewer per touched
surface in parallel (small re-reviews: lead verifies hunks itself). §3 **rolls call first** — a reviewer
that died returns zero findings, which reads exactly like a clean surface, so a silent one is retried
once and then listed in the verdict's `unreviewed[]`, which **forbids `SHIP`**. Then it merges into one
report —
verdict `SHIP`/`REVISE`/`BLOCK`, capped findings — stages it, appends metrics; on
SHIP ticks the DoD and stamps `reviewed_base`/`reviewed_digest`; on REVISE/BLOCK routes to
`/cohorte-fix`. §3.5 routes the reviewers' **deferred findings** — real but out of this feature's scope — into
`specs/refactor-backlog.md` under the owning surface's domain heading, tagged `deferred:<id>`, on
**every** verdict; they count in no severity row and can never cost a fix pass. LOW/MEDIUM leftovers on
a SHIP take the same route.
§3 also writes **`specs/reports/<id>.verdict.json`** on every run — counts by severity, per-surface
breakdown, normalized `blocking_items` and a stable `fingerprint` over them. That file is the only
machine contract with any automated driver; no prose is ever parsed. A red preflight writes the degraded
`{"aborted":"preflight"}` form instead of nothing, so an abort reads as a diagnosis. What is open but **no fix
round can close** (it needs a tool, an access or a credential no stage has, or something only a person can do)
is not a finding: it goes to `out_of_reach` (`item`, `why`, `needs`) and the report's Notes, in no severity
count and with no "fix" — the autopilot stops on it at CP2 and asks you.

**PR mode** — `/cohorte-review --pr <num>` (or a PR URL) reviews an **incoming** pull request:
same reviewers, same report format, none of the pipeline's certifications (no spec ⇒ audit mode
— conventions/quality/security/TDD only; no kanban, no verdict.json, no DoD tick, no freshness
stamp). The PR is fetched into a throwaway worktree (your checkout is never touched). **Code from
someone else's PR is untrusted:** unless its author is an owner, member or collaborator of the repo,
nothing from it runs — the review is static and reads `gh pr checks` instead — until you agree; even
then dependencies install with `--ignore-scripts`. Preflight then runs in the worktree (red ⇒ the
mechanical failures *are* the review — no reviewers wasted), and the
merged report is staged to `specs/reports/pr-<num>.md`. Posting it as a PR comment via `gh` is
offered and **always requires your explicit go-ahead** — declining leaves the report on disk as
a complete outcome. Worktree torn down either way.

## `/cohorte-fix <id> [paste]`

§1 ingests the report (paste / session / staged file), appends `- [ ]` items to
`## Remediation`, re-authors the contract itself if a finding demands it (full `/cohorte-build` only
when the change ripples into clean surfaces). §2 maps open items to surfaces by path and
re-dispatches **only those**, items verbatim in the dispatch. §3 ticks `- [x]` per handoff,
collapses fully-fixed rounds to one line, metrics, routes to `/cohorte-review`. An item **no stage can do**
(it needs a tool, an access, a credential the runs do not have, or a person) is never dispatched and never
asked about: it stays `- [ ]`, marked `— out of reach: <why> · needs: <what>`, and is listed in
`specs/reports/<id>.fix.json` (`out_of_reach`), written on every run — the autopilot reads it and opens CP2 at
once.

## `/cohorte-fleet plan|status|sync`

The flight controller for parallel features you drive by hand — coordination only (each feature's
build/review/fix runs in its own worktree's session; `cohorte run` is the one that executes). `plan <id> <id> …`: frozen-spec check, *feature × surface* overlap matrix from
§5/§6 (contract dependencies ⇒ merge order, same-tree writes ⇒ serialize or drop), worktree
provisioning via `new-feature.cjs`, flight plan to `specs/reports/fleet.json`, one launch line
per feature. `status`: one row per feature — spec status, review round/outcome, blocking,
ahead/behind main, the single next action. `sync`: post-merge rebase of every surviving
worktree (conflicts reported verbatim, left to their owner), with the reminder that a rebase
invalidates `reviewed_digest` — re-review before ship. Requires `isolation.enabled`.
See the [parallel features guide](../guide/parallel-features.md).

## `/cohorte-verify <id>`

The "does it actually work" step between a `SHIP` verdict and `/cohorte-ship` — the only phase that
runs the app. One call to `verify-run.cjs run`, which owns every process: applies `commands.migrate`
when the spec says `migrations: true` or the worktree has a database of its own (a failure is then `SKIPPED`, never a
defect of a ticket without migrations), checks `commands.migrate_down` down-then-up when the spec says `migrations: true` (dev DB only —
`verify.db: shared` is refused unless a registered feature worktree has its own DB), starts `commands.dev` in its own
process group, waits for `commands.dev_ready`, runs `commands.smoke` / `verify.surfaces.<key>.smoke`
/ `commands.e2e` under timeouts, takes screenshots when a local Playwright CLI exists, and **always
stops the server**. It asks the project gate about each command first (`deny` ⇒ skipped, `ask` ⇒
your confirmation). Writes `specs/reports/<id>.verify.json` (`PASS`/`FAIL`/`SKIPPED`, checks,
evidence, the tree digest) and `.verify.md`; ticks a DoD line only when it carries
`· runtime: <check>` and that check passed. No kanban move. Not configured (no
`smoke`/`e2e`/`dev`+`dev_ready`) ⇒ says so and stops. 1.5.6 (COH-52): `verify.dev_server` / `verify.e2e_env` give the
ticket its own free `{port}` and the dev server's log as `{log}` (`--port-from`, `--env`); screenshots cover the
routes the diff touched (`verify.surfaces.<key>.routes`) or the design brief names, at 360 px and desktop; a declared
e2e always runs and a failing one is a FAIL; the e2e PASS plus every route captured is a `mobile` check, and the
engine ticks the main-flow and mobile-first items itself under the autopilot. See
[`profile/schema/verify.md`](https://github.com/plica-app/cohorte/blob/main/profile/schema/verify.md).

## `/cohorte-ship <id>`

Pre-flight: one call to [`ship-check.cjs <id> --json`](scripts.md#ship-check)
checks every condition below from the files (exit 1 refuses, exit 3 asks the human, who may confirm the
runtime and DoD questions) and stamps `.claude/ship.ok` for the gate. 1.5.6: a merge in progress or a conflict marker
in a changed file is refused (`conflicts`).
`specs/reports/<id>.verdict.json` must say `SHIP` with no unreviewed surface and no
HIGH/MEDIUM left, and readiness and the preflight stamp must match; **freshness gate** (recompute the digest — mismatch ⇒
refuse, re-review); a `migrations: true` spec with an empty `## Rollback` is refused; the
**runtime gate** — a `FAIL` `verify.json` blocks, an absent / `SKIPPED` / stale one asks "not
verified at runtime — ship anyway?" (silent when the profile has no runtime commands); DoD
verification (open boxes need explicit human override); human
confirmation. Then: spec → `status: shipped` *before* dispatch, the **release note** when
`release_notes.enabled` (the lead writes it — bump level is project policy — so it lands in the
release commit, not a follow-up), `cohorte-release` agent (re-runs `ship-check.cjs` and stops on a failure,
conventional commits, plain push, PR via `gh` or
compare URL + drafted body), kanban → Shipped with the PR number,
CI watch, and — after the confirmed merge — `/cohorte-journal <id> merged`, the `PRODUCT.md` and profile
updates queued in `specs/_product-updates.md`, and the worktree teardown proposal.

## `/cohorte-audit [target]`

A launcher: it runs the `cohorte-audit` workflow (`core/workflows/audit.js`, see
[Workflows](../guide/workflows.md)) and stops when the session has no Workflow runtime. The workflow runs the mechanical gates (quiet variants) scoped to the target, redirected to
`specs/reports/audit-gates.txt`, dispatches `cohorte-review` in **audit mode**, one auditor per domain (no spec;
conventions + TDD coverage + over-engineering + design usage as the rulebook), and merges the prioritized
`specs/refactor-backlog.md` grouped by domain. Backlog items tagged `complexity` are the
over-engineering cuts, ranked biggest first inside their domain — the cheapest wins in the file
(deleting code needs no new tests), but never ahead of a security, correctness or `tdd` item. It ends by
proposing the backlog's top items as `tech` or `bug` tickets, filed (`cohorte ticket create`) only once you
confirm each.

## `/cohorte-learn [last <n> | all]`

The retro. Counts the journal's motifs with `journal-count.cjs` over the local journal
(`specs/journal/`, and `.claude/journal/` written before 1.5.2) and the committed history (`specs/_journal/`, so the count spans the team), plus the
residue every review leaves (`verdict.json`s, `## Remediation` history, the `deferred:` backlog). A motif
across two features, or one blocking entry, is a candidate: each becomes one drafted, rule-shaped
`PIPELINE.md` §Conventions line with its evidence. You ratify them **one by one** (none is a fine answer);
adopted rules get a stable id and land in the right surface stanza, **and the affected agents are
re-rendered** (the conventions are baked at render time). Rejected proposals are recorded so they are not
proposed again; a convention violated despite existing is flagged **ineffective** — reword it, turn it into
a check, or retire it.

## `/cohorte-journal <id> [merged | abandoned]`

Run by the flow's learn stage and by `/cohorte-ship` once the merge is confirmed — rarely by hand. Writes
each finding, red check, correction and contested decision of the feature as a journal entry with a stable
motif (existing motifs reused), at most once per feature.

## `/cohorte-product`

Writes `PRODUCT.md` — what the product does, in business language, discovered from the code — so
`/cohorte-ticket` knows what exists. Once it exists, each feature keeps it true in its own diff: the spec's
§2 **Effect on the product** (written by the lead) is folded into `PRODUCT.md` by `/cohorte-build`, so the
reviewer and the PR show it. Until the map exists, `/cohorte-ship` queues each merge's lines in
`specs/_product-updates.md`; `/cohorte-product` proposes those, nothing is rewritten unconfirmed.

## `/cohorte-plan <ticket>`

The lead, in a plain session: reads the ticket (`cohorte ticket show`), takes it (`cohorte take <id>
--no-lead`), frames the approach and the decisions the developer must own, writes `specs/<id>.md` as a
draft, posts the CP1 plan, and on approval freezes the spec and starts the autopilot with
`cohorte checkpoint <id> approve --detach`.

## `/cohorte-update [path]`

§1 reads the core version and this repo's pointer. §2 runs `npm i -g @plica/cohorte@latest`, then `cohorte update` (or `node <path>/bin/cli.js update`
from a local checkout). §2b runs `cohorte sync` for this repo — refreshes the committed gate and the
pointer. §3 prints old → new and the CHANGELOG delta.
§3.5 **reconciles** this repo's generated files: profile top-up (new fields at defaults, one batched
question set for genuine decisions), agent re-render into `.claude/agents` (refreshes baked
conventions), additive permissions/gate-config patch, capability wiring + health checks, config
seed, kanban sync; step 0 proposes the profile drift queued in `specs/_product-updates.md`. §4 follow-ups: session restart, `/cohorte-update` in each other repo,
commit.

## `/cohorte-check`

Starts from `cohorte doctor` (the same file-level checks, deterministic), then adds what only a live
session can see. Nine check groups, each failure with its exact fix: **1** core & pointer (+ shipped
scripts present & executable), **2** profile ↔ agents (orphans, tool lists,
**model pins** on agents and commands), **3** hooks & gate (config drift, the committed
`cohorte-gate.py` and `cohorte-gate.cjs` registered once for `Bash|PowerShell|Monitor|Task|Agent` and
`Write|Edit|MultiEdit|NotebookEdit`, a Python for it), **4** retrieval health, **5** design paths and design access (the `.mcp.json` server the stages read designs through, the agents' tools, the sign-in), **6** isolation (rendered scripts, slot table,
stale slots / zombie worktrees), **7** the kanban board link, **8** workflows (CLI ≥ 2.1.154, the two
`cohorte-*.js` scripts, `cohorte-profile-reader`, runtime in-session, preflight wiring — with the
one-line path summary), **9** specs & metrics hygiene (including `shipped` specs whose PR has merged
or closed).

## Machine and project verbs

| Verb | Does |
| --- | --- |
| `cohorte install` / `cohorte update` | install or refresh Cohorte on this machine (idempotent) — see [Installers](installers.md) |
| `cohorte sync [project]` | wire one repo: the gate, the pointer, `profile.json`, `.gitignore` (run by `/cohorte-setup` and `/cohorte-update`) |
| `cohorte uninstall [--purge]` / `--project [project]` | remove what install wrote / what sync wrote in one repo |
| `cohorte doctor [project] [--porcelain\|--json]` | the `/cohorte-check` file-level checks, no agent; exits 1 on a bad check |
| `cohorte specs [project] [--porcelain\|--json]` | the spec board: id · status · branch · title |
| `cohorte metrics [project] [--days=N] [--since=ISO] [--json [--runs]]` | cost and runtime per command, from Claude Code's transcripts; `--runs` adds every run to the JSON (the table is unchanged by it); exits 2 on a malformed `--days` / `--since` |
| `cohorte version` | the installed version |
