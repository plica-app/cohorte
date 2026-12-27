"""Cohorte PreToolUse gate for Claude Code (3.0 — Claude Code only).

Installed per project as `.claude/hooks/cohorte-gate.py`, beside `cohorte-gate.cjs`
(core/hooks/gate.cjs), which finds a Python and runs this file. The project's
`.claude/settings.json` registers it as a PreToolUse hook, without a shell:

    node ${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs
        matchers: Bash|PowerShell|Monitor|Task|Agent and Write|Edit|MultiEdit|NotebookEdit

It reads the PreToolUse payload on stdin and either stays silent (allow, exit 0) or prints
one `hookSpecificOutput.permissionDecision` of "ask" or "deny" (exit 0). Stdlib only,
Python >= 3.9.

What it does, in order of authority:

1. Inert outside Cohorte projects. With no `.claude/pipeline.json` pointer and no
   `gate-config.json` in the project, every call is allowed silently: this file can be
   registered somewhere that is not a Cohorte repo without changing anything.
2. Built-in hard floor (any Cohorte project, even with no gate-config.json): a force push
   or a remote deletion whose destination is the default branch is denied. "Force" covers
   `-f`, `--force`, `--force-with-lease[=…]`, `--force-if-includes`, abbreviations
   (`--forc`), combined short flags (`-uf`), `--mirror`, `--delete`/`-d`, and `+`/`:`
   refspecs.
   The default branch moves only through a reviewed pull request (defaultbranch.py): a local
   move of it is denied — `git branch -f|-m|-M|-C|-d|-D <default>` or a creation naming it (a
   start point is not a move), `git update-ref`/`symbolic-ref refs/heads/<default>` (or `HEAD`
   while on it), `git checkout -b|-B`/`switch -c|-C`/`worktree add -b|-B <default>`, a push to the
   project's own repository (`git push . x:<default>`, a path, `file://` URL or remote that is
   one of its worktrees), `git fetch|pull <r> x:<default>` — and so is bringing other work into
   it while it is checked out (on disk where the command works — `cd`, `git -C`, `--git-dir`,
   `env -C`, `GIT_DIR=` are followed — or after `git checkout`/`switch <default>` anywhere in the
   call): `git merge`/`rebase`/`cherry-pick`/`reset <rev>` of a commit not already in its history
   (local or a remote's copy), `git pull <r> <other branch>`. Options are read from each
   subcommand's table (options.py): clusters, attached values, unique prefixes. A branch the
   gate can't know, or a name computed at run time that would be reset or written, is "unsure".
   `gh pr merge --admin` and a `gh api` write to branch protection, rulesets or the default
   branch's ref are denied; `gh pr merge`, a `gh api` merge and `glab mr merge|accept` get "ask".
   `git commit` on the default branch is left to `ask_on_default_branch`.
   Unwiring: `cohorte uninstall` (global or `--project`, by any path or package runner) and
   `<core>/lib/project.js unsync` are denied — they remove the hook, the pointer or the core.
3. Self-protection: a Bash command that writes, moves, truncates or deletes the files
   the gate depends on is denied (`.claude/gate-config.json`, `.claude/preflight.ok`,
   `.claude/settings.json`, `.claude/settings.local.json`, `.claude/hooks/cohorte-gate.py`
   and `cohorte-gate.cjs`, `.claude/ship.ok`, `~/.claude/settings*.json`). The same applies to
   deleting `.claude/pipeline.json` or a directory that contains any of them, and to
   `git checkout`/`git restore` of them (`git reset --hard`, and `.`/directory/glob/`:/`
   pathspecs, count only when git reports one of them differs from what is restored). A
   Write/Edit/MultiEdit/NotebookEdit call aimed at one of them gets "ask".
   The machine-wide install is never an agent's to write — every project runs it unprompted:
   `<config>/cohorte/` (the core: lib/, the allowlisted pipeline/scripts/, …),
   `<config>/cohorte-ui/` (the flow's runs, tickets, settings) and `<config>/commands/
   cohorte-*.md`, `agents/cohorte-*.md`, `workflows/cohorte-*.js`, for `<config>` =
   `$CLAUDE_CONFIG_DIR` and `~/.claude`, through a symlink too. An edit tool there is denied, and
   so is every Bash write form above plus touch/mkdir, archive extraction (`tar -C`, `unzip -d`,
   the current folder), a link to a file there (`ln`, `cp -l/-s`), a non-read-only git command
   in it (`git -C`, `--work-tree`, after `cd`) and `git clone/init/worktree add` into it; a
   path or inline code that may name it at run time gets "ask". So are verify-run.cjs's
   `--out`/`<id>` outputs and kanban-move.cjs's board there (the scripts refuse it too).
   `cohorte install`/`update`, run by the human, is how it changes.
   Inside a cohorte run (COHORTE_RUN_ID in the hook's environment, even empty): a state-changing
   `cohorte` verb, unsetting or overriding COHORTE_*, and pseudo-terminal helpers are denied
   (protect.py run_guard). Parsing cannot see into interpreters: nothing a person decides rests on it alone.
4. Project rules from `.claude/gate-config.json` (`deny` / `ask` / `ask_on_default_branch`).
   These are matched as tokens, not substrings (see "Matching").
4b. Ship gate (shipgate.py): `git push` of a branch — or `gh pr create` for it — whose last path
   segment is the id of a spec past `draft` (`specs/<id>.md`, not `merged`/`abandoned`) needs a
   `.claude/ship.ok` written by `<core>/pipeline/scripts/ship-check.cjs <id>` for that branch, whose
   digest equals the pushed commit's tree (`.claude` and `specs` left out); else "ask".
   `"ship_check": false` in gate-config.json turns it off.
5. Preflight phase gate: a Task/Agent dispatch of a listed subagent needs a fresh
   `.claude/preflight.ok` stamp whose content digest equals the dispatch checkout's.
6. Surface ownership: a subagent (payload `agent_id`) whose `agent_type` is a surface agent
   of `.claude/profile.json` is denied a Write/Edit/MultiEdit/NotebookEdit outside its
   `surfaces[].path` (+ its `owns_also`, + `ownership.shared_writable`) and any write to the
   contract (`contract.path`/`contract.index`). Its Bash writes get the same check, best
   effort, through the self-protection target analysis (redirections, cp/mv/rm, tee, sed -i,
   …). Any literal Bash write inside a checkout — even in its own tree — and an inline
   interpreter script that writes files (`python3 - <<EOF … open(p,'w')`, `node -e …
   writeFileSync`) are denied too: it writes with Write/Edit (COH-34). The project's own
   commands (`npm test`, `npm run generate`) are not literal writes. The lead, the fixed cohorte-* agents and unknown agent types are not restricted; no
   profile.json or `ownership.enforce: false` ⇒ inert. Only targets inside a project
   checkout are judged.

Matching. The command is lexed like a shell does it: quotes, escapes, `\\`-newline
continuations, comments, heredocs (bodies are data unless fed to a shell), `$(…)`,
backticks, `<(…)`, subshells, `case` clauses, `[[ … ]]`, redirections, and the separators
`; && || | |& &` and newline.
Each simple command loses its prefixes (`VAR=val`, `env`, `command`, `builtin`, `exec`,
`nice`, `time`, `nohup`, `timeout`, `sudo`, …). Its basename is compared folded (`GIT`,
`/usr/bin/git`, `\\git` and `"git"` are all `git`). A pattern is lexed the same way. It
matches when its command name is equal and its positional words come, in order, at the
start of the command's positional words. Each of its flags must be present in the command,
compared by meaning: `-rf` = `-r -f` = `-fr` = `--recursive --force`. For git, global options
(`-c`, `-C`, `--git-dir`, `--no-pager`, …) are skipped, git aliases are expanded, and long
options can be abbreviated. For `git push`, every force form listed above satisfies a `-f`
or `--force` pattern. Package runners are looked through: `npx`/`pnpm exec`/`yarn`/
`bunx`/`uv run`/`python -m`… `prisma migrate reset` matches `prisma migrate reset`.

A name is compared as a disk may compare it: letter case and Unicode form aside (`preﬂight.cjs` is
preflight.cjs on APFS), and cohorte's own scripts by which file they are, a link included. Only the
exact name of one is approved.

An expression assigns too: `$((HOME=1))`, `((PATH++))`, `${x:HOME=1}`, a subscript, `let`, `declare -i`,
`printf -v`, `${x:=…}`, a variable whose own text is an expression. A variable it assigns has a value the
gate does not know, and `~` is no longer the hook's home once HOME is one. None of this is approved: a call is
approved only when each expansion in it is one of a short list that gives a text and does nothing else in bash
and in zsh (shell.py parse_plain); any other leaves the call to Claude Code, and to a deny in a background run.

`$HOME`, `${HOME}`, `~` and `$CLAUDE_CONFIG_DIR` (also `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`)
are the user's own environment: they are expanded from the hook's environment before
anything is judged — never as a bare command name, and not at all in a command that names the
variable other than as an expansion (even as `HO\\ME=`) or uses a builtin that assigns a
computed name (`export`, `declare`, `read`, `printf -v`, `eval`, `source`, `let`, …). A
quoted run-time word is matched by its static parts: `"$m:fresh"` may be `migration:fresh`,
`"$S/x.mjs"` can't be `ace`. An unquoted expansion field-splits, so it may be any words. A
quoted command name whose directory alone is computed (`"$S/smoke.sh"`) is judged by its
basename.

PowerShell. A `PowerShell` call, a `.ps1` script and `pwsh -c` are parsed as PowerShell 5.1 and 7 do (psparse.py),
what is static in them is worked out (pseval.py), and the plain commands they amount to are written for the lexer
above (powershell.py, pscmdlets.py): the rules that judge Bash judge them, and each finding names what was written.
What cannot be read is "unsure". A `PowerShell(…)` permissions rule approves such a call, a `Bash(…)` one does not.

A pattern that itself contains a separator (`curl | sh`) matches a run of consecutive
commands that each match their part, joined by the same separator.

Indirection (`sh -c`, `bash <<EOF`, `eval`, `$(…)`, `| sh`, `source` of a just-written
file, inline `python -c`/`node -e` code that spawns processes, xargs, find -exec, git
aliases) is followed when the inner text is static. When it can't be judged statically,
the call gets "ask", but only if there are rules to protect (deny/ask patterns, or the
floor when the hidden text mentions git). A deny pattern found in the raw hidden text is a
deny.

Branch awareness. `ask_on_default_branch` patterns fire when the branch is the default
branch or unknown. The branch is unknown on a detached HEAD, outside a repo, after a
`cd` that can't be resolved, and for the rest of a chain after `git checkout`/`switch`,
`pushd`/`popd`, a subshell, `git -C`, or `GIT_DIR`/`GIT_WORK_TREE`. A plain `cd <dir>`
chained with `&&` or `;` is followed (never through `|`). So is a branch creation with a
static name chained with `&&` (`git switch -c <name> && …`, `git checkout -b <name> && …`):
the rest of the chain is on `<name>`. For `git push`, the destination
also counts: `src:dst`, `HEAD`, the upstream/push target of a bare push, `--all`/`--mirror`.

Permission modes. In `bypassPermissions` and `dontAsk` nobody answers a prompt, so every
"ask" becomes a "deny" with the reason attached and what a human can do to allow it. `default`, `acceptEdits` and `plan` keep
"ask".

Fail closed. If the project is active and the payload is a Bash/PowerShell/Task/Agent call that
can't be evaluated (wrong types, internal error, unparseable JSON that still looks like a
tool call), the answer is "deny". A command the lexer can't parse (an unbalanced quote) is
not an internal error: it is denied if its raw text contains a deny pattern, and otherwise
gets "ask" when rules exist. When gate-config.json is invalid (unparseable or wrong types),
the floor and self-protection still deny, and every other Bash command and every dispatch
gets "ask" until the config is fixed.

Explicit mode, for scripts and humans (a Bash command unless `--shell` says otherwise):

    node cohorte-gate.cjs --check [--cwd DIR] [--unattended] [--shell bash|powershell] [--] <command…>
    node cohorte-gate.cjs --check-dispatch [--cwd DIR] [--unattended] [--] <subagent_type>

It prints `gate: allow` / `gate: ask — …` / `gate: deny — …` / `gate: defer — …` and exits
0 / 1 / 2 / 3. `--check` answers allow only for a command the gate approves: no rule denies or
asks, and it is a command of `.claude/profile.json` or covered by a permissions.allow rule (see
"Pipeline scripts"), or the gate is inert there. Defer (3) means no gate rule matched, so only
Claude Code's permission would decide: a script about to run the command unprompted must treat
it as an ask. Options are only read before the command (or before `--`).

Pipeline scripts. `preflight.cjs` and `verify-run.cjs` execute the commands they are handed, and
Claude Code approves the outer call through the allowlisted `<core>/pipeline/scripts/`. Each
handed command is judged like any command (deny/ask rules, floor, self-protection) and, when
nothing denies or asks, it may run unprompted only if it is exactly a command the project's
profile declares (`commands.*`, a surface's `*_cmd`, `verify.surfaces.<key>.smoke`, each also
with the ` 2>&1 | tail -40` fallback; ports may differ, for a worktree slot) or every simple
command in it matches a `Bash(…)` rule of permissions.allow in the Claude Code settings
(`${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`, the project's `.claude/settings.json` and
`.claude/settings.local.json`); a matching permissions.deny / ask rule denies / asks. Anything
else gets "ask" for the outer call, naming the inner command. A handed command built at run time
always gets "ask".

Scripts the agent may have written (scriptfile.py). Running a file — `sh`/`bash`/`zsh`/`source`
<file>, `./x` or any path as the command name, `node`/`python`/`perl`/`ruby`/`bun`/`deno run`/
`tsx` <file>, also through a package runner — reads it first when it is not reviewed code: in a
checkout, untracked or different from the merge-base of HEAD and the default branch (committed on
the feature branch counts); outside any checkout, modified in the last 12 hours. A shell script is
judged like a command; other languages like inline code (string literals of code that starts
processes are judged as commands, and such code naming git/gh/cohorte or a gated command gets
"ask"). A script that hands its commands to cohorte's isolation library (scripts/new-feature.cjs,
remove-feature.cjs) counts as such code and always gets "ask" until it is reviewed. Reviewed scripts, git-ignored dependency folders (node_modules/, .venv/, …), system
folders and the machine-wide install are not read.

This is a strong guard against agent mistakes on the common forms, not a sandbox. Reviewed
scripts, `npm run`/`make` targets, a program found on PATH, code that builds its commands at run
time and an ignored build output run by an interpreter (`node dist/x.js`) are not inspected.
Branch protection on the remote is the real boundary.
"""

# ── source layout ────────────────────────────────────────────────────────────
# core/hooks/gate/ is the gate's source; core/hooks/gate.py is GENERATED from it by
# `node scripts/build-gate.mjs` and committed: the installers and the npm package ship that one
# stdlib-only file, and nothing is built at install time. validate-core fails when the two
# disagree. The docstring above becomes gate.py's docstring; the comments here and each
# module's own docstring stay in the source tree.
#
# The builder concatenates the modules in the fixed order of MODULES in build-gate.mjs, so:
#   - a module's leading block holds its imports: `import <stdlib>` lines are hoisted to the top
#     of gate.py (deduplicated, sorted), `from .<module> import …` lines are stripped — they
#     record what the module uses, and may only name a module built before it;
#   - everything after that block is copied verbatim, and all modules share one namespace:
#     a top-level name must be defined in exactly one module;
#   - code that runs at import time (constants, `_START`) runs in build order;
#   - psparse to powershell are put in gate.py as text, compiled when a call needs them (pslazy.py). What uses one of
#     their names calls `load_powershell` first; the builder refuses a module that never does.
# The analyzer spans nine modules: findings, rules, protect, indirect, defaultbranch,
# scriptfile, shipgate and pscalls each hold one mixin class (methods only, no state of their own — scriptfile keeps two
# per-evaluation caches), and analyze — built last of them — composes
# them into `Analyzer`. PowerShell is read before that, apart from the rules: psparse (the tree), pstables,
# psvalues, pseval and pscmdlets (mixins of the translator), powershell (the plain commands). A method name must be unique across the mixins and `Analyzer`.
# scripts/test-gate.mjs checks that the import lines are complete and accurate.
