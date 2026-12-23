# Porting the pipeline scripts from shell to Node

Temporary: this file is deleted at the switch-over, when the `.sh` files go. It says how the seven scripts are ported
so that the seven ports look alike. `scripts/phase-clock.cjs` is the worked example; copy its shape.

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

const { parseArgs, git, readText, writeText } = require('./lib/index.cjs');

/** Runs the command; returns the exit code. io: { cwd, out(text), err(text), now() } — injectable for tests. */
function main(argv, io = {}) { /* … */ return 0; }   // async when it spawns in the background

module.exports = { main };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
// async: main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
```

Rules that hold for every port:

- **Never `process.exit()` after writing.** On Windows it can cut what was just written to a pipe (`--json` output).
  Return the code, set `process.exitCode`, let Node end. A port that keeps children must stop them first.
- **Same contract as the `.sh`**: arguments, exit codes, the text on stdout and stderr, the files written. Message
  prefixes stay (`phase-clock: …`, `ship-check: …`). Only the usage line names the new file (`phase-clock.cjs`).
- **Write with `\n`**, through `writeText` / `appendLine` / `process.stdout.write`. Read through `readText` /
  `readLines` / `readJson`, which drop a BOM and read CRLF as LF.
- **No shell, no POSIX tool.** `run()` and `spawnTree()` for programs; `node:fs`, `node:path`, `node:crypto` for the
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
| `run(cmd, args, opts)` → `{status, stdout, stderr, signal, timedOut, error}` | `const r = run('gh', ['pr', 'view', n, '--json', 'state'], { cwd, trim: true });` — sync, never throws, no shell. `status` is always a number: 127 not found, 126 not runnable, 124 timeout, 128+n signal. opts: `cwd`, `env` (added), `fullEnv` (replaces), `input`, `timeout`, `trim`, `stdout`/`stderr` (an fd or `'ignore'`). |
| `spawnTree(cmd, args, opts)` → `{pid, start, child, done, kill(graceMs)}` | `const dev = spawnTree('pnpm', ['dev'], { cwd, stdout: fd, stderr: fd }); … await dev.kill(10000);` — background, root of its own tree. `done` resolves `{status, signal, timedOut, error}`, never rejects. opts as `run`, plus `stdin`, `timeoutMs`, `graceMs`. |
| `killTree(pid, {graceMs})` · `killTreeSync` | `await killTree(pid, { graceMs: 10000 });` — `taskkill /T /F` on Windows; elsewhere SIGTERM to the group and every descendant, the grace, then SIGKILL. The sync one is for `process.on('exit')`. |
| `resolveCommand(cmd, opts)` → path or `null` | `if (!resolveCommand('playwright', { cwd: top })) …` — `command -v`. PATHEXT on Windows; the current folder is not searched for a bare name. |
| `parseCommandLine(text, env)` | `const p = parseCommandLine(cmd); if (!p.ok) say(p.reason);` — reads a one-string command without running it. |
| `runCommandLine(text, opts)` → `Promise<{status, timedOut, unsupported, output}>` | `const r = await runCommandLine(profileCmd, { cwd, out: logFd, timeoutMs });` — what `bash -o pipefail -c "$cmd"` was. See "One-string commands" below. |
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

### `lib/args.cjs` — arguments

`parseArgs(argv, { value, multi, bool, equals, positionals, doubleDash })` →
`{ ok, error: { kind, flag }, opts, positionals, rest }`

```js
const a = parseArgs(argv.slice(3), { value: ['--pr', '--title', '--project', '--profile'], positionals: false });
if (!a.ok) { err(a.error.kind === 'missing-value' ? `error: ${a.error.flag} needs a value\n` : `error: unknown flag ${a.error.flag}\n`); err(USAGE); return 2; }
```

It prints nothing and never exits: each script words its own error. Left to right, the first problem wins, as in
the shell loops. `missing-value` is an option that takes a value and is the last argument — the case where
`verify-run.sh` loops forever. The value is the next argument whatever it looks like, as `$2` was.
`kind`: `missing-value` · `unknown` (starts with `-`, not in the spec) · `unexpected` (a bare word too many).

### `lib/config.cjs` — the profile and the machine's config

| Function | One-line use |
| --- | --- |
| `yaml()` | `yaml().parse(text)` — `lib/yaml.js` itself, found from the repo, the package and the install. No second parser. |
| `readYamlFile(p)` → object · `undefined` absent · `null` invalid | `const cfg = readYamlFile(configPath());` then `cfg?.kanban?.boards?.[name]?.board` — exactly what the engine does (`engine/src/tracker.ts`), so a board key with a space or quotes resolves the same. |
| `configPath(env)` | `COHORTE_CONFIG`, else `<CLAUDE_CONFIG_DIR or ~/.claude>/cohorte.config.yaml`. |
| `readProfile(dirs, opts)` → object or `null` | `const profile = readProfile([mainCheckout(), top]);` — `.claude/profile.json` first, else the PIPELINE.md block. |
| `profileBlock(file)` | `profileBlock('PIPELINE.md')?.name` — the project name `kanban-move.sh` read with awk. |
| `pick(obj, 'a.b', dflt)` · `usable(v)` | `usable(pick(profile, 'vcs.default_branch')) || 'main'` |
| `frontMatter(text)` | `frontMatter(specText).reviewed_digest` |

### `lib/git.cjs` — git

| Function | One-line use |
| --- | --- |
| `git(args, {cwd, env})` → `{status, stdout, stderr}` trimmed | `const b = git(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: top }).stdout;` |
| `repoTop(cwd)` → path or `null` | `const top = repoTop(); if (!top) { err('… not inside a git work tree\n'); return 2; }` |
| `gitCommonDir(cwd)` · `mainCheckout(cwd)` | `path.join(mainCheckout(), '.claude', 'preflight.ok')` |
| `treeDigest(cwd, {rev, extra})` → tree id or `null` | `const digest = treeDigest(process.cwd()) || 'none';` — the digest `preflight.sh` stamps and `gate.py` / `ship-check` recompute. One implementation for both ports; it must stay equal to `tree_digest` in `core/hooks/gate/preflight.py`. |

## One-string commands (preflight, verify-run)

The profile spells a command as one string (`pnpm test 2>&1 | tail -20`), and the `.sh` handed it to
`bash -o pipefail -c`. `runCommandLine` reads it with the POSIX rules a profile is written in and spawns each
program directly. It understands: words, `'…'`, `"…"`, `\`, `KEY=value` prefixes, `$NAME` / `${NAME}`, a leading
`~/`, `a && b`, `a | b` with pipefail, and `2>&1`. `| tail -N` and `| head -N` work where the machine has neither.

Anything else a shell would interpret — `;`, `||`, `&`, `>`, `<`, `( )`, `` ` ``, `$( )`, an unquoted `*` `?` `[`,
a `#` comment — is **not run**: the result carries `unsupported` with the reason and `status: null`. The port
reports it as a failure of that check with the reason; it never guesses, and never falls back to a shell.

This is the one place where the ports are stricter than the `.sh` on macOS and Linux too: a profile command that
needs a redirection or a glob worked under bash and is now refused, until the profile wraps it in a script
(`node scripts/x.mjs`, `npm run x`). It is the owner's call whether that is acceptable; the alternative is a
`bash` fallback where bash exists, which gives two behaviours for one profile.

## For the switch-over (not done here)

- `scripts/test-all.mjs`: add `["portable", ["scripts/test-portable.mjs"]]` and
  `["phase-clock", ["scripts/test-phase-clock.mjs"]]` to `SUITE`. Until then `validate-core.mjs` fails on this
  branch with "never runs scripts/test-portable.mjs — add it to SUITE": that check is doing its job.
- `lib/install.js` `desiredFiles`: ship `scripts/*.cjs` (not `test-guard.cjs`) and `scripts/lib/*.cjs` to
  `cohorte/pipeline/scripts/`. `lib/yaml.js` is already installed at `<core>/lib/`, where `config.cjs` looks.
- `lib/project.js` `pipelineAllow`: one rule per entry point in the form the prompts will use,
  `Bash(node <dir>/<name>.cjs:*)`, absolute and `~`.
- `core/hooks/gate` (`safe.py` and friends): a pipeline script is now `node <core>/pipeline/scripts/<name>.cjs`,
  not `<…>.sh` optionally behind `bash`.
- Callers: `engine/src/tracker.ts` (`spawn('sh', [kanban-move.sh …])` → `spawn(process.execPath, [….cjs …])`),
  `ship-check` → `feature-diff` / `verify-run` (`require` their `main` instead of spawning), the prompts in
  `core/commands` and `core/agents`, `docs/reference/scripts.md`, `profile/schema/*.md`.
- `test-workflows.mjs` has a `phase-clock.sh` block; `test-phase-clock.mjs` covers it and more.
- Delete this file and the "side by side" blocks of the tests.
