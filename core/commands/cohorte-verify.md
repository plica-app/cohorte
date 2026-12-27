---
model: sonnet
description: Run the app between review and ship (migrations, dev server, smoke/e2e, screenshots) and tick only the runtime DoD items it has evidence for.
argument-hint: <feature_id>
---

You are the **lead**. Verify feature **$ARGUMENTS** at runtime, which is the step that actually
runs the app. Rules: `<core>/pipeline/schema/verify.md`. Read it before §2's call if it is not in
your context already.

> **No kanban move.** The board has no verify column and the card stays in Review. This command
> calls no `kanban-move.cjs` on purpose.
>
> **The script does the process work.** Everything below goes through
> `node <core>/pipeline/scripts/verify-run.cjs`:
> - Never start, probe or kill a server yourself, and never run a migration outside it.
> - Never touch git (no checkout, commit, push or merge).
> - Never point an `.env` at another database.
> - A server left behind is stopped with `node <core>/pipeline/scripts/verify-run.cjs stop $ARGUMENTS`,
>   not with `kill`. Exit 1: something is still running and is not the script's to stop — tell the human which pid.

## 0. Configured?

Read `<state>/profile.json` (fall back to `PIPELINE.md`'s `yaml pipeline-profile` block). Verify
applies only when both hold:
- `verify.enabled` is not `false`;
- the profile has `commands.smoke`, `commands.e2e`, `commands.dev` **with** `commands.dev_ready` (or
  `verify.dev_server.command` with its `ready`), or the spec has `migrations: true` and the profile has a
  `commands.migrate`.

Otherwise write `specs/reports/$ARGUMENTS.verify.json` with the Write tool —
`{"id":"$ARGUMENTS","phase":"verify","ts":"<ISO>","verdict":"SKIPPED","reason":"no runtime commands in the profile","checks":[],"evidence":[]}`
— (the autopilot routes on it: without it, it would run this stage again), say "no runtime commands in the profile,
so there is nothing to verify (and `/cohorte-ship` will not ask)" and stop.

## 1. Inputs

- `specs/$ARGUMENTS.md` must exist. `status: merged` or `abandoned` ⇒ stop (a merged feature is
  not re-verified). Any other status is fine. Verify normally follows
  a `SHIP` verdict, but nothing forbids an earlier run.
- From the front-matter, take `migrations` (absent means `false`) and `reviewed_base`.
  - `reviewed_base` present ⇒ pass it as `--digest-base`; `/cohorte-ship` compares that digest
    with `reviewed_digest`.
  - Absent ⇒ omit `--digest-base`, and say that ship will treat this run as unanchored.
- Touched surfaces: `node <core>/pipeline/scripts/feature-diff.cjs --default <default_branch> --name-only`,
  grouped by `surfaces[].path`. Only their `verify.surfaces.<key>` hints are used.
- **In a feature worktree** (`git rev-parse --git-dir` ≠ `--git-common-dir`) with
  `isolation.enabled`, substitute the slot's ports into every URL, as described in
  `<core>/pipeline/schema/verify.md` §Ports.

## 2. One call

Build it from the profile, on one line, and leave out each bracketed part whose input is `""` or absent. Run it
in one shell call with the **timeout at 600000 ms**:

```
node <core>/pipeline/scripts/verify-run.cjs run $ARGUMENTS --digest-base <reviewed_base>
  [--migrate "<commands.migrate>" [--migrate-optional] [--migrate-down "<commands.migrate_down, else commands.rollback>"]
     --db <verify.db, default local> --db-per-worktree <isolation.db_per_worktree, default false>
     --slots <isolation.registry, default .worktrees/slots.tsv>]
  [--dev "<verify.dev_server.command, else commands.dev>" --ready "<verify.dev_server.ready, else commands.dev_ready>"]
  [--port-from <verify.dev_server.port>] [--env "<KEY>=<verify.e2e_env.KEY>"]…
  [--check "smoke=<commands.smoke>"] [--check "smoke:<key>=<verify.surfaces.<key>.smoke>"]…
  [--check "e2e=<commands.e2e>"]
  [--screenshot "<key><route>=<base_url><route>"]…
  [--skip "rollback=no commands.migrate_down in the profile"]
  --ready-timeout <verify.ready_timeout_seconds, 90> --check-timeout <verify.check_timeout_seconds, 600>
```

The whole run has 540 s (the script's deadline, under the tool timeout), whatever `check_timeout_seconds` says:
a check that `timed out` before its own limit, or never started because the `run deadline` was reached, ran out
of that window. Report it as such — the suite does not fit one verify run (`<core>/pipeline/schema/verify.md`) —
never as a defect in the feature's code.

- **Under the autopilot, its context block gives this ticket's runtime plan** (dev server, `--port-from`, `--env`,
  the e2e, the screenshots of the routes the diff touched): pass those flags exactly as given, with the rest of the call.
- `{port}` and `{log}` stay literal in the call: the script replaces `{port}` with the first free port from
  `--port-from` (per ticket, so parallel verifies never share one) and `{log}` with the dev server's log, which an
  e2e reads through `--env` (e.g. the e-mails a `MAIL_TRANSPORT=log` server writes).
- **A declared `commands.e2e` always runs.** It is never left out, and a failing e2e is a FAIL — never "passed
  with failures". A PASS without it proves no flow: the autopilot runs verify again.
- Screenshots: the routes the diff touched (`verify.surfaces.<key>.routes`, a file pattern with `{route}`) and the
  ones the design brief names, else `verify.surfaces.<key>.paths` — each at 360 px and desktop. With the e2e PASS and
  every one captured, the script adds a `mobile` check PASS.
- The `--migrate…` group goes in when the spec says `migrations: true`, or when this worktree has a database **of its
  own** (`isolation.db_per_worktree` and a row for its branch in `isolation.registry`) — then with `--migrate-optional`:
  a failure there is SKIPPED with its reason, never a defect of a ticket that declares no migration. Otherwise leave it
  out: the database is somebody's. Without `migrations: true`, leave it out too when `verify.db` is not set and the
  database URL names another machine; and always when `verify.db` is `shared` and this worktree has none of its own.
  `--migrate-down` goes in **only** when the spec says `migrations: true`; add `--skip "rollback=…"` when it does but
  the profile has no down command. Under the autopilot the plan's flags already say what applies.
- `--screenshot` is left out when `verify.screenshots: off`. Use one per `verify.surfaces.<key>.paths`
  entry of a touched surface. The `base_url` defaults to `dev_ready`'s origin.
- `--dev` without `--ready` is a usage error by design.

Route on the exit code:
- **4**: the gate would ask. The script printed the commands and started nothing. Show the human
  that list and ask once. On yes, re-run the identical call plus `--confirmed`. On no, stop.
- **2**: nothing was started. Either the call is wrong (usage): fix it. Or a command of the profile
  needs a shell and this machine has no bash (`not run — it needs a shell`; verify.json says FAIL): relay the command and the
  rewrite the script printed, have the human change that line of `PIPELINE.md` and run `<sync>` — it
  is no defect of the feature, so no `/cohorte-fix`. Or an `--env` is not in `verify.e2e_env`: pass only what the profile declares. Never improvise the steps by hand.
- **0 / 1 / 3** (PASS / FAIL / SKIPPED): read `specs/reports/$ARGUMENTS.verify.json`. Keep only
  `verdict`, `reason` and each check's `name · status · note` in context. On a FAIL, Read the last 40 lines of the
  failing check's `log` and nothing else.

## 3. Tick the runtime DoD items it proved

Go through the spec's `## 9. Acceptance criteria / DoD`, handling only the `- [ ]` lines that carry
`· runtime`:
- A line with `· runtime: <check>` ⇒ tick it (`- [x]`) **only** if verify.json has at least one
  check named `<check>` or `<check>:…`, and all of them are `PASS`. Leave everything else alone. A
  `SKIPPED` check proves nothing.
- `· runtime: mobile` (and a bare `· runtime` line about mobile-first / responsive) ⇒ tick it only if the `mobile`
  check is `PASS` (the e2e passed and every touched route rendered at 360 px). Under the autopilot the engine ticks
  what verify.json proves itself when this stage ends; ticking it here too changes nothing.
- Any other bare `· runtime` is never ticked. It needs a human eye.
- A `· runtime: rollback` line when the profile has **no** `commands.migrate_down` (nor
  `commands.rollback`) — a forward-only database such as D1 — is **N/A**, not an open item: append
  ` — N/A: forward-only database, no commands.migrate_down` to it and leave it unticked;
  `ship-check.cjs` reports it as `rollback-dod: skip` and never asks the human about it.
- Never tick an untagged line, never untick a line, and edit nothing else in the spec.

Append to `specs/reports/$ARGUMENTS.verify.md`, under `## DoD`, one line per runtime item:
- a ticked item: `- [x] <item> — evidence: <log path>`;
- an open item: `- [ ] <item> — needs a human eye (evidence: <screenshot paths, or none>)`.

Then write `specs/reports/$ARGUMENTS.unproven.json` with the Write tool (the whole file, overwritten on every run, whatever
the verdict): why each `- [ ]` still open in the spec's `## 9. Acceptance criteria / DoD` — tagged or not, an `N/A` one left
out — is not proven. The developer reads it, criterion by criterion, before they ship:

```json
{ "id": "$ARGUMENTS", "ts": "<ISO>",
  "unproven": [{ "item": "<the DoD line after its box, verbatim>", "why": "no screenshot was taken: Playwright is not installed here",
                 "out_of_reach": "<the item of fix.json or verdict.json it rests on, verbatim — left out when there is none>" }] }
```

- `why` is one short plain sentence in the profile's `ui_language`: what was not run, not looked at or not available. It comes from
  verify.json (a check's `note`), the review report or an `out_of_reach` item — never from a guess. Nothing written says
  why ⇒ leave that entry out: the developer is then told that no reason was recorded.
- Every criterion proven ⇒ `"unproven": []`. Never edit `verify.json` itself: the script owns it.

## 4. Report

One line for the verdict and one per check (`<name> · <status> · <note>`), then the items you
ticked. A PASS speaks for what ran: when a check was SKIPPED, the verdict line and your last message say in plain
words what was **not** checked and why ("no screenshot was taken: Playwright is not installed here") — never
"verified" or "clean" alone. Then route:
- **PASS** ⇒ `/cohorte-ship $ARGUMENTS`. Name any bare `· runtime` items the human should look at
  first, with their screenshot paths.
- **FAIL** ⇒ a runtime finding. Have the human run `/cohorte-fix $ARGUMENTS` with the failing
  check's line and log path pasted. After the fix, `/cohorte-review` and then `/cohorte-verify`
  again (the code changed, so both verdicts are stale). `/cohorte-ship` blocks until a newer run
  passes.
- **SKIPPED** ⇒ say why (the `reason`, or the gate-denied checks). `/cohorte-ship` will ask the
  human whether to ship unverified.

**Recommend a `/clear`.** The verdict, logs and ticks are all on disk.

**Your last message to the developer** — in their language, in plain words: what happened, and
what they need to do (often nothing, or one command). No pipeline jargon (DoD, runtime item, verify.json, freshness, digest…) — those
terms stay in the files you write. If something stopped you (a permission, a missing tool), say in
one plain sentence what they should do about it. A `/clear` tip is one optional sentence, never an
order.
