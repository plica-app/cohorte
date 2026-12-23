# Porting the pipeline scripts from shell to Node

Temporary: this file is deleted at the switch-over, when the `.sh` files go. It says how the seven scripts are ported
so that the seven ports look alike — `phase-clock`, `journal-count`, `preflight`, `feature-diff`, `ship-check`,
`kanban-move`, `verify-run` — plus `secret-scan.cjs`, which has no `.sh`: it replaces a shell recipe of the profile.
`scripts/phase-clock.cjs` is the worked example; copy its shape.

## Conventions

| Question | Answer |
| --- | --- |
| Where does a port live? | Beside its shell version: `scripts/<name>.sh` → `scripts/<name>.cjs`. For a caller the change is a rename plus `node` in front. |
| Installed where? | `<core>/pipeline/scripts/<name>.cjs`, with the helpers in `<core>/pipeline/scripts/lib/`. |
| How is it run? | `node <core>/pipeline/scripts/<name>.cjs <args>` — on every OS. The file has a shebang and can be made executable, but no caller may rely on that: Windows runs nothing by shebang. |
| CommonJS or ESM? | CommonJS, with the `.cjs` extension. `bin/` and `lib/` are CommonJS (`'use strict'` + `require`), the package has no `"type"`. `.cjs` stays CommonJS whatever a `package.json` above the install folder says, which `.js` does not (`lib/` ships a `package.json` for that reason; `ship-check.sh` reads itself from stdin for that reason). |
| Dependencies, build | None. Node >= 20 built-ins only. |
| Shared code | `scripts/lib/*.cjs`, required as `require('./lib/index.cjs')`. A `.cjs` directly in `scripts/` is an entry point; a helper never is. |
| Tests | `scripts/test-<name>.mjs`, in the style of the existing ones (`check(name, cond, detail)`, one summary line). Not published (`!scripts/test-*.mjs`). |

## The shape of a port

```js
#!/usr/bin/env node
'use strict';
// <name>.cjs — the header comment of the .sh, kept: usage, behaviour, exit codes.
// "Differences from the .sh, on purpose:" — every bug fixed in the port, listed here.

const { parseArgs, git, readText, writeText, runMain } = require('./lib/index.cjs');

/** Runs the command; returns the exit code. io: { cwd, out(text), err(text), now() } — injectable for tests. */
function main(argv, io = {}) { /* … */ return 0; }   // async when it spawns in the background

module.exports = { main };
if (require.main === module) runMain(main, { name: '<name>' });   // sync or async, the same line
```

`runMain` (`lib/entry.cjs`) is the last line of all eight. It sets the exit code from what `main` returns, and adds
what no port should have to remember: a closed stdout or stderr is not a crash (`… | head -1`), an uncaught
exception is one line (`<name>: internal error — …`, the stack with `COHORTE_DEBUG=1`), an interrupt ends with
128 + n and cleans up.

Rules that hold for every port:

- **Never `process.exit()` after writing.** On Windows it can cut what was just written to a pipe (`--json` output).
  Return the code and let `runMain` set it. A port that keeps children must stop them first.
- **Exit codes.** `0` the script did its work and the answer is yes · `1` it did its work and the answer is no (a
  red check, a feature not ready) · `2` it was not given something it can act on, and **did nothing**: a usage
  error, or a configuration error such as a profile command that needs a shell · higher codes are each script's own
  (in its header) · `130` / `143` / `129` interrupted by INT / TERM / HUP. An internal error is never `0`:
  `crashCode` is the script's "nothing was verified" code (`2` for preflight and secret-scan, `3` for feature-diff,
  `1` elsewhere).
- **Usage.** No argument, `-h` or `--help` as the first argument: `usage: <name>.cjs …` on stderr, exit 2, nothing on
  stdout (`helpAsked(argv)`). Never exit 0: these scripts are run by agents, and a call that did nothing must not
  read as a pass. Any other problem is one `<name>: <what is wrong>` line, then the usage where it helps.
- **Interrupts.** `runMain` ends the script with 130 (Ctrl-C; Ctrl-Break on Windows), 143 (SIGTERM) or 129 (SIGHUP)
  through `process.exit()`, so the `exit` hooks run: `tempDir` folders are removed and locks released. A port with
  process trees to stop (preflight while its checks run, verify-run) listens itself, stops them, and returns the
  same code — `runMain` then stays out of it. A synchronous `main` is not cut half-way: Node delivers the signal
  when it returns, the work is done, it ends with its own code.
- **A name that comes from a user.** An id the script turns into a file shared across machines (a feature id →
  `specs/<id>.md`) is refused on every OS when Windows cannot hold it: `badFileName(id)` (`nul`, `con.x`, `aux`,
  `com1`, a final dot or space). A path the user gave (a board, a report, `--out`) is checked with
  `deviceInPath(p)`, which only answers on Windows — elsewhere `build/aux/` is a folder like any other. A name
  that only labels a file of ours (a check's log) is made safe instead (`_nul.log`).
- **UTF-16 input.** `readText` / `readLines` / `readJson` decode a file that starts with a UTF-16 byte-order mark
  (Windows PowerShell's `>`, old Notepad's "Unicode"): a spec, a journal, PIPELINE.md, the config are read. A file
  the script rewrites in place (the kanban board) is refused instead, with "save it as UTF-8". UTF-16 without a
  mark cannot be told from binary data and is read as UTF-8, like any other file.
- **Same contract as the `.sh`**: arguments, exit codes, the text on stdout and stderr, the files written. Message
  prefixes stay (`phase-clock: …`, `ship-check: …`; kanban-move keeps the `.sh`'s `error: …` and `kanban: …`). Only
  the usage line names the new file (`phase-clock.cjs`). What differs on purpose is listed in each port's header.
- **Write with `\n`**, through `writeText` / `appendLine` / `process.stdout.write`. Read through `readText` /
  `readLines` / `readJson`, which drop a BOM and read CRLF as LF.
- **No shell, no POSIX tool, in the script or in what it runs for the profile** (see "Profile commands" below).
  `run()` and `spawnTree()` for programs; `node:fs`, `node:path`, `node:crypto` for the
  rest (`sha256sum` → `crypto.createHash`, `mktemp` → `tempDir`, `/dev/null` → `nullDevice`, `date +%s` →
  `Math.floor(Date.now() / 1000)`).
- **Paths**: build with `path.join`, compare with `sameFile` / `isInside`, never with `===` or `startsWith`. Print
  a path the way the `.sh` did where a test or a prompt reads it; `toPosix` for a path handed to git or put in JSON.
- **git prints forward slashes on Windows**: pass what `repoTop()` / `mainCheckout()` return, already native.
- **Side by side**: while the `.sh` exists, the port's test runs both on the same inputs and compares exit code,
  stdout and stderr (see the last block of `test-phase-clock.mjs`). That block goes with the `.sh`.

## The helpers — `require('./lib/index.cjs')`

### `lib/proc.cjs` — processes

| Function | One-line use |
| --- | --- |
| `run(cmd, args, opts)` → `{status, stdout, stderr, signal, timedOut, error}` | `const r = run('gh', ['pr', 'view', n, '--json', 'state'], { cwd, trim: true });` — sync, never throws, no shell. `status` is always a number: 127 not found, 126 not runnable, 124 timeout, 128+n signal. opts: `cwd`, `env` (added), `fullEnv` (replaces), `input`, `stdin` (an fd: the program reads that file, as bytes), `timeout`, `trim`, `stdout`/`stderr` (an fd or `'ignore'`). |
| `spawnTree(cmd, args, opts)` → `{pid, start, child, done, kill(graceMs)}` | `const dev = spawnTree('pnpm', ['dev'], { cwd, stdout: fd, stderr: fd }); … await dev.kill(10000);` — background, root of its own tree. `done` resolves `{status, signal, timedOut, error}`, never rejects. opts as `run`, plus `stdin`, `timeoutMs`, `graceMs`. |
| `killTree(pid, {graceMs})` · `killTreeSync` | `await killTree(pid, { graceMs: 10000 });` — `taskkill /T /F` on Windows; elsewhere SIGTERM to the group and every descendant, the grace, then SIGKILL. The sync one is for `process.on('exit')`. |
| `resolveCommand(cmd, opts)` → path or `null` | `if (!resolveCommand('playwright', { cwd: top })) …` — `command -v`. PATHEXT on Windows; the current folder is not searched for a bare name. |
| `parseCommandLine(text, env)` → `{ok, steps}` or `{ok: false, reason}` | `const p = parseCommandLine(cmd, env); if (!p.ok) refuse(p.reason);` — reads a profile command without running it. A line break outside quotes, a `\` line continuation, a shell-only builtin (`export`, `exit`, `source`…) and a lone `KEY=value` are refused here, with their own reason: no caller keeps a guard of its own. |
| `runSteps(steps, opts)` → `Promise<{status, timedOut, aborted, unsupported: null, output}>` | `const r = await runSteps(p.steps, { cwd, fullEnv: env, out: fd, signal: controller.signal });` — runs what `parseCommandLine` read: real pipes, pipefail, the builtins below. opts: `cwd`, `env`/`fullEnv`, `out` and `err` (fds; without `err` stderr goes with stdout), `timeoutMs`, `graceMs`, `signal` (an `AbortSignal`: every tree started is stopped, `aborted: true`), `detached` (default `true`: each program the root of its own tree; `false` keeps them in the caller's group — verify-run's leader). Read first, run after: that is how preflight and verify-run refuse a command before anything starts. |
| `runCommandLine(text, opts)` → the same, with `unsupported` | `const r = await runCommandLine(cmd, { cwd, out: logFd, timeoutMs });` — `parseCommandLine` + `runSteps` in one call; `unsupported` carries the reason and `status` is `null` when the command is outside the subset. |
| `COMMAND_BUILTINS` | `:` `true` `false` `cd <dir>` `echo` — the words that are no program on Windows (or anywhere), run by `runSteps` itself, alone in a step. `cd` holds for the steps after it in the same command. |
| `procStart(pid)` · `sameProcess(pid, start)` · `pidAlive(pid)` · `selfProc` | `if (!sameProcess(rec.pid, rec.start)) reap();` — a pid with its start time is an identity; a pid alone is not. |
| `descendants(pid)` | `descendants(server.pid)` — every live descendant (POSIX). |
| `sleepSync(ms)` · `sleep(ms)` | `sleepSync(100);` / `await sleep(1000);` |
| `spawnPlan`, `winCommandLine`, `winEscapeArg` | The Windows rules as pure functions, for tests. |

Windows: Node will not spawn a `.cmd`/`.bat` without a shell, and `npm`, `pnpm`, `node_modules/.bin/*` are that.
`run`/`spawnTree` resolve the name, and a batch file goes through `cmd.exe /d /s /c "<line>"` with every argument
escaped here and `windowsVerbatimArguments`. An argument holding a line break cannot be passed to a batch file: the
call fails (126) instead of mangling it.

### `lib/files.cjs` — text, paths, temp, locks

| Function | One-line use |
| --- | --- |
| `readText(p)` → string or `null` | `const spec = readText(specPath);` |
| `readLines(p)` → `[]` when absent | `for (const l of readLines(board)) …` |
| `readJson(p)` → value · `undefined` absent · `null` invalid | `const v = readJson(verdictPath);` |
| `toLF(s)` | `toLF(text)` — BOM dropped, CRLF → LF. |
| `textEncoding(buf)` · `decodeText(buf)` | `if (textEncoding(buf) !== 'utf8') refuse();` — `'utf16le'` / `'utf16be'` by the byte-order mark, else `'utf8'`. `readText` decodes through it. |
| `badFileName(name)` → reason or `null` | `if (badFileName(id)) return usage(…);` — one path segment: a Windows device name with any extension, a final dot or space, a character Windows refuses. The same answer on every OS. |
| `deviceInPath(p)` → reason or `null` | `if (deviceInPath(board)) return 2;` — a user's path; answers on Windows only. |
| `isFile(p)` · `isDir(p)` | Through symlinks, never throwing. |
| `byteOrder(a, b)` | A sort comparator in byte order (`LC_ALL=C sort`), the order the `.sh` printed in. |
| `cohorteInstallOf(p, env)` → `null` or `{dir, core}` | `if (cohorteInstallOf(out, env)) refuse();` — is this path inside the machine-wide install (`CLAUDE_CONFIG_DIR`, `.claude` under HOME, USERPROFILE and the OS's home), through symlinks and letter case. One implementation for kanban-move and verify-run. |
| `writeAtomic(p, data, opts)` | `writeAtomic(board, text, { followSymlink: true });` — temp file beside it, then rename, with the Windows EPERM/EBUSY/EACCES retry. Creates the folders, keeps the mode. |
| `writeText(p, text, opts)` | `writeText(stampPath, \`${now} ${sha} ${digest}\n\`);` — `writeAtomic` with LF. |
| `appendLine(p, line)` | `appendLine(metrics, json);` — one line, one write. |
| `sameFile(a, b)` | `if (sameFile(proj, cwd)) …` — through symlinks and `..`, and case where the disk ignores it. |
| `isInside(child, parent)` | `if (isInside(out, path.join(cfg, 'cohorte'))) refuse();` |
| `canonical(p)` · `pathKey(p)` · `caseInsensitive(dir)` · `toPosix(p)` | `pathKey(board)` — one string per file, to hash or use as a map key. |
| `tempDir(prefix)` · `withTempDir(prefix, fn)` · `nullDevice` | `const idx = path.join(tempDir('cohorte-idx-'), 'index');` — under `os.tmpdir()`, removed at exit. |
| `acquireLock(dir, opts)` → `{release()}` or `null` | `const l = acquireLock(lockPathFor('kanban', board), { timeoutMs: 30000 }); if (!l) exit 4;` |
| `withLock(dir, opts, fn)` | `withLock(lock, {}, () => rewrite(board));` — throws `{ code: 'ELOCKED' }`. |
| `lockPathFor(name, key)` | A lock folder in the OS temp folder, one per physical file — never beside a board in the human's vault. |

The lock is an atomic `mkdir` holding `owner.json` (`pid`, `start`, `host`, `token`, `at`). It is stale when its
holder's pid is gone **or now belongs to another process** (the start time differs), when it has no owner and is
older than 5 s, or — for a holder on another host — when `staleMs` is given and exceeded. Breaking is serialized
(`<lock>.break`). It replaces `flock`, the `python3 fcntl` fallback and the `mkdir`+`kill -0` fallback of
`kanban-move.sh` with one mechanism; `COHORTE_KANBAN_LOCK` then has nothing left to choose.

Waiting is cheap: asking who a pid is costs a process on macOS (`ps`) and on Windows (PowerShell, up to a second),
so a waiter asks once per holder and again only every 2 s (or 20 × what the question cost, if more) — not on each
50 ms poll. A holder that dies is still noticed at once (its pid is gone: no process needed to see that), and a new
holder (another token) is always asked about. `lockStats.startProbes` counts the questions, for the tests.

### `lib/args.cjs` — arguments

`parseArgs(argv, { value, multi, bool, equals, positionals, doubleDash })` →
`{ ok, error: { kind, flag }, opts, positionals, rest }`

```js
const a = parseArgs(argv.slice(3), { value: ['--pr', '--title', '--project', '--profile'], positionals: false });
if (!a.ok) {
  err(a.error.kind === 'missing-value' ? `error: ${a.error.flag} needs a value\n` : `error: unknown flag ${a.error.flag}\n`);
  err(USAGE);
  return 2;
}
```

It prints nothing and never exits: each script words its own error. Left to right, the first problem wins, as in
the shell loops. `missing-value` is an option that takes a value and is the last argument — the case where
`verify-run.sh` loops forever. The value is the next argument whatever it looks like, as `$2` was.
`kind`: `missing-value` · `unknown` (starts with `-`, not in the spec) · `unexpected` (a bare word too many).

`helpAsked(argv)` — `-h` / `--help` as the first argument: print the usage on stderr, return 2.

### `lib/entry.cjs` — the last line of an entry point

| Function | One-line use |
| --- | --- |
| `runMain(main, {name, crashCode, argv})` | `if (require.main === module) runMain(main, { name: 'ship-check' });` — see "The shape of a port". |
| `quietPipes()` | Makes a closed stdout/stderr harmless; `runMain` calls it. For a helper process that is not an entry point. |
| `exitOnSignals(state)` · `SIGNAL_CODES` | What `runMain` installs: INT 130, TERM 143, HUP 129 (Windows: BREAK 130). Use the table in a port that listens itself. |

### `lib/commands.cjs` — the profile's commands, checked

| Function | One-line use |
| --- | --- |
| `checkProfileCommands(profile)` → `[{key, command, reason, rewrite, note}]` | `for (const f of checkProfileCommands(readProfile([top]))) warn(f.key, f.reason, f.rewrite ?? f.note);` — every command of `commands.*` (lists entry by entry) and `verify.dev_server.command` / `.ready` / `verify.surfaces.<k>.smoke` that the scripts would refuse. `[]` when the profile is fine. For `cohorte doctor`. |
| `checkCommand(text, {list})` → `null` or `{reason, rewrite, note}` | `rewrite` is a string, an array (several entries, when the command is in a list), or `null` when nothing mechanical exists; `note` says what the rewrite changes, or what to do instead. A rewrite is always inside the subset. |
| `profileCommands(profile)` → `[{key, command, list}]` | Every command a profile declares (URLs, `<placeholders>` and empty values left out). |
| `refusalLines(tool, cmd, reason, {name, list})` · `refusalText(reason)` · `COMMAND_SUBSET` | The wording preflight and verify-run print when they refuse — one wording, with the rewrite. |

Mechanical rewrites: `a; b` → `a && b` (or two entries in a list) · a line break → the same · `\` continuations
joined · `> /dev/null`, `2>/dev/null`, `1>&2` dropped · an unquoted glob quoted · `( … )` around the whole command
dropped · a `#` comment dropped · a final `|| exit N` / `|| false` dropped · `export K=v && cmd` → `K=v cmd` · the
documented gitleaks / trufflehog recipe → the `secret-scan.cjs` line. No rewrite, but what to do: `> file`, `< file`,
`|| true`, `a || b`, `&`, `$( )`, backticks, `${VAR:-x}`, `exit`, `source`, an unclosed quote.

### `lib/config.cjs` — the profile and the machine's config

| Function | One-line use |
| --- | --- |
| `yaml()` | `yaml().parse(text)` — `lib/yaml.js` itself, found from the repo, the package and the install. No second parser. |
| `readYamlFile(p)` → object · `undefined` absent · `null` invalid or not a mapping (a YAML list is not a config) | `const cfg = readYamlFile(configPath());` then `cfg?.kanban?.boards?.[name]?.board` — exactly what the engine does (`engine/src/tracker.ts`), so a board key with a space or quotes resolves the same. |
| `configPath(env)` | `COHORTE_CONFIG`, else `<CLAUDE_CONFIG_DIR or ~/.claude>/cohorte.config.yaml`. |
| `readProfile(dirs, opts)` → object or `null` | `const profile = readProfile([mainCheckout(), top]);` — `.claude/profile.json` first, else the PIPELINE.md block. |
| `profileBlock(file)` | `profileBlock('PIPELINE.md')?.name` — the project name `kanban-move.sh` read with awk. |
| `profileBlockText(md)` → the block's text or `null` | The fence found as the `.sh` found it (spaces around `yaml` tolerated), for a caller that needs the text itself. |
| `pick(obj, 'a.b', dflt)` · `usable(v)` | `usable(pick(profile, 'vcs.default_branch')) || 'main'` |
| `frontMatter(text)` | `frontMatter(specText).reviewed_digest` |

### `lib/git.cjs` — git

| Function | One-line use |
| --- | --- |
| `git(args, {cwd, env, raw, stdout})` → `{status, stdout, stderr}` trimmed | `const b = git(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: top }).stdout;` — `raw: true` keeps the output as it is (a `-z` listing, a patch); `stdout: fd` sends it to a file. |
| `repoTop(cwd)` → path or `null` | `const top = repoTop(); if (!top) { err('… not inside a git work tree\n'); return 2; }` |
| `gitCommonDir(cwd)` · `mainCheckout(cwd, {strict})` | `path.join(mainCheckout(), '.claude', 'preflight.ok')` — `strict: true` answers as the `.sh` did (the folder holding the shared `.git`, else this checkout). |
| `treeDigest(cwd, {rev, extra})` → tree id or `null` | `const digest = treeDigest(process.cwd()) || 'none';` — the digest `preflight.sh` stamps and `gate.py` / `ship-check` recompute. One implementation for both ports; it must stay equal to `tree_digest` in `core/hooks/gate/preflight.py`. |

## Profile commands run without a shell — the rule

The profile spells a command as one string (`pnpm test 2>&1 | tail -20`): `commands.*`, `verify.*`. The scripts
that run them — preflight, verify-run — read the string themselves and start each program directly. **No shell is
involved, on any OS**: not `sh`, not `bash`, not `cmd.exe`, and there is no fallback to one where one exists. One
profile, one behaviour.

What is understood: words, `'…'`, `"…"`, `\`, `KEY=value` prefixes, `$NAME` / `${NAME}`, a leading `~/`, `a && b`,
`a | b` with pipefail, `2>&1`, and — alone in a step — `:`, `true`, `false`, `cd <dir>`, `echo`. `| tail -N` and
`| head -N` work where the machine has neither.

Anything else a shell would interpret — `;`, `||`, `&`, a redirection (`>`, `<`, `2>`), `( )`, `` ` ``, `$( )`, an
unquoted `*` `?` `[`, a `#` comment, a line break, `export` / `exit` / `source` — is **refused with its reason, and
nothing is run**:

- every command is read before the first one starts;
- one refused command ⇒ **exit 2**, each one named on stderr with the reason, the rewrite when there is a mechanical
  one, else what to do (`lib/commands.cjs`);
- nothing ran: no stamp (preflight), the report says FAIL with the same note per command (verify-run), so an older
  PASS does not survive.

Why exit 2 and not 1 (an earlier version of this file said 1 for preflight, and verify-run reported such a check as
FAIL, exit 1): exit 1 means "the check ran and is red" — the agent that reads it goes and fixes the code. A command
the scripts cannot read is a mistake in the profile; the code is not at fault, nothing was verified, and the fix is
one line of PIPELINE.md. That is what 2 means in every port: the script was not given something it can act on, and
did nothing. Both scripts now say it the same way, before running anything — finding it after ten minutes of green
tests, or after the migration ran, would be the expensive way.

This is stricter than the `.sh` on macOS and Linux too: a command with a redirection or a glob ran under bash and
is now refused, until the profile spells it inside the subset or wraps it in a script (`node scripts/x.mjs`,
`npm run x`). `cohorte doctor` is meant to say so before a run does: `checkProfileCommands(profile)`.

## The secret scan — `secret-scan.cjs`

`profile/schema/preflight.md` documents the secret scan of `commands.security` as a shell recipe (`P=…;
feature-diff.sh … --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; gitleaks stdin … < "$P.added" && rm -f …`).
It cannot be written in the subset, so it is a shipped script that does the same steps:

```yaml
security:
  - "node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default <default_branch>"
```

`secret-scan.cjs <gitleaks|trufflehog> (--default <branch> | --base <sha>) [-- <more scanner arguments>]` — the
feature's patch through `feature-diff.cjs` (untracked files included), its added lines as bytes, the scanner on
stdin with the recipe's flags; exit 0 removes `specs/reports/security-scan.patch(.added)`, a hit keeps both and
returns the scanner's code; exit 2 when nothing was scanned (no base, the scanner not installed). `checkCommand`
rewrites the old recipe to this line.

## For the switch-over (not done here)

- `scripts/test-all.mjs`: add to `SUITE` the test files of this branch — `test-portable.mjs`, `test-phase-clock.mjs`,
  `test-journal-count-node.mjs`, `test-preflight.mjs`, `test-feature-diff.mjs`, `test-ship-check-node.mjs`,
  `test-kanban-move.mjs`, `test-verify-run.mjs`, `test-secret-scan.mjs`, `test-profile-commands.mjs`. Until then
  `validate-core.mjs` fails on this branch with "never runs scripts/test-….mjs — add it to SUITE": that check is
  doing its job.
- `lib/install.js` `desiredFiles`: ship `scripts/*.cjs` (not `test-guard.cjs`) and `scripts/lib/*.cjs` to
  `cohorte/pipeline/scripts/`. `lib/yaml.js` is already installed at `<core>/lib/`, where `config.cjs` looks.
  `ship-check.cjs` and `secret-scan.cjs` load `feature-diff.cjs` (and `verify-run.cjs`) from their own folder: the
  eight files ship together.
- `lib/project.js` `pipelineAllow`: one rule per entry point in the form the prompts will use,
  `Bash(node <dir>/<name>.cjs:*)`, absolute and `~` — `secret-scan.cjs` included.
- `core/hooks/gate` (`safe.py` and friends): a pipeline script is now `node <core>/pipeline/scripts/<name>.cjs`,
  not `<…>.sh` optionally behind `bash`.
- `lib/doctor.js`: call `checkProfileCommands(profile)` and print, per finding, the key, the reason and the rewrite
  (or the note). A profile written for the `.sh` is otherwise discovered broken by the first review.
- Exit code 2 from a refused command: `core/workflows/review.js` words preflight's rc 2 as "was handed no command
  to run" — it now also means "a command of the profile needs a shell" (the reason is on stderr and in the report).
  The engine's reading of verify-run's exit code gets the same case: 2 with a FAIL report, nothing started.
- `profile/schema/preflight.md`: the "Quoting" paragraph, the rule about `$VAR` and the two scanner rows of the
  table describe a shell; they become the subset above and the `secret-scan.cjs` line.
  `scripts/ci/check-scanner-recipes.sh` checks the old recipe text.
- Callers: `engine/src/tracker.ts` (`spawn('sh', [kanban-move.sh …])` → `spawn(process.execPath, [….cjs …])`), the
  engine's verify-run and preflight calls, the prompts in `core/commands`, `core/agents`, `core/workflows` and
  `core/templates`, `docs/reference/scripts.md`, `profile/schema/*.md`. (`ship-check` → `feature-diff` /
  `verify-run` is done: it calls their `main` in process.)
- `test-workflows.mjs` has a `phase-clock.sh` block; `test-phase-clock.mjs` covers it and more.
- Delete this file and the "side by side" blocks of the tests.
