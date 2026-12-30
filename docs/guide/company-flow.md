# The company flow

The [feature cycle](/guide/feature-cycle) is a developer typing commands: `/cohorte-spec`, `/clear`,
`/cohorte-build`, `/clear`, `/cohorte-review`… The company flow is the same pipeline run the way a
company runs work: **the business asks, the developers build, the code host merges**. It runs on one screen (`cohorte`, see [The screen](/guide/tui)), from the terminal and from Claude Code sessions
([From the terminal](#from-the-terminal)), with no `/clear` to type.

```
BUSINESS        │ DEVELOPER (with the lead)                                   │ BUSINESS
                │                                                             │
talk to the PO  │ take ─► frame ─► [CP1 Plan] ─► build→review→fix→verify ─►   │
   │            │                                    (autopilot)              │
[CP0 Ticket]    │                               (CP2 course check, only       │
   │            │                                on a signal)                 │
   ▼            │                                                             │
 backlog ───────┼──►                         [CP3 Ship] ─► PR ─► merge ───────┼─► done
```

Every agent run is a fresh `claude -p` session that the flow starts and feeds from disk — the
spec, the reports, the feature's record. Context is shed by the system at every stage, which is what
`/clear` did by hand.

## The roles

| Role | Talks with | Runs on (default) | Does |
| --- | --- | --- | --- |
| **Product owner** (`/cohorte-ticket`) | the business | `opus` | Discusses needs, value, UX, scope — never code. Proposes tickets. Read-only: the flow writes what it proposes. |
| **Lead** (`/cohorte-plan`) | the developer | `opus` | Frames a ticket with the developer who took it: approach, contract, the decisions they must own. Writes the spec, posts the plan. |
| **Autopilot** | nobody | per stage | Runs build → review → fix → verify, each in its own session, on its own model. Stops at a checkpoint or on a signal. |
| **Decider** | the autopilot's agents | `haiku`, then `sonnet` | Answers a mid-run question when what is already settled answers it. Hands the rest to the developer. |

## The checkpoints

| | Who | What they see | What they decide |
| --- | --- | --- | --- |
| **CP0 Ticket** | the requester | the ticket the PO drafted (need, value, business acceptance criteria, out of scope) | validate → backlog, or reject |
| **CP1 Plan** | the developer | the lead's plan: criteria, contract, work per surface, risks, assumptions | approve → the spec freezes and the autopilot starts |
| **CP2 Course check** | the developer | why the autopilot stopped | continue, correct the code, re-frame with the lead, abandon — plus `defer` when the review is not converging or on an item no stage can do; no `continue` on a security finding, nor offered on an item no stage can do |
| **CP3 Ship** | the developer | the verdict, the Definition of Done, the implementers' assumptions, the diff, every decision taken on their behalf | ship (opens the PR), correct first, abandon |

**CP2 opens only on a signal** — the point is that a feature with a good plan goes from CP1 to CP3
without you: a stage failed twice, the spec is not ready, the review found a security issue (never
auto-fixed), the spec had a reservation of substance (checked once after the first build), the fix loop is out
of rounds or not making progress.

**Reservations (1.5.5).** Only an open product assumption (`ambiguity`), a risk the lead declared and nobody
settled (`risk`), or a migration with an empty `## Rollback` opens that CP2 — and its reason, in `run --status`
and in the CP2 question, names each one (`the spec had a reservation — ambiguity: who may cancel a class is not
settled (cancel) — …`). A step nobody ran is not a reservation: at the freeze the engine runs the migration
rollback check itself (`verify-run.cjs rollback-check`, same rules) and sends the lead back once to fill
`## Rollback` if it fails; a spec that passes carries no rollback reservation. A missing error case (`contract`)
goes to the implementers as a flagged assumption, never to you.

**Not ready, conflicts (1.5.6, COH-53).** At a CP2 "the spec is not ready to build", `correct --note` sends your
note to the **lead**, who completes the spec (a fix stage never rewrote the readiness verdict); `continue` runs the
readiness check again instead of re-reading the old verdict, and a NOT-READY verdict older than the spec is set aside
by itself. A build that stopped at its readiness check is not a done build, a CP1 approval starts the autopilot's
memory afresh, and a review that finds an empty diff right after a build builds again. A CP2 `conflict` lists the
files a merge of the default branch left conflicting: `correct` starts a fix stage that resolves the markers,
`continue` goes on once you resolved them yourself. Before the first build, both lead to the build: nothing is reviewed,
verified or offered to ship until a build of the approved plan has ended (yours counts, when it wrote its build report).
Two tickets that each added a line at the same place of `specs/_decisions.md` or `specs/refactor-backlog.md` are no
conflict: both lines are kept, main's first. A ticket that waits for your answer to a question takes main only once you
have answered.

**Background stages ask nothing (1.5.6, COH-51).** A detached ship and closing run without a permission prompt:
work files (the commit message, the PR body) go under the worktree's `specs/reports/`, never `/tmp`; the main
checkout is added to the stage, writable only under `specs/` (the product updates queue, the reconciled spec); and
the read-only commands the review and fix really run — `git grep --untracked`, `git check-ignore`, `sed -n` or `grep`
on cohorte's own installed files, cohorte's pipeline scripts under any `CLAUDE_CONFIG_DIR` — are allowed by the gate.

**Agents may read the web (1.6.3).** The lead, build, review, fix and verify read pages and search (`WebFetch`,
`WebSearch`) without asking; ship and the closing never can. A deny or ask rule of your own settings still wins;
`autopilot.web: false` in the profile turns it off.

**Verify proves the flow (1.5.6, COH-52).** The profile's `local_env` writes the local dev env files a dev server
needs (no `.dev.vars` to copy any more), `verify.dev_server` and `verify.e2e_env` give the e2e its port and the dev
server's log, and the screenshots cover the routes the ticket touched at 360 px and desktop. When the e2e passes and
every route rendered, the engine ticks the main-flow and mobile-first DoD items itself — CP3 no longer asks "ship
anyway?" for them. A declared e2e always runs; a failing one is a verify FAIL.

A PASS speaks for what ran. When a check was skipped (no Playwright for the screenshots, a command the gate refuses),
when a ticket with design files got no screenshot, or when a criterion only a running app proves is still open, CP3 does
not say "clean": it lists what was **not checked**, in plain words. That list stops nothing — a tool missing on this
machine is no defect of the ticket — it is there for you to decide with.

**The review converges (1.5).** After a fix round, the review reads that round's diff first and checks each
earlier finding is resolved; the rest of the feature is re-reviewed only for CRITICAL, HIGH and security. From
the second review on, only CRITICAL/HIGH/security send the feature back to a fix round — MEDIUM and LOW go to
the report's **Deferred** block, which CP3 lists so you can turn any of them into a ticket (the threshold is the
profile's `autopilot.block_after_first_round`). Only what a review parked there may ship: a HIGH or a MEDIUM it still
counts is never called clean, since the ship refuses it. After a review that read new code (`main` was merged in) it
is fixed, like in a first round; after a review that should have parked it, a short run parks it. An approval given
at CP3 waits for that, then ships. Past `maxRounds` fix rounds, or once the fix and review runs
cost more than `autopilot.review_budget_usd` (default $10), CP2 says plainly *the review is not converging* —
with what is still open, in the review's own words (`1 HIGH finding still open — <the finding>, after 2 fix
rounds…`), never a bare count — and offers `defer` (park what is left, then verify and CP3) or `abandon`. On a
security BLOCK, `continue` is not offered: it would only open the same CP2 again — correct the finding, or abandon.

A verification counts only for the code it ran on. After a fix, or a change you made by hand, it is set aside
(`specs/reports/<id>.verify.stale.json`) and the app is verified again before CP3, whichever answer (`defer`,
`continue`, `correct`, a resumed drive) brought the ticket there. Code that changes again while it is verified is not
verified for ever: CP3 says that the code moved, and a verification still due after three in a row is a CP2. A change you
make by hand after the review is verified, not reviewed: CP3 says so.

An approval already given covers only code that is both reviewed and verified as it is now. When `main` was merged in
after your approval and the new verification was skipped, or the code moved since, CP3 opens again instead of the ship.

A fix round that changes no code (it found nothing to change, or the correction was a question) starts no new review:
the last verdict stands and the round's line says so. What is next runs — the verify again when it was the verify that
failed, CP3 when all is clean — and what was still open goes to CP2 instead of a second fix round on the same code.

**A finding keeps its class.** Each review is a fresh agent, and the same line of code could be MEDIUM for one and HIGH
for the next, which paid for another fix round. The next review now gets the list of what earlier ones classed in code
that has not changed since (`specs/reports/<id>.classed.md`): a finding it meets again keeps its class, unless it
states new evidence. One raised without any does not start a fix round; when nothing else blocks, a short review run
puts it back among the deferred ones. Security findings, and anything raised to CRITICAL, are never held back.

**An item no stage can do stops at once.** A finding, or a correction you gave, may need something the runs do
not have: a design file no run can open, an access, a credential, a device, something only you can do. A fix
round cannot close it, so it is never sent round the fix loop: the fix stage names it in
`specs/reports/<id>.fix.json` (`out_of_reach`), the review in `verdict.json` (`out_of_reach`, in no severity
count), and the autopilot opens CP2 the first time it is named — *no stage can do this: \<the item\> (\<why\>) —
it needs \<what\> — give what is missing, then correct; or defer it to CP3*. `correct --note "…"` once you gave
it: one fix run tries again (and says so again if it still cannot). `defer` leaves it open: the
rest goes on, and CP3 names it beside "ready to ship" (`cohorte checkpoint <id> continue` is accepted and does the
same, but no screen offers it). The item gets an id (`OOR-1`) that the next fix and review carry back, so it is
recognised however a review words it (a report that drops the id *and* changes the words is asked about once more); only another item opens CP2 again, and names that one alone. No model is
escalated for it, no second round is paid.

**Model escalation is capped (1.5).** A failed stage is retried once, at most `autopilot.max_escalation` models
above the stage's own (default 1); a fix round that makes no progress climbs the same way. A failure of the
environment — a command not found, `npm ci` failing, a permission denied, a worktree that is not one — is not
retried at all: CP2 opens with the cause, you fix it, then `continue`.

A ticket with nothing for the business to discuss — tech debt, an upgrade, a bug a developer found —
skips the PO and CP0: `cohorte ticket create --title …` puts it straight in the backlog.

## Questions during the run

Implementers never stop to wait. They build their recommended option, and list the decision in their
handoff with its **class** — `reversible · visible · behavior · contract · cost · security ·
irreversible`. The stage asks them through `AskUserQuestion`, and the decider takes it first:

- it answers **only from what is settled**: the plan validated at CP1, the spec, `specs/_decisions.md`,
  `PIPELINE.md` §Conventions, and your past answers — and it cites the source;
- its confidence is the **agreement of independent votes** (3 by default, each a one-turn, tool-less
  call that costs a fraction of a cent). Unanimous ⇒ settled. Split ⇒ the same question goes one model
  up. Still split, or no source ⇒ it is yours, with the decider's reading pre-selected;
- it **never** settles `contract`, `cost`, `security` or `irreversible` — whatever the votes;
- a `behavior` question is yours, unless you have **already written the answer**. It is settled only when every vote, on
  the light model and again on the bigger one, picks the same option, quotes words that really are in the plan, the
  spec (not what the stages wrote in it since: its Remediation, their findings and notes), the design brief, a standing decision or a past answer, and sees nothing against it. Two sources that disagree,
  a case the text does not cover, or a reason to depart from it: the question waits for you. `prudent` always asks;
- a `reversible` choice nothing written settles takes the asking agent's own recommendation (except at
  the `prudent` level).

The autonomy level (the project's settings, `~/.claude/cohorte-ui/settings/<project>.json`) sets how much it may settle: **prudent** (reversible choices backed by a
written decision), **balanced** (also visible ones, unanimous — the default), **autonomous** (also a
precedent in the code, 2 votes out of 3).

At CP3 every decision taken on your behalf is listed with its source, on the screen's **Decide** tab. An answer you
typed yourself is not among them, nor one you signed off at an earlier CP3. Shipping **confirms** them;
**"I would not have done that"** contests one. Both are remembered: the decider reads your answers,
confirmations and contests the next time, wherever you typed them (the TUI, a terminal, `--follow`) — the more features go through, the fewer questions reach you.

## Learning

| Level | Written by | Read by |
| --- | --- | --- |
| Your preferences | the flow, from every answer, confirmation and contest | the decider, on every question |
| The journal (`specs/journal/`, main checkout, gitignored — `.claude/journal/` before 1.5.2, still read) | `/cohorte-journal`, when a feature merges or is abandoned: findings, red checks, your corrections, contested decisions, implementer traps — as counted **motifs** | `/cohorte-learn` |
| Conventions (`PIPELINE.md` §Conventions) | `/cohorte-learn`, one rule at a time, **ratified by you**, with a stable id (`SH-004`, `BACKEND-002`) | every implementer (baked) and reviewer (cited by id) |
| Model routing | the feature record: every stage, its model, whether it finished, its cost | the flow: a failed stage retries one model up automatically |

A convention that keeps being broken is reported by `/cohorte-learn` as a rule that **does not work** —
reword it, turn it into a check, or retire it. A rejected proposal is recorded so it is not proposed again.

## Models

Each role has its model (the same settings file): the strongest where judgment is the product (the PO, the
lead), the mid one where a frozen spec already did the thinking (build, fix, review), the light one for
mechanical work and votes (verify, the decider's first round). The autopilot sends the expanded
command as the prompt, so the setting wins over the command's own `model:` — and passes the implementer
model to `/cohorte-build` and `/cohorte-fix`, which hand it to every implementer dispatch.

Every flow run loads **only the project's own MCP servers** (`.mcp.json`). A machine with many MCP
servers can carry 200k+ tokens of tool schemas into every session; the agents of this flow need none of them.
That includes your claude.ai connectors: none is loaded. What a stage needs from outside — the retrieval
provider, the design server ([Design system](/guide/design-system)) — is an entry of `.mcp.json`, committed with
the repo; a run that starts without one of them says so in its first line.

## Where tickets live

When the project has a board in your vault (`~/.claude/cohorte.config.yaml`, see [Kanban](/guide/kanban)),
each ticket is a note in a `Tickets/` folder next to the board, and its card links to it; every step moves
the card. Without a vault, tickets are kept on this machine. A **provider** (`tickets.provider` in the profile,
asked by `/cohorte-setup`) mirrors that local store to the team's tracker: `markdown` (the default) or `jira`
— `cohorte ticket pull [--epic KEY]` and `cohorte ticket push <id>`. See [Tickets](/reference/tickets).

## From the terminal

The `cohorte` CLI and the Claude Code commands work on the **same state** — the same tickets, feature
records, checkpoints and questions — so a ticket filed by `/cohorte-ticket` is on the board and a CP1
approved in a session can be followed in a terminal. Each verb takes `--project <path>` (default: the
repo you are in) and `--json`.

`cohorte autopilot <id> --pause` stops at CP2 when the stage in flight ends, `--cancel` stops it now, `--resume`
goes on; `cohorte watch --json` streams every change (one JSON line each) for a tool that shows the flow.

The reads — `ticket list`, `ticket show`, `autopilot <id> --status`, `watch` — change nothing (no lease, no recovery, no
registration), so any tool may poll them; every `--json` output is versioned (see
[JSON outputs](../reference/json.md)).

| Step | From a terminal | From a Claude Code session |
| --- | --- | --- |
| Talk to the PO, CP0 drafts | `cohorte ticket ask "<need>"` — it asks, you answer with `cohorte ticket ask --to RUN --note "…"` (or drop it: `--drop RUN`); what it writes is filed `validate` | `/cohorte-ticket` files what the requester confirms with `cohorte ticket create --status validate` |
| CP0 Validate / Reject | `cohorte ticket move <id> backlog` / `rejected` (you type `yes`) | `/cohorte-ticket` tells the requester the command — never runs it |
| New tech ticket | `cohorte ticket create --title … [--body-file …]` (you type `yes`: no CP0) | — |
| The board | `cohorte ticket list`, `cohorte ticket show <id>` | the same commands |
| Take it | `cohorte take <id>` (the lead frames it here, CP1 at the end) | `/cohorte-plan <id>` — takes it with `--no-lead`: the session is the lead |
| Reply to the lead | `cohorte lead <id> --note …` | the session itself |
| CP1 Approve | `cohorte checkpoint <id> approve [--detach]` — the spec freezes, the autopilot runs | `/cohorte-plan` relays your "approved": `cohorte checkpoint <id> approve --detach --note "<your words>"` |
| CP2 Continue / Correct / Re-frame / Abandon | `cohorte checkpoint <id> continue\|correct\|reframe\|abandon [--note …]` | continue / correct may be relayed with `--note`; typed without it, correct and reframe ask for your words |
| Watch the autopilot, answer its questions | `cohorte autopilot <id>` (in the foreground), or `--follow` a detached one, `--status` | — |
| CP3 Ship / Correct | `cohorte checkpoint <id> approve` (you type `yes`) / `correct --note …` | — |
| Merge | `cohorte merge <id>` (you type `yes`); a PR behind main takes main first (1.6.5) — see below | — |
| A spec written outside the flow → **Adopt** | `cohorte adopt <id>` (also listed by `cohorte ticket list`) | `/cohorte-spec <ticket id>` reuses the ticket id and adopts the spec once frozen |
| A feature stuck on a vanished driver | `cohorte take-over <id>` (you type `yes`) | — |

**What you write with `approve` counts.** The note reaches the ship run as your decision: the open criteria, or the
missing or older verification, that it settles are not asked again. It never waives a security finding, a failed ship
check or the gate.

**A ship outlives its terminal** (1.5.1). Once CP3 is approved the approval stands: if the process running ship
dies (the terminal closed, a crash), the next `cohorte autopilot <id>` resumes ship directly — no CP2, no second
CP3. A question ship asks with nobody at the terminal (open DoD items, the release level) is handed to a
background drive and waits for `cohorte autopilot <id> --follow` (exit 3), except a security, irreversible or
cost one, which only the terminal running it answers. A ship that ends without a PR on the branch (`gh pr create`
refused) is not a PR: the feature rests at CP3 with the cause, the tracker does not move. The release agent writes
the PR body to `specs/reports/<id>.pr.md` and passes it with `gh pr create --body-file`.

**Who may decide.** A person's decisions — CP0, a ticket straight to the backlog, shipping at CP3,
merging, abandoning, taking over — are taken at a terminal. The one-shot verbs of the table above
(`cohorte checkpoint`, `merge`, `take-over`, `ticket move`, `ticket create`) ask you to type `yes`. At the
checkpoint prompt of a foreground `cohorte autopilot <id>` (`approve | correct | abandon [note]:`) the word
you type is the decision — `approve` at CP3 ships and opens the PR, with no second question; `cohorte run`
asks `yes` before a ship, an abandon and a merge; the screen asks `y` after the key.
From a pipe (a script, a Claude Code session's shell call) they are refused with exit code `5` and the
command to type. What a session relays for you — CP1 approve, CP2 continue/correct, a reply to the lead
— passes from a pipe with `--note "<your words>"`, and is recorded as relayed. An agent of a run cohorte
started (`COHORTE_RUN_ID` in its environment) may only read: `ticket list`, `ticket show`,
`autopilot --status`. The project's gate also denies any agent write under `~/.claude/cohorte-ui/`.

**Questions.** The decider answers first. What it hands over is asked in the terminal that runs the
autopilot (an answer given from elsewhere, such as `--follow`, is recorded as such and listed at CP3 with
the decider's). A **permission** an agent asks for is different: only the terminal that runs it may grant
it — never from elsewhere. A terminal that cannot ask (a script, a pipe) stops the run and parks the
feature at CP2 with the question in the reason (exit code 3); `cohorte autopilot <id>` in a terminal
resumes it.

**`--detach`** sends `take`, `lead`, `checkpoint`, `autopilot`, `merge`, `adopt` or `run` to a background
process of its own and returns at once: it holds the feature until its next checkpoint, logs under
`~/.claude/cohorte-ui/drives/`, and waits for answers from `cohorte autopilot <id> --follow`; a permission a background stage would ask is refused
with its reason and the run goes on without it (listed as denied in the background by `autopilot <id> --status`). That is how `/cohorte-plan` starts the autopilot
from a Claude Code session.
A decision you type with `--detach` (CP1 approve, CP3 approve or correct, CP2 continue, correct or defer, merge) is recorded
in your terminal and what it starts runs in the background drive; a question a stopped drive left unanswered
is kept and asked, before the CP2 prompt, by `cohorte autopilot <id>` in a terminal (or `--follow`), then applied when the stage resumes. There, `later` leaves it open, and an action of the checkpoint typed alone (`abandon`, `reframe`, `defer`…) is taken as that, never as your answer.

**Who drives.** While a run of a feature is in flight, the process that started it holds the feature's lease (a lock file naming that process by pid and start time); any other
refuses to move it (it says which process has it) until the run ends. Between runs, at a checkpoint or
with a PR open, any process may answer. A holder that died frees it by itself; one that hangs is cleared
with `cohorte take-over <id>`.

**Adopt** never runs the autopilot on the default branch: a spec only in the main checkout is refused —
take its ticket (`cohorte take <id> --no-lead` creates the worktree), move the spec there, approve CP1.

Exit codes: `0` nothing waits on you · `2` a checkpoint or the lead waits on you · `3` a question was
parked · `4` another process drives the feature · `5` a person's decision, refused here · `1` an error ·
`130` you stopped it.

**Ctrl-C** (or SIGTERM) on a verb that is driving in the foreground — `autopilot`, `take`, `lead`,
`checkpoint`, `merge`, `adopt` — stops what is running and exits `130`. A build, review, fix or verify stage in
flight rests the feature at CP2 with the reason "stopped from the terminal — continue to resume"
(`cohorte checkpoint <id> continue`, or `cohorte autopilot <id>`, goes on). A lead's turn is only stopped (the
feature stays in framing: reply to the lead again), and a ship you approved stays approved — the next
`cohorte autopilot <id>` takes it up. A second Ctrl-C quits at once.

On Windows there is no signal to ask an agent to finish with: Ctrl-C, or closing the window, ends it and all it
started at once, then the feature rests as above. A process killed from the Task Manager says nothing before it goes: its
feature is *lost*, and `cohorte autopilot <id>` resumes it.

## A whole epic: `cohorte run`

`cohorte run <epic>` (or `cohorte run <id> <id>…`) drives every ticket of an epic — the tickets whose `parent` is
it — from take to merge:

- **Order.** The tickets' `depends_on` gives the order; a loop is refused, named (`a → b → a`), before anything
  starts.
- **Parallel.** Independent tickets go side by side, at most `--parallel N` in flight (default 2): each is taken in
  a background drive of its own (its worktree, the lead frames it), exactly as `cohorte take <id> --detach` would.
- **Dependencies.** A ticket starts once what it depends on is **merged**: its branch starts from the default
  branch, so it builds on the code that is really there.
- **Questions only when necessary.** The developer is asked, grouped across the tickets, only what waits on them:
  the CP1 plans, CP2, CP3 (shipping), the questions the decider handed over, a reply to the lead, a merge. The rest
  the decider settles and traces, as on a single ticket. A question only a terminal may answer (security,
  irreversible, cost, a permission) is driven in the foreground of `cohorte run`, so it is asked right there.
  With no terminal nothing is asked: the run starts what it can, waits for its drives to rest, and exits 2.
- **Seeing it.** `cohorte run --status [--json]` (the plan, each ticket's state — its CURRENT checkpoint and why,
  one line each, a long command output never pasted there but named by its log path — what waits on you, and how
  autonomous each ticket's run was: your decisions by type, permission asks, build/fix/review rounds with BLOCKs and
  model escalations, cost by stage, time spent waiting on you — and a run line with the totals, the average per
  closed ticket and the target, 4 decisions and 0 permissions per ticket) and
  `cohorte watch` (a `run` event per change); each ticket's drive logs under `drives/`, and
  `cohorte autopilot <id> --follow` attaches to one. `--pause`, `--cancel`, `--resume` apply to every ticket;
  after `--pause` or `--cancel` no other ticket starts until `--resume`. `--resume` goes on with the tickets that were
  paused, cancelled or interrupted; one stopped at CP2 for anything else still waits for your answer.
- **The tracker.** The flow moves each ticket's card as it goes (framing, building, pr, done); the run marks a
  ticket resting at CP2/CP3 `checkpoint`, and pushes each change to the project's remote tracker when it has one.

Stopping `cohorte run` (Ctrl-C) leaves its drives running and exits `130`; running it again picks the run up
where it is.

`cohorte run <epic> --detach` runs the orchestrator itself in the background. It stays until every ticket has
ended: it starts what becomes ready as you answer elsewhere (`cohorte checkpoint`, `cohorte autopilot <id>`, a host
app), and closes a ticket within about a minute of its PR being merged on the forge. It answers nothing for you.
Updating cohorte under it needs nothing from you (it hands the run to a process of the new version), and a run
whose orchestrator is gone says so in `cohorte run --status` — your next decision on one of its tickets starts it
again, unless you cancelled, paused or stopped it yourself ([commands](/reference/commands)).

## What stays a human's

Merging (cohorte opens the PR; you merge on the host, or with `cohorte merge <id>`), every
permission the project's gate asks, every `contract`/`security`/`cost`/`irreversible` decision, every
`behavior` one whose answer you have not written yet, and every rule that enters `PIPELINE.md`.

**A PR behind main is never merged as it is (1.6.5).** `cohorte merge` takes main into the branch first: clean, it
is pushed and the PR merges once its checks are green again; a conflict starts a fix stage that resolves it, then the
review, the verify and your CP3. A merge the host refuses for a conflict does the same.

## After the PR: its checks go red

The PR is open and a job fails on the forge. The feature does not rest there silently: cohorte reads what failed,
and the fix goes back through the same stages as any other.

**What counts as red.** Only a job that **ran to its end and failed** (a check run `COMPLETED` with the conclusion
`FAILURE`, a commit status `FAILURE`) starts anything, and only once **no job is still queued or running** — one
round then sees every failure of the run. A job the forge **cancelled** (a newer push, the sibling of a failed job
in a fail-fast matrix), one that **timed out**, never started, waits for an approval, or a CI service in error say
nothing about the code: they are listed, and when they are all that is red the PR stays where it is with a warning
that names them — run them again on the forge. Checks red on a commit this worktree does not have (pushed from
elsewhere) start nothing either.

**What is read.** The failing jobs' names from the PR's check rollup, and for each GitHub Actions job the log of its
failed steps (`gh run view --job <id> --log-failed`) — of which cohorte keeps an excerpt from a few lines before the
first error, 80 lines and 6000 characters at most, for the first 5 failing jobs. It goes to
`specs/reports/<id>.pr-checks.md` in the feature's worktree, never the whole log.

**CP2, or the fix at once — by the project's autonomy.**

| autonomy | a PR goes red | the repaired branch |
| --- | --- | --- |
| `prudent` | CP2 every time | approved again at CP3 before every push |
| `balanced` (default) | the first time: the fix round at once · red again after a fix was pushed: CP2 | pushed on your first approval while it stays a small repair (below) |
| `autonomous` | the fix round at once, round after round | the same |

The CP2 (cause `pr-checks`) names the job and its first error line: *the checks of PR #305 are red: the job "CI /
build (windows-latest)" failed — first error: error: unused import…*. `continue` starts the fix round; `correct
--note "…"` starts it with your note; `reframe` and `abandon` mean what they always mean. It waits on you like any
CP2 — `cohorte run --status`, `cohorte watch`, the screen — and an epic's run left in the background
(`cohorte run … --detach`) reads its PRs itself, so a ticket no longer waits forever behind a red PR; without one,
`cohorte autopilot <id>` (or `o` on the screen) reads it. If the job is run again on the forge and passes, the CP2 closes by itself.

**The fix round.** The fix stage is briefed with the report: it reproduces the failure here when it can be
reproduced here; when it cannot (another OS, a secret, a service the runs do not have) it fixes from the log and
says so, or marks the item out of reach — which stops at CP2 as any such item does. Then the review (of the fix's
diff first), the verify, and **the commit is pushed to the same PR** — no second ship, no second PR.

**No second CP3, while it stays the repair you already approved.** You approved shipping this feature; what you must
not lose is seeing a materially different change go out. So the push happens on that approval only when all of this
holds: the review says SHIP and the verify passes with nothing left open, both on the code as it is now (a verify that
was skipped, or a change made after either, is yours to look at); the round started from exactly what the PR
had; nobody steered it (no `correct` note, no finding deferred on the way); it touched only files the approved PR
already changed; and it changed at most 80 lines. Anything else opens CP3 with the reason — *the fix touched a file
the approved PR did not: …* — and `approve` there pushes to the same PR. Merging stays yours in every case.

**After a push, what the forge still says of the commit before it does not count.** The PR's checks read `pending`
until the forge shows the pushed commit, and an epic's run left in the background keeps the record up to date from its
own reads. `cohorte merge` asks the forge again before it refuses on red checks; when the forge cannot be read it
refuses and says the state is an old one, and while the forge does not show the last push it refuses too: a merge then
would merge the commit before it. Once the checks were red, only a green lets it merge: while they run again it refuses.
After ten minutes the forge is taken at its word, whatever commit it shows.

**The cap.** At most `autopilot.pr_fix_rounds` rounds (profile, default 2) are pushed to a PR; still red after
that — or when a round pushed nothing new and the same commit is red — CP2 says it stops and why. `continue` there
gives the same budget again. Every round's stages and cost show on the feature like any other stage's.

## Seen in Hameau (optional)

[Hameau](https://github.com/TheBidouilleAgency/hameau) is a local daemon that shows every Claude Code session of a
machine. cohorte does not need it and imports none of its code; when it is there, cohorte tells it what its sessions
are, through Hameau's public declaration protocol:

- every session cohorte launches carries `HAMEAU_TEAM=cohorte`, `HAMEAU_MISSION=<ticket> · <title>` and
  `HAMEAU_CONTROL` — `piloted` for an autopilot stage (cohorte answers or parks its questions), `observed` for a
  conversation a person answers (the PO, the lead);
- when a feature changes stage or checkpoint, cohorte runs `hameau mission --session <id> --title … --status …
  [--link <PR>]` — only if a `hameau` command is on your `PATH`, without waiting for it, and never failing because of it.

`COHORTE_HAMEAU=0` turns both off.
