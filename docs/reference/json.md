# JSON outputs — the CLI's contract

Every `cohorte … --json` output is one JSON document whose first key names its schema and major version:

```json
{ "schema": "cohorte.ticket-list/1", "project": "/Users/me/app", "tracker": { … }, "tickets": [ … ], "adoptable": [ … ] }
```

This is what another tool — an editor panel, a desktop app, a CI script — reads. It does not need
cohorte's code: the JSON Schema of each output ships in the package (`schemas/<name>.json`, also
[on GitHub](https://github.com/plica-app/cohorte/tree/main/schemas)).

## The stability rule

- Match on the **name and the major**: `cohorte.ticket-list/1`.
- Within a major, fields are only ever **added** — never removed, renamed or retyped. Ignore what you do not know.
- A breaking change bumps the major and is announced in the CHANGELOG. cohorte emits one version of each output, so
  a consumer pinned to `/1` sees `/2` and should say so rather than guess.
- Human output (without `--json`) and stderr are not a contract.

## Reads write nothing

These are safe to poll. They take no lease, recover nothing, migrate nothing and register nothing — a project that is
not in the registry is read as it is, not added:

| Command | Schema |
|---|---|
| `cohorte specs [project] --json` | `cohorte.specs/1` |
| `cohorte doctor [project] --json` | `cohorte.doctor/1` (exit 1 when a check is `bad`; the JSON is printed either way) |
| `cohorte metrics [project] --json [--runs] [--days=N]` | `cohorte.metrics/1` |
| `cohorte ticket list [--status S] --json` (or `cohorte ticket --json`) | `cohorte.ticket-list/1` |
| `cohorte ticket show <id> --json` | `cohorte.ticket-show/1` |
| `cohorte ticket show <id> --detail --json` | `cohorte.ticket-detail/1` (since 1.16) |
| `cohorte ticket log <id> [--follow] [--interval MS] --json` | `cohorte.ticket-log/1` — with `--follow`, one per line (since 1.16) |
| `cohorte ticket diff <id> <file> --json` | `cohorte.ticket-diff/1` (since 1.16) |
| `cohorte autopilot <id> --status --json` | `cohorte.autopilot-status/1` |
| `node <core>/pipeline/scripts/ship-check.cjs <id> --json` (exit 0 all hold · 1 a condition fails · 3 only the person's confirmations are missing · 2 usage) | `cohorte.ship-check/1` |
| `cohorte watch [--all] [--interval MS] [--once] --json` | `cohorte.watch-event/1`, one per line (NDJSON) |

`scripts/test-json.mjs` leaves a feature stranded mid-stage (what a restart would move to CP2), runs each of these,
and checks that not one byte of the state folder, the registry or the project changed.

A writing verb registers the project and recovers stranded features (taking leases, opening CP2) — it is a
driver starting — but no read does.

Two reports of a ticket's worktree carry what the screen shows at a checkpoint. They are written by agents, so read them
as optional: a field may be missing, and in a ticket built before 1.10 it always is.

| File | Field |
|---|---|
| `specs/reports/<id>.readiness.json` | `needs[]` (`gap`: that line of `gaps`, `needs`: what would settle it) |
| `specs/reports/<id>.unproven.json` | `unproven[]` (`item`: the criterion still open, `why`: the reason it is not proven) |

## What the screen shows of a ticket

Since 1.16 a tool reads what `cohorte`'s own screen draws in its tabs, and need not work it out again.

`cohorte ticket show <id> --detail --json` has it in `detail` — null for a ticket nobody took:

| Field | What it is |
|---|---|
| `decide` | what waits at CP2 or CP3, else null: `kind` (`reservations`, `out-of-reach`, `stopped`, `ready`, `held`), `points[]` and `items[]` to settle, `criteria` and `unproven[]` (each with its `why`), `proven` (how many, `by` what), `findings` still open, `decided.choices[]` made on the developer's behalf (shipping confirms them), `time`. With `unread`, nothing is known of the criteria: say so, never show them as proven |
| `questions[]` | what a stage asks: `requestId`, `stage`, `questions[]` with their options, `advice`, and `answer`: `here` (`ticket answer`, below) · `terminal` (the same, typed at one) · `lead` (`cohorte lead <id> --note`) · `run` (only the process that runs the stage) |
| `red` | the failed jobs of the open PR with their first `errors[]` (or `why` there are none), and `next`: what `cohorte autopilot <id>` would do of it (`start` a fix round, `ask` first, or why nothing) |
| `pr` | the PR as GitHub shows it now, not as last recorded |
| `stages[]`, `findings[]`, `deferred[]`, `says` | each stage with its verdict, time and cost · the review's findings, and those it left aside · the last words of the run that waits |
| `changes` | every file changed since the default branch, by surface: `groups[]` (`name`, `plus`, `minus`, `files[]`), `more` left out, `error` when git could not say; null with no worktree |

It asks git, and GitHub when a PR is open: read it when the ticket is opened and when `watch` says it moved, not every second.
What a stage does now is `ticket log`: the last 80 lines, `lines[]` (`kind`: `text`, `tool`, `info`, `error`, `you`) and the
`run` they come from. With `--follow` it prints the whole of it again at each change, until it is stopped.
`ticket diff` gives one file of `changes`: `lines[]` is a hunk's heading (`hunk`), a `note`, or a line (`s`: `+`, `-` or a space, `o` and `n` its numbers, `t`).

`cohorte ticket answer <id> --to <requestId> --answers '{"<question>": "<answer>"}' --json` answers a stage's question: every
question of the request, with an option's label or the person's own words. `state` is `sent` (the stage goes on) or `kept` (it had
stopped: applied when it resumes). From a tool it is taken as relayed, so shipping asks to confirm it. A question of security,
of cost, of what cannot be undone — or that nobody classed — is taken at a terminal only (exit 5).

## Conversations with the product owner

`cohorte ticket list --json` has them in `talks[]`, newest first, without the dropped ones (since 1.12). A tool shows
them from there and keeps no copy: they survive its restart, and one started in a terminal shows too.

| Field | What it is |
|---|---|
| `runId`, `need`, `at` | the conversation, the person's first words, when it began |
| `state` | `writing` a turn runs · `asks` it asks `questions` · `waits` its turn ended with neither a question nor a ticket: read `message` · `filed` it wrote `tickets` · `failed` · `lost` the process that ran its turn died, or its run is no longer on file and it wrote no ticket |
| `since` | when that state began |
| `questions[]` | `requestId`, `at`, `questions[]` (`question`, and `header`, `multiSelect`, `options[]` when it gave them) — only while it `asks` |
| `message` | the product owner's last words without the ticket blocks: the last 8,000 characters, or null |
| `error`, `tickets[]`, `costUsd` | why a turn failed · the ids of the tickets it filed · what its last turn cost |

Reply with `cohorte ticket ask --to <runId> --note "…" --detach --json`, in any state but `writing`.

## Verbs that change the state

| Command | Schema |
|---|---|
| `cohorte ticket create … --json`, `cohorte ticket move <id> <status> --json`, `cohorte ticket push <id> --json` | `cohorte.ticket/1` |
| `cohorte ticket pull [--epic KEY] --json` (it writes the local store) | `cohorte.ticket-list/1` |
| `cohorte ticket answer <id> --to … --answers … --json` | `cohorte.ticket-answer/1` (since 1.16) |
| `cohorte ticket ask … --json` | `cohorte.talk/1` (with `--detach`: `cohorte.detached/1`, whose `talk` is the conversation's `runId`) |
| `cohorte take`, `lead`, `checkpoint`, `autopilot`, `merge`, `adopt` `--json` — and `autopilot <id> --follow --json` | `cohorte.flow-step/1` |
| any of the driving verbs with `--detach --json` | `cohorte.detached/1` |
| `cohorte take-over <id> --json` | `cohorte.take-over/1` |
| `cohorte run <epic\|id…> --json`, and `--status`, `--pause\|--cancel\|--resume` | `cohorte.run/1` |
| `cohorte autopilot <id> --pause\|--cancel --json`, and `--resume` when it withdraws a pause | `cohorte.autopilot-control/1` |
| any flow verb that fails, under `--json` | `cohorte.error/1` |

`cohorte.flow-step/1` says where the flow rests: `rest.waiting` (`cp1`, `cp2`, `cp3`, `lead`, `question` — a detached drive's question,
`framing` — a Claude Code session is the lead, `pr`, `lost` — the process driving it died, `elsewhere` — another
process drives it (exit 4), `failed` (exit 1), `nothing`, a phase…), `rest.code` (the exit code), `rest.reason`, and `next` — the command to type next, or null.
`rest.message` (only when `rest.waiting` is `lead`) is what the lead last said, for a tool that shows the conversation: its
plan block removed, at most 8,000 characters — a longer one keeps its end, after `…`, since the question comes last. It is
absent when the lead said nothing, or its run is no longer on disk. Every answer that carries `rest` has it; `ticket list` does not.
`rest.answerAt: "terminal"` (also on the feature's `checkpoint`) marks a CP2 opened for a question or permission
that only a terminal running the feature may answer (a security, irreversible, cost or ship question, a
permission): continuing from a pipe or a page would only ask it again — show the person
`cohorte autopilot <id>` to run in a terminal instead.

A failure under `--json` prints, on stdout:

```json
{ "schema": "cohorte.error/1", "error": { "kind": "person", "message": "…" }, "exit": 5 }
```

`kind` is `usage` (bad arguments), `person` (a person's decision asked of a pipe or an agent), `elsewhere` (another
process drives the feature) or `error`. The message is on stderr too.

## `cohorte watch` — changes as they happen

Instead of polling the reads above every few seconds, a tool can keep one `cohorte watch --json` running. It builds
the same read-only engine (it writes nothing), compares the state every `--interval` ms (default 1000, at least 200)
and prints one JSON line per change, flushed as it goes:

| `type` | When | Fields |
|---|---|---|
| `hello` | first line: the whole state | `projects[]`, `features[]`, `tickets[]`, `waiting[]`, `runs[]`, `talks[]`, `interval` |
| `feature` | a feature appears, changes phase or stage, gets a PR, loses its driver (`phase: removed` when it disappears) | `feature` (`id`, `ticketId`, `title`, `phase`, `checkpoint`, `stage`, `pr`, `driver`, `lost`, `control`), `previous` |
| `checkpoint` | a checkpoint opens or closes | `feature` (its id), `state`: `opened` \| `closed`, `checkpoint` (`kind`, `reason`, `openedAt`) |
| `stage` | a stage starts or ends | `feature`, `stage`, `runId`, `model`, `status`, `costUsd`, `previous` |
| `ticket` | a ticket appears, or one of these fields changes | `ticket` (`id`, `title`, `type`, `status`, and since 1.18 `key`: its key in your tracker or null, `parent`: the id of its epic or null, `priority`, `dependsOn[]`), `previous`: its status before, or null |
| `waiting` | something starts or stops waiting on a person (CP0–CP3, a question, a permission, a PR, a lost driver) | `state`: `added` \| `resolved`, `item` (`kind`, `ref`, `feature`, `title`, `detail`, `at`) |
| `run` | a `cohorte run` starts, one of its tickets changes state, or its orchestrator comes or goes | `run` (`key`, `epic`, `state`, `running`, `orchestrator`: `running` \| `done` \| `cancelled` \| `interrupted` \| `rested` \| `gone` — as in `cohorte.run/1` —, `parallel`, `order`, `tickets[]`: `id`, `state`, `phase`) |
| `talk` | a conversation with the product owner starts or changes; one that is dropped is sent once, `state: dropped` | `talk` (as in `talks[]`, below), `previous`: its state before, or null |
| `error` | a project could not be read this tick (the watch goes on) | `message` |

Every line has `schema`, `type`, `at` and (but `hello`) `project` (`id`, `root`). `--project PATH` watches one
project (the default: the repo you are in); `--all` every registered project. `--once` prints `hello` and exits.
SIGINT / SIGTERM or a closed pipe end it, exit 0. `watch` samples the state: a state that lasts less than
`--interval` (a stage that fails at once, a checkpoint closed within the same second) may not show — the next line
says where things are now, and `hello` / `ticket show --json` give the whole state at any time. Without `--json` the same events are printed one per line for a person.

## Pause, cancel, resume

| Command | What it does | Exit |
|---|---|---|
| `cohorte autopilot <id> --pause` | files a request; the process that drives the feature applies it **when the stage in flight ends** (nothing is lost): the feature rests at CP2, "paused" | 0 (`state`: `requested`, or `applied` if no stage was in flight) · 1 when the feature is not in the autopilot |
| `cohorte autopilot <id> --cancel` | the driver **stops the stage in flight** (within a second) and rests the feature at CP2, "cancelled"; the command waits up to 15 s to report it | 0 (`applied`, or `requested` when no live process drives it — the next one applies it) · 1 as above |
| `cohorte autopilot <id> --resume` | a pause not applied yet is withdrawn (`state`: `withdrawn`); at CP2, it is **CP2 continue** — the same rules: typed at a terminal, or relayed from a pipe with `--note "<the developer's words>"`; `--detach` works | as `checkpoint continue`: 0, 2, 3, 4 · 1 when the feature is not paused |

A request filed and not applied yet shows as `control: {action, at, by}` on `autopilot <id> --status --json` (null
otherwise) and on the feature of `watch` events (a change of it is a `feature` event). The requests are files under
`<data>/control/` (`<data>` = `~/.claude/cohorte-ui`) that only the feature's driver consumes — read them through these, not on disk; a checkpoint
decision clears a stale one. An agent of a cohorte run cannot pause, cancel or resume (exit 5), as it cannot move
the flow. These are not a person's decisions: stopping is always safe, and going on is CP2's continue.

## Exit codes (the flow verbs)

| Code | Meaning |
|---|---|
| 0 | nothing waits on the developer (a PR is open, done, or detached) |
| 1 | error (`cohorte.error/1` under `--json`) |
| 2 | a checkpoint (CP1, CP2, CP3) or the lead waits on the developer |
| 3 | a question was parked: the run stopped and the feature is at CP2 (no terminal to ask it on) |
| 4 | another process (another terminal, a detached drive, a host) is driving this feature |
| 5 | a person's decision — CP0, shipping at CP3, merging, abandoning, a ticket straight to the backlog, take-over — was asked of something that is not a person (no terminal, or an agent of a cohorte run): refused, nothing done |
| 130 | stopped with Ctrl-C or SIGTERM. A foreground driving verb (`autopilot`, `take`, `lead`, `checkpoint`, `merge`, `adopt`) first stops what it runs: a stage of the autopilot in flight rests the feature at CP2 ("stopped from the terminal — continue to resume"), a lead's turn leaves it in framing, an approved ship stays approved for the next drive; `cohorte run` leaves its drives running |

`specs` exits 0; `metrics` exits 0, or 2 on a malformed `--days` / `--since`; `doctor` exits 1 when any check is `bad`.

## The shapes

The schema files are the reference; in short:

- **`cohorte.ticket-list/1`** — `project`, `tracker` (`kind`: `obsidian` | `local`, `dir`, `board`), `provider` (`markdown` | `jira`), `jira` (`project`, `site`; on `ticket list`, when the provider is Jira), `tickets[]` (each a
  ticket plus its `feature` or null), `adoptable[]` (specs written outside the flow: `id`, `title`, `status`,
  `worktree`, `branch`, `ticket`).
- **A ticket** — `id`, `title`, `type` (`epic` | `feature` | `bug` | `tech`), `status` (`discussion`, `validate`,
  `backlog`, `framing`, `building`, `checkpoint`, `pr`, `done`, `rejected`), `requester`, `priority`, `size`, `created`,
  `updated`, `need`, `value`, `criteria[]`, `outOfScope[]`, `notes`, `feedback[]`, `conversation`, `pr`, `parent` (its
  epic), `dependsOn[]`, `key` (its key on the team's tracker, e.g. `COH-12`).
- **A feature** — `id`, `ticketId`, `title`, `phase` (`provisioning` … `done`, `abandoned`, `failed`), `checkpoint`
  (`kind`, `reason`, `openedAt`) or null, `stages[]` (`stage`, `model`, `status`, `costUsd`, `startedAt`, `endedAt`),
  `decisions[]`, `corrections[]`, `pr`, `worktree`, `branch`, `driver` (the process driving it, or absent), `costUsd`.
- **`cohorte.ticket-show/1`** — `ticket`, `feature`.
- **`cohorte.ticket-detail/1`** — `ticket`, `feature`, `detail` (above) or null. **`cohorte.ticket-log/1`** — `ticket`, `run` (`id`, `stage`,
  `running`) or null, `lines[]`. **`cohorte.ticket-diff/1`** — `path`, `state`, `lines[]`, `note`. **`cohorte.ticket-answer/1`** — `answered`, `state`, `feature`.
- **`cohorte.talk/1`** — `talk` (`runId`, `need`, `questions[]` it asked, `dropped`), `tickets[]` it filed.
- **`cohorte.autopilot-status/1`** — `ticket`, `feature`, `waiting[]` (`run`, `stage`, `requestId`, `kind`: `question`
  | `permission`, `what`, `questions`), `denied[]` (`at`, `command`, `stage`: what was refused in a detached drive), `drive` (a detached
  drive: `pid`, `log`, `running`, `tail[]`) or null, `rest`, `control` (a pause or cancel filed, not applied yet) or null.
- **`cohorte.run/1`** — `run`: `key` (the epic id, or the ticket ids), `project`, `epic` or null, `order[]` (the
  dependency order), `parallel`, `state` (`running` | `waiting` — only the developer can move it | `done` |
  `stopped`), `running` and `pid` (a live orchestrator), `paused` (no other ticket starts until `--resume`), `tickets[]` (`id`, `title`, `dependsOn`, `state`:
  `waiting` for a dependency to be merged · `ready` · `running` · `you` (rests on the developer) · `shipped` · `done` ·
  `abandoned` · `failed`; `status` (the tracker's), `phase`, `checkpoint`, `pr`, `worktree`, `drive`, `waitingOn[]`,
  `startedAt`, `startedTick`, `error`, and — once taken — `autonomy`: `decisions` (`total`, `cp0`, `cp1`, `cp2`, `cp3`,
  `merge`, `questions` the decider handed to the developer, `leadReplies`), `permissions` (`asked`, `granted`, `denied`),
  `rounds` (`build`, `buildFailed`, `escalations`, `fix`, `review`, `blocks`), `cost` (`totalUsd`, `byStage`, `topModel`),
  `duration` (`totalMs`, `waitingOnHumanMs`)), `waiting[]` (`kind`: `cp1` `cp2` `cp3` `lead` `question` `merge` `lost`,
  `ticket`, `reason`), `events[]`, `tracker` (`remote`: a remote provider took the statuses, `pushed`, `error`),
  `autonomy` (1.5: `tickets`, `closed`, `totals` — `decisions`, `permissions`, `costUsd`, `durationMs`, `waitingOnHumanMs` —,
  `average` per closed ticket or null, `target`: 4 decisions, 0 permissions), `orchestrator` (who drives the run —
  `state`: `running` | `done` | `cancelled` (`--cancel`) | `interrupted` (Ctrl-C at its terminal) | `rested` (run
  without a terminal: it ended by design) | `gone` (it stayed, and is no longer there though nobody asked: killed, a
  crash, a reboot, its terminal closed); `left`: the tickets it has not started yet; `restart`: the command that starts
  it again, or null; `auto`: a decision on one of its tickets starts it again — `gone`, not paused, `left` > 0); a `checkpoint` may carry `cause`
  (`paused` | `cancelled` | `interrupted` — 1.12: a person or a closed process stopped it, it asks nothing about the work —, `security` | `not-converging` | `environment` | `not-ready` | `conflict` — 1.5.6 —, `out-of-reach`: an item no stage can do, `pr-checks`: a job of the open PR failed — `continue` or
  `correct` starts the fix round that is pushed to the same PR);
  plus `detached` (`pid`, `log`) on `--detach`, `exit` on a run that ended, `action` and `applied[]` on `--pause|--cancel|--resume`. The file behind it is
  `<data>/orchestrations/<project>/<key>.json` — read it through `--status`.
- **`cohorte.specs/1`** — `project`, `specs[]` (`id`, `title`, `status`, `branch`, `file`, `tone`).
- **`cohorte.doctor/1`** — `project`, `versions`, `profile`, `specs`, `checks[]` (`id`, `label`, `status`: `ok` | `warn`
  | `bad` | `skip`, `detail`, `fix`), `summary` (`ok`, `warn`, `bad`, `skip`).
- **`cohorte.metrics/1`** — `generatedAt`, `projectRoot`, `checkouts[]`, `pricesUpdated`, `totals`, `commands[]`, and
  `runs[]` with `--runs`.

## Other formats

`--porcelain` (`specs`, `doctor`) is one record per line with `U+001F` between fields, for shell scripts. 
