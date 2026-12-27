## Verify — "does it actually work", migrations and rollback

The preflight proves the code compiles and its tests pass; the review proves the diff matches
the spec. Neither starts the app, so runtime DoD items (the page renders, the migration rolls
back, the repro is gone) were never ticked by the pipeline. `/cohorte-verify <id>` is that step,
between a `SHIP` verdict and `/cohorte-ship`. It moves no kanban card: the board has no column
for it, and the card stays in Review.

### Configured

Verify applies when `verify.enabled` is not `false` and the profile has
`commands.smoke`, `commands.e2e`, or `commands.dev` **with** `commands.dev_ready` — or
`verify.dev_server.command` with its `ready` (a server nobody probes proves nothing). A spec with `migrations: true` and a `commands.migrate` counts too. Not
configured ⇒ `/cohorte-verify` says so and stops, and `/cohorte-ship` skips its runtime gate
silently.

### The script

`node <core>/pipeline/scripts/verify-run.cjs run <id> …` takes every
command as an argument, exactly as the profile spells it, and handles the process work:

- It starts `commands.dev` in its own process group and probes `commands.dev_ready` (a URL that
  answers 2xx/3xx, or a command that exits 0).
- It runs the checks under timeouts, in order: `smoke`, `smoke:<surface>`, `e2e`.
- When a local Playwright CLI resolves, it takes the screenshots.
- It **always stops the server**, on every exit path (stale groups from a SIGKILLed run are
  reaped by `verify-run.cjs stop <id>` or by the next run — only groups the script itself started:
  each recorded group leader carries a per-run marker it checks before signalling, so a pid
  written into the list by anyone else is refused, kept in the list, and never reported as stopped: `stop` exits 1).
- It refuses when the ready probe already answers before the start, because that is someone
  else's server.
- It never touches git: no checkout, commit, push or merge.

The lead never starts, probes or kills a process by hand. Run the call with the tool's timeout at
600000 ms. The script's own `--deadline` (540 s) sits below that, so the deadline fires before the
tool timeout. That deadline covers the WHOLE run — migrations, the server start, every check — and no
profile key sets it: each check gets `min(verify.check_timeout_seconds, what is left of the 540 s)`. A check
reported `timed out after <N>s` with N below its own limit, or `run deadline reached before it started`, ran
out of the run's window, not of its own: the suite does not fit one verify run. Say that to the developer
as a profile matter (a shorter `commands.e2e`, e.g. a smoke subset) — it is not evidence that the code is broken.

### The gate

The hook only sees `verify-run.cjs …`, so the script asks
the project's gate (`cohorte-gate.py`, in `--check` mode) about each command before it runs any of them:

- `deny` ⇒ that check is recorded `SKIPPED` and never run.
- `ask`, or `defer` (no gate rule matched, and the command is neither the profile's own nor
  covered by a `permissions.allow` rule) ⇒ exit 4 and nothing is started. The lead shows the human
  the list and re-runs with `--confirmed` only after a yes in this session. `--confirmed` never
  overrides a deny, and the hook still judges the call on its own.

The profile's own commands, passed as the profile spells them, need no confirmation.

A `commands.migrate_down` that sits in `gate.deny` (`migration:rollback` usually does) is never
verified. To let the pipeline check rollbacks on the dev DB, move it to `gate.ask`.

### Databases — dev only, never shared

`commands.migrate` runs before the app starts in two cases only: the spec says `migrations: true`, or the worktree has
a database of its own (below) — a new one is empty, one that has lived is behind the default branch. Any other database
is used as it is. In the second case the ticket declares no migration, so a failing one is no defect of it: the check is
`SKIPPED` with its reason (`--migrate-optional`), nothing runs on that database, and no fix starts.
When `verify.db` is not set and the database URL (the environment, the worktree's env files) names another machine,
only a ticket that declares a migration applies one: set `verify.db: local` if that database is really yours.
When the spec says `migrations: true` and `commands.migrate_down` is set, the script then
runs down followed by `migrate` again, as one `rollback` check. `verify.db: shared` (a team DB,
staging) refuses every migration unless `isolation.db_per_worktree` is true **and** the run is in a
feature worktree that `new-feature.cjs` registered (a row in `isolation.registry` for the branch's
last path segment), which has its own `<name>_<id>` DB. A bare `git worktree add` shares the main
checkout's database and is refused. The refusal is decided in the script,
and the run is then `SKIPPED`. No command ever targets a production database: the pipeline holds no
credentials for one, and the lead never edits an `.env` to point elsewhere.

### The ticket's dev server, port and log (COH-52)

```yaml
verify:
  dev_server: { command: "pnpm dev --port {port}", ready: "http://localhost:{port}/", port: 5180 }
  e2e_env: { MY_E2E_MAIL_LOG: "{log}", MY_E2E_PORT: "{port}" }
  surfaces:
    web: { base_url: "http://localhost:{port}", paths: [/login], routes: "apps/web/src/routes/{route}.tsx" }
local_env:
  - path: apps/api/.dev.vars
    vars: { DEV_LOGIN: "1", MAIL_TRANSPORT: log, SESSION_SECRET: "{random}" }
```

- `verify-run.cjs --port-from <n>` takes the first free port from `n` as `{port}`, in every command, URL and
  `--env` value (the engine gives each ticket its own starting point, so parallel verifies never meet).
- `--env KEY=value` is exported to the dev server and the checks; `{log}` is the dev server's log
  (`specs/reports/<id>.verify/dev.log`, absolute) — where a `MAIL_TRANSPORT=log` server writes the e-mails an e2e
  reads. Only a variable `verify.e2e_env` declares is accepted, with the value declared (in the synced
  `.claude/profile.json`): a variable can make a program run anything, so the script and the gate refuse any other. The
  gate asks about one put in front of the call (`KEY=value node …/verify-run.cjs …`) by the same rule.
- A command the profile leaves empty is nothing to run: its check is `SKIPPED` and says so, never a failure.
- `local_env`: the files a dev server needs and nobody commits. The engine writes each one where it is missing —
  the main checkout from the template (`{random}` is a fresh 32-byte secret), each worktree a copy of the main
  checkout's — and keeps it out of git (`.git/info/exclude`). A file that exists is never rewritten.
- A declared `commands.e2e` always runs, and a failing e2e is a FAIL. A PASS without an e2e check, when the
  profile declares one, is INCOMPLETE for the autopilot: verify runs again, twice is a CP2.
- Screenshots: the routes the diff touched (`routes`, a file pattern whose `{route}` part becomes the URL:
  `_layout` folders, `(groups)`, `index`/`route`/`page` dropped, dynamic `$id`/`[id]` left out), the routes the
  design brief names in backticks, else `paths` — at 360 px and desktop. The e2e PASS and every route captured add
  a `mobile` check PASS, which proves the `· runtime: mobile` DoD item (and the bare mobile-first one).

### Ports

The profile's URLs name the main checkout's ports. In a feature worktree,
substitute the slot's port (`isolation.port_base.<x>` + the slot from `.worktrees/slots.tsv`) in
`dev_ready`, `smoke` and `base_url`. Otherwise the probe can hit the main checkout's app, which the
script reports as "already answering".

### verify.json

`specs/reports/<id>.verify.json` is the machine verdict, overwritten with an `incomplete` FAIL at
the start of every run:
`{id, phase, ts, verdict: PASS|FAIL|SKIPPED, reason, head, digest_base, digest, digest_after, checks: [{name, status, exit, seconds, cmd, log, note}], evidence: [paths]}`.
- Any check FAIL ⇒ the verdict is `FAIL`. Otherwise one PASS ⇒ `PASS`. Otherwise `SKIPPED`.
- `digest` is `feature-diff.cjs --base <reviewed_base> --digest` of the verified tree.
- A check that changes it (a file written outside `specs/` and `.claude/` that is not gitignored)
  adds a `tree` FAIL. Point outputs at `$VERIFY_ARTIFACTS` instead.
- `<id>.verify.md` is the human copy. Logs and screenshots go in `specs/reports/<id>.verify/`,
  which is a gitignored buffer.

### DoD — runtime items only, evidence or nothing

A DoD line that only a running app can prove
carries a trailing `· runtime: <check>` tag. Verify ticks it only when every check named `<check>`
or `<check>:…` exists with `PASS`, and it appends the line plus its evidence path under `## DoD` in
`<id>.verify.md`. Under the autopilot the engine ticks them itself when the verify stage ends (COH-52), and the
mobile-first line — `· runtime: mobile`, or bare — once the `mobile` check passed. Any other bare `· runtime`
("looks right") is never auto-ticked. A
screenshot shows that the page rendered, not that it is correct, so it is listed as evidence for a
human. Verify never ticks an untagged item and never unticks one.

### Why a criterion is not proven (1.10)

`specs/reports/<id>.unproven.json` is written by `/cohorte-verify` beside `verify.json`, on every run:
`{id, ts, unproven: [{item, why, out_of_reach}]}` — one entry per DoD line still open, `item` being that line verbatim, `why`
one plain sentence, `out_of_reach` (optional) the item no stage could do that it rests on. `cohorte ui` shows it when the
ticket is ready to ship.
- It is read only while it is at least as recent as `verify.json`; `verify.json` itself is the script's, never edited.
- No file (a verify before 1.10, or none configured), or no entry for a line: the screen says what is on record — the
  note of the check the line names, or what its tag means — else "no reason was recorded". It never makes one up.

### Ship

| verify.json | ship |
| --- | --- |
| not configured (above) | silent, no gate |
| `FAIL`, fresh or stale | **blocks** until a newer run overwrites it |
| `PASS` with `digest` = spec `reviewed_digest` | proceeds |
| absent, `SKIPPED`, or stale `PASS` | asks: "not verified at runtime — ship anyway?" |

### Migrations

`/cohorte-spec` sets `migrations: true` when §4 adds or changes a
migration, or when the contract changes what is persisted. It then fills `## Rollback` with three
lines: what to revert, the data implications (a dropped column's values do not come back), and the
exact down step. A missing `migrations:` key means `false`, for legacy specs. `verify-run.cjs
rollback-check specs/<id>.md` exits 1 when `migrations: true` and `## Rollback` holds only template
stubs. `/cohorte-spec` runs it before freezing, and `/cohorte-ship` refuses on it.
