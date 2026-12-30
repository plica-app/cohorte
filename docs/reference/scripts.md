# Shipped scripts

Installed to `<core>/pipeline/scripts/`, i.e. `~/.claude/cohorte/pipeline/scripts/`. Two families:
**shipped scripts** used as-is by the commands, and **templates** rendered per project by
`/cohorte-setup`. Callers act on each script's exit code; `/cohorte-check` check 1 is what catches a
half-copied core.

The shipped scripts are Node files, the same on macOS, Linux and Windows, and need nothing but Node and git:
no bash, no Git Bash. They are always called through `node`:

```sh
node ~/.claude/cohorte/pipeline/scripts/<name>.cjs …
```

They share the helpers of `pipeline/scripts/lib/`. An exit code means the same everywhere: `0` yes, `1` no (a red
check, a condition that fails), `2` nothing was done (a wrong call, or a command of the profile that was refused);
the codes above 2 are each script's own.

`nohup` does not keep a script alive when the terminal closes (exit 129): Node resets the signal `nohup` ignores, and the
script cannot tell; start it in `tmux`, or with `setsid` on Linux.

### The `.sh` names {#sh-wrappers}

Up to 1.12.0 seven of them were shell scripts (`preflight.sh`, `feature-diff.sh`, `ship-check.sh`,
`verify-run.sh`, `kanban-move.sh`, `phase-clock.sh`, `journal-count.sh`). Those names are still installed, for
**one version**: each is a small wrapper that runs the `.cjs` beside it with the same arguments, on macOS and
Linux, called through a symlink too. They keep alive the surface agents rendered into a project before the change, and a stage that was running
while cohorte was updated. `cohorte sync` and `cohorte doctor` name the agents that still call them, which
`/cohorte-update` renders again, and the commands of your profile that do, with the line to write.

### How your commands are run {#commands}

`preflight.cjs` and `verify-run.cjs` run the commands of your profile (`commands.*`, `verify.*`). The rule: a command
runs **exactly as `bash -o pipefail -c` would run it**, with the same arguments, environment, folder and exit code.
Never "nearly": `git diff --check -- src/{a,b}` with the braces left as they are would check two folders that do not
exist, and pass.

- A command written with what the table below lists needs no shell: it works on every OS. It is started directly, except
  that on macOS and Linux bash runs it when it holds a pipe, or when `BASH_ENV` is set.
- Any other command needs a shell. **On macOS and Linux it is handed to bash**, with the same timeouts and the same
  clean-up. **On Windows, or on a machine without bash, it is refused** before anything runs. A Git Bash that happens to
  be installed is not used: every Windows machine gives the same answer.

Without bash, one limit on a pipe: on Linux, a program there cannot open its end of it by name (`/dev/stdin`,
`/dev/stdout`, `/proc/self/fd/0`). It fails, and the check is red; let it read its standard input instead (`cat`, `cat -`).

`cohorte doctor` lists the commands of the second kind (row *Profile commands*), with the line to write. On macOS and
Linux that is information; without bash it is a warning. For a profile that works on every OS, a command may use:

| written | meaning |
| --- | --- |
| words, `'…'` and `"…"` quotes, `\` escapes | the program and its arguments |
| `KEY=value cmd` | a variable for that command (`*` and `?` in the value are text) |
| `$NAME`, `${NAME}`, a leading `~/` | the environment (`$PWD` follows a `cd`), the home folder |
| `a && b`, `cd <dir> && cmd` | the next command runs when the one before passed; what `a` leaves running is there for `b`, and is stopped at the end of the line |
| `echo`, `true`, `false`, `:` | the same on every OS |
| `a \| b`, `2>&1` | a pipe, always with pipefail: a red `a` stays red |
| `set -o pipefail; …` in front | accepted, and not needed here |

On Windows, what a check that passed leaves running is **not** stopped (a tree is found there through its first process,
which has ended): end your checks with nothing in the background. A check that times out or is interrupted is stopped with all it
started, as on macOS and Linux.

What needs a shell:

- `;`, `||`, `&`, `>`, `<`, `( )`, `$( )`, backticks, an unquoted `*` or `?`, a line break;
- braces a shell expands, `{a,b}` and `{1..3}` (`{port}` and `{log}` are plain text, and stay);
- an unquoted `$NAME` whose value holds a blank or a glob character: a shell makes several words of it;
- a variable the shell keeps itself (`$UID`, `$RANDOM`, `$PPID`…), and `~` other than a leading `~/`;
- every other builtin, `export`, `source`, `ulimit`, `umask`, `pushd`, and `test`, `printf`, `pwd` too: the program of
  that name, where there is one, is not the same.

A script of yours without its `#!` line is run by bash too, and is exit 126 without it. Where a command is refused, the
script exits 2, names the command and the reason, and prints the line to write instead when there is a mechanical one:

| you had | write |
| --- | --- |
| `pnpm lint; pnpm test` | `pnpm lint && pnpm test` |
| `eslint src/**/*.ts` | `eslint 'src/**/*.ts'` |
| `pnpm test > /dev/null` | `pnpm test` (the output goes to the report, not to an agent) |
| `export CI=1 && pnpm test` | `CI=1 pnpm test` |
| `git diff --check -- src/{a,b}` | `git diff --check -- src/a src/b` |
| `eslint $FILES` | `eslint "$FILES"` for one file; the names themselves for a list |
| `CACHE=~/c pnpm test` | `CACHE="$HOME"/c pnpm test` |
| `curl -sf http://localhost:3000/health?full=1` | the same with the URL in quotes |
| `a \|\| b`, `if …`, `$(…)` | a script of the project the profile calls: `npm run check`, `node scripts/check.mjs` |

`cohorte doctor` reads the whole profile this way, with the environment of the terminal it runs in (row *Profile
commands*).

On Windows, a `.cmd` that npm or pnpm wrote for a package (`vitest.cmd`, `claude.cmd`) is seen through: the program
behind it is started, and its arguments arrive as they are. The other `.cmd` files (`npm.cmd` itself, `pnpm.cmd` from an
installer) outside `node_modules/.bin` do not get an argument that holds a double quote together with one of
`& | < > ^ % ( )`: cmd.exe could read what follows the quote as a command. The check is red and says so; put such a
command in a script.

## `preflight.cjs` — the deterministic phase gate

```sh
node <core>/pipeline/scripts/preflight.cjs <report-file> "<cmd>" ["<cmd>"...]
```

Runs each command ([how](#commands)), all output appended to `<report-file>` (the bulk never enters
any agent's context). The report must be inside the checkout, its main checkout or the temp folder, and not in `.git`. Every command is read first: one that is refused ⇒ exit 2, nothing run, no stamp. First failure ⇒ prints its exit status, the signal when it was killed, and the last 40 lines of the report raw to stderr, exit
1 — the caller (**`/cohorte-review` §0, the workflow preflight phases**) must stop there
and spawn no agents. All green, but files of the checkout changed meanwhile (an edit, or a check that writes) ⇒ exit 2, the
files named, no stamp: run it once more, and if it says so again give that check its form that only checks. All green ⇒ writes `<state>/preflight.ok` (`<epoch> <HEAD sha> <tree digest>`), the stamp
the gate (`.claude/hooks/cohorte-gate.py`) checks before letting review dispatches through. It is a
**local, gitignored** file —
never commit it (see [gate.md](gate.md#the-preflight-phase-gate)).

## `feature-diff.cjs` — what the feature changed

The one way every phase computes a feature's diff (review staging, the implementer's self-check, the
freshness digest `/cohorte-ship` recomputes, the review workflow):

```sh
node <core>/pipeline/scripts/feature-diff.cjs --default main --numstat      # changed files, full paths
node <core>/pipeline/scripts/feature-diff.cjs --default main --patch --out specs/reports/x.api.diff -- apps/api
node <core>/pipeline/scripts/feature-diff.cjs --default main --digest       # the freshness stamp
```

It diffs a **throwaway index** — so untracked files (every new module a feature adds) are
included and your real index is never touched — against the **merge-base** with the default
branch (local or `origin/`, whichever is newer), so commits landing on `main` meanwhile never show up
as deletions. `.claude/` and `specs/` are excluded. A changed file that git was told not to look at
(`assume-unchanged`, `skip-worktree`) is named on stderr and left out, as a commit leaves it out; `--digest` counts it. A submodule shows as the commit it is on;
`--digest` also counts what it holds uncommitted. Exit 3 means the base could not be resolved;
callers stop rather than fall back to a plain `git diff`.

## `secret-scan.cjs` — a secret scan of the feature only {#secret-scan}

```sh
node <core>/pipeline/scripts/secret-scan.cjs <gitleaks|trufflehog> --default main
```

The line to put in `commands.security` when one of the two scanners is installed. It takes the feature's patch from
`feature-diff.cjs` (untracked files included, and `.claude/` and `specs/`, which are committed too), keeps the **added** lines only — a feature that removes a secret does
not fail — and hands them to the scanner on its stdin. Clean ⇒ exit 0 and the patch is deleted. A hit ⇒ the
scanner's own exit code, and `specs/reports/security-scan.patch` and `.patch.added` stay so the hit can be found.
Exit 2 when nothing was scanned (no scanner on PATH, no base branch) or trufflehog logged an error: never a pass.
What was not scanned is named in a `secret-scan: note — …` line: an image, a git repository inside yours, a file its
`filter=` stores in another form, a changed file git was told not to look at. What trufflehog finds and does not hold
for live is counted in one line, and is no failure.

It takes no other option of the scanner: the script runs without a prompt, and those options write files or turn a leak
green. Rules of your own go in `.gitleaks.toml` at the top of the checkout, which gitleaks reads by itself.

It replaces the shell line cohorte used to document (`P=specs/reports/security-scan.patch; …`). A profile that still
has that line word for word keeps its scan for this version: `preflight.cjs` runs `secret-scan.cjs` in its place and
says what to write.

## `ship-check.cjs` — the ship conditions, in code {#ship-check}

```sh
node <core>/pipeline/scripts/ship-check.cjs <id> [--json] [--confirmed verify,dod] [--no-stamp]
```

What `/cohorte-ship` §1 and the `cohorte-release` agent run before anything leaves the machine. Run
from the feature's checkout, it reads every condition from files and names each one that fails:

| check | passes when |
| --- | --- |
| `spec` | `specs/<id>.md` exists and is not `merged`/`abandoned` |
| `branch` | HEAD is `<prefix><id>` (`vcs.patch_branch_prefix` for `kind: patch`, else `vcs.feature_branch_prefix`), not the default branch |
| `conflicts` | (1.5.6, COH-53) no merge in progress, no unmerged file, no `<<<<<<<` / `>>>>>>>` line in a file the feature changed |
| `verdict` | `specs/reports/<id>.verdict.json`: `SHIP`, no `aborted`, `unreviewed` = `[]`, `severity.HIGH` = `severity.MEDIUM` = 0 |
| `stamp` | the spec carries `reviewed_base` and `reviewed_digest` |
| `freshness` | `feature-diff.cjs --base <reviewed_base> --digest` = `reviewed_digest` (the release note left out) |
| `readiness` | `specs/reports/<id>.readiness.json` is `READY` or `RESERVATIONS` (skipped for `kind: refactor`) |
| `preflight` | `.claude/preflight.ok` holds this tree's content digest (skipped when `gate-config.json` turns the preflight off) |
| `hidden-edits` | only shown (`skip`) when a changed file is `assume-unchanged` or `skip-worktree`: the checks saw it, no commit holds it |
| `submodule-edits` | only shown (`skip`) when a submodule holds work not committed there: the checks saw it, what ships does not hold it. Commit and push inside the submodule, then record its new commit |
| `rollback` | `verify-run.cjs rollback-check` (a `migrations: true` spec has a filled `## Rollback`) |
| `verify` | runtime gate configured ⇒ `verify.json` not `FAIL`; a `PASS` on `reviewed_digest`, or the human's yes (`--confirmed verify`) for absent / `SKIPPED` / stale |
| `dod` | every DoD box ticked, or the human's yes (`--confirmed dod`); items tagged `· pr-checks` / `· post-merge` are named by `later-dod` (skip) and never asked about |

Exit **0** all hold · **1** a condition fails (nothing waives it) · **3** only the human's questions
are left (`confirm`) · **2** usage / not a git checkout. `--json` prints
`{"schema": "cohorte.ship-check/1", id, ok, exit, branch, checks: [{name, status, detail}], missing: [...], stamp}`,
`status` being `pass` · `fail` · `confirm` · `skip`.

On exit 0 it writes `.claude/ship.ok` (`<epoch> <id> <branch> <tree digest>` — the digest
`preflight.cjs` computes, `.claude/` and `specs/` left out; local and gitignored). The gate checks it
before a `git push` or `gh pr create` of a branch that has a spec: the pushed commit's tree must be
the tree that passed (see [gate.md](gate.md#a-feature-branch-is-pushed-once-ship-check-passed)).
A failing run deletes a stale stamp. `--confirmed` records an answer the human gave in the
session; it is the lead's to pass, like `verify-run.cjs --confirmed`.

## `verify-run.cjs` — the runtime check behind `/cohorte-verify`

Owns everything a prompt must not improvise about processes: starts `commands.dev` in its own process
group, waits for `commands.dev_ready` (a URL or a probe), runs the smoke / e2e checks under timeouts,
optionally screenshots (a local Playwright only), runs migrations up — and down-then-up when
`commands.migrate_down` is set — **only on a dev database** (`verify.db: shared` is refused unless the
worktree has its own DB; with `--migrate-optional`, for a ticket that declares no migration, a failing one is `SKIPPED` with its reason and nothing runs on that database), and **stops the server on every exit path**. Writes
`specs/reports/<id>.verify.json` (`PASS`/`FAIL`/`SKIPPED`, checks, evidence, the digest of the tree it
verified — `/cohorte-ship` compares it). Every command it is handed is read first
([how](#commands)) — one that is refused ⇒ exit 2, a `FAIL` report, nothing started — then judged by the gate; the
gate also inspects its arguments directly, so a denied command never runs, and one that is not the
profile's own (or covered by a `permissions.allow` rule) needs the human's yes. `verify-run.cjs stop <id>`
reaps a server a killed run left behind (only process groups it started itself, one left by the `.sh` of the version
before included). A pid it did not start is refused: it stays in the list while it lives, is named as *not stopped*,
and the exit code is 1. It never writes inside the cohorte install or outside the checkout and the temp folder
(`--out` there is refused); `rollback-check <spec>` exits 1 when `migrations: true` and
`## Rollback` is empty.

1.5.6 (COH-52): `--port-from <n>` takes the first free port from `n` as `{port}` in every command, URL and `--env`
value; `--env KEY=value` (repeatable) is exported to the dev server and the checks, with `{port}` and `{log}` (the dev
server's log) substituted — how an e2e finds the e-mails a `MAIL_TRANSPORT=log` server wrote. **`--env`
takes only what `verify.e2e_env` of the project's `.claude/profile.json` declares, with the value declared there**
(`{port}` and `{log}` may already be replaced): a variable can make a program run anything
(`MAKEFLAGS=--eval=…`). The gate applies the same rule. Another variable goes in `PIPELINE.md`, then `cohorte sync`, or
in front of the command itself. A command that uses `{log}` is refused when the path of the log holds a character a
shell acts on: write `"{log}"` in double quotes. Screenshots are taken at
360 px and 1280 px; with the e2e PASS and every route captured, a `mobile` check PASS is added. A PASS with checks
skipped says so in its `reason`: `not checked: screenshot:web/, mobile`.

A `commands.dev_ready` that is a URL is ready when it answers below 400; when it never is, the report says what it
answered last. Over `https`, any certificate is accepted when the host is this machine (`localhost`, a name that leads
to `127.0.0.1`): the probe asks whether the app is up. On another host the certificate is verified, by Node's own list of
authorities and not the system's: for one signed by an authority of yours, set `NODE_EXTRA_CA_CERTS` to its file in
the environment cohorte runs in.

An empty command is nothing to run. `--check "smoke="` when the profile has no `commands.smoke` is `SKIPPED`
(`nothing to run: the profile has no commands.smoke`), and an empty `--dev`, `--ready`, `--migrate` or `--migrate-down` is as if
not given. When the profile does have that command, or knows no check of that name, the empty one is a mistake in the call: exit 2.

Exit: `0` PASS · `1` FAIL · `2` usage, or a command that needs a shell where there is no bash (nothing was started) · `3` SKIPPED (nothing verified) · `4` needs the human's confirmation.

## `phase-clock.cjs` — a phase's start and its metrics line

```sh
node <core>/pipeline/scripts/phase-clock.cjs start   <feature-id> <phase>
node <core>/pipeline/scripts/phase-clock.cjs metrics <feature-id> <phase> <surface>=<result> … [--tokens <n>] [--since <epoch>]
node <core>/pipeline/scripts/phase-clock.cjs seal    <feature-id>
node <core>/pipeline/scripts/phase-clock.cjs clear   <feature-id>
node <core>/pipeline/scripts/phase-clock.cjs fingerprint ['<blocking item>' ...]
node <core>/pipeline/scripts/phase-clock.cjs now
```

`start` writes the current epoch to `specs/reports/<feature-id>.<phase>.start` and prints it; `metrics` appends one
line to the main checkout's `.claude/pipeline-metrics.jsonl` — one plain command each, so no agent improvises the
clock arithmetic. `fingerprint` prints the `fingerprint` of the review's `verdict.json`: the first 16 hex chars of
sha256 over the blocking items, sorted, one per line (an empty line for an empty list).
`seal` writes that fingerprint and the date (`ts`) into the `specs/reports/<feature-id>.verdict.json` just written; `now`
prints such a date. `clear` removes a merged feature's reports. The surfaces may still be one JSON object
(`'{"backend":"ok"}'`), except in Windows PowerShell 5.1, which takes the double quotes out of a program's argument.

## `journal-count.cjs` — the journal's motifs, for `/cohorte-learn`

```sh
node <core>/pipeline/scripts/journal-count.cjs <file-or-dir>...
```

Counts the learning journal's entries in the files given and the `*.md` directly inside each directory
(`specs/journal/`, `.claude/journal/` before 1.5.2, and the committed `specs/_journal/`); a missing path is skipped.
Prints one `motif` line per motif (`features=`, `entries=`, `blocking=`, `candidate=yes|no`, `violated=<ids>`) and one
`rule` line per convention cited as violated despite existing.

## `kanban-move.cjs` — board updates outside agent context

```sh
node <core>/pipeline/scripts/kanban-move.cjs auto <feature_id> <stage> [--pr <num>] [--title <title>] [--project <name>] [--profile <path>]
node <core>/pipeline/scripts/kanban-move.cjs <board.md> <feature_id> <column> [--pr <num>] [--title <title>]
node <core>/pipeline/scripts/kanban-move.cjs --check [--project <name>] [--profile <path>]
```

Moves (or creates) the `#<feature_id>` card under the target `## <column>` heading — find,
dedupe (keeps the first), sub-notes carried along, the `%% kanban:settings %%` block preserved,
`— PR #<num>` appended with `--pr`. Exists so no agent ever reads a whole board (which grows
with every feature ever tracked) into context.

**`auto` resolves the board itself** — `name` from `PIPELINE.md`, then `kanban.enabled` /
`obsidian.vault_path` / `boards[name]` from `~/.claude/cohorte.config.yaml` (override with
`COHORTE_CONFIG`; skip the profile with `--project <name>`, or read another one with `--profile <path>`) — and maps a **stage key** (`ideas`,
`brainstorm`, `spec`, `ready`, `building`, `review`, `fix`, `ship`, `shipped`) to that board's
heading via `boards[name].columns` → `kanban.columns` → the built-in default. An explicit board
path and a literal heading still work; outside the checkout the file must be a Kanban board (`kanban-plugin:` in its
front matter), or the one the config gives this project.

When nothing resolves it prints `kanban: <reason>` — naming the missing link — and exits **0**. A
board that *is* configured but can't be moved is loud instead: exit 2 usage, exit 3 unknown column or an
explicit `<board.md>` that does not exist, exit 4 the board stayed locked by another move for ~30 s (moves
on one board are serialized — retry). Callers report which line they got; none of them may infer "no board" on
their own. `--check` does the resolution and nothing else, which is what `/cohorte-check` and
`/cohorte-update` use to tell "not configured" from "configured and broken".

## `new-feature.cjs` / `remove-feature.cjs` — worktree isolation (templates)

Shipped as `.template` files; `/cohorte-setup` renders them to `scripts/` in your repo, where you commit them. A rendered
file holds what is yours — the `__TOKENS__` (project slug, DB pattern, port bases, branch prefix, install/dev/migrate
commands) and the stanzas (per-surface env, database create and drop, in JavaScript). The rest is
`scripts/lib/isolation.cjs` of the core installed on the machine (`$CLAUDE_CONFIG_DIR/cohorte`, else `~/.claude/cohorte`), so
a fix arrives with `cohorte update`. Without a core that has it, the script says so and exits 3.

- `node scripts/new-feature.cjs <id>` — creates the sibling worktree `../<slug>-<id>` on branch
  `<prefix><id>`, assigns the next free slot in `.worktrees/slots.tsv`, carries the uncommitted `<id>.*` files, creates the
  local env files from their committed examples, writes the env with `port_base + slot`, creates the per-feature
  DB (when `db_per_worktree`) and runs the install command. It prints the migrate and dev commands to run there.
- `node scripts/remove-feature.cjs <id> [--drop-db]` — removes the worktree, deletes the merged branch, frees
  the slot; keeps the DB unless `--drop-db`.

Exit codes: 0 done · 1 usage, or it cannot be done · 2 an id that is not kebab-case, or a command this machine cannot run
(the install command is checked before anything is created) · 3 no core · else the code of the git or project command that
failed. The commands run as the profile's others do ([Profile commands](#commands)): no shell in the subset, bash for the
rest on macOS and Linux, refused on Windows.

A project set up when these were bash scripts has `scripts/new-feature.sh` / `remove-feature.sh`. They still run on macOS
and Linux, from the terminal and from the flow; `cohorte doctor` warns about them, and on Windows `cohorte take` refuses
them. `/cohorte-update` renders them again.

## Repo-side helpers (not installed)

`npm test` runs the suites below (`node scripts/test-all.mjs --list` names them all, in order; `--only a,b` runs a few, `--except a,b` all but those, `--part 1` and `--part 2` the two halves CI runs as separate jobs on each runner); CI runs them on Linux, macOS and Windows across
Node 20–24 and Python 3.9–3.13.

- `scripts/validate-core.mjs` — the structural validator for the core itself: command/agent
  frontmatter + model pins, template placeholders, cross-references, the no-telemetry ratchet,
  installer coverage of every shipped script, packaging negations,
  and workflow-script invariants (parses each `core/workflows/*.js` exactly as the runtime does —
  async body wrap — plus meta literal, `cohorte-profile-reader` phase 0, no `Date.now()`).
- `scripts/test-install.mjs` — installer and project-wiring tests (`bin/cli.js`, `lib/install.js`,
  `lib/project.js`), run through the real CLI in a scratch `CLAUDE_CONFIG_DIR` + `HOME`. Every
  assertion is a postcondition on disk, and several pin regressions that once shipped: install deleting a user's
  own `~/.claude/commands/review.md`, an unparseable `settings.json` being replaced, any hook
  ending in `gate.py` being treated as ours, no uninstall.
- `scripts/test-gate-launcher.mjs` — `hooks/gate.cjs`, which starts the gate: the Python it picks and those it must not
  (a stub, an old one, one inside the project), and a refusal for every way the gate can fail to answer.
- `scripts/ci/claude-gate-contract.mjs` — the gate under the real `claude -p`, against a Messages API played on
  127.0.0.1 (no key, no model call), in a synced project: what the gate refuses did not run, a missing Python or a
  missing launcher blocks the call. `ci-claude-gate.yml` runs it on Ubuntu and on Windows with and without Git Bash.
- `scripts/test-gate.mjs` — **behavioural** tests for `hooks/gate.py`, driving its real
  stdin→stdout contract with PreToolUse payloads: the deny/ask tiers, chained-command splitting
  (`&&`, `;`, `|`, `||`, newlines), branch-conditional gating resolved at the *payload's* cwd,
  the `bypassPermissions` ask⇒deny escalation, config robustness (an invalid config ⇒ every command asks, the floor still denies),
  the preflight phase gate (missing/stale/digest-mismatch/unreadable stamp), and worktree-aware HEAD
  matching. The gate is the only component that can block a user's command; `py_compile` proves
  only that it parses. Each section runs in a process of its own, several at a time; the ones that time the gate run alone
  at the end. `--list` numbers the sections, `--section <n>` runs one.
- `scripts/test-gate-powershell.mjs` — the same gate on PowerShell calls: the cases of
  `gate-powershell-cases.txt` (forced pushes, writes on the gate's files, what cannot be read, ordinary commands), a run's
  grants, ownership, long repeats of each token, and `gate-powershell-values.txt`: what PowerShell gives for a text, which
  the gate must find too or say it does not know. `scripts/test-gate-powershell-fuzz.mjs` compares the gate's PowerShell
  parser with PowerShell's own on generated texts (parsed, never run; `--n`, `--seed`; skipped without `pwsh`).
  `scripts/test-gate-powershell-run.mjs` runs generated harmless snippets in PowerShell (`pwsh`, and 5.1 on Windows), where
  a stand-in program notes its arguments, and compares those with what the gate says they are.
- `scripts/test-lib.mjs` — tests for `lib/*.js`, the shipped code behind `cohorte doctor` and
  `cohorte specs`: the block-YAML parser (against the real `PIPELINE.template.md` and real-world
  profile shapes — indentless lists, `- db:wipe` staying a string, block scalars) and the JS port
  of `/cohorte-check` (each check green, then each one made to fail).
- `scripts/test-prompts.mjs` — every command line the prompts give reads the same in bash and in PowerShell: constructs only
  one of them has are refused (the exceptions carry their reason), and each PowerShell of the machine must pass the
  arguments a POSIX shell passes.
- `scripts/test-workflows.mjs` — **behavioural** tests for `core/workflows/*.js`: runs each script
  with stub agents and asserts the returned verdict object. Structural checks cannot see verdict
  logic, and one failure mode needs exactly this — `agent()` returns `null` when a subagent dies,
  so a crashed reviewer yields zero findings, indistinguishable from a clean surface.
  `review.js` scored that as `SHIP` until this test existed.
- `scripts/test-isolation.mjs` — the two isolation templates, rendered and run in throwaway repositories, on every OS.
- One suite per shipped script, on every OS: `test-preflight`, `test-feature-diff`, `test-secret-scan`,
  `test-ship-check`, `test-verify-run`, `test-kanban-move`, `test-phase-clock`, `test-journal-count`; then
  `test-portable` (what they share: commands without a shell, process trees, locks, paths), `test-profile-commands`
  (what a command may use, and that every suggested rewrite does what the original did), `test-reader-fuzz` (generated
  commands, each run here and by bash: always the same result; macOS and Linux — `--n 20000 --seed 7` for a longer
  run), `test-sh-wrappers` (the
  deprecated `.sh` names, macOS and Linux) and `test-ci-scripts` (`scripts/ci/*.sh`, Linux and macOS).
- `scripts/test-kanban-move.mjs` — behavioural tests for `kanban-move.cjs`, the board mirror's only
  writer: what resolves, what refuses to resolve, and that a refusal *says why* on stdout instead
  of exiting quietly.
- `scripts/test-metrics.mjs` — end-to-end checks for `scripts/metrics/collect.mjs` against a
  synthetic transcript: repeated `usage` lines, a mid-command task notification, subagent spend,
  synthetic harness messages, the cache-tier pricing arithmetic.
- `.github/workflows/ci.yml` — the suites above on the OS × Node × Python matrix, plus a
  package-contents job: `install.sh` parses and installs the checkout, and the tarball carries no
  bytecode and no test suite.
- `.github/workflows/publish.yml` — runs only after CI succeeded on `main`: re-runs the suites,
  requires a CHANGELOG entry for the new version, skips a version already on the registry, then
  waits for a maintainer's approval (the `npm-publish` environment) before `npm publish
  --provenance` (token-less OIDC trusted publishing; `next` dist-tag for a pre-release), the
  `vX.Y.Z` tag and the GitHub release.

### `scripts/build-gate.mjs` — builds the gate from its modules

```sh
node scripts/build-gate.mjs           # write core/hooks/gate.py
node scripts/build-gate.mjs --check   # exit 1 if core/hooks/gate.py is stale (writes nothing)
```

The gate ships as **one** stdlib-only file, `core/hooks/gate.py`: `lib/install.js` copies it to
`<core>/hooks/gate.py` and `cohorte sync` into each project as `.claude/hooks/cohorte-gate.py`. Beside it,
`core/hooks/gate.cjs` (`cohorte-gate.cjs` in a project), written by hand, finds the Python and runs the gate; the
scripts, `cohorte doctor` and the engine ask the gate through it too (`scripts/lib/python.cjs`).
Its source is split into modules under `core/hooks/gate/` — `runtime` (time budget, git runner),
`shell` (lexer, prefix stripping), `options` (one option parser: a table per command), `git` (global
options, push semantics, the option tables of the subcommands the floor reads), `config`
(gate-config.json validation, project roots), `ownership` (profile.json surfaces), `patterns`
(pattern matching), `approve` (which commands handed to a pipeline script may run unprompted:
the profile's own and `permissions.allow`), `context` (`Ctx`), then the Bash analyzer: `findings` (the deny/ask list,
hidden-text judgement), `rules` (the push floor, config rules, branch awareness), `protect`
(self-protection, Bash-side ownership), `indirect` (`sh -c`, `eval`, inline code, xargs, …) —
`defaultbranch` (the default branch moves only through a PR), `scriptfile` (a script the agent may have written is
read before it runs), `shipgate` (a feature branch leaves only once ship-check passed) —
mixins that `analyze` composes into `Analyzer` with the command walk and chain state — `pslazy`, `psparse`, `pstables`,
`psvalues`, `pseval`, `pscmdlets`, `powershell` and `pscalls` (PowerShell: the tree, the values, the plain commands they
amount to, [the rules put to them](gate.md#powershell)) — `safe` (the commands allowed
outright, once nothing was found), `preflight` (the stamp/digest phase gate), `evaluate` (one payload's decision), `main` (output
envelope, hook and `--check` entry points); `__init__.py` holds the gate's docstring. The builder concatenates them in that fixed order: each module's
`import <stdlib>` lines are hoisted to the top (deduplicated, sorted), its `from .<module> import …`
lines are stripped (they may only name a module built earlier), and the rest is copied
verbatim. It fails on an unlisted or missing module, an unsupported import form, or a top-level
name defined in two modules. The output is deterministic (no timestamps, LF).

The PowerShell reader (`LAZY` in the builder: `psparse` to `powershell`) stands in `gate.py` as its source text, in one
raw string: `load_powershell` (`pslazy`) compiles it when a PowerShell call, or `pwsh` inside a Bash call, has to be read.
A Bash call would otherwise pay 40 ms for it. A traceback still names the line of `gate.py`, and a reader that does not
compile refuses the call.

**Edit the modules, then rebuild, and commit both** — `core/hooks/gate.py` stays committed
because the installers and the npm package read it directly (nothing is built at install time).
`validate-core` rebuilds it in memory and fails when the committed file differs, and
`test-gate` checks the modules' import lines are complete and accurate. The modules and the
builder are excluded from the npm tarball.
