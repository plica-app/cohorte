# Troubleshooting

First reflex, always: **`cohorte doctor`** in the shell, or **`/cohorte-check`** in Claude Code —
they check every piece of wiring and print the exact fix per failure. This page covers the
failures with a story behind them.

## Installation & versions

**`cohorte install` stops with "settings.json is not valid JSON".**
By design: Cohorte never rewrites a file it cannot parse (that would lose your model, env and
permissions). Nothing was changed. Fix the file — usually a trailing comma —
and re-run. `cohorte sync` does the same for the project's `.claude/settings.json`
and `.claude/pipeline.json`.

**`cohorte install <path>` is refused.**
Cohorte installs on the machine only. To wire a repo, run
`/cohorte-setup` inside it, or `cohorte sync <path>` for the gate wiring alone.

**The commands don't show up after installing or updating.**
Claude Code scans commands and agents at session start: restart it (or open a new session). Then
check `~/.claude/commands/cohorte-*.md` exists — or `$CLAUDE_CONFIG_DIR/commands/` if you set it.

**A heads-up says one of my files "differed from what cohorte installed".**
You edited a file Cohorte owns (or had one of your own on its name). Your copy is in
`~/.claude/cohorte/backup/<timestamp>/` and the shipped version replaced it. Put customisations in
`PIPELINE.md` §Conventions or your own commands — the installed files are regenerated on every
update.

**A command exists but its agent doesn't (or vice-versa).**
Half-copied or stale core. Re-run `npm i -g @plica/cohorte@latest && cohorte update`. `/cohorte-check`
check 1 (Core & pointer) also flags a missing `manifest.json` — the signature of a core copied by
hand.

**Kanban cards stopped moving — with no error anywhere.**
Every caller chains the shipped scripts with `|| true`, so a missing
`kanban-move.cjs`/`preflight.cjs` is a *silent* no-op. `/cohorte-check` check 1 is
the only thing that sees it; the fix is `cohorte update`.

**Cards move for some stages and not others.**
Run `kanban-move.cjs --check` (or `/cohorte-check` check 7, Kanban): it prints the resolved board,
or the exact link that is missing. Every stage
calls the resolver and reports what it printed.

**The board went quiet right after renaming the project.**
`kanban.boards` is keyed by the profile `name`, so editing `name:` in `PIPELINE.md` orphans the old
entry and no lookup matches the new one — a legitimate "no board configured", indistinguishable from
never having had one. `/cohorte-update` spots the orphan and offers to re-key it; or edit
the key in `~/.claude/cohorte.config.yaml` by hand.

**`pipeline.json` claims an old `core_version` on a current core.**
The pointer is written by `cohorte sync`, per repo. Warn-level, not broken — run
`/cohorte-update` (or `cohorte sync`) in that repo and commit the pointer.

**A workflow says the Workflow runtime is unavailable.**
`/cohorte-check` check 8 (Workflows) tells you which prerequisite fails: Claude Code < 2.1.154,
workflows disabled for the session, scripts missing from `~/.claude/workflows/`, or the
`cohorte-profile-reader` agent missing. The conversational commands are the designed fallback —
nothing is broken (except `/cohorte-audit`, which runs only as a workflow).

## Serena / retrieval

**Agents silently fell back to grep-and-read.**
The MCP server failed to start. Run the health check (`/cohorte-check` check 4): the usual causes are
`serena` not on PATH in the environment Claude Code was launched from (fix: the PATH-proof
launcher entry in `.mcp.json`, or `uv tool update-shell`), the tool uninstalled, or a hand-edited
entry. After repair, a **session restart** is needed before the tools appear — `/cohorte-check` says so
explicitly rather than reporting success on registration alone.

## Design

**A build says "the Figma frames could not be opened, so the layout comes from the written brief".**
The stages had no design access. Every run of the flow loads only the servers of the repo's `.mcp.json` —
never your claude.ai connectors, never the servers of your own Claude Code configuration — so a Figma
connector that answers in your interactive session does not exist in a build. Run `cohorte doctor`: its
**Design system** row names what is missing and the command for it. In order: `cohorte sync` (adds the
`figma` server to `.mcp.json` and allows its read tools), `/cohorte-update` (moves the design agent's tools
from `mcp__claude_ai_Figma__…` to `mcp__figma__…`), commit and merge `.mcp.json`, `PIPELINE.md` and
`.claude/`, then `claude mcp login figma` once on your machine. Since this fix the same state is said
before the build: at CP1 (*To look at before approving*) and at the build's design gate.

**`cohorte doctor` says the design server "is not signed in".**
`claude mcp login <entry>` in the project folder (or `claude` there, then `/mcp` → the server →
Authenticate). A headless run cannot open a browser to sign in: it starts without the server's tools, and
the run's first line says `MCP server "<entry>" is not connected (needs-auth)`.

**The doctor's design row is green but says "sign-in not checked".**
Claude Code has not connected to the project's server in an interactive session yet ("pending approval"),
so the doctor cannot ask it. Sign in with the command above; the first run of a ticket checks for real, and
CP1 says so if the server did not connect.

**`design.provider: claude-design` — the row warns that no stage can open a design file.**
The agents of that provider call a `DesignSync` tool that no headless run has. Add the MCP server that
serves your designs to `.mcp.json` and name it in `PIPELINE.md` (`design.mcp_server: <entry>`), or move the
designs to Figma; until then the stages build from the written brief and say so.

**CP2 says "no stage can do this: …".**
A finding or your own correction needs something the runs do not have — the reason names it and what it needs
(a design server signed in, a credential in the local env, a check only you can make). Give it, then
`cohorte checkpoint <id> correct --note "<what you gave>"`: one fix run tries the item again. Or `defer`: the
item stays open, the rest of the ticket goes on, and CP3 lists it. Before this fix such an item went round the fix
loop (a fix, a review, a fix one model up) and ended on "the review is not converging (0 blocking findings, not
going down)".

## Gate & permissions

**Every shell command in the project is refused (and edits and agent dispatches with it).**
The gate is registered fail-closed (`onFailure: block`) on `Bash|PowerShell|Monitor|Task|Agent` and
`Write|Edit|MultiEdit|NotebookEdit`: when the hook itself cannot run, Claude Code refuses every one of those
calls. Usual causes: no Python ≥ 3.9 on PATH (the refusal says so, and what to install on your OS; `python3`,
`python`, and on Windows `py -3`, are looked for — never the Microsoft Store alias, never a Python inside the
project folder, such as an activated `.venv`), or `.claude/hooks/cohorte-gate.cjs` or `cohorte-gate.py` missing while
`.claude/settings.json` still registers it (a partial checkout, a deleted file). Fix: install
Python and restart Claude Code, or run `cohorte sync` to restore the hook files. A project synced by an older cohorte
names `python3` in its settings, which Windows does not have: `cohorte sync` there too. `cohorte doctor` reports a registration
whose file is missing as bad. Older Claude Code clients (< 2.1.295) ignore `onFailure` and fail
open instead.

**The gate is silent although `PIPELINE.md` has gate patterns.**
A missing or unparseable `.claude/gate-config.json` makes the hook allow everything (it never
bricks a repo over its config). `cohorte doctor` "Gate config" flags a config that is missing or
drifted from the profile, with the command that regenerates it from the `gate` block. Prove it
fires with
`node .claude/hooks/cohorte-gate.cjs --check "<a deny pattern>"` from the repo root.

**The gate prompts twice for the same command.**
Double hook registration in `.claude/settings.json`. `cohorte doctor` flags it; `cohorte sync` rewrites the
registration once.

**A review dispatch asks for confirmation about a "preflight stamp".**
The phase gate: preflight hasn't run green recently, or the code changed since it did. Run the
command's §0 preflight (or let it run — the prompt is the sign something skipped it). You can
consciously confirm through it; the point is that it can't happen *accidentally*.

**Every review dispatch claims the stamp is stale / "HEAD moved" on a clean tree.**
The `preflight.ok` stamp got committed. It names the tree it verified, so the commit carrying
it moves HEAD past that tree — the copy in git can never match its own commit, and it rides into
every clone and new worktree as a green nobody earned. Untrack it:
`git rm --cached .claude/preflight.ok` (`cohorte sync` already lists it in `.gitignore`;
`cohorte doctor` "Local artifacts" flags a tracked stamp as bad). The stamp
carries a content digest instead of keying on HEAD, so committing already-verified code no longer
invalidates it.

**Headless runs (workflow subagents, `claude -p`) get hard denies on gated commands.**
By design: in `bypassPermissions` there's nobody to answer an "ask", so the gate escalates it to
a clear deny. Run that operation interactively instead. A command the gate could not read (code
piped into a shell, a command name computed at run time, a script the same call wrote) is
refused the same way, with how to write it so that the gate can read it — see
[Permission modes](gate.md#permission-modes).

**Under `claude -p` (CI, a script, another agent), every pipeline script asks for permission.**
Claude Code ignores a project's `permissions.allow` until its folder has been trusted — the dialog
an interactive `claude` shows the first time — and a headless run never shows it (it prints
`Ignoring N permissions.allow entries … this workspace has not been trusted`). Open `claude` once in
the repo, or in a parent folder, and accept the dialog; `cohorte doctor` reports it as
**Folder trust**. Hooks are not affected: the gate runs either way.

**"preflight: not run — it needs a shell", or `cohorte doctor` warns on *Profile commands*.** A command of your
profile uses something only a shell understands (`;`, `||`, `>`, an unquoted `*`…), and this machine has no bash to run
it: Windows, where a Git Bash is never used, or a system without bash. The script refused it before running anything:
your code is not at fault. (On macOS and Linux the same command runs through bash.) Write the
line it prints instead in `PIPELINE.md`, then run `cohorte sync`. No line printed means the command holds logic: put
it in a script of the project and call that (`npm run check`, `node scripts/check.mjs`). What a command may use is
in [Shipped scripts](scripts.md#commands).

**"this secret scan is written the old way".** `commands.security` still holds the long shell line cohorte used to
document. The scan ran, through the script that replaced it; only this version does that. Replace the line with the
one printed (`node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default main`), then `cohorte sync`.

**`cohorte sync` or `cohorte doctor` says my agents "still call the .sh scripts".** They were rendered before the
pipeline's scripts became Node files. They work on macOS and Linux for this version, not on Windows, and not after
it. Run `/cohorte-update` in Claude Code: it renders them again. Commit `.claude/agents/`.

**Since an update, Claude Code asks before every `node …/pipeline/scripts/….cjs`.** The project still has the gate
and the allow rules of the version before. Run `cohorte sync` in it (or `/cohorte-update`), and commit.

**Something got past the gate.**
The gate matches the project's patterns against parsed commands; a pattern list cannot anticipate
every spelling of a destructive operation, and it is not a sandbox against a process that wants
around it. Add the pattern to `gate.deny` / `gate.ask` in `PIPELINE.md` and run
`/cohorte-update` — and keep **GitHub branch protection** on the default branch as the
hard boundary for the remote.

## The feature cycle

**`/cohorte-ship` refuses: freshness mismatch.**
Source (or the contract) changed after the SHIP verdict — the verdict is stale. Re-run
`/cohorte-review <id>`; ship only on the fresh stamp. This is the gate working, not failing.

**`/cohorte-build` keeps re-dispatching items that were already fixed.**
The spec's `## Remediation` checkboxes are the state. If a prior round's fixes were never ticked
`- [x]` (e.g. an interrupted `/cohorte-fix`), tick what the diff shows fixed, or run `/cohorte-fix` again — its
§3 reconciles the boxes from the handoffs.

**A worktree's review diffs against ancient code.**
The worktree is behind main. `/cohorte-check` check 6 shows "behind by N commits" per live worktree. For a feature
the flow drives, cohorte merges main in itself before its next stage, and before its merge (1.6.5) — never rebase it
by hand (a rebase also voids the reviewed digest). For a worktree you drive yourself, `/cohorte-fleet sync`, then
review again.

**A workflow run died mid-flight (session killed, headless audit interrupted).**
Disk state is safe by design: reports staged, remediation appended, backlog written — relaunch the
workflow (or continue conversationally) and it picks up from the files.

## The company flow and the screen

**A verb exits 4: "another process is driving this feature".** A drive or another terminal holds it. `cohorte
autopilot <id> --follow` attaches to it. If that process hung or vanished, `cohorte take-over <id>` (typed at a
terminal) clears the lease.

**The screen says "The process driving it has stopped".** Its drive died (a reboot, a kill). `o` on the screen, or
`cohorte autopilot <id>`, resumes it where it stood.

**An epic stopped moving: its next tickets never start.** `cohorte run <epic> --status` says who drives it.
`! no orchestrator` names why — its process is gone, you cancelled it, you stopped it with Ctrl-C, or it was run without a
terminal — and the command that starts it again (`cohorte run <epic> --detach`). When its process is gone without you
asking, your next decision on one of its tickets starts it again and says so; after `--cancel`, `--pause` or Ctrl-C it
stays stopped until you start it. `cohorte run --resume` is not that command: it answers `continue` on the open CP2s.

**The PR is open and its checks are red.** `cohorte autopilot <id>` (or `o` on the screen, or an epic's run by itself)
reads what failed. A job that failed opens the fix: at once, or behind a CP2 that names the job and its first error
— answer it with `cohorte checkpoint <id> continue`. The fix is reviewed, verified and pushed to the same PR; the
failing jobs and their log excerpts are in `specs/reports/<id>.pr-checks.md` in the feature's worktree.
`cohorte merge` refuses until the checks are green, and says which of these applies. Nothing starts when:
a job is still running (wait for the run to end); the red jobs were only cancelled or timed out (the warning names
them: `gh run rerun <run> --failed`, then they are read again); the red commit was pushed from elsewhere (pull it
into the worktree); or `autopilot.pr_fix_rounds` is `0`. *Still red after 2 fix rounds… cohorte stops here*: the cap
is reached — `continue` gives two more, or fix the branch by hand and push: once the checks are green the CP2 closes
by itself.

**I updated cohorte while an epic was running.** Nothing to do: within about fifteen seconds (at once after your answer, when it is asking you something) the orchestrator hands the run to
a process of the new version (its log says `cohorte was updated to X — the run goes on with it`), paused if it was
paused; a detached drive finishes its stage and the next stage starts with the new version. A run started by a
version before 1.8.2 cannot do that: stop it (`cohorte run <epic> --cancel`) and start it again
(`cohorte run <epic> --detach`) once — no ticket is lost, each goes on from where it rests. Run `/cohorte-update` in
the project too, when it suits you ([why](installers.md#updating)). The screen (`cohorte`) keeps the code it
opened with: quit and open it again.

**"this checkout's gate is older than the installed cohorte".** You are on a branch, or in a worktree, whose committed
gate dates from before 1.13.0. It cannot read the commands handed to `preflight.cjs`, so the preflight asks it about each
one, and refuses those it does not allow. Run `cohorte sync` there and commit it, or take the default branch in.

**`cohorte sync` says the project was synced with a newer cohorte.** A teammate updated the project before you updated
your machine: `npm i -g @plica/cohorte@latest && cohorte update`, then go on. Nothing was written.

**A verb exits 5 from a script or a Claude Code session.** It is a person's decision (CP0, ship, merge, abandon,
take-over…): type it at a terminal. What a session may relay (CP1 approve, CP2 continue/correct, a reply to the
lead) passes from a pipe with `--note "<your words>"`.

**`cohorte ticket list` is empty, yet the project has tickets.** They are in another Claude profile. The command
names it: `export CLAUDE_CONFIG_DIR=<that folder>` (or the shell function that picks it), then run it again.

**`cohorte` prints the usage instead of the screen.** The screen needs a terminal (not a pipe), does not run in CI
nor for an agent of a cohorte run (`COHORTE_RUN_ID`), and needs a cohorte project in the folder or below.

**The screen's mouse or its notifications get in the way.** `COHORTE_MOUSE=0` leaves the mouse to the terminal
(text selection), `COHORTE_NOTIFY=off` turns the notifications off.

## Starting over

Machine: `cohorte uninstall` (keeps your config and any file you edited), then `cohorte install`.
Project: `cohorte uninstall --project`, back up and remove `PIPELINE.md`, `.claude/agents/`,
`.claude/gate-config.json` (and optionally `specs/`), then re-run `/cohorte-setup`. Neither
touches the other.
