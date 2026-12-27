# Windows

Cohorte runs on native Windows as it does on macOS and Linux. No WSL, no Git Bash.

## What you need

- **Node ≥ 20** and **git** on `PATH`;
- **Python ≥ 3.9** on `PATH`, as `python3`, `py -3` or `python`: the gate runs on it. The Microsoft Store alias and a
  Python inside the project folder (`.venv`) are skipped ([how the gate starts](/reference/gate#how-it-starts-on-every-os));
- **Claude Code** ≥ 2.1.139, with Windows PowerShell 5.1 (part of Windows) or PowerShell 7.

Install and update as everywhere — two commands, since Windows PowerShell 5.1 has no `&&`. Where another page writes
`a && b`, run `a`, then `b`:

```powershell
npm i -g @plica/cohorte
cohorte install
```

## What differs

- **The shell tool is `PowerShell`.** Without Git Bash, Claude Code gives a session no `Bash` tool at all. The commands
  the prompts give are written to run unchanged in bash, Windows PowerShell 5.1 and PowerShell 7: one plain
  `node …`, `git …`, `gh …` or `cohorte …` each. The installed prompts name the core by its full path
  (`C:/Users/…/.claude/cohorte`), because PowerShell 5.1 does not expand `~` for a program.
- **A surface's `tools` list `PowerShell` beside `Bash`.** With `Bash` alone its agent can run no command here.
  `cohorte doctor` says so on Windows; add it in `PIPELINE.md`, then `/cohorte-update`. macOS and Linux ignore the name.
- **Permissions.** `cohorte sync`, run on Windows, also writes `PowerShell(…)` rules, the equivalents of the `Bash(…)`
  ones: the shipped scripts, read-only git, and the profile's commands that `.claude/settings.json` already allows. They
  go to `.claude/settings.local.json`, so the committed file is the same for everyone. Each Windows developer
  runs `cohorte sync` once per checkout. A project last synced by a cohorte whose gate did not see the `PowerShell` tool
  has none until then.
- **Your deny and ask rules.** A `Bash(…)` rule does not cover the `PowerShell` tool, so `sync` writes the same rules for
  it in that file. A rule you take out of `settings.json` later is yours to take out there too.
- **The worktree scripts** (`isolation.enabled`) are Node files, run as `node scripts/new-feature.cjs <id>` on every OS. A
  project set up earlier has `scripts/new-feature.sh` and `remove-feature.sh`, which need bash: `/cohorte-update` renders
  them again as `.cjs`. Commit both.
- **The profile's commands** need no shell: `preflight.cjs` and `verify-run.cjs` read them the same way on every OS, and
  refuse on Windows what only a shell can run ([Shipped scripts](/reference/scripts)). `cohorte doctor` prints the line
  to write instead. The surfaces' own commands (`test_quiet_cmd`, `lint_quiet_cmd`…) are also typed by their agent: one program
  each, no `&&`, no `KEY=value` in front, single quotes inside.

## What is not supported

- A profile command written for a shell (`;`, `||`, `$(…)`, an unquoted `*`): put it in a script of the project.
- The deprecated `.sh` names of the shipped scripts: macOS and Linux only.
- The PATH-proof `sh -c` launcher of the Serena server: register the bare `serena` command instead.
- The formatter hook `/cohorte-setup` proposes is a POSIX shell line: leave it out, the implementers then run `format_cmd`.
