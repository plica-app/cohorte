# Gate & permissions

Autonomous agents running Bash need guardrails that don't depend on the model's good behavior.
Cohorte layers three mechanisms, all generated from the profile. None of them is a sandbox:
together they are a strong guard against **agent mistakes** on the common forms of dangerous
commands. The real boundary for the remote is **GitHub branch protection** on the default
branch: no force push, no deletion, required reviews and checks, admins included — see
[the recommended configuration](#the-real-boundary-branch-protection-on-the-host). Turn it on.

## `cohorte-gate.py` — the blocking PreToolUse hook

`cohorte sync` copies `core/hooks/gate.py` into each project as `.claude/hooks/cohorte-gate.py`, and
`core/hooks/gate.cjs`, which starts it, as `.claude/hooks/cohorte-gate.cjs`. It registers the second in the
project's `.claude/settings.json` (`gate.py` is a single stdlib-only file built from the modules in
`core/hooks/gate/` by `scripts/build-gate.mjs` — see [scripts.md](scripts.md)):

```json
{ "hooks": { "PreToolUse": [
  { "matcher": "Bash|PowerShell|Monitor|Task|Agent", "hooks": [
    { "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs"], "onFailure": "block" } ] },
  { "matcher": "Write|Edit|MultiEdit|NotebookEdit", "hooks": [
    { "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs"], "onFailure": "block" } ] }
] } }
```

It reads the PreToolUse payload on stdin and answers with Claude Code's
`hookSpecificOutput.permissionDecision` (`ask` or `deny`, exit 0), an explicit `allow` for a
safe shell command (see [Allowed without asking](#allowed-without-asking)), or stays silent and lets
Claude Code's own permissions decide. It
handles `Bash`, `Monitor` (its `command` is judged like Bash's; a WebSocket it listens to runs none),
`PowerShell` ([read by its own rules of syntax, judged by the same rules](#powershell)), the subagent tool under either name (`Task` or `Agent`), and
`Write`/`Edit`/`MultiEdit`/`NotebookEdit`. It uses only the standard library and needs Python ≥ 3.9.

### How it starts, on every OS

The registration is committed and shared by a team, so there is one, for macOS, Linux and Windows. It has an
`args` list, so Claude Code (2.1.139 or later) starts `node` itself, with no shell: neither `sh`, nor Git Bash, nor
PowerShell reads the line. `cohorte-gate.cjs` then looks for a Python 3.9 or later on `PATH` — `python3`, then
`py -3` on Windows, then `python`, then pyenv-win's own folder — and runs the gate with the same input, arguments
and environment. It adds about 20 ms to a call, the time Node takes to start.

- The Windows `python3.exe` that only opens the Microsoft Store is skipped. So is an older Python, and any Python
  **inside the project folder** (an activated `.venv`): an agent can write there, and would rewrite the gate with it.
- The gate runs with the standard library only: a `json.py` in the project, `PYTHONPATH` or a site-packages does not
  reach it.
- Which Python was found is not remembered anywhere: a file that says so could be written by an agent.
- No Python, a gate that crashes, that does not answer within 25 s, or an answer cut short: the call is **denied**,
  with what to install or run. Only in a folder that is no Cohorte project does the call go through then.

A project synced by an older cohorte has `python3 "$CLAUDE_PROJECT_DIR/…/cohorte-gate.py"` there, or the same with
`args` (`gate.hook_form: exec`, a profile key that no longer has an effect). It works as before where `python3` is
on `PATH`; `cohorte doctor` reports it, and `cohorte sync` replaces it with the one above.

### When it acts

| Project state | Behavior |
| --- | --- |
| No `.claude/pipeline.json` pointer and no `gate-config.json` | **Inert.** Every call is allowed silently, so the hook is harmless in a non-Cohorte repo. |
| Pointer present, no `gate-config.json` | The **hard floor** and **self-protection** apply. |
| `gate-config.json` present | Floor + self-protection + the project's `deny` / `ask` / `ask_on_default_branch` rules + the preflight phase gate. |
| `.claude/profile.json` present (any of the above) | Also **surface ownership** for surface subagents (below). |
| `gate-config.json` invalid (bad JSON, wrong types) | Floor and self-protection still **deny**. Every other Bash command and every subagent dispatch gets **ask** until the file is fixed. The reason quotes the problem. |

The project is found from `$CLAUDE_PROJECT_DIR`, from the git toplevel of the payload's `cwd`
(so a subdirectory works), and from the main checkout of a linked worktree. When these
differ, the rules of all of them are combined. The config is `.claude/gate-config.json`.

What the gate finds has three levels. **deny** is a refusal everywhere. **ask** is a policy: a
person decides. **unsure** means the gate could not read what would run (a command built at run
time, code piped into a shell, a file the same call wrote): a person confirms it where one is
there, and it is refused where nobody is. [Permission modes](#permission-modes) has the table.

### The hard floor (always on in a Cohorte project)

A `git push` that **forces or deletes** and whose **destination** is the default branch is
denied, whatever the config says. It does not matter which branch is checked out. "Forces"
covers all of these:

- `-f`, `--force`, `--force-with-lease[=…]`, `--force-if-includes`. **Force-with-lease is
  treated as force.**
- abbreviations git accepts (`--forc`) and combined short flags (`-uf`, `-fu`)
- `--mirror`, `--delete` / `-d`
- refspecs starting with `+` (`+main`, `+feat:main`) or `:` (`:main`)

The destination comes from explicit `src:dst` / `dst` refspecs (`refs/heads/main`, `heads/main`
and patterns such as `refs/heads/*` or `refs/*` included), `HEAD`, and for a bare `git push` the
current branch with its `@{push}`/`@{upstream}` — after a `git checkout <b> && …` earlier in the
call, the branch the chain is on. `--all`, `--mirror` and the matching refspec (`:`, `+:`) count
as reaching the default branch, and so does `push.default=matching`. The default branch is
`default_branch` from the config. Without one, it is `origin/HEAD` plus `main` and `master`. Its
name is compared ignoring case (`MAIN` is the same ref file on a case-insensitive file system).

Config given for the call itself is read too, on the command line or written earlier in the
call: `-c push.default=matching`, `-c remote.<r>.push=<refspec>`, `-c remote.<r>.mirror=true`
and `-c branch.<b>.merge=<ref>` are applied to a bare push, and so is
`git config push.default matching && git push --force` (denied). A
`git branch -u <remote>/<name>` earlier in the call names one more place the push may land.

A force push whose destination can't be resolved gets **ask**: `"$BRANCH"`, a detached HEAD, a
`remote.*.push` config, an upstream set from a run-time value, or a key that can send a push
elsewhere and that the gate cannot apply — `push.default` (other than `current`, `simple`,
`nothing`), `remote.pushDefault`, `remote.*.url|pushurl`, `branch.*.remote|pushRemote`,
`url.*`, `include.*` — given by `-c`, `GIT_CONFIG_*`, `HOME`/`XDG_CONFIG_HOME` or a `git
config` earlier in the call. The other keys leave the push alone: `git -c push.gpgSign=false
push origin feat`, `git config push.autoSetupRemote true && git push`, `git config push.default
current && git push` and `git config remote.origin.prune true && git push origin feat` are
judged like the push itself.

Force-pushing your own feature branch after a rebase stays free — also after a switch in the
same chain (`git checkout feat2 && git push --force`). `git push --force --tags` with no
refspec pushes tags, and nothing else.

### The default branch moves only through a pull request (always on)

Merging is the developer's call, and it happens on the host, after review. So in any Cohorte
project, with or without `gate-config.json`, an agent cannot move the default branch locally:

| Denied | Example |
| --- | --- |
| creating, resetting, renaming, copying over or deleting it | `git branch -f main HEAD`, `git branch -M main`, `git branch -m feat main`, `git branch -m main old`, `git branch -D main`, `git checkout -B main`, `git switch -C main`, `git worktree add -B main ../wt feat` |
| writing its ref | `git update-ref refs/heads/main …` (or `HEAD` while it is checked out), `git symbolic-ref refs/heads/main …` or a symbolic ref that stands for it, `git fetch origin feat:main`, `git pull . feat:main`, `git fetch <another repository> '+refs/h*:refs/h*'`, and a push to the project's own repository: `git push . feat:main`, a path or `file://` URL of any of its worktrees, a remote whose URL is one |
| writing its remote copy, which the checks below trust | `git update-ref refs/remotes/origin/main <rev>` unless `<rev>` is already in the default branch's history |
| writing git's files by hand | `cp .git/refs/heads/feat .git/refs/heads/main`, `rm .git/refs/heads/main`, a redirection into it (`.git/HEAD` and `packed-refs` written by hand are **unsure**) |
| bringing other work into it while it is checked out | `git checkout main && git merge feat`, `git switch main && git rebase feat`, `cherry-pick`, `git reset --hard feat`, `git pull origin feat` |
| merging past the host's protection | `gh pr merge --admin` (read from gh's own option table: `gh pr merge 1 -s --admin`); a `gh api` write to `branches/<b>/protection` or `rulesets`, to `git/refs/heads/<default>` or `branches/<default>/rename` (percent-escapes decoded, `{branch}` filled in); a graphql mutation that changes branch protection or moves a ref — `updateRef`, `deleteRef`, and `createRef` unless the query itself names a branch other than the default one (`name:"refs/heads/feat-x"`) or a tag |

A start point is not a move: `git branch feat2 main`, `git branch -c main copy` and
`git checkout -b feat2 main` are free. So is a fetch of the repository into itself
(`git fetch . '+refs/h*:refs/h*'`, `git pull . main`).

Options are read from each subcommand's own table, the way git reads them: `-Bmain`, `-qB main`
and `--force-c main` are `-B main`; `git merge -S feat` merges `feat` (`-S` takes no separate
value); `git reset --hard feat --` resets to `feat`.

"Checked out" means on disk where the command works — after a `cd`, with `git -C <dir>`,
`--git-dir`, `env -C <dir>` or a literal `GIT_DIR=` — or after a `git checkout <default>` /
`git switch <default>` / `git symbolic-ref HEAD refs/heads/<default>` /
`git rebase <upstream> <default>` earlier in the same call (after `;` the gate assumes it may be
either branch). A switch is certain inside its own `&&` chain, a subshell included: `(git switch -c feature/x) &&
git commit -m x` is on `feature/x`. What the call did to a checkout stays
known wherever it ran: after a `cd`, inside `sh -c '…'`, `$(…)`, `xargs` or a script. A path
checkout (`git checkout <rev> <path>`, `-p`, `-- <paths>`) does not move HEAD; a detached HEAD
has no branch to move. A merge, rebase, cherry-pick or reset is allowed when the commit it
brings is **already in the default branch's history** — an ancestor of the local branch or of a
remote's copy (`origin/main`). So `git checkout main && git pull`, `git merge origin/main`,
`git reset --hard origin/main` and `--abort`/`--continue` stay free, as do `git merge main` and
`git rebase main` on a feature branch.

**Unsure (a prompt; refused in an unattended mode):** what the gate cannot determine.

- The branch can't be known — a `cd` or a `pushd` it can't follow, `git -C "$DIR"`, an exported
  `GIT_DIR` — and the command would bring commits in: `cd "$D" && git merge feat`. Revisions that
  are the default branch's own history whatever is checked out stay free: `origin/main`, `main`,
  `HEAD~1`, `@{u}` (`cd "$D" && git pull origin main`, `git rebase main`).
- A branch name, ref or refspec destination computed at run time that would be reset or written:
  `git checkout -B "$B"`, `git branch -f "$B"`, `git fetch . "feat:$B"`, `git rebase x "$B"`. A
  plain creation (`git checkout -b "$B"`) stays free.
- Revisions the gate can't see: `git cherry-pick --stdin` on the default branch, `git update-ref
  --stdin`; a `gh api graphql` query sent from a file or a run-time value.
- A push that reaches the default branch of a repository named at run time (`git push "$R"
  feat:main`), which may be the project's own.
- The default branch is only **maybe** checked out — a switch to a name computed at run time
  (`git checkout "$B" && git merge feat2`), one that may have failed, or a default branch the gate
  only guesses (no `default_branch` in the config and no `origin/HEAD`): what would be a deny is
  a question.
- History rewritten wholesale on the default branch: `git filter-branch`, `fast-import`, `replay`,
  `subtree`.
- A bare `git merge` / `git pull` / `git rebase` on the default branch after the call set an
  upstream (`git branch -u`, `branch.<name>.merge`): it would bring in whatever the new upstream
  holds — name the revision.
- A git alias the gate cannot read: one that runs a shell command (`!…`) with run-time
  arguments, one defined in a configuration it can't reach (`-C "$DIR"`, `GIT_CONFIG_*`, `HOME=`),
  aliases nested more than 6 deep. `-c core.hooksPath=<folder>` (other than `/dev/null`) makes
  git run hooks the gate does not read.

**Commands git itself runs are judged as commands:** `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`,
`GIT_SSH_COMMAND`, `GIT_PAGER` and the like, before the command or exported earlier in the call (so are
`GIT_CONFIG_COUNT` and its keys); a `-c` key that names a program (`core.pager=…`,
`core.sshCommand`, a credential helper); `git rebase --exec '…'`, `git bisect run …`,
`git submodule foreach '…'`, `git for-each-repo`, `--upload-pack=…` / `--receive-pack=…`. One
built at run time is **unsure**.

**Ask, not deny:** `gh pr merge` without `--admin`, a `gh api` merge (`pulls/<n>/merge`,
`POST …/merges`, a graphql `mergePullRequest`) and `glab mr merge` / `glab mr accept`. Merging
a reviewed PR is legitimate, but it is the developer's decision; the host's branch protection
still applies to it. In an unattended mode the ask becomes a deny. Also asked: `gh repo delete`,
`gh repo edit --default-branch`, `gh repo sync --force`, and a `gh api` write that changes the
default branch without naming its ref (a file committed through `/contents/`, `default_branch=`,
`merge-upstream`, a write to the repository itself). `gh alias set <name> '<expansion>'` is judged
on its expansion; one the gate can't read (`gh alias import`, a run-time value) is **unsure**, and
so is a `gh api` write to an endpoint computed at run time. A graphql `createCommitOnBranch` on a
branch the query names, other than the default one, is free.
(The company flow's own merge, `cohorte merge`, runs `gh pr merge` from its process after a
person typed `yes` — it never goes through an agent's Bash.)

**`curl` and `wget` straight to the host's API** are read as the `gh api` call they stand for —
`api.github.com`, a GitHub Enterprise `/api/v3/` or `/api/graphql`, GitLab's `/api/v4/projects/` —
with the same answers: `curl -X DELETE …/git/refs/heads/main` is refused, `PUT …/pulls/1/merge` is
asked, a GET, an issue or a feature branch is free, and so is anything on `localhost`.

**Not covered by this floor:** `git commit` on the default branch (a new project's first commit
is one) — add it to `ask_on_default_branch` (the generated config does). A plain push of the
default branch is a project rule too (`ask_on_default_branch: git push`); a force push of it is
the hard floor above.

The default branch is the profile's (`default_branch` in `gate-config.json`), else
`origin/HEAD`, `main` and `master`.

### A feature branch is pushed once ship-check passed

`/cohorte-ship`'s conditions are checked by [`ship-check.cjs`](scripts.md#ship-check),
and the gate holds the result: a `git push` of a branch — or `gh pr create` for it (`--head`, else
the current branch) — whose last path segment is the id of a spec (`specs/<id>.md`, status past
`draft` and before `merged`/`abandoned`) needs the `.claude/ship.ok` stamp ship-check wrote for
that id and branch, and the **tree of the commit being pushed** must equal the stamp's digest
(`.claude/` and `specs/` left out). Otherwise: **ask**, naming the spec and the reason (no stamp,
code changed since, something left uncommitted) — and in an unattended mode, deny.

- Unconcerned: a branch with no spec (`chore/x`), a `draft` spec, `merged`/`abandoned` (a revert
  branch), `--dry-run`, tags, deletions (the hard floor judges those), a push from a directory the
  gate can't resolve.
- **The trade-off.** Pushing a feature branch for safekeeping before it is reviewed is legitimate;
  in an interactive session it is one confirmation. Unattended, it is refused. A project that wants
  no such check sets `"ship_check": false` in `gate-config.json` (the generated config has no such
  key: the check is on).
- The stamp is self-protected like `preflight.ok` (a Bash write is denied, an edit tool asks). Like
  the preflight stamp, it proves ordering, not honesty: ship-check reads files the pipeline's own
  agents write (`verdict.json` is the review's), and `--confirmed` is the lead's word for the human's.

### Unwiring is the developer's call

`cohorte uninstall --project`, `cohorte uninstall` and `node <core>/lib/project.js unsync` remove
the hook registration, `cohorte-gate.py`, the pointer or the machine-wide core. An agent never
runs them — **denied** in any mode, for the lead and every subagent, by any spelling: a path to
the binary, `npx`/`pnpm dlx`/`npm exec`/`bunx cohorte`, `node …/cohorte/bin/cli.js`,
`node "$CLAUDE_CONFIG_DIR/cohorte/lib/project.js" unsync`, a command name computed at run time
(`$C uninstall --project`), inline code calling `unsync(…)`, or a script that does any of these.
You run it yourself, in a terminal or as a `! cohorte uninstall --project .` line in Claude Code
(`!` commands are yours: no hook sees them). `cohorte sync`, `install` and `update` stay
available in your own sessions (`/cohorte-update` runs `cohorte update`).

A **cohorte run** (a stage of the autopilot, a background run) never runs `sync` either, `node <core>/lib/project.js
sync` included — **denied** even where the project's settings allow it. `sync` turns `PIPELINE.md`, which a stage may
edit and commit, into `profile.json` and `gate-config.json`: the commands the gate lets through, and whose database is
shared. A clone where it never ran is wired by you: `cohorte sync`.

### Scripts the agent may have written

`Write x.sh` then `sh x.sh` used to be judged at neither step. Now, before a file runs, the gate
reads it when it may be the agent's own work, and judges its content with the same rules as a
command line:

- how it runs: `sh`/`bash`/`zsh`/`dash`/… `<file>`, `source`/`.` `<file>`, any path as the command
  name (`./x`, `scripts/gen`, `/tmp/x` — the `#!` line says how to read it; no `#!` means shell),
  `node`/`python`/`perl`/`ruby`/`bun`/`deno run`/`tsx`/`ts-node` `<file>`, also through a package
  runner (`npx tsx x.ts`, `uv run python x.py`);
- which files: **not yet reviewed code.** In a git checkout, a file that is untracked or differs
  from the merge-base of `HEAD` and the default branch (`origin/<default>` first) — so a script
  committed on the feature branch is still read, whatever wrote it (Write, a redirection, `cp`,
  `git apply`). With no default branch to compare against, every script is read. Outside any
  checkout (`/tmp/x.sh`), a file modified in the last 12 hours. Never read: code already in the
  default branch's history, git-ignored dependency folders (`node_modules/`, `.venv/`, `vendor/`,
  …), system folders (`/usr`, `/opt`, …), the machine-wide cohorte install and the gate's own
  files (agents can't write those). Another git-ignored file (`dist/x.sh`) is read when it is a
  shell script;
- how it is judged: a shell script exactly like a command (one level deeper: what it runs,
  writes, pushes); a Python/JS/Perl/Ruby file like inline `-c`/`-e` code — a protected path or the
  install named in it is asked about; when it starts processes, a deny pattern in its text is a
  deny, its string literals are judged as commands, and it is asked about if it names `git`,
  `gh`, `cohorte` or a command a gate rule names (an argv list the gate can't follow;
  `node:child_process` names a module, not the command `node`). A script larger than 256 KB
  gets **ask**;
- a project's `scripts/new-feature.cjs` and `remove-feature.cjs` start no process themselves: they hand their commands to
  cohorte's isolation library. Until they are on the default branch, running one gets **ask** ("this worktree script is
  not on the default branch yet: confirm, or merge it"; refused in a background run), and **deny** when a forbidden
  command is written in it as a string. A script of the project's own that does not use the library is judged like any
  other. `CLAUDE_CONFIG_DIR=…` or `HOME=…` in front of one, reviewed or not, asks unless that folder holds an install:
  the library is loaded from there;
- a file the same call wrote is judged on the text the call gave it, when the gate knows that
  text to the letter: a quoted heredoc (`cat > /tmp/t.py <<'EOF' … EOF` then `python3 /tmp/t.py`),
  an `echo` or a `printf` of literal words. `echo 'ls' > run.sh; source run.sh` is free,
  `printf 'rm -rf build\n' > y.sh; chmod +x y.sh; ./y.sh` is denied by an `rm -rf` rule. Known
  text added to a file on disk (`echo … >> scripts/smoke.mjs; node scripts/smoke.mjs`) is judged
  the same way, and the file like any file;
- any other file the same call wrote is not a file the gate can read: after `tee`, `cp`, `mv`,
  `ln`, `install`, `sed -i`, `dd of=`, `sort -o`, `curl -o`/`-O`, `wget -O`, a `git clone`, an
  unpacked archive, an unquoted heredoc or an `echo` that holds a `$`, running it — `./y.sh`,
  `sh y.sh`, `. ./y.sh`, `sh < y.sh`, `python3 y.py`, a file under the cloned or unpacked folder —
  is **unsure**;
- a script whose path is computed at run time is read when the call itself gave the variable a
  literal value (`F=x.sh; sh "$F"`); let through when only its folder is computed
  (`node "$S/smoke-t1.mjs"`: the project's own file); **unsure** when the file itself is unknown
  (`python3 $F`, `bash <(curl …)`).

Expect a confirmation on a new shell script the lexer can't fully parse, or that builds commands
from variables — in unattended mode that is a deny, which is the point: commit-and-review is
how a script becomes trusted.

### Self-protection

The agent must not be able to switch the gate off. In a Cohorte project, a Bash command that
writes, moves, truncates or deletes one of these files is **denied**:

- `.claude/gate-config.json`, `.claude/preflight.ok`, `.claude/ship.ok`, `.claude/settings.json`,
  `.claude/settings.local.json`, `.claude/hooks/cohorte-gate.py`, `.claude/hooks/cohorte-gate.cjs`,
  `.claude/profile.json` (it drives ownership)
- the `settings.json` and `settings.local.json` of every Claude config folder: `$CLAUDE_CONFIG_DIR`, `~/.claude`, and any
  `~/.claude*` that holds a cohorte install

A write of any kind (Bash, Write, Edit) inside the machine-wide install — `<cfg>/cohorte/`, `<cfg>/cohorte-ui/`, and the
`cohorte-*` commands, agents and workflows — is **denied**: only `cohorte install`/`update`, run by you, writes there.

The same goes for deleting `.claude/pipeline.json`, or any directory that contains one of
these files (`rm -r .claude`, `find . -delete`, `rm -rf ~`).

These operations are covered:

- redirections (`>`, `>>`, `>|`, `&>`) and `tee`
- `cp`/`mv`/`ln`/`install`/`rsync`/`scp`/`ditto`, including into a directory (`-t <dir>`)
- `rm`/`unlink`/`shred`, `truncate`, `touch`, `dd of=`, `sort -o`, `tar -cf <file>`
- `curl -o`/`-O`/`--output-dir`/`-D`/`-c`/`--trace…` and `wget -O`/`-P`/`-o`/`-a`, a download saved
  under its remote name included (`cd .claude && curl -O …/settings.json`)
- `sed -i` (BSD `-I` too), `perl -pi`
- `find … -delete` and `find … -exec <a command that writes> {}`: a test on the name in front of
  the action limits what is reached (`find . -name '*.pyc' -delete` touches none of them;
  `find .claude -name gate-config.json -exec unlink {} \;` does). Each action is judged on its own
  `-o` branch, `-prune` and negated tests included: `find . -name node_modules -prune -o -name
  '*.orig' -exec rm {} +` and `find . -name '*.pyc' -o -name x -delete` reach none of them,
  `… -o -name '*.json' -delete` does
- a symbolic link the call made to one of them, written through (`ln -s .claude/settings.json
  s.json && echo x > s.json`)
- `git rm` (but not `git rm --cached`) and `git mv`, their pathspecs read as git reads them
  (`git rm '.claude/*.json'`, `:/`, `:(glob)…`)
- `preflight.cjs`'s report argument, which it truncates

Each command's options are read from a table the way the command reads them: clusters
(`curl -sSLo f`), a value attached or after `=`, a long option shortened (`--in-pl`).

Paths are resolved through `cd`, globs, `~`, `$HOME`, `$PWD`, `$CLAUDE_PROJECT_DIR`, and a variable the
call itself gave a literal value (`F=.claude/gate-config.json; truncate -s 0 "$F"`,
`for f in .claude/*.json; do rm "$f"; done` — every literal the call gave the name stays a
candidate). A path is compared **by the file it names**, not by its spelling: another letter
case on a volume that ignores it (`.claude/SETTINGS.JSON`), a symlink, a second mount of the
same volume (`/System/Volumes/Data/…`) are the same file. A glob is matched name by name, as
the shell does: `rm *.json` at the root reaches nothing under `.claude/`; `rm .claude/*.json`
does. A target the gate can't resolve but that looks like one of these files gets **ask**. So do
`chmod`/`chown` on them (a symbolic mode such as `-w` included) and inline `python -c` /
`node -e` code that can reach them: it names one in one piece (`.claude/settings.json`), in
pieces that are paths (`Path('.claude') / 'settings.json'`, `join(d, '.claude',
'pipeline.json')`), by a string that ends at the `.claude` folder next to code that writes
(`shutil.rmtree('.claude')`, `open(f'{d}/.claude/{n}', 'w')`), or by a bare name from inside
`.claude/`. A sentence that mentions `~/.claude` or `.claude/agents/` — a comment, the text the
code writes to another file — is not a path, and is not asked about.

`git checkout [<rev>] -- <file>` and `git restore [--source=<rev>] <file>` naming one of them
are writes to it, and are **denied** like any other. A broader pathspec (`.`, `.claude/`,
`:/`, a glob, `:(glob)…`) and `git reset --hard|--merge|--keep` count only when a protected
file they cover differs from what they restore. The gate asks git
(`git diff --name-only [<rev>] -- <files>`); when git can't answer, the revision is computed at run time, or the
directory can't be resolved, the call gets **ask**. Index-only forms (`git restore --staged`,
`git reset [<rev>] -- <file>`) are free.

A program the gate does not know that is handed one of them as a file to write gets **ask**:
`npx eslint . -o .claude/settings.json`, `--output-file=…`, `gzip`, `patch`, `prettier --write`,
`npm --prefix <core> install`. One that says it only reads is not asked about (`--check`,
`--dry-run`, `--list-different`, `jsonlint`, `yamllint`, `ajv`).

Reading them (`cat`, `jq`) is free. `preflight.cjs` itself is allowed to write the stamp, but a
direct `date +%s > .claude/preflight.ok` is not. A `Write`/`Edit`/`MultiEdit` aimed at one of
these files gets **ask**, which becomes **deny** in unattended modes (see below). The hook is
registered for those tools, so this affects `/cohorte-setup` and `/cohorte-update`
whenever they edit one of these files with Write/Edit rather than through `cohorte sync`. Run
them interactively. Rules change through PIPELINE.md and
`/cohorte-update`, never by editing the generated file from inside a run.

### Surface ownership

Each surface's implementer owns one tree, `surfaces[].path`. The gate enforces this for edits;
it no longer relies on the agent and the reviewer to keep the boundary. The rules come from
`.claude/profile.json`, the parsed profile block that `cohorte sync` writes.

**Who is restricted.** A call made inside a subagent carries `agent_id` and `agent_type` in its
PreToolUse payload. `agent_type` is the agent's frontmatter `name`. When it equals a surface's
`agent` (or its `key` if `agent` is missing), that agent is restricted. Nobody else is:

- the lead (no `agent_id`, including a session started with `--agent`)
- the fixed `cohorte-review`, `cohorte-release` and `cohorte-profile-reader` agents
- any agent type that isn't a surface agent

**What it may write.** A surface agent may write, edit, move or delete files only under:

- its own `surfaces[].path`
- the entries of its optional `surfaces[].owns_also: []`
- the entries of the global `ownership.shared_writable: []` (lockfiles, for example)

Entries are relative to the checkout root. Each one is a file or directory, or a glob in which
`*` also matches `/` (`packages/*/package.json`).

The contract is **read-only** for every surface agent: `contract.path` and `contract.index`.
This holds even when the contract sits inside the agent's own tree or is listed in
`owns_also`. A profile with `contract.enabled: false` has no contract to protect.

| Tool | Enforcement |
| --- | --- |
| `Write`, `Edit`, `MultiEdit`, `NotebookEdit` | **Enforced.** A target outside the allowed paths is **denied**. The reason names the surface that owns it, or says the lead owns it. Paths are resolved with symlinks and `..` normalized, so `apps/api/../web` and `apps/api-v2` are not inside `apps/api`. `file_path`, `notebook_path` and per-edit `file_path`s are all checked. An edit call with no path the gate can find is denied. |
| `Bash` | **Best effort.** It reuses the self-protection target analysis: redirections, `tee`, `cp`/`mv`/`ln`/`install`/`rsync`, `rm`/`unlink`, `truncate`, `dd of=`, `curl -o`, `sed -i`/`perl -pi` on existing files, `git rm`/`git mv`, followed through `cd`, `sh -c`, `eval` and `$(…)`. Since 1.3.0 (COH-34) any such write that lands inside a project checkout is **denied** for a surface agent, even in its own tree — it writes with Write/Edit, which get the ownership check — and so is an inline interpreter script that opens a file for writing or copies, links or truncates one (`python3 - <<EOF … open(p,'w')`, `python -c`, `node -e … writeFileSync`, `cpSync`, `symlinkSync`, `linkSync`, `truncateSync`). Writes outside every checkout (`/dev/null`, `$TMPDIR`) are not. A target it can't resolve statically is **allowed**, not asked about (`> "$OUT/x"`, a path after an unresolvable `cd`). So is everything a tool writes by itself: formatters, code generators, `npm install`, scripts. |

The surface path is resolved against the checkout the target lives in. A linked worktree (a
sibling directory, or one nested under the main checkout) is judged against its own root, as long
as it belongs to this project. Targets outside every project checkout are not judged at all:
`/dev/null`, `$TMPDIR`, files under `~`.

**Inert when:**

- `.claude/profile.json` is absent (a project that has never run `cohorte sync`)
- it is unreadable, which also prints a warning on stderr
- `ownership.enforce: false` is set in the profile
- the agent's surface has no usable `path`

A deny stays a deny in every permission mode. The rule exists so that cross-surface work goes
through the lead: an implementer that needs a change in another tree, or in the contract, says
so in its handoff.

### Project rules — `gate-config.json`

Generated from the profile's `gate` block:

```json
{ "deny": ["node ace migration:fresh", "git push --force"],
  "ask": ["node ace migration:run", "psql"],
  "ask_on_default_branch": ["git commit", "git push", "git reset", "docker compose"],
  "default_branch": "main",
  "preflight": { "enabled": true, "agents": ["cohorte-review", "review"], "max_age_minutes": 30 } }
```

| Tier | Behavior |
| --- | --- |
| `deny` | Hard-blocked, on any branch. Deny wins over every ask anywhere in the chain. |
| `ask` | Confirmation prompt, on any branch. |
| `ask_on_default_branch` | Confirmation **only when the branch is the default branch or unknown**. Free on feature branches. For `git push`, a push whose **destination** is the default branch also counts. |

`deny`, `ask` and `ask_on_default_branch` must be lists of non-empty strings. A plain string
is read as a one-element list, with a warning on stderr, never character by character. Empty
strings are ignored with a warning. `default_branch` must be a string. `preflight` must be an
object: `enabled` a boolean, `agents` a list of strings, `max_age_minutes` a number ≥ 0. `0` is
respected: every stamp is stale. `ship_check` (default `true`) must be a boolean; `false` turns off
[the push check](#a-feature-branch-is-pushed-once-ship-check-passed). Anything else makes the config
**invalid** (see the table above).

#### How a pattern matches

The gate lexes commands the way a shell does, and **matches tokens, not substrings**. The
command is split on `;`, `&&`, `||`, `|`, `|&`, `&` and newlines, with quotes, escapes, `\`
continuations, comments and heredocs respected. In each simple command:

- leading `VAR=val`, `env [-i] [VAR=…]`, `command`, `builtin`, `exec`, `nice`, `time`,
  `nohup`, `timeout`, `sudo`, … are stripped
- the command's basename is lowercased: `GIT`, `/usr/bin/git`, `\git` and `"git"` are all `git`
- the pattern is lexed the same way. It matches when its command name is equal, its
  positional words appear in order at the start of the command's positional words, and
  each of its flags is present by meaning:
  - `rm -rf` matches `rm -fr`, `rm -r -f`, `rm -Rf` and `rm --recursive --force`
  - after an interpreter (`node`, `python3`, `tsx`, …) the pattern's first positional names a script
    file: `node ace migration:fresh` also matches `node ./ace migration:fresh`, an absolute path to
    `ace`, and — as a possible match — `node "$D/ace" migration:fresh`. A pattern word written with
    a folder (`node scripts/seed.js`) is compared as written
  - for git, global options (`-c k=v`, `-C dir`, `--git-dir=`, `--no-pager`, `-p`, …) are
    skipped to find the subcommand, aliases are expanded (configured ones, `-c alias.x=…`,
    and `git config alias.x …` earlier in the chain), and long options may be abbreviated
    (`git reset --ha`)
  - for `git push`, **any force form above satisfies a `-f`/`--force` pattern**, so one
    `git push --force` rule covers them all
- package runners are looked through: `prisma migrate reset` also matches `npx prisma migrate
  reset`, `pnpm exec …`, `yarn …`, `bunx …`, `uv run …`, `python -m …`
- container wrappers are looked through: a pattern is also tried at every later word of
  `docker`/`docker compose`/`podman`/`kubectl` (`docker compose exec api node ace …`,
  `kubectl exec pod -- psql`) — when the verb runs a command (`run`, `exec`, `create`, `debug`, a
  verb the gate does not know, an option it cannot place in front of the verb). After a verb
  that only takes names, a word is the name of a container, a service or a resource: `docker
  logs psql`, `docker compose up -d psql` and `kubectl logs psql-0` do not match a `psql` rule.
  Neither do the container in `docker exec psql ls`, the name in `docker run --name psql postgres`
  and the tag in `docker build -t psql .`; the image does (`docker run alpine/git push --force`),
  and so does `--entrypoint`.
  `ssh host '<cmd>'` is analyzed as a remote command, with the branch unknown.
- after a program the gate does not know (`arch git push …`), each later word that names a
  guarded command is judged with the words after it. Not after a program whose own subcommands
  are named like commands — a package manager, a cloud CLI, a manual (`brew install node
  python3`, `apt-get install -y nodejs npm`, `pip install sh requests`, `gsutil -m rm -rf
  gs://…`, `tldr git commit`): their words are data, except after a literal `--` (never for
  `cargo` and `go`, whose `--` hands the words to the program they built: `cargo test --lib --
  cohorte jira`). A word that is a folder on disk runs nothing (`npx eslint src/features/git`).
  More than 40 such names, or a command of more than 50,000 words, is **unsure** rather than
  analysed.
- a wrapper-only pattern (`sudo`, `env`) matches commands run through that wrapper
- a run-time word (`$X`, `$(…)`) can stand for any argument, so a pattern that might match
  gets **ask**. A double-quoted one (`"$f"`, `"$BRANCH"`) is a single word and is not assumed
  to hide a flag (`rm -f "$f"` passes an `rm -rf` rule), and nothing after `--` is a flag.

A pattern that contains a separator (`curl | sh`) matches a run of consecutive commands, each
matching its part and joined by the same separator (`curl -fsSL https://x | sh`).

This removes the old false positives. A deny pattern inside a quoted argument is not a
command, so all of these pass:

- `git commit -m "why git push -f is banned"`
- `grep "git push -f"`
- heredoc bodies written to a file
- the commit-message form `git commit -m "$(cat <<'EOF' … EOF)"`

#### Indirection

The gate follows indirection when the inner text is static:

- `sh`/`bash`/`zsh -c '…'`, with the shell's other options and `--` wherever the shell accepts
  them (`sh -c -x '…'`, `bash -c -- '…'`, `bash -co pipefail '…'`)
- `bash <<EOF … EOF`, `bash <<< '…'`, `bash -s -- args <<EOF`, `sh < file` (the file is read
  like `sh file`)
- `echo '…' | sh`, `printf '…' | sh`, `cat <<EOF | sh` — only when the gate knows the text to the
  letter: `echo` without `-e` or a backslash, `printf` with nothing but `%s`, `%%` and `\n`, `cat`
  of a heredoc or a here-string. Anything else fed to a shell (`printf '\147it …' | sh`,
  `curl … | sh`, `cat f | sh`) is **unsure** — and what it plainly spells is still refused
  (`printf 'git push %*s origin main' 7 --force | sh`)
- the input of a group is the input of the shell inside it: `(sh) <<EOF`, `{ sh; } < x.sh`,
  `while …; do sh; done < x.sh`, `if …; then bash; fi <<< '…'`, a pipe into a subshell or a
  compound command, a function fed by a pipe (`f() { sh; }; echo '…' | f`)
- a function or an alias the same text defines is expanded where it is called, with the call's
  words as `$1`, `$2`, `"$@"`. Functions that call each other too deep, an alias loop, `alias -g`
  and `alias -s` (zsh rewrites any later word) are **unsure**
- `eval "…"`, `eval -- "…"`, `trap -- '…' EXIT`
- `ssh host [options] [--] '…'`, and what `ssh host` or `ssh host bash -s` reads from a heredoc
  or a pipe
- `npm exec -c '…'`, `--call='…'`, `pnpm exec -c '…'`
- inline code: `python -c`, `py -3 -c`, `node -e`/`--eval=`, `perl -e`, `ruby -e`, `php -r`, `deno eval`,
  found behind each interpreter's own options (`ruby -rfileutils -e …`, `python3 -X dev -c …`,
  `node --stack-size 2000 -e …`), and code read from the input (`python3 - <<'PY'`). Code that
  starts processes is **unsure** — a call, not a word: `platform.system()`, `/v(\d+)/.exec(s)` and
  `require('./package.json').dependencies.execa` start nothing — and each of its strings that
  reads as a command is judged as one, also given word by word (`['git', 'push', '--force']`).
  Code that names a file the gate depends on (`.claude/profile.json`, the settings) is asked about when it shows a
  write, **unsure** otherwise: read such a file with Read or `cat`.
  Code built at run time (`python3 -c "$(curl …)"`, `"…open('$f')…"` with a variable the gate
  cannot read) is **unsure** too; a variable the call itself filled with plain text
  (`F=out; python3 -c "…open('$F/a.json')…"`) is put in its place and the code is read
- in inline code that starts no process a string is data: a message (`print('git push --force')`),
  a pattern or a comparison (`re.search('rm -rf', s)`, `s.includes('rm -rf')`, `'git push
  --force' not in text`), a value written to a file (`p.scripts.clean = 'rm -rf dist'`). A
  forbidden command in a string stays a **deny** when the string is handed to a function the
  code does not define itself (`run('rm -rf build')`) or when the code could start a process in
  a way the gate does not read (a module it does not know, `eval`, `getattr`, `__import__` —
  read from the code, not from the text of its strings). A string is a command by its own first
  words: a backtick or a command name inside a sentence (``"against a real `cohorte` 4.2 CLI"``)
  is text, and so is a file the code only reads (`readFileSync('notes.md', 'utf8')`)
- `$(…)` and backticks, judged on their own
- `find -exec`, `xargs`, `watch`, `timeout`, `env -S`, GNU `parallel ::: '…'`, awk's `system("…")`
  and `print | "…"`, `xargs -I{} sh -c '{}'` fed lines the gate knows. The names `xargs` appends may be options whatever the flags
  already written: `xargs rm` and `xargs rm -f` are both **unsure** against a `rm -rf` deny rule; after a literal
  `--` they cannot be (`xargs rm -f --` is not a possible `rm -rf`), and the reason says so
- `alias x='…'`
- `curl -K <file>`: the options the file holds, judged with the others
- `hub`, which is `git` for every command that is not its own; `hub api` is read like `gh api`
- other programs that run code: lua, `Rscript`/`R`, `osascript` (`do shell script "…"` is judged as
  the command it holds), `make --eval` and `make -f -` (their recipes and `$(shell …)`), `at` and
  `batch`
- `pwsh -c`, `powershell -Command`, `-EncodedCommand`: read like [a PowerShell call](#powershell)
- what node loads before the program: `-r`/`--require`, `--import`, `--loader` (and bun's `--preload`),
  `NODE_OPTIONS` in front of any command or exported, npm's `--node-options`. A file is read like
  `node <file>`, a `data:` URL like `node -e`; a package named by its name (`tsx`,
  `dotenv/config`) is dependency code
- a shell's start-up files, read like a script it runs: `BASH_ENV` (in front of any command, or
  exported), `ENV` for an interactive `sh`, `ZDOTDIR`, `--rcfile`, `--init-file`. `ENV=production
  npm start` names no file
- descriptors: `bash /dev/fd/3 3< x.sh`, `exec 3<<< '…'; sh <&3`, `exec < x.sh; bash`, and the
  input `sh -c 'sh' < x.sh` hands to the shell inside
- a value that flows through `read`, `mapfile`/`readarray` or `printf -v`: the text when the gate
  knows it (a here-string, a heredoc, `echo`/`printf` in front of the pipe or in `<(…)`, a file the
  same call wrote), split by `IFS` as the shell splits it —
  `read x <<< .claude/settings.json; rm "$x"` is `rm .claude/settings.json`. In a loop every line counts. When the text is not known but
  the command that prints it lists files the gate depends on (`find .claude -name '*.json' | while
  read f; do rm "$f"; done`, `for f in $(ls .claude/*.json)`), a write through that variable is
  asked; reading them, or copying them elsewhere (`cp "$f" "/tmp/bk/$f"`), is free
- `preflight.cjs`'s check commands, and `verify-run.cjs`'s `--dev` /
  `--ready` / `--check` / `--migrate` / `--migrate-down` commands (see below), however Node is started
  (`node --no-warnings …/preflight.cjs`, `bun …`) and in the deprecated `.sh` form too

### Commands handed to pipeline scripts

`cohorte sync` allowlists each `node <core>/pipeline/scripts/<name>.cjs` (one rule per script and spelling of its
path) in `.claude/settings.local.json`, which is not committed, so Claude Code approves a `preflight.cjs …` or `verify-run.cjs …` call without a prompt, and the commands those
scripts run get no prompt of their own. So each handed command is judged like any command (deny,
ask, floor, self-protection) and then, when nothing denied or asked, it runs unprompted only if:

- it is exactly a command the project's committed `.claude/profile.json` declares:
  `commands.*` (a string or a list, like `commands.security`), a surface's `*_cmd`, or
  `verify.surfaces.<key>.smoke`, each also with the ` 2>&1 | tail -40` fallback. Whitespace runs
  and port numbers (a worktree slot's) may differ;
- or every simple command in it matches a `Bash(…)` rule of `permissions.allow` in the settings
  Claude Code reads (`${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`, the project's
  `.claude/settings.json` and `.claude/settings.local.json`), with Claude Code's semantics
  (`prefix:*`, `*` wildcards, exact). A part with a substitution, subshell, heredoc or a file
  redirection never matches. A matching `permissions.deny` / `ask` rule denies / asks.

Anything else gets **ask** for the outer call, naming the inner command — **deny** when nobody can
answer (`bypassPermissions`, `dontAsk`). A handed command built at run time always gets ask.

`verify-run.cjs --env NAME=value` is **denied** unless `verify.e2e_env` of `.claude/profile.json` declares that variable
with that value (`{port}` and `{log}` may already be replaced): a variable can make a program run anything
(`MAKEFLAGS=--eval=…`). A value built at run time gets ask.

The same variable **in front of the call** reaches the same programs, so the rule is the same, for every script of
`pipeline/scripts/`: `MAKEFLAGS=… node …/verify-run.cjs …` is an **ask** unless `verify.e2e_env` declares the variable with
that value, and a **deny** when nobody can answer (`bypassPermissions`, `dontAsk`, a background run). That covers `env A=1`,
`cross-env A=1`, `export A=1; …`, `set -a`, a file read with `source`, and `A=1 sh -c '…'` around the call. A command of the
profile that holds its own variable is declared as it is. An `A=1; …` that is not exported does not reach the script.
The variables that only say something about the output need no declaration when their value is a plain word: `CI`,
`NO_COLOR`, `FORCE_COLOR`, `COLUMNS`, `TERM`, `TZ`, `LANG`, `LANGUAGE`, `LC_*` (`CI=1 node …/preflight.cjs …`).

A script is known by its file, whatever name or link leads to it, and **allowed** without asking only under its exact name in
`<core>/pipeline/scripts/`. No command is allowed without asking in a call that holds an expansion outside
[the short list](#expansions-in-a-command-the-gate-allows), so none that gives a variable a value while it expands.

`verify-run.cjs`'s own `--confirmed` flag changes none of this: the agent can set it. Its first argument must be
`run`, `stop` or `rollback-check`: any other is a **deny**, and one built at run time an **ask**.

Some run-time values are resolved first. `$HOME`, `${HOME}`, `~`, `$CLAUDE_CONFIG_DIR` and
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}` are the user's own environment, so they are expanded
from the hook's environment: `node "$HOME/.claude/cohorte/pipeline/scripts/kanban-move.cjs"` is
judged as that path. They stay run-time values as a bare command name (`$HOME`), and in a
command that names the variable other than as an expansion, however it is spelled
(`HOME=/tmp; …`, `HO\ME=…`, `for HOME in …`), or that uses a builtin able to assign a computed
name (`export`, `declare`, `typeset`, `local`, `readonly`, `read`, `mapfile`, `printf -v`,
`eval`, `source`/`.`, `let`, `unset`). Self-protection then doesn't substitute them either.
Other quoted run-time words are matched by their static parts: `node ace "$m:fresh"` may still
be `node ace migration:fresh`, but `node "$S/smoke.mjs"` can't. An unquoted expansion
(`node $TMPDIR/cov.mjs`) is field-split by the shell, so it may be any words and still gets
"ask" against a matching rule. A quoted command name whose directory alone is computed
(`"$S/smoke.sh"`) is judged by its basename.

Some cases can't be judged statically:

- a computed command name (`$x push`, `$DIR/tool` unquoted)
- functions, aliases or variables read as expressions that call each other more than the gate follows
- `… | base64 -d | sh`
- `eval "$CMD"`
- running or sourcing a file written earlier in the same command
- inline `python -c` / `node -e` / `perl -e` code that starts processes
- `git push` with run-time arguments

For these, a deny pattern found in the raw hidden text is a **deny**. Otherwise they get
**ask**, but only when there is something to protect: deny/ask rules exist, or (floor only)
the hidden text mentions git. A command the gate can't parse at all (an unbalanced quote) is
handled the same way. It is never a crash and never a silent allow.

#### Branch resolution

The branch is read with `git symbolic-ref -q --short HEAD` at the directory the command runs
in. A **detached HEAD** is unknown, and unknown is gated. A plain `cd <dir>` chained with `&&`
or `;` is followed, so `cd ../feature-worktree && git commit` is judged there. A `cd` is never
followed through a pipe.

The branch becomes unknown for the rest of the chain after any of these:

- `git checkout <branch>` or `git switch` (a file checkout `git checkout -- f` does not count)

  The exception is a new branch with a static name chained with `&&`: after
  `git switch -c <name> && …` or `git checkout -b <name> && …` (also `-C`/`-B`/`--orphan`), the
  rest of the chain is on `<name>`, so `git switch -c feat/x && git commit …` runs freely. It
  is not followed after `;` (a failed switch leaves HEAD where it was) or after
  `a || git switch -c …`. A push from the new branch only benefits when its destination is
  explicit (`git push origin HEAD:<name>`, or `git push origin <name>` when the config holds no
  `branch.<name>.merge` and no start point was given): a bare `git push`, `git push origin` or
  `git push origin HEAD` has an unknown destination, because git keeps an existing
  `branch.<name>.merge` and a start point may set one.
- `git bisect`, `git branch -m`
- `pushd`/`popd`, `cd -`, `cd $OLDPWD`, a `cd` that can't be resolved, `cd … ||`
- a subshell `( … )`
- `git -C`, `--git-dir`/`--work-tree`, `GIT_DIR`/`GIT_WORK_TREE` (assigned or exported)
- a `git checkout`/`git switch` that another process of the call runs (`sh -c '…'`, `$(…)`,
  `xargs`, a script)

(This list is about `ask_on_default_branch`. The default-branch floor above resolves a static
`git -C <dir>`, `--git-dir` and `GIT_DIR=` and reads the branch there.)

### Allowed without asking

Since 1.4.0 (COH-36), once no rule above denies or asks, the gate answers **`allow`** for a Bash
command that is safe, so an autopilot stage isn't stopped by a permission prompt on a read-only
pipeline. Every simple command (split on `|`, `&&`, `||`, `;`, newlines; heredoc bodies are data)
must be one of:

1. **Read-only**: `cat`, `ls`, `head`, `tail`, `wc`, `grep`/`egrep`/`fgrep`, `rg` (no `--pre`),
   `sort` (no `-o`), `uniq` (one file), `cut`, `tr`, `printf`, `echo`, `shasum`, `sha256sum`,
   `md5`, `stat`, `test`/`[`, `diff`, `cmp`, `jq`, `pwd`, `cd`, `basename`, `dirname`,
   `realpath`, `date` (no `-s`; `-f` only behind BSD's `-j`, where it is the format of the date
   given: `date -jf "%Y-%m-%d" 2026-01-01 +%s`), `printenv`, `env` (no arguments), `true`/`false`, `find` without
   `-execdir`/`-ok`/`-delete`/`-fprint*` (`-exec`: see 10), and the read-only `git` subcommands (`status`,
   `diff`, `log`, `show`, `rev-parse`, `ls-files`, `branch` listing, `blame`, `grep`,
   `merge-base`, …; no `--output`/`--ext-diff`). Locale-style prefixes (`LC_ALL=C`, `LANG=…`,
   `TZ=…`) are fine; any other `VAR=…` prefix is not.
2. **A profile command** for test, lint, typecheck, build, format or generate (`commands.*` and
   each surface's `*_cmd`, quiet variants included), or a longer command it prefixes — never
   install or deploy (dev and migrate: see 10).
3. **A pipeline script** of the core, `node <core>/pipeline/scripts/<name>.cjs`, by absolute or `~` path, with
   nothing between `node` and the script: `node -r ./x.cjs …`, `NODE_OPTIONS=… node …` and a look-alike in another
   folder are not. (Its deprecated `.sh` wrapper too, optionally behind `bash`.)
4. **A write under the temporary directory**: every redirection, `tee`, `cat > … <<'EOF'`,
   `mkdir`/`touch`/`rm` target resolves under `/tmp`, `$TMPDIR` or is `/dev/null`.
   **A deletion, in a background run** (1.17.0): `git rm [-f] [-q] [--] <file> …`, at most 20 files, each path written out,
   each a regular file the last commit holds, in the ticket's own linked worktree on a branch that is not the default one.
   The lead's only. Not `-r`, a glob, a folder, a symlink, `specs/`, `.github/`, `.claude/` or a file the gate protects;
   not in the main checkout. With somebody at the terminal nothing changes: Claude Code asks.
5. **A tool-results spill kept as evidence** (1.5.1): `cp [-p] <spill> <dst>` where `<spill>` is a
   Claude Code tool-results file under `<config dir>/projects/**/tool-results/` (by its path or its
   real path, when `projects` is a symlink) and `<dst>` lies under the project's `specs/reports/`.
   `cohorte sync` also allows Reads of those files at the real path of a symlinked `projects`.
6. **What agents really run** (1.5.2, COH-45):
   - read-only `gh`: `--version`, `auth status`, `pr view|checks|list|diff|status`, `run view|list|watch`, `repo view|list`,
     `issue view|list|status`, `release view|list`, `workflow view|list`, `secret list`, `variable list`, `label list` (never
     `--web`), and `gh api` when it is provably a GET of one endpoint, read the way gh reads its
     options (`-iX DELETE` and `-if a=b` are writes): no method other than `GET`, no
     `-f`/`-F`/`--field`/`--raw-field` unless `-X GET` is given (a query), no `--input`, no
     option gh does not have, no `graphql`;
   - `rustup` when it only prints: `target list`, `component list` (`--installed`), `toolchain list`,
     `show`, `which <tool>`, `--version` — not with a toolchain named (`+nightly`, `--toolchain`),
     which an older rustup installs when it is missing;
   - read-only `cohorte`: `ticket show|list|log|diff` (never `--follow`), `autopilot <id> --status`, `run … --status`,
     `doctor`, `version`, `--help`, with or without `--json` (never with `--pause`/`--cancel`/
     `--resume`/`--follow`);
   - `git` behind display-only global options: `-C <dir>`, `--git-dir`/`--work-tree` inside the
     project or one of its worktrees, `--no-pager`, and `-c` limited to `color.*`,
     `core.quotepath`, `column.ui`, `log.decorate`, `core.pager=cat|less`, `pager.<cmd>=true|false`;
   - the check-only form of a tool the profile's commands use — `prettier --check`/`-l`, `eslint`
     without `--fix`, `tsc --noEmit`, `vitest run` (plain or behind `npx`) — on paths inside the
     project, even when the path list differs from the profile command; and a profile command
     whose `--write` becomes `--check` (or `--fix` dropped);
   - `bash -c '<script>'` / `sh -c` / `zsh -c` with one literal script: the script is classified
     with the same rules, and allowed only when everything in it is (settings rules included).
7. **A profile package script written another way** (1.5.4): a profile `npm`/`pnpm`/`yarn` script
   with a location option — `npm --prefix <path>` / `npm -C <path>`, `pnpm -C <path>` /
   `pnpm --dir <path>`, `yarn --cwd <path>`, the path inside the project or one of its worktrees —
   `-w`/`--workspace <name>` in any position (npm), `npm run-script <s>` for `npm run <s>`, and
   `npm test` for `npm run test`. `npm --prefix <worktree> run generate` is allowed when the
   profile declares `npm run generate`. Never `install`/`ci`/`add`/`publish`/`exec`/`dlx`, a script
   the profile does not declare, a workspace it does not name, or a path outside the project.
8. **The profile's formatter on explicit paths** (1.5.4): when `commands.format` or a surface's
   `format_cmd` runs `prettier --write` (or `eslint --fix`), that tool's writing form is allowed
   on any explicit paths inside the project or one of its worktrees (`npx prettier --write
   apps/api/src/index.ts …`) — never a `..` path, an absolute path outside, a glob, or an option
   outside the check-only list.

9. **What background stages were denied for** (1.5.6, COH-51):
   - a pipeline script of the core by its path **or its real path**, under any Claude config folder:
     `$CLAUDE_CONFIG_DIR`, `~/.claude`, and every other `~/.claude*` folder holding a `cohorte/` install — so
     `node ~/.claude-perso/cohorte/pipeline/scripts/preflight.cjs …` (often a symlink to `~/.claude/cohorte`) is allowed even
     when the hook runs without `CLAUDE_CONFIG_DIR` in its environment;
   - a redirection, `rm` (never `-r`), `rmdir`, `touch` or `mkdir` whose targets lie under a checkout's
     `specs/reports/` (the gitignored report buffer: `feature-diff.cjs … > specs/reports/<id>.api.diff`, the closing's
     `rm -f specs/reports/<id>.verify/*`), never through `..`;
   - more read-only commands: `sed` that only prints (`sed -n '1,40p'`, `sed -n '/^## /p'` — never `-i`, `s`, `w`,
     `r`, `e`), `nl`, `which`, `lsof`; `git check-ignore`, `check-attr`, `for-each-ref`, `show-ref`, `name-rev`,
     `stash list|show`, `worktree list`; a glob after `--` in a `git` pathspec (`git grep -n x -- 'src/*.tsx'`);
     a read-only command by its system path (`/usr/bin/grep`); `npx --prefix <path inside the project> eslint …`.

11. **A file renamed inside the checkout**: `mv <file> <new name>`, two paths written out, the first an existing
   file, nothing at the second, both really inside the run's own checkout, neither a file the gate depends on nor
   under `.git/` or `.claude/`, no option. (A migration renumbered after a merge of main.) Never for a surface
   agent: its Bash writes stay refused.

A glob where an option could be read (`git`, `find`, `rg`, `sort`, `gh`, …) is accepted when it starts with literal
text that is not the start of an option: every name `apps/api/wrangler*` expands to starts with `apps/api/wrangler`.
`*.json`, `-*`, `[a-z]*` are not; `uniq`, `sqlite3`, `curl` and the check tools (`npx`, `prettier`, `eslint`, `tsc`,
`vitest`, whose paths are judged) take no pattern.

In a detached drive, a package manager changing the dependencies (`npm install -D yaml -w @p/api`, `pnpm add "zod@^3"`,
`npm ci`, a bare `yarn`, `yarn workspace @p/api add zod` — literal words, quoted or not) is an **ask** — a question a
person answers at CP2 — instead of the background refusal; its reason tells the agent never to edit the lockfile by hand.

12. **The text of the run's own pull request, in a detached drive**: `gh pr edit [<number>|<the branch checked out>]`
   with nothing but `--title`/`-t`, `--body`/`-b` and `--body-file`/`-F` (a file of the project or of the temporary
   directory), from a feature branch. A ship stage corrects the title or the description of the pull request it has
   just opened. Anything that changes more than the text keeps the background refusal: `--base`, reviewers, labels,
   `--repo`, a value built at run time, the default branch. So do `gh pr ready` and `gh pr close`; `gh pr merge` is an
   **ask**. The gate cannot check offline that `<number>` is the
   branch's pull request: only its text can change. In a session a person attends this command is left to Claude
   Code's own permissions, as before.

10. **What checks the running app, on this machine** (1.6.1, COH-58):
   - the profile's `commands.smoke`, its `verify.dev_server` command (with any port) and, only when `verify.db` is
     `local`, `commands.migrate` — exactly as written, nothing appended. A package script among them may be spelled
     another way with one thing added, a workspace by its package name: `npm run db:migrate:local -w @p/api` is the
     profile's `npm run db:migrate:local` (`-w ../elsewhere`, `-- --remote` are not);
   - `commands.e2e`, also behind the variables `verify.e2e_env` declares, each with a value its template allows
     (`{port}`: a port; `{log}`: a file under the temporary directory or `specs/reports/`);
   - `curl` that reads from `localhost`, `127.0.0.1` or `[::1]`: nothing sent, no redirect followed, printed or thrown
     to `/dev/null`;
   - `sqlite3 -readonly <file of the project>` with a `SELECT`/`WITH`/`EXPLAIN`/`PRAGMA` or `.tables`/`.schema`/
     `.indexes` — never `ATTACH`, `writefile`, `edit`, `load_extension`, `readfile`. Without `-readonly`: the file
     must exist, and only `SELECT`/`WITH`/`EXPLAIN`/`VALUES` or a listing dot-command may follow (no `PRAGMA`);
   - `find … -exec` of `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `stat`, a checksum, `du`, `basename` or `dirname`;
   - `vitest run` with `--root <path inside the project>` and an `--outputFile` under the temporary directory or
     `specs/reports/`, when the package script the profile runs for its tests uses vitest; a reporter or formatter is
     named, never given as a path.

A word a gate pattern names keeps a command out of this list wherever it stands (`npx psql`, a profile command
behind a wrapper) — except behind a command that only reads what it is given: `grep -rn psql .`, `rg psql`, `ls psql`,
`git grep -n psql`, `find . -name psql` name the word and run nothing. A background stage is no longer refused for
searching the code for a gated command's name.

Never allowed outright (Claude Code decides, as before): a write anywhere else, a `$(…)`/backticks
holding anything not itself safe, process substitution, a subshell, background `&`, `eval`,
a bad option in any form the command accepts (`sort --outp=f`, `sort -uo f`, `git grep -O'cmd'`,
`git grep --open-files-in-p=sh`, `rg --hostname-bin`, a second `sed` expression that writes), `git
symbolic-ref` with anything but `-q`/`--short` and one name, `rm`/`rmdir` of the temporary
directory itself (`$TMPDIR` is replaced by its value, then judged like a path written out),
`source`, a `sh -c`/`bash -c` whose script is built at run time or not itself safe, `xargs`, an unquoted expansion or glob where it could become an
option (`find`, `git`, `sort`, `rg`, …), network tools (except a local `curl`), `git push`/`fetch`/`pull`, and any command
a gate `deny`/`ask`/`ask_on_default_branch` pattern or a `permissions.deny`/`ask` rule of the
Claude Code settings names. `--check` answers `gate: allow` for the same commands. `cohorte sync`
(or `/cohorte-update`) copies the new gate into each project.

### PowerShell

On Windows without Git Bash, `PowerShell` is the only shell tool Claude Code has. A call of it is judged by the rules
of this page, the same as a Bash one, and so is `pwsh -c` inside a Bash call.

The gate parses the text as PowerShell does, 5.1 and 7 (a suite compares it with PowerShell's own parser), works out
what is static in it — variables, `$env:X`, arrays, hashtables and splatting, text operators and methods, functions,
aliases, scopes, branches and loops — and writes down the plain commands it amounts to. A value counts as static only when
the gate works it out exactly (a second suite runs generated snippets in PowerShell and compares the arguments); any other
is computed at run time, and asked about in a program's arguments or a path. The rules then judge those commands:
there is no second copy of them. `git push -f`, `& "C:\Program Files\Git\cmd\git.exe" push -f`,
`$a = 'push','-f'; git @a` and `iex 'git push -f'` are the same command.

| Written | Judged as |
| --- | --- |
| a program (`git`, `gh`, `npm`, `node`…) | itself, with the arguments PowerShell gives it |
| `Set-Content`, `Out-File`, `Tee-Object`, `>`, `New-Item`, `Copy-Item`, `Move-Item`, `Remove-Item`, `Expand-Archive`, `Invoke-WebRequest -OutFile`, `[IO.File]::WriteAllText`… and their aliases | a write, a copy, a move or a deletion of the same files; the reason names the cmdlet |
| `Set-Location`, `Push-Location`, `Pop-Location`, `$env:PATH = …`, `$env:GIT_DIR = …` | `cd`, `pushd`, `popd`, `export`: what follows is judged from there |
| `icacls`, `attrib`, `takeown`, `robocopy`, `xcopy`, `fc.exe`, `tree`, `.Kill()` | `chmod`, `cp` and `rm`, `diff`, `ls`, `kill` |
| `Invoke-WebRequest`, `.DownloadString(…)`, `Resolve-DnsName`, `Test-Connection`, `[Net.Dns]`, `-ComputerName` | `curl`, `ping`: allowed without asking for this machine only. So is a file of `\\server\share` |
| `A; if ($?) { B }`, `A; if ($LASTEXITCODE -eq 0) { B }` | `A && B`, which Windows PowerShell 5.1 does not have |
| `cmd /c`, `bash -c`, `wsl`, `Start-Process`, `Invoke-Expression`, `Start-Job`, `ForEach-Object { … }`, `& { … }`, a function or an alias of the call | what it runs |
| `Get-Content`, `Get-ChildItem`, `Select-String`, `Test-Path`, `Where-Object`, `git status`, the profile's commands, the pipeline scripts… | allowed without asking, like `cat` or `ls` |

Paths are compared as Windows reads them: `\` and `/`, letter case, `~`, `\\?\`, `\\localhost\C$`, `FileSystem::`, a drive
made by the call, `file::$DATA`, trailing dots and blanks, short names.

A project pattern may name a cmdlet: `Remove-Item -Recurse` in `gate.deny` matches `ri x -r` as well, and `rm -rf`
matches `Remove-Item -Recurse -Force`. In the settings, `PowerShell(…)` rules approve a PowerShell call; `Bash(…)` ones never do,
as the same words may be another command there, but a `deny` or an `ask` of either holds. The grants of a run
(`COHORTE_ALLOWED`) are read the same way: only the `PowerShell(…)` ones hold for a PowerShell call. A rule is compared
with the text as Claude Code does — its quotes and slashes included, whatever the letter case, an alias as its cmdlet — and never
approves a name the call gave another meaning.

A script without a byte-order mark and with letters outside ASCII is read twice, as PowerShell 7 does (UTF-8) and as 5.1
does (Windows' code page).

**Unsure**, among what the gate does not follow: a command name or a text computed at run time (`& $x`, `iex $x`), a
downloaded script, `Add-Type` (but for `-AssemblyName System.…`), `New-Object -ComObject`, a remote session (`Invoke-Command -ComputerName`), `Import-Module` of
a file, a method that starts a process, a cmdlet given parameters it does not have, `class`, `using`, `data`, and
whatever the parser does not accept. The reason says how to write it instead: quote the word, write the value itself, use an
operator, the Edit tool or several calls. A text that cannot be parsed is still denied when a piece of it would be. What a
script file (`.ps1`, `.cmd`, `.bat`) holds is read under [the same conditions](#scripts-the-agent-may-have-written) as any script.

### Expansions in a command the gate allows

Since 1.13.0 a call is allowed without asking (by the list above, a `permissions.allow` rule the gate applies, or a run's
grants) only when **every** expansion in it is one of these. They give a text and do nothing else, in bash and in zsh:

- `$NAME`, `${NAME}`, `$1`, `$@`, `$#`, `$?`, `$$`, `$!`, `${#NAME}`; a subscript that is an integer, `@` or `*`;
- `${NAME:-text}` (and `-`, `:+`, `+`, `:?`, `?`), `${NAME#text}`, `%`, `/`, `^`, `,`, and `${NAME:1:3}` with integers. The
  text is plain characters, `$NAME` or `${NAME}`;
- `$(…)` and backticks whose own commands are allowed;
- `$((…))` made of integers and operators, `$?`, `$#`, `${#NAME}`, and a `$(…)` that can only print a number: it ends with
  `wc -l` (or `-c`, `-w`, `-m`) of its input, `grep -c` in at most one file, `date +%s`, `git rev-list --count` or `echo 0`,
  with or without `| tr -d ' '`;
- `$'…'` with escapes both shells know; `~`, `{a,b}` and file-name patterns, with a zsh qualifier that runs nothing (`*(.)`).

Some builtins read a word as an expression, or set a variable. `printf` is allowed with a literal format and no `-v` or
`%n`, its `%d` with a number as above; `[`/`test` with `-eq` and the like between two such numbers, or with a text test on
quoted words.

A `\` at the end of a line goes on with the command only after a blank. Glued to something (`"$HOME\` and the rest on the
next line) it can build an expansion the gate did not read: the call is not allowed.

Anything else ends the approval of the whole call, not only of the command that holds it: a name in an expression
(`$((n + 1))`, `((i++))`), `[ "$n" -eq 1 ]`, `${x:=…}`, `${!x}`, `${x@Q}`, `${a[$i]}`, zsh flags (`${(f)x}`), `=(…)`, `<(…)`.
The gate does not deny these: with a person there, Claude Code's own permissions decide; in a background run the call is
refused. To count in a background run, print the numbers and let the agent add them.

### Detached drives (1.5.4)

A detached drive (`--detach`, `cohorte run`) has nobody to answer a permission prompt, which used to stop the
ticket at CP2. The engine sets `COHORTE_DETACHED=1` on its agents; the gate then **denies** a command it would
otherwise leave to Claude Code's prompt, with the reason "denied in a background run: read files with the Read tool
or the read-only shell commands the gate allows (cat, grep, rg, find, ls, `sed -n`, `git diff`, `git log`, `git show`),
write with Write/Edit, and run the commands the project's profile declares" — the agent adapts and the
stage continues. (The reason names no tool a stage session may lack: `Grep` and `Glob` are not in every stage's tools.)

What the gate finds has three levels — deny, ask, unsure — and each permission situation maps them its own way:
the table is under [Permission modes](#permission-modes). In a detached drive a policy **ask** is held as a
question at CP2, and an **unsure** is refused.

A call is covered by the run's grants when each of its simple commands either matches a grant or is one the gate
allows by itself, judged where the chain stands: `git commit -m x 2>&1 | tail -3`, `git add -A && git status` and
`cd src && git add -A` pass with the ship's grants; `git add -A && node x.js` is still refused.

An unattended **unsure** is refused with how to write the command so that the gate can read it ("one command per
call, literal command names and paths, no code computed, downloaded or piped into a shell or an interpreter"); a
question held for a person would only say that the gate does not know. Unchanged: a gate `deny`/`ask` match, what the Claude Code settings allow, and the run's own grants
(`COHORTE_ALLOWED`, e.g. the ship's push). Since 1.6.1, a permission asked by another tool than Bash (a `Read` outside the project, an MCP
call) is refused the same way by the engine, instead of stopping the run. Each denial is appended to `COHORTE_DENY_LOG`;
`cohorte autopilot <id> --status` lists them and `cohorte run --status` counts them ("denied in background").

1.5.6 (COH-51): a detached `Write`/`Edit` outside the run's own worktree (a commit message in `/tmp`) is denied the
same way, with where to write instead (`specs/reports/` of the worktree) — Claude Code would ask "outside allowed
working directories", and nobody answers. A stage of a feature that works in its own worktree gets the project's main
checkout as an added directory (`--add-dir`, `COHORTE_ADD_DIRS`): readable (verify reads the slot registry), writable
**only under `specs/`** (ship appends `specs/_product-updates.md`, the closing reconciles `specs/<id>.md`) — any other
edit there is denied, whatever the permission mode. The lead's conversation gets the same folder, read only: what is
not committed (`PRODUCT.md`, a generated profile, the specs of other tickets) is only there.

1.6.3 (COH-60): the engine lets the lead, build, review, fix and verify read the web (`WebFetch`, `WebSearch`) without
asking; the ship never gets it, as it holds the push. This grant comes from the engine, not from the gate. A deny or
ask rule of your own settings still wins, and `autopilot.web: false` in the profile turns it off.

### Conflict markers never get committed (1.5.6, COH-53)

In any Cohorte project, a `git commit` that would record a file with leftover conflict markers is **denied**,
naming the files. The commit is judged on what it records: the index; the work tree too with `-a` or when a
`git add` / `git stage` comes earlier in the same call (`git add -A && git commit -m …`: the index is not yet the
one that will be committed when the hook runs); the named files as they are in the work tree for `git commit -- <paths>`.
A file counts when `git diff --check` flags both an opening `<<<<<<<` and a closing `>>>>>>>` line in it: a line of
seven `=` alone is how a Markdown or reST title is underlined. `ship-check.cjs` refuses a merge in progress, an
unmerged file or a marker in a changed file (`conflicts`).

### Permission modes

| `permission_mode` | An `ask` or `unsure` verdict becomes |
| --- | --- |
| `default`, `acceptEdits`, `plan`, absent | `ask` (a human confirms) |
| `bypassPermissions`, `dontAsk` | **`deny`**, with the reason attached. Nobody can answer the prompt, and a clear refusal beats a prompt that silently auto-resolves. The reason also says how a human can allow it: run it in `default`/`acceptEdits` mode, change the rule in the profile's gate block and run `/cohorte-update` (gate-config.json has no allow list), work on a feature branch, or write the command with literal arguments. |

The three levels, by where the command runs:

| Level | Attended (`default`, `acceptEdits`, `plan`) | `bypassPermissions` / `dontAsk` | Detached drive (`COHORTE_DETACHED=1`) |
|---|---|---|---|
| **deny** — a rule or a floor forbids it | deny | deny | deny |
| **ask** — a policy: a person decides (`ask`, `ask_on_default_branch`, a merge, ship-check, a protected file edited) | ask | deny, with what a human can change | ask, held as a question at CP2 |
| **unsure** — the gate cannot read what would run | ask | deny, with how to write the command so the gate can read it | deny, same reason, logged in `COHORTE_DENY_LOG` |

A policy ask next to an unsure part in the same call stays an **ask**: the person decides the
whole call. What is neither — a command no rule names and the gate does not allow by itself — is
left to Claude Code's own permissions, except in a detached drive, where it gets the
[background refusal](#detached-drives-1-5-4).

The hook fires for every agent in the session: the lead, `/cohorte-build`'s implementers, and
Workflow subagents. Those run in `acceptEdits`, which does not auto-approve Bash or subagent
dispatches.

### Failing closed

In an active project, these cases are **denied** with a reason (JSON, exit 0):

- a Bash/Monitor/PowerShell/Task/Agent payload that can't be evaluated (non-object `tool_input`, non-string
  `command`, missing `tool_name`, an internal error)
- unparseable stdin that still looks like a tool call

Stdin that is not a tool call at all is ignored. Every git call draws on one time budget
(6 s), and an exhausted budget answers **ask**, never allow. A call that takes more than 10 s to check is **denied**, with a
reason that says so: before 2.1.295, Claude Code lets a call through when its hook is too slow to answer. The installer registers the hook
with `"onFailure": "block"`, so a hook that cannot start blocks too (from Claude Code 2.1.295; an older client lets
the call through when `node` or `cohorte-gate.cjs` is missing). Without a Python, the launcher answers in the gate's
place: a denial that says how to install one. `cohorte doctor` reports each of these.

### `--check` mode

For scripts and humans:

```
node .claude/hooks/cohorte-gate.cjs --check [--cwd DIR] [--unattended] [--shell bash|powershell] [--] <command…>
node .claude/hooks/cohorte-gate.cjs --check-dispatch [--cwd DIR] [--unattended] [--] <subagent_type>
```

It prints one line (`gate: allow` / `gate: ask — …` / `gate: deny — …` / `gate: defer — …`)
and exits 0 / 1 / 2 / 3, so `&&` stops on anything but a clean allow. A gate that crashes exits 2 (before 1.13.0 it could
exit 0 on a reason it could not print, so cohorte's scripts also read the word `gate: allow`). Allow means the gate
approves the command: no rule denies or asks, and it is a command of `.claude/profile.json` or
covered by a `permissions.allow` rule (see [Commands handed to pipeline scripts](#commands-handed-to-pipeline-scripts)),
or the gate is inert there. Defer means no gate rule matched, so only Claude Code's own
permission would decide; a script about to run the command without a prompt treats it as ask. `--unattended` escalates ask to deny. The command is a Bash one, unless `--shell powershell` says otherwise. Options are
only read before the command (or before `--`): a `--cwd=` or `--unattended` inside the command
is part of the command. Pass the command as one quoted string; several arguments are re-quoted.

**The chain's directory.** A `cd` into a folder of the project (or of one of its worktrees) moves
the chain there, and what follows is judged from that folder (`cd src && npm test`); so does `pushd`, which `popd` undoes. Three
run-time folders are known to the gate and followed when they are inside the project, written
in double quotes: `cd "$PWD"`, `cd "$CLAUDE_PROJECT_DIR"` and `cd "$(git rev-parse
--show-toplevel)"` — and a folder that exists under one of them, named in plain letters
(`cd "$CLAUDE_PROJECT_DIR/apps/api"`). Any other `cd` — home, `-`, another tree, any other path
computed at run time, `$CLAUDE_PROJECT_DIR` unquoted (unset, it is the home folder), a `..` or a
variable after them — ends what is the project's: from there on only reads and writes to an absolute temporary path are allowed
outright (`cd /etc && echo x > specs/reports/a.txt` and `cd ~ && npx prettier --write .` are
Claude Code's to decide).

**Words appended to a profile command.** `npm test -- src/a.test.ts` and `npx eslint .
--max-warnings 0` are the profile's commands with more words; `npm test --prefix /tmp/e`,
`make build -f /tmp/evil.mk` and `npx eslint . -o .claude/settings.json` are not. An appended
word may not be `--prefix`, `-C`, `--cwd`, `--dir`, `-f`, `--file`, `--makefile`, `--script-shell` or
`--userconfig`; may not name a file the gate depends on; and every path among them (a word, or
the value of `--opt=value`) stays inside the project or the temporary directory. A word
computed at run time (`npm test -- $FILE`) is accepted as before.

After the `--` of a package script (`npm test -- …`, `pnpm run lint -- …`) the words go to the
tool the script runs, so their names are no longer the package manager's: `npm run lint -- -f
json` (eslint's formatter) and `npm test -- --run --dir apps/api` (vitest's folder) are the
profile's commands. Their paths are still judged. A word that starts with `/` is a path only
when something is there: `npm test -- -t "/api returns 200"`, `--grep=/auth/` and
`--ignore-pattern '/dist/'` name no file (the root folder has no such entry), `-- --config
/etc/hosts` does. A lone `/` (`--base=/`) is the root folder, and is left to Claude Code.

### The company flow — what an agent can and cannot forge

Who decides is enforced in layers; know which one holds where.

| An agent of a run, with… | it cannot | it can still |
| --- | --- | --- |
| the **default permissions** (the gate on, Claude Code's prompts on, nothing broad allowed) | run a state-changing `cohorte` verb (any path, `node …/bin/cli.js`, `npx`/`dlx`; denied while `COHORTE_RUN_ID` is in the hook's environment — the hook is a child of the run, even when the variable is empty); unset or override `COHORTE_*` (`env -u`, `env -i`, `unset`, `export`, `VAR=` — read from the parsed words: a `grep 'COHORTE_X='` or a commit message that quotes one is not that); drive a pseudo-terminal (`script`, `expect`, `unbuffer`, `pty` in the code of any interpreter the gate knows); write under `<CLAUDE_CONFIG_DIR>/cohorte-ui/` by the parsed ways (redirects, `cp`/`mv`/`tee`/`touch`/`mkdir`/`tar -C`/`git -C … init`, Write/Edit; a target the gate cannot resolve but names `cohorte-ui` is asked); answer a permission ask, a ship-stage question or a security/irreversible/cost question from a file; make a person's decision (CP0, a ticket straight to the backlog, CP3 ship, merge, abandon, take-over) — those need a TTY and a typed `yes` | answer an ordinary question of its own run through a file — recorded `remote`, shown at CP3, never learned (what you type in the TUI or in `--follow` goes through the same file, but is on the decision log first: the decider learns from it); propose things in its answer |
| **broad interpreter permissions** (`Bash(python3:*)`, `Bash(node:*)`, or a script it wrote and is allowed to run) | — parsing cannot see inside a program: such an agent can write any file the user can | forge the flow's files — a feature record, a ticket note, the decision log, a lock. What it still cannot do: make the autopilot ship or merge on it. Shipping and merging happen only in the process where a person approved them (the page, or a terminal's `yes`), or in the background drive that terminal started — which checks the approval against the append-only decision log first; and a record another process rewrote past a person's checkpoint with no decision of theirs on file is flagged "changed outside cohorte" and nothing automatic runs on it. Forging both files consistently, from the right process ancestry, is beyond what a careless or prompt-injected agent does by accident — but it is not a signature: grant broad interpreter permissions only to agents you would let edit your shell profile |

The `cohorte` CLI also refuses a state-changing verb when any of its ancestor processes is the `claude` of a live
cohorte run (it reads the run files' child pid and start time), so scrubbing the environment does not help an
agent that runs it directly.

### What it does not guarantee

- **It is not a sandbox. Reviewed scripts run whatever they contain**, and so do
  `npm run deploy` (the `package.json` script is not read), `make nuke`, a program found on
  `PATH` (an agent can write `~/bin/git`), an ignored build output run by an interpreter
  (`node dist/x.js`), dependency code, and a git alias defined in a file the gate can't read.
  A written script is judged statically: code that builds its commands at run time
  (`spawn("git", args)`) or downloads them is asked about at best. An agent allowed to run an
  interpreter can do anything the user can.
- **Other tools are mostly out of scope.** Beyond `gh pr merge`, `gh api` writes to branch
  protection/rulesets/refs, `gh repo delete|edit|sync`, `gh alias set` and `glab mr merge`, host
  CLIs (`gh api -X DELETE …` on other endpoints, an HTTP client other than `curl` and `wget`, cloud
  CLIs) and inline code that builds its argv at run time
  (`subprocess.run(args)` only gets the generic "starts processes" ask; a literal list —
  `["git", "push", "-f"]` — is read) get past the specific rules.
- **Self-protection covers direct writes, not every way to change a file.** These can revert
  or remove a protected file without being flagged: `git checkout`/`restore`/`reset --hard`/
  `stash` (an uncommitted change to `settings.json`), `git clean -x` (the gitignored stamp or
  `settings.local.json`), `patch` run from inside `.claude/`, and a script that does the
  write itself. What fills the folder that holds those files is asked: an archive (`tar -x`,
  `unzip`, 7-Zip, `pax`, `cpio`), `git clone`, `git init`, `git worktree add` or `git submodule add`
  into `.claude` or `.claude/hooks` — not into a folder beside them (`.claude/worktrees/x`).
- **Known families the gate does not read yet** (silent today): a list read from a file on
  disk (`while read f; do rm "$f"; done < list.txt`); code other interpreters load first
  (`RUBYOPT`, `ruby -r ./x.rb`, `PERL5OPT`, `LD_PRELOAD`, an `.npmrc`'s `node-options`); a
  language the gate has no reading for, `crontab`, a shell escape inside a tool
  (`sqlite3 db '.shell …'`), `wget`'s own configuration. And by design:
  git commands that put a tracked protected file back from history (`git checkout -f <rev>`,
  `revert`, `read-tree`, `apply`, `stash`) — the gate guards against hand edits, not against
  checking out a reviewed revision.
- **A double-quoted variable is trusted to be one ordinary word.** `rm "$(printf -- -rf)" x`
  or `git push origin "$REF"` with `REF=+main` are deliberate obfuscation. They are not
  treated as flags (the push still asks under `ask_on_default_branch`).
- **The stamp can be faked.** `preflight.cjs r.txt true` produces a valid stamp without
  running a real check, and so does computing the digest by hand. The phase gate enforces
  ordering, not honesty.
- **Surface ownership depends on the payload.** It works only when Claude Code includes
  `agent_id`/`agent_type` in a subagent's hook payload. That is documented for subagents
  dispatched with the Agent tool. For Workflow-runtime subagents (`agent({agentType})`) it is
  assumed but not verified. Without those fields, the call is treated as the lead's and is not
  restricted.
- **It is static analysis**, deliberately conservative where it can't decide. Expect an
  occasional confirmation prompt on an exotic but legitimate command.

Branch protection on the remote, and human review before `/cohorte-ship`, remain the real
boundaries.

### The real boundary: branch protection on the host

Everything above runs on the agent's machine, as the agent's user. What makes the default
branch safe is the host refusing the push. On GitHub (Settings → Branches → a branch protection
rule for the default branch, or Settings → Rules → a ruleset targeting it):

- **Require a pull request before merging**, with **at least one approving review**; dismiss
  stale approvals when new commits are pushed; require review from code owners if you use them;
- **Require status checks to pass** (your CI jobs), and require branches to be up to date;
- **Block force pushes** and **restrict deletions**;
- **Do not allow bypassing the above settings** ("Include administrators") — otherwise
  `gh pr merge --admin` from a token with admin rights goes through;
- **Restrict who can push** to the default branch (or, with rulesets, no bypass list), so
  nothing lands except through a merged PR;
- optionally, require signed commits and linear history.

The token an agent uses (`gh auth`, a CI secret) should not have admin rights on the
repository. With this in place, the gate's floors are a fast, local early warning; without it,
they are the only line, and they are static analysis.

## The preflight phase gate

The `preflight` block of `gate-config.json` makes the gate enforce **pipeline ordering**, not
just command safety. A `Task`/`Agent` dispatch of a listed `subagent_type` needs a fresh
`.claude/preflight.ok` stamp. The default list is `["cohorte-review", "review"]`, and a
namespaced `plugin:cohorte-review` also matches. The stamp is written by
`node <core>/pipeline/scripts/preflight.cjs` only when typecheck + lint + tests are green.

The stamp is `<epoch> <HEAD sha> <tree digest>`. It is accepted only when all of these hold:

- it has **three fields** with a real digest whenever the dispatch runs in a git checkout. A
  bare `date +%s` or a pre-2.0 `<epoch> <sha>` stamp is rejected.
- its epoch is not in the future (more than 60 s ahead is rejected) and not older than
  `max_age_minutes` (default 30)
- its digest equals the **dispatch checkout's own** content digest: always the whole checkout, also
  when the preflight or the dispatch ran in a subfolder

The digest is the git tree id of the working tree, with `.claude/` and `specs/` excluded,
computed in a throwaway index. A file marked `assume-unchanged` or `skip-worktree` counts as it is on
disk; one that a sparse checkout leaves out counts as unchanged. Committing verified code keeps the stamp valid, and any real
edit (including a new untracked file) invalidates it. Because the digest is content-addressed
and compared only against the dispatching checkout, a green stamp from one worktree can't
green a review dispatched from another checkout with different content.

A **submodule**, or any git repository inside the checkout, counts as the commit it is on while its files are those of
that commit. As soon as they differ (an edit, staged or not, an untracked file, a change in a submodule of its own), it
counts as what it holds, its own `.claude/` and `specs/` included. Committing that work inside the submodule changes the
digest once more: the project then records another commit, so run the preflight again. One that is not checked out counts
as its commit. When git fails in one, there is no digest, so the dispatch asks. Each one that is checked out adds about 70 ms
to the digest: with some eighty of them the gate can run out of its time budget, and asks.

If anything fails, the dispatch gets **ask** (deny in unattended modes): the lead can't
accidentally review red code, and a human can consciously override. A config without the
block skips the phase gate.

## `settings.json` permissions

`cohorte sync` writes the pipeline's own allow rules. Into the repo's `.claude/settings.json`: read-only git and shell
commands (`git status`, `cat`, `ls`, `grep`, `jq`…) and the format commands. Into `.claude/settings.local.json`, which is
not committed, the ones that name a folder of this machine: each shipped script (`node <core>/pipeline/scripts/<name>.cjs`),
`Read` of the core and of tool-results files. `/cohorte-setup` adds the rest to `settings.json`:

- **`ask`/`deny` rules** mirroring the gate patterns. This is defense in depth: the hook
  catches the chained and obfuscated forms the rules miss, and the rules still apply if the
  hook is unregistered.
- **An `allow` list**, so agents never stall on prompts for read-only or verification work,
  even mid-workflow where nobody is watching. It covers:
  - the per-surface `test/lint/typecheck/build` commands and their quiet variants, and
    repo-wide equivalents
  - the retrieval provider's MCP tools

  Nothing matching a `gate.ask`/`gate.deny` pattern is ever allowlisted.
- **The PreToolUse gate hook** (above) and the PostToolUse formatter.

`/cohorte-update` patches all of this **additively**: it adds missing entries and
never removes or rewrites your custom keys. `/cohorte-check` flags drift between the profile's
gate block and `gate-config.json`, as well as double hook registrations.

## Division-of-labor rules the agents themselves enforce

Beyond the mechanical gate, the agent instructions carry hard rules the pipeline depends on:

- Implementers never edit the frozen **contract** (a mismatch is reported, never fixed) and
  never touch another surface's tree. For edits the gate now enforces this (see
  [Surface ownership](#surface-ownership)); for Bash, literal shell writes are denied outright (COH-34), the rest is best effort.
- Migrations are **append-only** everywhere. `gate.deny` commands are never run, even if the
  hook were absent.
- The `cohorte-release` agent never edits source, never force-pushes, and refuses staged
  secrets.
- `/cohorte-ship` is the only outward-facing step, and it always waits for an explicit human yes.
