---
model: sonnet
description: Dispatch the read-only review agent to audit the feature against its frozen spec.
argument-hint: <feature_id> | --pr <num>
---

You are the **lead**. Dispatch the review for feature **$ARGUMENTS**.

> Read `.claude/profile.json` `vcs.default_branch` (diff base) and the `surfaces`/`contract`/`commands` fields (the parsed `pipeline-profile` block; absent ⇒ read that block in `PIPELINE.md`).
> _Skip the re-read if it's already in your context this session and unmodified since._
>
> **Kanban** (`<core>/pipeline/schema/kanban.md`): run, as its own Bash call,
> `node <core>/pipeline/scripts/kanban-move.cjs auto $ARGUMENTS review`. `auto` resolves the board from the config itself and
> exits 0 with a `kanban: <reason>` line when there is none — so **never decide "no board is
> configured" without running it**. _(PR mode — `--pr` below — skips this entirely: an incoming
> PR is not a pipeline feature and has no card.)_
>
> **Workflow variant** (opt-in — `<core>/pipeline/schema/workflows.md`): on Claude Code ≥ 2.1.154 with workflows
> enabled, the human can ask to "run the review workflow" (`<workflows>/cohorte-review.js`) instead.
> This conversational path stays the default and the fallback; `/cohorte-check` shows which is available.

## PR mode (`--pr <num>` or a PR URL) — load its step file, only then

If `$ARGUMENTS` carries `--pr <num>` (or a GitHub PR URL), this is an **incoming** pull request, not
a pipeline feature: read `<core>/templates/steps/review-pr/01-pr-mode.md` and follow it **instead of**
§0–§3.5 below (it reuses §1's staging and §2/§3's dispatch and roll call, and says where). It decides
whether the PR's code may run on this machine before anything executes. No `--pr` ⇒ never read it.

Everything below this line is the normal pipeline-feature flow.

## Autopilot rounds — when the context block says INCREMENTAL REVIEW, ALREADY CLASSED, DEFER-REST, KEEP-CLASS or PARK-BELOW

The autopilot (`cohorte autopilot`, `cohorte run`) tells you in the run's context block when a review is not a
first one. Absent ⇒ skip this section.

- **INCREMENTAL REVIEW** (a review after a fix round) — the review converges instead of starting over:
  1. §0 runs as usual. In §1, stage the fix round's diff the context names (`specs/reports/$ARGUMENTS.round.diff`,
     written by cohorte) **first** in each reviewer's dispatch, beside the surface's full staged diff.
  2. Each finding of the previous report (`specs/reports/$ARGUMENTS.previous.md`) is checked: resolved, or it
     comes back as a finding with the same severity. Add to the dispatch's variable block:
     `· fix-round diff: specs/reports/$ARGUMENTS.round.diff (review it first) · previous report: specs/reports/$ARGUMENTS.previous.md (check each finding is resolved) · rest of the feature diff: CRITICAL/HIGH/security only`.
  3. The rest of the feature diff is re-reviewed **only** for CRITICAL, HIGH and security findings.
  4. **Blocking threshold after the first round** — the context names it (the profile's
     `autopilot.block_after_first_round`, default `high`). A finding below it (by default every MEDIUM and LOW)
     goes to `## Deferred` with the reason "below the blocking threshold after the first round", is routed
     through §3.5 like any deferred item, and counts in `verdict.json`'s `"parked"` — never in `severity`
     (so `/cohorte-ship` does not send it back to a fix round). Security findings always block.
- **ALREADY CLASSED** (any review after the first) — earlier reviews classed findings in code that has not changed
  since; `specs/reports/$ARGUMENTS.classed.md` lists them, each with an id. Add the context's line to every
  dispatch's variable block. A finding met again keeps its class and ends with `· seen: <id>`, in Findings or in
  Deferred; its class changes, up or down, only with `· new evidence: <what>` on the same line — evidence the
  earlier review did not have, never another reading of the same code. Keep both marks when you merge the reports.
  When a reviewer raised a listed finding with no evidence, put its earlier class back before you count: you hold
  the list. The small-diff fast path of §2 follows the same rule. Security findings are never in the list.
- **KEEP-CLASS** (the context names the findings) — no new review: exactly as DEFER-REST below, for **those
  findings only**, each under the class the context gives it. The reason in `## Deferred` is "classed <class> by an
  earlier review of the same code, no new evidence", and `verdict.json` carries no `deferred_by`.
- **PARK-BELOW** (the last review was told a threshold, and counted findings below it in `severity`) — no new review:
  exactly as DEFER-REST below, for the non-security findings of the classes the context names, **those only**, each
  under its own class. The reason in `## Deferred` is "below the blocking threshold after the first round", and
  `verdict.json` carries no `deferred_by`. A security finding is never parked: leave it where it is, and count it.
- **DEFER-REST** (the developer chose `defer` at CP2 — "the review is not converging") — no new review:
  move every open non-security finding of `specs/reports/$ARGUMENTS.md` to `## Deferred` ("deferred by the
  developer at CP2"), route them through §3.5, rewrite `verdict.json` (`verdict: SHIP`, `blocking: 0`, `severity`
  without them, `"parked": <n>`, `"deferred_by": "developer"`), then apply §3's clean bill. A security finding is
  never deferred: if one is open, write `BLOCK` and say so. The developer may turn each deferred finding into a
  ticket at CP3. `out_of_reach` (§3) is kept as it is.

## 0. Deterministic pre-flight — no agents while red

**One plain command per Bash call** in this step — never chain commands with `&&`, `;` or a
pipe, and write files with the Write tool, not a `printf` tacked onto another call: a compound call
stops on a permission prompt every time.

1. Start the clock (§3's metrics line reads it back):
   `node <core>/pipeline/scripts/phase-clock.cjs start $ARGUMENTS review` — it prints the epoch and keeps
   it in `specs/reports/$ARGUMENTS.review.start`, inside this checkout (never a shared `/tmp` path:
   two worktrees would overwrite each other's). Script absent (older core) ⇒ `date +%s` alone, and
   keep the number for §3.
2. Run the profile's mechanical gates via the shipped script, the command alone:

```
node <core>/pipeline/scripts/preflight.cjs specs/reports/$ARGUMENTS.preflight.txt \
  "<commands.typecheck>" "<commands.lint_quiet, else lint>" "<commands.test_quiet, else test>" \
  [": cohorte-security-scans" '<commands.security[0]>' '<commands.security[1]>' …]
```

The bracketed tail is passed only when `commands.security` (a list, or one string) has entries.
The marker comes first, then each command in order. Drop empty and `<placeholder>` entries. Any
command containing `$`, a backtick or `\` is **single-quoted** (a `'` inside becomes `'\''`). In
double quotes this shell would expand the command's own variables first. Scans are checks like the
others: a red one aborts below (`<core>/pipeline/schema/preflight.md` §Security scans). No command
left once placeholders are dropped ⇒ do not call the script: that is the exit-2 case below.

- **Exit 2 with `files changed while the checks ran`** ⇒ the checks are green, but on code that is no longer
  what is there: a check wrote files (a formatter, a snapshot), or something edited the checkout. Run the
  same command **once more**. The same answer again ⇒ stop like the exit 2 below (`"aborted":"pipeline-misconfigured"`,
  NO agent), and relay the files it names and what it says to change. Never send it to `/cohorte-fix`: there is nothing to fix in the code.
- **Any other exit 2** (`preflight: no commands given` / `every command argument was empty` / `not run — it
  needs a shell`), **or the call was denied** (a hook, the gate or the permission system refused it
  before it ran) ⇒ nothing was checked. That is a **cohorte setup problem, not the code**: spawn NO agent, leave the spec status
  alone, write the aborted verdict below with `"aborted":"pipeline-misconfigured"`, and tell the
  developer plainly that the project's checks could not run because of the pipeline's setup, that
  their code is not at fault, and to run `/cohorte-check` then `/cohorte-update`. On `needs a
  shell`, relay what the script printed instead: the command of the profile it refused, and the line
  to write in its place in `PIPELINE.md` (then `<sync>`). Never report this as a red preflight.
- **Exit 1** ⇒ the script already printed the raw last-40 lines. **STOP: relay them verbatim
  and spawn NO agent** — a compiler/test failure needs `/cohorte-fix` (or the human), not a review that
  rediscovers it at agent prices. This abort is the whole point of the step. Before stopping, write
  the **aborted verdict** (§3's contract, degraded form) so an automated driver gets a diagnosis
  rather than silence:
  `{"id":"$ARGUMENTS","phase":"review","ts":"<ISO>","aborted":"preflight","verdict":"BLOCK","blocking":null}`
  → `specs/reports/$ARGUMENTS.verdict.json`, with the **Write tool** (`<ISO>` = the current UTC time;
  `date -u +%Y-%m-%dT%H:%M:%SZ` as its own call if you need it).
- **Zero exit** ⇒ it stamped `<state>/preflight.ok`, which the gate hook checks before letting
  `cohorte-review` dispatches through (`<core>/pipeline/schema/preflight.md`). Continue.
- Script absent (older core) ⇒ run the same commands yourself (marker and security scans
  included), each appended to `specs/reports/$ARGUMENTS.preflight.txt` after a `$ <cmd>` line,
  aborting on the first failure the same way.

## 1. Gather the inputs for stateless reviewers

- Confirm `specs/$ARGUMENTS.md` exists.
- **Every diff comes from `node <core>/pipeline/scripts/feature-diff.cjs`, never a bare `git diff`**
  (`<core>/pipeline/schema/feature-diff.md`): feature work is uncommitted until ship, and `git diff <ref>` drops
  every untracked file and diffs against the branch tip, not the merge-base. Non-zero exit ⇒ **stop
  and relay it** (exit 3 = base unresolvable); script absent ⇒ stop (`cohorte update`). Never fall
  back to `git diff`.
- **List the changed paths ONCE, patches only for retained surfaces.** One call:
  `node <core>/pipeline/scripts/feature-diff.cjs --default <default_branch> --numstat --out specs/reports/$ARGUMENTS.stat.txt`
  (`added<TAB>deleted<TAB>path`, full paths), then group the paths by `surfaces[].path` prefix with
  one `awk` over that file — deterministic, never file by file. Paths under no surface (contract
  file, root config) are the **`shared` remainder**: attach them to the most relevant surface's
  reviewer and say so in its dispatch. A surface with no changed paths gets no reviewer and no
  `.diff`. **An empty list is not a SHIP:** nothing was reviewed, so nothing is certified — write the
  aborted verdict `{"id":"$ARGUMENTS","phase":"review","ts":"<ISO>","aborted":"empty-diff","verdict":"BLOCK","blocking":null}`
  to `specs/reports/$ARGUMENTS.verdict.json` (it overwrites a stale one), say the diff is empty
  (unbuilt feature? wrong branch?), and stop.
- **Stage the hunks once per touched surface** (reviewers have no Bash — the staged file is the
  only way they read hunks instead of whole files). Regenerated every round:
  `node <core>/pipeline/scripts/feature-diff.cjs --default <default_branch> --patch --out specs/reports/$ARGUMENTS.<surface.key>.diff -- <surface.path> [<remainder paths>]`.
  `--out` writes the file itself: no redirection, and never a `cp` of a tool-results file (Claude Code asks for it).
  Never print a diff into your own context.

## 2. Dispatch review agents — one per touched surface, IN PARALLEL

Spawn ONE `cohorte-review` agent per surface that has changed files, in a **single message** (one dispatch
each, like `/cohorte-build`) so they run concurrently — NEVER serially: review wall-clock must be the
slowest surface, not the sum. A diff touching a single surface ⇒ a single reviewer.

**Small-diff fast path (re-reviews only):** if a surface's staged diff is tiny (≤2 files and ≤~40
changed lines), touches no contract file, and every open finding it addresses is non-security
LOW/MEDIUM, skip the dispatch: verify the hunks yourself against the open Remediation items (did the
prescribed fixes land? — NOT a de-novo audit) and write the same REVIEW REPORT into the §3 flow.
First-round reviews, contract changes, and security findings always get a full reviewer. For each
reviewed surface:

Keep the dispatch prompt **byte-identical across features and rounds** except the variable block,
which sits at the END so every repeat hits the prompt-cache prefix:

> `subagent_type: cohorte-review` — "Review one feature surface against its frozen spec. Read `.claude/profile.json`
> first (flags), then `PIPELINE.md`'s §Conventions/§Testing slice for your scope. Check spec conformance first, then
> correctness, security, conventions, RBAC/mobile-first _if the profile enables them_, and TDD
> coverage. Your dispatch names a staged diff file — read it FIRST; open a full source file only when
> a finding demands it. Emit the REVIEW REPORT in the capped format your agent instructions define —
> every finding self-sufficient (`file:line` · severity · type · one-line concrete fix), no code
> excerpts. — Variable slots: feature `$ARGUMENTS` · scope: the `<surface.key>` surface only · spec:
> `specs/$ARGUMENTS.md` (source of truth) · contract: `<contract.path>/$ARGUMENTS.<ext>` · staged
> diff: `specs/reports/$ARGUMENTS.<surface.key>.diff` · changed files: <list>[ · preflight report:
> `specs/reports/$ARGUMENTS.preflight.txt` (security section from the line `$ : cohorte-security-scans`)]."

The bracketed preflight-report slot is added only when `commands.security` has entries.

## 3. Merge & relay the verdict

**Roll call FIRST — a dead reviewer is not a clean surface** (`<core>/pipeline/schema/dead-agents.md`: its zero
findings are byte-identical to a clean surface's). Every surface dispatched in §2 must come back
with a REVIEW REPORT:

- **Retry a silent surface ONCE**, byte-identical dispatch. Most deaths are transient, and the staged
  diff is already on disk — the retry costs one agent, not a re-review.
- **Silent twice ⇒ that surface is `unreviewed`.** Name it in the report under
  `## NOT reviewed (no verdict on these)`, list it in the verdict JSON's `unreviewed`, and **refuse to
  score `SHIP`** — the merged verdict is at least `REVISE`. Absence of evidence is not evidence of
  absence, and it must never reach `/cohorte-ship` or tick a DoD box.
- **Never re-review the other surfaces** to compensate: their reports are valid and already on disk.

Then merge the returned reports into **one** REVIEW REPORT (same template): findings concatenated and
re-ordered by severity, counts summed, duplicates collapsed, and the verdict **recomputed from the
merged findings** by the one verdict rule — `<fixed-agents>/cohorte-review.md` §Severity & verdict, its only
statement (read it there; do not paraphrase it here) — plus the roll call's "never `SHIP` with a surface
unreviewed"; never "the worst verdict a reviewer returned", which can disagree with the counts.
Each surface's verdict in the JSON is the same rule over that surface's findings. The `## Deferred` sections merge the same way (dedupe by
`file` + problem) and stay **out of the severity table and out of the verdict** — see §3.5, which
routes them. Append ONE metrics line for the batch — one plain command, which computes `seconds`
from §0's start file and appends to the **main checkout's** `<state>/pipeline-metrics.jsonl` (from a
worktree too; write the line even when a surface died):
`node <core>/pipeline/scripts/phase-clock.cjs metrics $ARGUMENTS review '{"<key>":"<verdict>:<finding count>",…}'`.
**Stage the full report to `specs/reports/$ARGUMENTS.md`** (overwrite) — a gitignored buffer so a
`/cohorte-fix` after a `/clear` can still read the findings; the `specs/reports/` subfolder is skipped by the
non-recursive `specs/*.md` glob, so it's never mistaken for a spec (no phantom card, no bogus stage).
**Write the machine-readable verdict** to `specs/reports/$ARGUMENTS.verdict.json` (overwrite) — on
**every** run, including the small-diff fast path of §2 and a `SHIP`. This file is the ONLY contract
between the pipeline and any automated driver, which parses no prose:

```json
{ "id": "$ARGUMENTS", "phase": "review", "ts": "<ISO>", "verdict": "REVISE",
  "findings": 7, "blocking": 2, "security": 1, "deferred": 3, "unreviewed": [],
  "severity": {"CRITICAL": 1, "HIGH": 2, "MEDIUM": 3, "LOW": 1},
  "surfaces": {"backend": {"verdict":"BLOCK","findings":4,"blocking":2}},
  "blocking_items": ["backend|apps/api/src/routes/order.ts|missing authz on post"],
  "out_of_reach": [],
  "fingerprint": "b3f1c2a90d4e5f67" }
```

- **`blocking` = CRITICAL findings + `security` findings, deduplicated** (a finding that is both
  counts once) — the verdict rule restated as a number, so with `unreviewed` empty,
  `blocking == 0` ⟺ `verdict == SHIP`. HIGH/MEDIUM/LOW quality findings are **not** blocking and
  never cost a driver an iteration — a *human* routes them (the table below); a driver ignores them.
- **`blocking_items`** — one normalized string per **distinct** blocking finding (deduplicated —
  two findings sharing surface, file and problem head are one identity), `<surface>|<file>|<problem>`:
  the file path **without the `:line`** (a fix that inserts lines shifts every line below it — a
  line-bearing identity would change every pass and the drift detection would never fire), and the
  **problem**, not the fix, cut to its first 8 words, lowercased, every run of non-alphanumerics
  collapsed to one space. Identity of a finding, not its wording.
- **`fingerprint`** — computed by the script, never by hand, in one plain command of its own:
  `node <core>/pipeline/scripts/phase-clock.cjs fingerprint '<item>' '<item>' …` (each item single-quoted; it
  prints the first 16 hex chars of sha256 over the sorted items). Empty list ⇒ `""`, without running it. A driver comparing two consecutive fingerprints detects a
  fix loop that is treading water.
- **`deferred`** — the count of merged `## Deferred` items §3.5 parked in the backlog. Informational:
  it never enters `blocking`, so it can never cost a driver an iteration.
- **`unreviewed`** — the surface keys whose reviewer died twice, `[]` on a complete run. It is
  **separate from `blocking` on purpose**: `blocking` counts real findings (CRITICAL + security), and
  faking a number there to force a driver's hand would corrupt the one field the whole contract rests
  on. A non-empty `unreviewed` means "this run does not cover everything" — a driver treats it as no
  usable verdict, never as clean, whatever `blocking` says.

- **`out_of_reach`** — what is still open that **no fix round can close**, because doing it needs something no
  stage has (a tool or a server missing from the runs — a design file nobody can open —, an access, a
  credential, an environment, an action only a person can take): `[]` on most runs, else one object per item,
  `{"item": "<what is open>", "why": "<what is missing>", "needs": "<what the person has to give or do>"}`.
  Sources: the reviewers' `out of reach:` lines (their `## Notes`), every open `## Remediation` item of the spec
  marked `— out of reach:` by `/cohorte-fix`, the entries of `specs/reports/$ARGUMENTS.fix.json` when it exists,
  and the context block's list when it gives one — one entry per distinct item, dropped once the item is done.
  An item that list gives with an id (`OOR-1`) was already left open by the developer: carry it with that `"id"` and
  its `item` text **unchanged**, tell the reviewers it is known (`do not restate` in the variable block), and never
  write it a second time in other words — without its id it reads as a new item and stops the developer again.
  Like `unreviewed`, it is **separate from the counts on purpose**: such an item is in **no** `severity` row,
  not in `findings`, not in `blocking`, and never moves the verdict — a count there sends the feature to a fix
  round that cannot fix it, round after round. In the merged report they sit under `## Notes`, one line each
  (`- out of reach: <item> · why: <why> · needs: <needs>`), **never under `## Findings`** and never with a
  `**Fix:**` that says "in a session with access…": a fix is a change to the code a stateless agent can make
  now. The autopilot stops on a non-empty list and asks the developer. A **security** finding is never out of
  reach: it blocks.

## 3.5 Route the deferred findings — the backlog, not the fix loop

Do this on **every** run, before the verdict branch below, and whatever the verdict — a deferred
finding that is only routed on a `SHIP` is a deferred finding lost on every other verdict, which is
exactly the leak this step closes. Append each merged `## Deferred` item to
**`specs/refactor-backlog.md`**, under the `## <domain>` heading of the surface that owns its
`file:line` (create the file and/or heading if absent — same grouping `/cohorte-audit` writes):

```
- [ ] <SEVERITY> · <file:line> · <quality|security|complexity> · <concrete fix> · deferred:$ARGUMENTS
```

- **Never into the spec's `## Remediation`** — that list is what `/cohorte-fix` re-dispatches, so a
  deferred item there would re-trigger the very fix round it was deferred out of.
- **Dedupe before appending:** search the backlog (Grep tool) for the item's `<file>` + the first words of its
  problem; already there (from a prior round or an `/cohorte-audit`) ⇒ skip it, don't stack duplicates round
  after round.
- Write with the Edit tool (the Write tool when the file does not exist yet) — never `awk`, `sed` or a `>>`
  in Bash, which an unattended run cannot get approved: find the `## <domain>` heading with the Grep tool, Read
  that line alone (offset/limit), and insert the lines directly under it (heading absent ⇒ add a new
  `## <domain>` block at the end of the file — a line appended at the end without its heading lands under
  whichever domain happens to be last). Never read the whole backlog into context to rewrite it.
- Report it as **one line** in chat: `deferred: <n> parked in specs/refactor-backlog.md (<domains>)`.

In chat print ONLY: the verdict, the severity-count table, a one-line digest of each CRITICAL/security
finding, and `Full report: specs/reports/$ARGUMENTS.md` — never echo the findings body into chat (it
would sit in this session's history, re-sent every turn). Then route on **the verdict and the worst
surviving severity** — exactly one row applies:

| verdict | worst surviving finding | DoD tick + freshness stamp | next |
| --- | --- | --- | --- |
| `REVISE` / `BLOCK` | any | no | `/cohorte-fix $ARGUMENTS` |
| `SHIP` | `HIGH` or `MEDIUM` | **no** — not a clean bill | `/cohorte-fix $ARGUMENTS`, or park MEDIUMs (below) |
| `SHIP` | `LOW` or none | **yes** — the clean bill | `/cohorte-ship $ARGUMENTS` |

(`SHIP` is only reachable with `unreviewed` empty — the roll call forbids it otherwise.)

- **`/cohorte-fix` route** — it appends the report to the spec's `## Remediation` and re-dispatches
  ONLY the surfaces with findings. The full path (`/cohorte-spec` Mode B then `/cohorte-build`) remains
  for findings that change the contract in ways that ripple into clean surfaces. The report is
  staged, so you can `/clear` first — `/cohorte-fix` reads the findings back from disk. To let the
  fix → review rounds run on their own until nothing blocking is left, offer `cohorte adopt $ARGUMENTS` then `cohorte autopilot $ARGUMENTS` in a terminal.
- **Parking MEDIUMs** — only MEDIUMs the human *explicitly* chooses to live with (never a HIGH, never
  CRITICAL/security): route each through §3.5 (the backlog, `deferred:$ARGUMENTS`), then **rewrite
  `verdict.json` to match** — subtract them from `findings` and `severity.MEDIUM`, add them to
  `deferred`, add `"parked": <n>` — so `/cohorte-ship`, which reads that file, sees what you decided.
  Once nothing above LOW is left, apply the clean bill below.
- **The clean bill** (the pipeline certifying what ships — never written over a known HIGH/MEDIUM):
  - **Tick the DoD**: in `specs/$ARGUMENTS.md` §`Acceptance criteria / DoD`, flip `- [ ]` → `- [x]`
    for the criteria the pipeline actually verified — spec conformance + `ui_language` copy (this
    review), tests · lint · typecheck (a green `/cohorte-build`), mobile-first as far as the code
    shows it. **Leave `- [ ]` (and say which) any item no stage verified** — review never *runs* the
    feature: a criterion tagged `· runtime` stays open for `/cohorte-verify` (which ticks it on a
    passing check) or for the human who exercised it by hand; one tagged `· pr-checks` or `· post-merge` stays open
    too, and is never a finding: nothing can prove it before the PR. Ticking is the lead's job (the reviewer is read-only).
  - **Stamp the freshness gate** so `/cohorte-ship` can refuse code edited after this verdict:
    two plain commands, one per Bash call (no `$(…)`, no variable) —
    `node <core>/pipeline/scripts/feature-diff.cjs --default <default_branch> --base-only` prints the base sha, then
    `node <core>/pipeline/scripts/feature-diff.cjs --base <that sha> --digest` prints the digest; write both into
    the spec front-matter with the Edit tool, as `reviewed_base: <sha>` and `reviewed_digest: <digest>` — the
    fingerprint of exactly the source you reviewed, untracked files included (`specs/` and
    `.claude/` excluded, so DoD ticks and the ship status flip don't trip it).
  - Park the leftover LOWs through §3.5 (never as `## Remediation` items — those re-trigger the fix
    loop), then tell the human they can `/cohorte-ship` — **recommend a `/clear` first**.

**Your last message to the developer** — in their language, in plain words: what happened, and
what they need to do (often nothing, or one command). No pipeline jargon (DoD, readiness, preflight, freshness stamp, verdict.json, fingerprint…) — those
terms stay in the files you write. If something stopped you (a permission, a missing tool), say in
one plain sentence what they should do about it. A `/clear` tip is one optional sentence, never an
order.
