# Changelog

Entries are shown by `/cohorte-update` ("What's new") after a core refresh. Keep them short, user-facing, most
recent first. One `## <version> — <YYYY-MM-DD>` section per release.

The package was `cohorte` on npm up to 4.3.0; it restarts as `@plica/cohorte` 1.0.0. The history of
`cohorte` 1.0.0 → 4.3.0 is in the
[CHANGELOG at v4.3.0](https://github.com/plica-app/cohorte/blob/v4.3.0/CHANGELOG.md).

## 1.18.3 — 2026-12-31

- **A background stage no longer stops a ticket to read a config file.** A small script (`node -e …`) that only read
  `.claude/profile.json` held the ticket until you allowed it in a terminal. It is refused with the way to read the file
  instead, and the stage goes on. In your own session you are still asked.

## 1.18.2 — 2026-12-31

- **Acceptance criteria from Jira lose their check boxes.** A box typed as text in a Jira list came through as `\[ \]` in front
  of every criterion. It is left out, as `[ ]` already was: sync the project once to clean the tickets you have.

## 1.18.1 — 2026-12-31

- **A red pull request shows what failed.** A test that passed was listed as an error when its name says "failure" or
  "error" ("… rather_than_a_failure ... ok"), and the fix round was briefed with a page of passing tests. Those lines are
  left out: you see the test that failed, and the round reads its message.

## 1.18.0 — 2026-12-31

- **`cohorte watch --json` says which epic a ticket belongs to.** Each ticket now comes with its key in your tracker, its epic
  (`parent`), its priority and what it depends on, and a change of any of them is a `ticket` event. An app that shows your
  tickets can group them by epic and name them `ORB-412`, as cohorte's own screen does, without reading each one.

## 1.17.1 — 2026-12-30

- **Approve a plan in one gesture.** `cohorte checkpoint <ticket> approve --detach`, typed in a terminal without a note, was
  refused ("--note is required") though nothing had to be said. It is recorded as your decision, and the rest runs in the
  background.
- A reply to the lead typed at the question, with `--detach`, was lost the same way. It reaches the lead now.

## 1.17.0 — 2026-12-30

Fewer points left for you at the end of a ticket, when an agent or the CI could have settled them.

- **A run can delete a file.** A file nothing uses any more was left as an empty stub, or stopped the ticket for you to delete
  it. The lead now does it with `git rm`, in the ticket's own worktree only, and only for files the last commit holds, so each
  one can be brought back. Never a spec, a CI workflow, a whole folder or anything in the main checkout.
- **A run reads cohorte's own files.** With two Claude configs that share one copy of cohorte (a linked folder), every stage
  was refused its own instructions. It can read them now, and the schemas of the `--json` answers.
- **What the CI proves is ticked by itself.** A criterion the spec tags `· pr-checks` stayed open in the pull request for ever.
  At the merge, when every check has passed, cohorte ticks it in the description. The spec file itself is not changed.
- A run may also use `cohorte ticket log` and `cohorte ticket diff` (read only).

After the update, `/cohorte-update` in each project gives its agents the new instructions; the rest needs nothing.

## 1.16.0 — 2026-12-29

What cohorte's own screen shows of a ticket can be read by another tool, so an app can show the same without a terminal.

- **`cohorte ticket show <id> --detail`**: what there is to decide (what is proven, what is not and why, what was decided on your
  behalf), the questions a stage asks, the errors of a red pull request, the review's findings, the files changed.
- **`cohorte ticket log <id> [--follow]`**: what a stage is doing, live. **`cohorte ticket diff <id> <file>`**: what it changed in a file.
- **`cohorte ticket answer <id>`**: a stage's question answered by a tool. It counts as relayed, and shipping asks to confirm it; a
  question of security, of cost or of what cannot be undone is still typed at a terminal.
- All four have a `--json` output with its schema (docs/reference/json.md).
- **Fixed: a ticket validated while it was still being filed made two issues in Jira.** The second write now waits for the first.
- Fixed: a verb whose output is cut (`cohorte ticket list | head`) no longer ends on a crash.

## 1.15.4 — 2026-12-29

- **A ticket closed in Jira is closed in Cohorte.** A pull of the whole project read the open issues only: a ticket
  finished in Jira by hand kept its last status here, for good, and was shown as being built by whoever reads it
  (Francois). A pull now also looks for the tickets still open here among the closed ones, and names a key it finds nowhere.
- A ticket Cohorte never took follows Jira both ways: put back to To Do there, it is no longer "building" here.

## 1.15.3 — 2026-12-29

- **A ticket's Markdown is drawn, not shown as its source.** The `Ticket` and `Plan` tabs, a question and its choices, and
  what is to decide printed `**bold**`, `## headings` and `[links](…)` as they were written. Bold, headings, lists, code,
  tables and links now have their own look, in the activity too; a link keeps its address beside its text. Titles lose
  their marks as well. A glob (`**/*.ts`) and a name with underscores are left alone.
- **The `Ticket` tab shows the whole ticket.** Its notes were nowhere on the screen: that is where a pull puts the parts of
  a Jira description that are none of Cohorte's sections. It also shows the changes you asked for, who asked for it, its PR
  and its date.
- A very long word no longer holds the screen for seconds.

## 1.15.2 — 2026-12-28

- **A finished conversation with the product owner is no longer said to be lost.** Cohorte keeps the last 120 runs of a
  project; once the conversation's own was deleted, it was listed as "lost" among what waits for you, though its ticket was
  there, even delivered. It is now found through its ticket.
- **What still waits for you is not deleted with age.** A conversation with no ticket yet, or whose ticket is still to
  validate, and the lead of a feature in progress are kept however many runs come after them.

## 1.15.1 — 2026-12-28

- **Pulling a large Jira project works, and takes far less time.** The session copied every description into its reply: 68
  open issues took six minutes, and Cohorte stopped it after five ("the Jira session took longer than 300s"). It now only
  classifies the issues, and Cohorte reads their texts in Jira's own answers: the same pull takes about a minute.
- **A pulled ticket has the whole text of its issue.** A section longer than 4,000 characters was cut, and the session could
  shorten others. A part of the description that is none of Cohorte's sections goes to the notes.
- An issue whose text did not come through is left as it is and named. A pull may take 15 minutes instead of 5.

## 1.15.0 — 2026-12-28

- **Before you ship, the screen shows what was decided on your behalf.** Shipping signs those choices off, and only the
  activity listed them. `Decide` now gives each one with its answer and what settled it (the spec, a convention, an answer of
  yours, the agent's own recommendation). The checkpoints answered from elsewhere take one line: the activity lists them.
- **An answer you type while a ticket runs in the background is yours.** Cohorte listed it among what was decided for you.
- **Once signed off, a choice is not listed again** when the ticket comes back to its last checkpoint.

## 1.14.1 — 2026-12-28

- **Cohorte's files no longer fail your project's lint.** Since 1.14.0 a project holds `.cjs` files of cohorte's, which a
  check of the whole repository (`eslint .`, `prettier --check .`) refuses. `/cohorte-setup` and `/cohorte-update` now add
  them to the ignore list and run the checks; `cohorte sync` says it when it adds the file. Already on 1.14.0: add
  `.claude/`, `scripts/new-feature.cjs` and `scripts/remove-feature.cjs` to your ESLint `ignores` and `.prettierignore`.
- **The project's agents name no folder of one machine.** Installed in another Claude folder (`CLAUDE_CONFIG_DIR`), cohorte
  wrote that folder in the agents committed with the project, where a teammate does not have it. They now name `~/.claude`,
  and say where to look otherwise. `cohorte sync` and `cohorte doctor` name the agents to render again: `/cohorte-update`.

## 1.14.0 — 2026-12-27

- **Cohorte runs on native Windows, without Git Bash or WSL.** Install, sync, the gate, the worktrees and the whole flow
  (`cohorte take`, `run`, `autopilot`, `ui`) go through the same Node code on Windows, macOS and Linux. What Windows needs
  is in the [Windows guide](https://github.com/plica-app/cohorte/blob/main/docs/guide/windows.md).
- **What proves it is cohorte's CI on Windows,** with a stand-in in the place of the model. No feature was taken from the
  ticket to the pull request by a real Claude session there yet.
- **In a team, everyone updates before the next `cohorte sync` is committed.** Then run `cohorte sync` in each project and
  commit it: the gate is now started by `.claude/hooks/cohorte-gate.cjs`, a new file of the project. Version 1.13 refuses
  to sync such a project and says how to update; 1.12 and earlier would put the old gate back. `gate.hook_form` has no
  effect any more: take it out of the profile.
- **The gate finds Python by itself** (3.9 or later, as `python3`, `py -3` or `python`), never one inside the project. No
  Python, a crash or a timeout is a refusal that says what to do.
- **PowerShell commands are judged like Bash ones,** with the same rules, `.ps1` and `.cmd` files included. What the gate
  cannot read is asked about, and refused in a background run. The `Monitor` tool, which runs commands too, is judged as well.
- **The worktree scripts are Node files.** If your project has `scripts/new-feature.sh`, run `/cohorte-update`: it renders
  `new-feature.cjs` and `remove-feature.cjs`. Commit and merge both: until they are on the default branch the gate asks
  before each `cohorte take`, and refuses them in a background run. The `.sh` still work on macOS and Linux.
- **Holes closed for Bash too.** `rm "$PWD/.claude/"*`, a copy or an extraction into a folder named at run time
  (`"$PWD/.claude"`, git's top folder), git variables exported earlier in the call, `npm exec -c`, `pushd`: the gate said
  nothing, or did not see the file it protects. In a background run they were already refused.
- **On Windows, run `cohorte sync` once in each checkout:** it writes the `PowerShell(…)` permissions to
  `.claude/settings.local.json`, a file of that checkout, not to be committed.
- **Read-only agents lose `PowerShell` and `Monitor` too,** where only `Bash` was taken away.
- **Ctrl-C always exits with 130,** and a stopped job no longer waits for what it left running.

## 1.13.2 — 2026-12-27

- **A `printf` command could freeze the gate,** with `%0A` repeated a few dozen times in its format, or thousands of zeros in
  one conversion. The hook then timed out: Claude Code 2.1.295 and later refused the command, older versions ran it
  unjudged, a forced push behind the zeros included. The gate now answers at once, with the same rules.
- **Run `cohorte sync` in each project and commit it:** the gate is a file of the project.

## 1.13.1 — 2026-12-27

- **An edit inside a submodule is no longer missed after the preflight or the review.** A submodule counted only as the commit
  it is on, so a file changed there and not committed left both stamps valid. What it holds now counts: edited, staged and
  untracked files, and submodules inside it. The same goes for a git repository inside yours that nobody recorded.
- **`ship-check` names a submodule with work not committed there** (row *submodule-edits*): what ships does not hold it.
  Commit and push inside the submodule, then record its new commit in your project.
- **If a submodule of your project has uncommitted work when you update,** run the preflight again, and the review of a
  feature that was already reviewed. A clean submodule changes nothing.
- **A spec staged and then edited again no longer voids the preflight.** git refused to leave such a file of `specs/` or
  `.claude/` out, so it counted as code.

## 1.13.0 — 2026-12-27

- **In a team, everyone on a project updates before `/cohorte-update` is committed there.** The new gate and agents call
  scripts that 1.12.0 does not have, and its `cohorte doctor` would advise a sync that commits the older gate. From this
  version on, `cohorte sync` refuses to put an older gate over a newer one, and says how to update your machine.
- **The scripts cohorte ships are Node files, on every OS.** `preflight`, `feature-diff`, `ship-check`, `verify-run`,
  `kanban-move`, `phase-clock` and `journal-count` no longer need bash, nor Git Bash on Windows:
  `node <core>/pipeline/scripts/<name>.cjs`.
- **What still needs bash:** the two worktree scripts rendered into your project (`scripts/new-feature.sh`,
  `scripts/remove-feature.sh`), and what starts them (`engine/src/ops.ts`): in a project that has them, `cohorte take` needs
  a bash on Windows too. Without them it makes a plain worktree and needs none.
- **Nothing here was tried on a real Windows machine.** The Windows job of cohorte's CI is what proves it.
- **The `.sh` names stay for one version,** as wrappers of the Node files (macOS, Linux). `cohorte doctor` and `cohorte sync`
  name the agents of your project that still call them; `/cohorte-update` renders them again. They also name the commands
  of your profile that do, or that call a script that does not exist, with the line to write.
- **An older branch keeps its rules.** Where the committed gate is from before this version, `preflight.cjs` asks it about
  each command and refuses what it does not allow; a background run there is allowed the `.sh` names only.
- **Updating while a review runs no longer changes the script under it,** and `cohorte uninstall --project` removes the
  old `.sh` rules whatever your config folder is called.
- **Your profile's commands run as before on macOS and Linux.** One written with words, quotes, variables and `&&` is
  started without a shell; any other goes to bash. On Windows, or without bash, a pipe works too, and what is left is
  refused before anything runs, with the line to write instead. `cohorte doctor` lists them (row *Profile commands*).
- **`secret-scan.cjs`** replaces the documented shell line for gitleaks and trufflehog in `commands.security`. The old line,
  word for word, still works in this version and says what to write.
- **A red preflight says the exit status of the check,** and the signal when it was killed.
- **`nohup` no longer keeps a script alive when the terminal closes:** Node resets the signal it ignores. Use `tmux`, or
  `setsid` on Linux.
- **A project whose `.gitignore` ignores `.claude/` as a whole gets its diff.** `feature-diff` ended with exit 3 there, and
  the preflight stamped no digest, nor did the gate find one.
- **An empty command of the profile is nothing to run:** skipped, and said, by the preflight and by verify.
- **`verify-run --env` takes only what `verify.e2e_env` declares.** A variable in front of a cohorte script
  (`MAKEFLAGS=… node …/verify-run.cjs`) follows the same rule: the gate asks you, and refuses it in a background run.
- **`commands.dev_ready` over `https`:** on this machine any certificate is accepted. On another host it is verified
  without the system's list of authorities: for one of your own, set `NODE_EXTRA_CA_CERTS`. A probe that is never ready
  says what the app answered.
- **A variable that only changes the output is let through in front of a cohorte script:** `CI=1`, `NO_COLOR=1`,
  `FORCE_COLOR=0`, `LC_ALL=C` and the like, with a plain value.
- **Security: the gate knows cohorte's scripts by their file, not by how their name is written.** On a Mac, a name spelled
  another way that the disk reads as the same one was approved without its commands being judged. The files the gate
  protects are compared the same way everywhere. Earlier versions have this problem too: update.
- **Security: the gate approves a call by itself only when it knows what each of its expansions does, in bash and in zsh.**
  Some forms of `${…}`, `$((…))`, `printf` and `[` run code or set a variable while the shell reads them, and a `\` at the end
  of a line could hide one. Calls that held one were approved, in a session and in a background run. Earlier versions have
  this problem too: update.
- **So a few ordinary forms are no longer approved without asking:** arithmetic on a variable (`$((n + 1))`, `((i++))`),
  `[ "$n" -eq 1 ]`, `${x:=…}`, `${!x}`, `printf -v`. In a session Claude Code's own permissions decide; a background run
  refuses the call. `$((1 + 2))` and `$(( $(wc -l < file) + 1 ))` still pass. The list is in `docs/reference/gate.md`.
- **Security: `--check` never ends with 0 on a refusal.** A command with a byte that is no text made the gate crash while it
  printed its answer, and `verify-run` and `cohorte ui` read that as an approval. Earlier versions have this problem too.
- **A command whose functions, aliases or variables call each other without end is answered at once:** the gate asks, or
  refuses it in a background run. It could run for minutes.
- **`secret-scan.cjs` reads the text files git takes for binary** (a line of `.gitattributes`, a UTF-16 file): a secret there
  passed as "no leaks found". What is not text, an image for one, is named in one line.
- **`secret-scan.cjs` also scans what the feature adds under `specs/` and `.claude/`:** both are committed. What it cannot
  read is named in one line: a git repository inside yours, a file git stores in another form (`filter=`), a changed file
  git was told not to look at.
- **`secret-scan.cjs trufflehog` no longer prints the secret it found** into the preflight report: it gives the kind and the line.
  What trufflehog found and does not hold for live is counted in one line, and is no failure. An error in its log is one:
  the scan may be incomplete.
- **The preflight stamps the code it checked.** If files change while the checks run, it names them, exits 2 and stamps nothing;
  a review runs it once more. A check that rewrites files at every run (a formatter without its `--check`) has to be
  given its form that only checks, or what it generates put in `.gitignore`.
- **The gate no longer misses an edit made after the preflight:** one of the same size in the second of a `git add`, one
  outside the folder the preflight ran in, one in a file marked `assume-unchanged` or `skip-worktree`. If your project has
  such marked files with local changes, or a sparse checkout with files outside it, run the preflight again after updating, and the
  review of a feature that was already reviewed.
- **Stopping a run of the checks stops all they started,** also a process that ignores the first signal after its parent ended.
- **Windows: the arguments of a batch file (`npm.cmd`, `pnpm.cmd`) are judged together.** A double quote in one
  and an `&` in another are refused, with what to do instead.
- **`rest.message`: what the lead last said,** in every JSON answer that carries `rest`, when it waits for your reply;
  `cohorte autopilot <id> --status` prints it.

## 1.12.0 — 2026-12-26

- **The conversations with the product owner are published:** `cohorte ticket list --json` and `cohorte watch --json` say
  which ones are writing, asking, waiting for your reply, filed, failed or lost, with their questions and last words, and
  `cohorte ticket ask … --detach --json` says which conversation it started. Another tool, François for one, shows them
  without keeping a copy. Fields are added only: nothing that reads today's outputs changes.
- **`cohorte run --resume` no longer answers a checkpoint in your place.** It continued every ticket resting at CP2, also
  one stopped by a review that does not converge or by a red PR. It now goes on only with what was paused, cancelled or
  interrupted, and names the tickets that still wait for you. A checkpoint says which it is: `cause` is `paused`,
  `cancelled` or `interrupted`.
- **What you write is never cut.** A note typed with a decision was cut at 4,000 characters without a word, and a reply
  longer than that was refused. Both now take 8,000, and say so beyond.

## 1.11.1 — 2026-12-26

- **A review that still counts a HIGH or a MEDIUM is never called clean.** After `main` was merged in, a full review with
  one MEDIUM led to "clean" and to a ship run that could only refuse it, then back to CP3, where approving started the
  same again. That MEDIUM is now fixed like in a first round, within the same limits; one that a review after a fix round
  should have parked is parked by a short run, never when it is a security finding.
- **`approve` at CP3 starts no ship that is sure to be refused:** what the review found comes first, and the ship follows
  on the approval you gave.

## 1.11.0 — 2026-12-26

- **A verification counts only for the code it ran on.** After a correction at CP3 and its fix, an item left open at CP2
  led straight back to "review and verification are clean — ready to ship" on the verification of the older code. The
  app is now verified again before CP3, whichever answer brought the ticket there, and also when you changed the code
  by hand; CP3 then says that no review read your change.
- **An approval you gave covers only code reviewed and verified as it is now.** The repair of a red PR, or a ticket that
  took `main` in after its CP3, comes back to CP3 when its verification was skipped or the code moved since.
- **The note you type with `approve` at CP3 reaches the ship:** the open criteria or the missing verification it settles
  are not asked again.
- **Nothing is reviewed or offered to ship before it is built.** A conflict fixed before the build sent the ticket to its
  review, and no answer led back to the build.
- **After a conflict fixed on an open PR, the review and the verification run again** before CP3, which said both were
  clean.
- **Two tickets that each add a line to `specs/_decisions.md` or `specs/refactor-backlog.md` no longer conflict:** both
  lines are kept, `main`'s first.
- **`cohorte checkpoint <id> reframe` or `correct`, typed without `--note`, asks for your words.** `reframe --detach` runs
  the lead's turn in the background.
- **A sibling's merge no longer covers the question a ticket waits on:** `main` is taken in once you have answered.
- **Closing the terminal of a running ticket leaves it at rest, ready to resume,** not "lost": the terminal may signal
  twice, and the second one quit before the ticket was put down.
- **A search with a stray backquote no longer stops a background stage:** it is refused, with how to write it.
- **An item you left open is not asked again.** The next fix and review get the list of the items no stage can do that
  you deferred, each with an id, and carry it back however they word the item: only a new one stops the ticket.
- **A new review only when the code changed.** Merging `main` without touching the ticket's own diff, or a fix round
  that changed no code, keeps the review; the tests, or the app, are checked again instead.
- **A PR whose checks were red merges only once they are green.** Before, checks running again after the repair, or none
  on the last commit, let `cohorte merge` through.
- **Your project's git hooks have ten minutes** instead of one, and are named when they take more or refuse the commit.
- **A pause or a cancel given during a long wait is obeyed** before the next push, merge or fix.
- **Verify migrates the database of a fresh worktree** before it starts the app. A remote database is migrated only
  for a ticket that declares `migrations: true`, a shared one never.
- **A PASS says what it did not check,** and so does CP3. A criterion that only the PR's checks or the merge can prove is
  listed in the PR.
- **Fewer questions:** the decider answers a behaviour question when the spec already does, and learns from what you
  answer in the TUI or with `--follow`.
- **`cohorte sync` writes no path of your machine in the committed `.claude/settings.json`.** The rules you wrote stay.
- **A cohorte run never runs `cohorte sync`,** even where the project's settings allow it: it would set its own
  permissions from a `PIPELINE.md` it may edit. You run it.
- **The question a stopped stage asked is put to you at the terminal** before its CP2; `later` leaves it open.

## 1.10.0 — 2026-12-26

- **The screen says what there is to decide.** A ticket that waits on you opens on a `Decide` tab: the open points and
  what each one needs, the criteria that are not proven and why, what the review left aside, cost and time, and what
  each key does.
- **What changed is read on the screen.** The `Changes` tab lists the files; Enter opens a diff on the full width.
- **A red PR shows its first errors** before you press a key, and the screen offers a repair only when one would start.
- **The header counts what waits on you:** red PRs, PRs to merge, tickets to answer.
- **An epic whose run has stopped says so,** and `r` starts it again.
- At an item no stage can do, `continue` is no longer offered: it did the same as `defer`.
- **Fixed:** criteria under a sub-heading, or past the sixtieth, were left out of the count shown before a ship.

## 1.9.2 — 2026-12-26

- **The gate reads more ways of hiding a command.** Values that go through `read`, `mapfile` or `printf -v`, shell
  start-up files and descriptors, code that node loads first (`-r`, `--import`, `NODE_OPTIONS`), and commands inside
  lua, R, AppleScript, `make --eval` or `at` are judged; what cannot be read is confirmed, and refused in a background
  run. PowerShell is confirmed unless it only prints.
- **`curl`, `wget` and `hub` get the same answer as `gh api`** when they merge, move the default branch or change its
  protection on GitHub or GitLab.
- **A worktree, repository or archive that would land in the gate's own folder** is asked about.
- **Fixed:** a container, tag or `--name` called like a gated command (`docker exec app psql …`) no longer asks, and
  `rustup target list` and the other rustup listings are no longer refused in background runs.

## 1.9.1 — 2026-12-26

- **The report on a PR's red checks shows the error.** On its first real use it named `CACHE_ON_FAILURE: false` as the
  first error and quoted eighty lines of downloads: the environment the runner prints before a step was read as
  output, and colour codes came in a notation the filter did not know. Both are gone from the excerpt, so the CP2
  and the fix start from the failing lines.

## 1.9.0 — 2026-12-23

- **A PR whose checks go red is no longer left alone.** When a job fails, cohorte writes what failed (the
  jobs, a bounded excerpt of each failing log) to `specs/reports/<id>.pr-checks.md` and opens a CP2 that names
  the job and its first error — or starts the fix at once, depending on the project's autonomy. The fix is
  reviewed, verified and pushed to the same PR. It needs no second CP3 while it stays a small repair of the
  PR's own files; otherwise CP3 says why.
- A job that was cancelled, timed out or is still running never starts a fix.
- New profile key `autopilot.pr_fix_rounds` (default 2, 0: off): past it, CP2 says it stops.
- `cohorte merge` on red checks still refuses, and now says what to do. On the screen, a PR with red checks
  offers `o read what failed`.
- An epic's detached run reads its red PRs itself instead of waiting behind them.
- A push to an already-open PR now commits the work the stages left in the worktree first.
## 1.8.3 — 2026-12-24

The gate after its audit: 103 deviations found by fuzzing and 12 by reading, closed by mechanism, then checked
against 5,125 commands real pipeline runs issued.

- **Three levels.** Besides deny and ask, the gate answers *unsure* when it cannot read what would run (code
  piped into a shell, a command name computed at run time, a script the same call wrote with unknown text). It
  asks in an attended session; under `bypassPermissions`/`dontAsk` and in a background run it refuses, and says
  how to write the command so that it can be read.
- **Now refused or asked.** Config written earlier in the call decides a push
  (`git config push.default matching && git push --force`). The default branch's ref written by other roads
  (`update-ref` of its remote copy, a symbolic ref, a wildcard fetch from another repository, files under
  `.git/refs`). Commands git itself runs (`GIT_EDITOR`, `-c core.pager=…`, `rebase --exec`, `bisect run`).
  `gh pr merge -s --admin`, `gh alias set`, repo-level `gh api` writes, graphql mutations that move a ref. A shell
  fed by the input of the group around it (`(sh) <<EOF`, a function fed by a pipe), `xargs -I{} sh -c`, awk
  `system()`. A script written in the same call, judged on its text when known. An unknown program handed a
  protected file, and a symlink to one. Words appended to a profile command that send it elsewhere.
- **No longer refused.** `(git switch -c feature/x) && git commit`, `git checkout feat && git push --force`,
  `git push --force --tags`. `find` actions judged per `-o` branch, with `-prune` and `-not`. Words after `--` of
  a package script. A gated word behind a command that only reads (`grep psql`), or as a container name.
  Package-manager subcommands (`brew install node`). Inline code whose strings are only data. A folder, a test
  filter or a sentence that contains the word `cohorte`.
- **In a background run** a stage may correct the title and the body of a pull request (`gh pr edit --title`,
  `--body`, `--body-file`) — nothing that changes where code lands. Read-only commands that were refused for
  want of an answer pass, and a dependency install becomes a question at CP2.
- A command of more than 50,000 words asks instead of timing out; two inputs that took 39 s and 6 s to judge
  take under half a second.
- **Known and still open**: values that flow through `read`, shell start-up files (`BASH_ENV`, `--rcfile`),
  Node preloads (`-r`, `NODE_OPTIONS`), other executors (lua, `osascript`, `make --eval`), `curl` straight to the
  GitHub API. `docs/reference/gate.md` lists them.

## 1.8.2 — 2026-12-23

- **`cohorte run` survives an update.** When `npm i -g @plica/cohorte` changes the installed code, the
  orchestrator hands the run to a process of the new version within about fifteen seconds — same tickets,
  `--parallel`, log, pause — and logs `cohorte was updated to X — the run goes on with it`. Nothing is cancelled,
  no checkpoint is answered. A detached drive does the same between two stages: the stage in flight ends as it
  is, the next one is started by the new version. The first update from 1.8.1 or older still needs the run
  stopped and started once.
- **A run nobody drives is never silent.** `cohorte run --status` says when a run has no orchestrator, why, and
  the command that starts it again (`orchestrator` in `--json` and in `cohorte watch`). A decision on one of its
  tickets (`checkpoint`, `lead`, `autopilot`, `merge`, `take`, or the same from the screen) starts it again in
  the background when you did not stop it; after `--cancel`, `--pause` or Ctrl-C it says so in one line instead.

## 1.8.1 — 2026-12-23

- **Pipeline stages can read Figma.** A run started by the flow loads only the project's `.mcp.json`, never a
  claude.ai connector, so an agent rendered with the connector's tool names had no design tool at all and built
  from the written brief. The design server is now one entry of the project's `.mcp.json` (`design.mcp_server`,
  default `figma`); `cohorte sync` writes it and allows its read tools. **Existing Figma projects:**
  `cohorte sync`, `/cohorte-update`, commit `.mcp.json`, then `claude mcp login figma` once per machine.
- **A design nobody can open is said before the build, not after.** `cohorte doctor`'s Design system row is red
  when no run can open a design (no entry, an agent with a connector's tool names, a server not signed in), with
  the command that fixes it. CP1 lists it first under "To look at before approving". The build opens the first
  design link before it starts anything.
- **An item no stage can do stops at CP2 at once.** A finding or a correction that needs a tool, an access or a
  credential the runs do not have, or something only you can do, is no longer sent round the fix loop: CP2 opens
  the first time with the item, why, and what it needs. `correct` once you gave it, or `defer` to leave it open
  until CP3, which names it. No model escalation, no second round.
- **"The review is not converging" says what is still open** (`1 HIGH finding still open — …, after 2 fix
  rounds`), never `0 blocking findings, not going down`.

## 1.8.0 — 2026-12-23

A full audit of the engine, the CLI, the prompts and the release chain: about a hundred fixes, each with a test.

- **A ticket taken again is a new attempt.** One taken again after an abandon is no longer closed as done by a
  CP2 `continue`; a delivered ticket moved back to the backlog can be taken again (`cohorte take`, `cohorte run`).
- **`cohorte run` no longer takes the same ticket at every tick** when `take` refuses it: a ticket not validated
  yet waits on you, one the tracker shows under way with no feature here fails with what to do. `defer` at a CP2
  works from `cohorte run`.
- **After a merge, an open sibling's re-review or conflict fix runs in a background drive of its own** instead of
  being lost when the merging terminal exits. A conflict with a feature waiting at CP2 leaves that CP2 open and
  names the conflict.
- **The fix loop measures progress against the previous review**, not against itself: findings going 5 → 2 → 1
  no longer raise the model or stop as "not converging". HIGH findings of a SHIP verdict count.
- **Recovery.** A merge whose process died is picked up from its PR; a lead cut while freezing a draft spec
  reopens CP1; a ship or merge approved with `--detach` is never carried out after a later, different answer;
  an agent left at work by a dead driver is stopped. Closing the terminal (SIGHUP) parks a foreground drive as
  Ctrl-C does — `--detach` drives are not affected.
- **`cohorte merge` is stricter.** A commit status in ERROR is red; a PR whose head lacks a default-branch merge
  that could not be pushed is not merged; a merge the forge refuses exits 1 and says why.
- **The decider no longer takes the recommended option when no vote was cast** (model unavailable, usage limit,
  timeout): the question goes to you. Votes that split over a cited source go to the escalation model, then to
  you.
- **Text that quotes a code fence or a conflict marker is read whole.** A plan, a Jira issue or a ticket holding
  ``` is no longer cut; a spec that quotes `<<<<<<<` no longer starts a "resolve conflicts" fix.
- **Tickets and Jira.** Tickets the product owner files under an epic of the same conversation are linked to it.
  A pull keeps a merged ticket done, keeps links to tickets not yet in Jira, matches an issue created without a
  returned key, and reads an epic with no description. `tickets.jira.mcp` accepts one name. Ticket text with
  `## ` headings or several lines comes back as written.
- **Profile.** A list or map wrapped over several lines keeps every item, and one never closed is an error instead
  of a shorter value; a `#` line inside a `|` block is kept. `autopilot.web` is turned off by `no`, `off`, `0` too;
  an empty budget keeps its default. `cohorte doctor` reports a malformed `surfaces`, and warns when
  `gate.default_branch` differs from `vcs.default_branch`.
- **`cohorte sync`, `doctor`, `specs`, `metrics` and `uninstall --project` run from a subfolder act on the project
  above it** (`cohorte sync .` still wires the current folder). If an older version wired a subfolder, run
  `cohorte uninstall --project .` there once. `--json` output of `doctor` and `specs` is no longer cut in a pipe.
- **Review workflow.** Its findings show at CP3 and in the screen; when its last step dies the verdict is
  `aborted` instead of the previous round's. The review after an aborted one is a full review.
- **Autopilot stages ask for one plain command per shell call** (no pipe, `$(…)`, `>>`, `;`), so the gate allows
  them without asking.
- **Screen.** A confirmation or a correction being typed is dropped when its ticket leaves the list: `y` or Enter
  never applies it to another ticket. CP1 says when the plan still has open questions.
- **Scripts.** `verify-run.sh` no longer loops on an option given without its value; `ship-check.sh` finds conflict
  markers in files with non-ASCII names; `kanban-move.sh` finds a board keyed by a name with a space.
- **Release.** The published tarball is the one that was tested: packed, checked and run before the publish job,
  which builds nothing while holding the npm token. A manual publish needs a green CI on that commit.
- **Docs.** The field reference covers `autopilot.*`, `migrations.*`, `verify.*` and `tickets.jira.model`; the
  install routes say which ones leave a `cohorte` binary; `cohorte ticket ask` is listed.

## 1.7.2 — 2026-12-23

- **`cohorte doctor` no longer fails in CI for lack of a git identity (COH-70).** A CI runner authors none of your
  commits, so the "Git identity" check is skipped there; on your machine it works as before.

## 1.7.1 — 2026-12-21

- **The lead checks its plan holds together before asking for your approval (COH-69).** Every criterion has a task,
  no task goes beyond the scope, nothing contradicts the project's conventions, standing decisions or `PRODUCT.md`.
  It fixes what it can on its own; what needs you shows at CP1 under "To look at before approving", one line per
  point. A consistent plan adds a single line, "consistency checked". It never blocks CP1.

## 1.7.0 — 2026-12-21

- **`PRODUCT.md` stays true after every merge (COH-68).** The lead writes, in the spec, what the feature changes for
  the product's users (§2 "Effect on the product": added, changed, removed — or `none` for a technical change), and
  the build folds those lines into `PRODUCT.md` in the feature's own diff: the review and the PR show them. The
  product owner always proposes from the current product. A project with no `PRODUCT.md` yet is not blocked: the
  lines are queued as before, for `/cohorte-product` to create the map.
- Your `specs/_template.md` is yours and is not rewritten: the lead adds the new block to each spec even when the
  template predates it (`<core>/templates/spec.template.md` shows it).

## 1.6.9 — 2026-12-18

- **An epic reopens when it gets a new ticket (COH-66).** A ticket filed under an epic that was done (by the product
  owner, `ticket create`, a pull) puts it back in the backlog, and your tracker shows it; it closes again with its
  last ticket.
- **The product owner corrects the ticket it wrote, instead of filing a second one.** Its next turn knows the tickets
  the conversation filed; and its questions always come to the screen as questions, never buried in its text.
- **`r` rejects a backlog ticket from the screen** (nobody works on it: a duplicate, a ticket no longer wanted), after
  a confirmation; your tracker and its epic follow.
- **A ticket's notes reach Jira**: `ticket push` sends them (a "Notes" section), and a pull brings them back.
- A rejected ticket goes to the project's rejected status in Jira — "Won't Do", "Rejected", "Abandonné", "Annulé",
  "Cancelled" — and a pull reads those as rejected. A project with none moves it to Done with the label
  `cohorte-rejected`, read back as rejected (it was left "To Do").
- `--json` into a pipe is never cut short (it stopped at 64 KB on a large `ticket list`).

## 1.6.8 — 2026-12-18

- **A new ticket from the screen (COH-65).** `n`, then your need in your words: the product owner writes the ticket
  with you, in the background. Its questions come up in **Waiting on you**, answered like the lead's; the ticket it
  writes waits for your validation and goes to Jira. `c` on it asks for a change. In a terminal:
  `cohorte ticket ask "<need>"`.
- **One project at a time.** `g` narrows the screen to the selected ticket's project and back; there, `Tab` and
  `Shift-Tab` go to the next and previous project. `G` shows every project of the profile, as `g` did.

## 1.6.7 — 2026-12-18

- **A conflict resolved on an open PR reaches it (COH-64).** After the merge took main in and a fix resolved the
  conflict, the release agent was asked to ship again, refused (the PR exists) and pushed nothing: the PR stayed in
  conflict. Now that code is reviewed and verified again, waits for your CP3, then is pushed to the open PR, whose
  checks run again before you merge.

## 1.6.6 — 2026-12-18

- **An epic closes with its last ticket (COH-63).** When the last open ticket of an epic is merged, the epic is done
  too (a rejected ticket does not count; an epic with no ticket stays open), and Jira shows it. An epic left open
  before this release closes at the project's next merge.
- A notification is no longer lost when what waits changes its words within a second (a question asked live, then
  kept for you).

## 1.6.5 — 2026-12-18

- **A PR behind main is never merged as it is (COH-62).** A ticket merged while another was opening its PR left that
  PR behind main, and its merge was refused for a conflict with nothing to fix it. Now a merge takes main first: clean,
  it is pushed and the PR merges once its checks are green again; a conflict starts the fix stage that resolves it, then
  the review, the verify and your CP3 as usual. A merge refused for a conflict does the same.

## 1.6.4 — 2026-12-18

- **The screen notifies you (COH-61).** While `cohorte` is open, even in a tab you are not looking at, what starts
  waiting on you (a plan, a question, a stop, a ticket ready to ship, a PR whose checks ended) is told outside it, and so
  are a merge and an epic finished. In herdr it is herdr's own notification; elsewhere the terminal's, the macOS
  notification centre, or the bell. Nothing while a stage runs, nothing of what waited when it opened.
  `COHORTE_NOTIFY=off` turns it off.

## 1.6.3 — 2026-12-17

- **What is left to do is under its epics (COH-60).** Each epic with its progress, its tickets below, the tickets with no
  epic apart; bugs and tech tickets are marked. An epic opens on its tickets and its goal, a ticket names its epic.
- **An epic runs from the screen.** `r` starts `cohorte run <epic>` in the background after a confirmation, then `p`
  pauses it and `s` stops it. Plans, shipping and merges still wait for you. Enter never runs one.
- **Agents may read the web.** The lead, build, review, fix and verify read pages and search (`WebFetch`, `WebSearch`)
  without asking: in the background it was refused, as nobody could answer. Never the ship, which holds the push; a
  deny or ask rule of your own settings still wins; `autopilot.web: false` in the profile turns it off.

## 1.6.2 — 2026-12-17

- **The activity is read from its end (COH-59).** The screen's Activity tab opens on the latest line and follows it,
  whether a stage runs or waits on you; scrolling up holds still, coming back down follows again. At a checkpoint, what
  you sign off (stages, findings, decisions) is what it ends on.
- The log says in a few words that a run was cut or refused something, instead of the message meant for the agent; list
  items align under their text.

## 1.6.1 — 2026-12-17

- **The screen says why it waits (COH-58).** Redesigned: the reason is the first thing the details show, a stepper
  (Ticket → Plan → Build → Review → Verify → Ship → Merge) says where the ticket is, and the list carries the same as a
  bar under each title. A question is shown whole, each choice with what it means.
- **Everything scrolls, everything clicks.** `→` goes into the details, the arrows and the wheel scroll them, and their
  position is written. Tickets, tabs, answers and actions take a click (`COHORTE_MOUSE=0` turns the mouse off; hold Shift
  or Option to select text).
- **`cohorte` in a folder of projects** lists the tickets of all of them. Colours follow the terminal's own background,
  light or dark. To do is in the order to take them: priority, not blocked, then the epics in theirs.
- **The lead is no longer killed in the background.** A tool that would ask a permission (a Read outside the project) is
  refused with a reason, and the run goes on; a question the lead asks is kept, shown, and answered as your reply.
- **Fewer permissions.** The gate allows what checks the app locally: the profile's smoke, dev server, e2e and local
  migration, `curl` to localhost, `sqlite3 -readonly`, `find -exec` of a read, `vitest run --root`. A formatter or
  reporter given as a path is no longer allowed. `feature-diff.sh --out` writes a report without a redirection.

## 1.6.0 — 2026-12-17

- **`cohorte` opens a screen over the flow (COH-57).** Typed alone at a terminal (or `cohorte tui`), it shows every
  ticket of the project with what waits on you first, the stages, cost and live log of the one you choose, its plan and
  its ticket. From it: validate or reject (CP0), take, reply to the lead, approve, correct, continue, reframe, answer a
  question, pause, stop, resume, ship and merge. `g` shows every project of the profile, `u` pulls the tickets, `?`
  lists the keys.
- It follows the rules of the verbs: a decision typed there is recorded as yours, shipping and merging ask to confirm,
  and every stage runs in the background — closing the screen stops nothing. Abandoning, and a gate that asks before a
  worktree, are finished in the plain terminal, which then gives the screen back.
- In a pipe, in CI or for an agent of a run, `cohorte` alone prints the usage as before. Nothing more is installed: the
  screen ships as one built file (Ink and React embedded, their licences beside it).

## 1.5.7 — 2026-12-17

- **`ticket pull` never validates a ticket for you (COH-54).** A ticket waiting for its CP0 (`validate`) or still in
  discussion keeps that status when Jira says To Do or In Progress; only Done or Rejected change it.
- **`ticket pull` says what it leaves behind (COH-55).** Open issues with comments are named with their number:
  comments are not pulled, what matters goes in the description.
- **The wrong Claude profile is named (COH-56).** When the project's tickets live in another `~/.claude*` folder,
  `cohorte ticket` says which and gives the `export CLAUDE_CONFIG_DIR=…` to run, instead of "no tickets" and
  `cohorte adopt`.
- **A test fake must look like the real thing (COH-46).** Implementers copy the installed library's shape and take one
  real API error through the real client to the screen; the review checks every fake against the library's types.

## 1.5.6 — 2026-12-16

- **A background ship and closing ask nothing (COH-51).** Cohorte's own pipeline scripts are allowed under any
  Claude config folder — `$CLAUDE_CONFIG_DIR`, `~/.claude`, any `~/.claude*` holding a cohorte install, by path or by
  real path — even when the hook runs without `CLAUDE_CONFIG_DIR` (`~/.claude-perso/cohorte/…/preflight.sh` was
  denied). Also allowed: `sed -n`, `nl`, `lsof`, `git check-ignore`/`stash list`/`worktree list`, pathspec globs after
  `--`, `/usr/bin/grep`, `npx --prefix <project> eslint`, and writes or `rm -f` (never `-r`) inside
  `specs/reports/` (`feature-diff.sh … > specs/reports/x.diff`). The commit message goes to
  `specs/reports/<id>.commit.md`, never `/tmp`; a detached Write outside the worktree is denied with where to write.
  Ship, verify and the closing get the main checkout as an added directory, writable only under `specs/` (product
  updates queue, the reconciled spec).
- **Verify proves the flow (COH-52).** New profile keys: `local_env` writes the local dev env files a dev server
  needs (`apps/api/.dev.vars`, dev values, `{random}` secrets) into the main checkout and each worktree, never
  committed; `verify.dev_server` (command, ready, first port) and `verify.e2e_env` give each ticket a free `{port}`
  and the dev server's log as `{log}` (`verify-run.sh --port-from`, `--env`); `verify.surfaces.<key>.routes` turns
  the routes the diff touched (and those the design brief names) into screenshots at 360 px and desktop. A declared
  e2e always runs and a failing one is a FAIL; a PASS without it is run again. With the e2e PASS and every route
  captured, a `mobile` check passes, and the engine ticks the main-flow and mobile-first DoD items itself — CP3 no
  longer asks "ship anyway?" for them.
- **A follow-main merge never hides a conflict (COH-53).** No more `--autostash`: uncommitted work is put aside by
  cohorte and its conflicts stay as markers, with no stash left behind; a conflicting merge is left in progress for a
  fix stage that resolves the markers with Edit (generated files regenerated, not merged) and cohorte commits it.
  Before any step the tree is checked: markers or unmerged files are never CP3 — a fix "resolve conflicts", then a
  CP2 `conflict` listing the files. A merge of main sets the review verdict and the verify aside (a CP3 goes back to
  the autopilot). The gate denies a `git commit` with markers; `ship-check` refuses them (`conflicts`).
- **A ticket unblocked by its dependency builds on today's main (COH-53).** Its worktree takes the default branch
  before the lead and before the first build (a fast-forward when it has nothing of its own, its untracked spec kept);
  a conflict is a CP2 `conflict`, not a NOT-READY.
- **No more NOT-READY dead end (COH-53).** At that CP2, `correct` goes to the lead and `continue` runs the readiness
  check again; a NOT-READY verdict older than the spec is stale. A build stopped at readiness is not a done build, CP1
  approve resets the autopilot's memory, and an empty-diff review right after a build builds again.
- **A CP3 approval that merges main first is no integrity breach (COH-53).** Its re-review, verify and ship no longer
  flag the record "changed outside cohorte", which left a merged PR unclosed.

## 1.5.5 — 2026-12-16

- **A skipped check no longer stops a ticket at CP2 (COH-49).** At the freeze the engine runs the migration
  rollback check itself (`verify-run.sh rollback-check`, same rules) and sends the lead back once to fill
  `## Rollback` when it fails; a spec that passes carries no rollback reservation. After the first build, the
  autopilot stops at CP2 only for a reservation of substance — an open product assumption (`ambiguity`), a risk
  nobody settled (`risk`), a migration with no way back — never for a mechanical step nobody ran, a missing error
  case or a patch's hypothesis.
- **The CP2 says which reservation (COH-49).** Its reason — in `run --status`, `autopilot --status` and the CP2
  question — names each one: `the spec had a reservation — ambiguity: who may cancel a class is not settled
  (cancel) — check the direction of the first build before the review`.
- **Parallel tickets no longer ship two migrations with one number (COH-50).** While several tickets are open,
  each build and fix brief reserves the ticket's own migration number (the next free one past the default
  branch's and the siblings'). At CP3 approve, a branch that already contains the default branch is checked too: a
  migration sharing its number with one on main is renamed (`git mv`, references fixed), committed with the work,
  recorded as a `sync` stage, verified again, then shipped on the same approval. New optional
  `migrations.pattern` (`NNNN_*.sql`, `VN__*.sql`) says which files are migrations; no `migrations` block and no
  `migrations/` folder: nothing is touched.

## 1.5.4 — 2026-12-16

- **Parallel tickets no longer ship from a stale main (COH-48).** When a ticket of the project merges, every other
  open feature (autopilot, CP2, CP3, open PR) gets the new default branch merged in — never a rebase, never a
  force-push; an open PR gets the merge commit pushed. A feature with a run in flight takes it before its next stage.
  Conflicts abort the merge and start a targeted fix stage (resolve keeping both sides, regenerate generated files)
  instead of a CP2. A clean merge drops the preflight stamp; at CP3, verify runs again.
- **Duplicate migration numbers are renumbered (COH-48).** Two branches that each added `0004_*`: after the merge,
  the feature's own new migrations move to the next free numbers (`git mv`) and their references are fixed. New
  optional profile block `migrations: { dir, naming: sequential | timestamp }`.
- **CP3 never ships a stale branch (COH-48).** Approving a branch behind the default branch merges it first,
  verifies again, then ships on that same approval.
- **The gate allows profile package scripts written another way.** `npm --prefix <worktree> run generate` (the
  build that stopped at CP2 on TEP-9), `npm -C`, `pnpm -C|--dir`, `yarn --cwd` (path inside the project or a
  worktree), `-w/--workspace <name>` anywhere, `npm run-script`, `npm test` ⇄ `npm run test` — for scripts the
  profile declares only; never install/ci/publish/exec.

- **A detached drive's question waits on you visibly (COH-40).** A question a background drive waits on is recorded
  on the feature (`waiting`) and surfaced like a checkpoint: `cohorte run --status` lists it under "Waiting on you"
  with `cohorte autopilot <id> --follow` as the answer, `autopilot --status` shows a "Waiting for an answer" block
  (rest `question`), the inbox and `watch` emit a waiting event, and the autonomy metrics count the time it stays
  open. Cleared when it is answered or its run ends.
- **`--follow` answers a batch of questions one at a time.** Two questions in one batch: `--follow` says "2 questions
  from fix", numbers each (1/2, 2/2), acknowledges every answer ("recorded 1/2") and keeps it, so a re-run asks only
  the unanswered ones; the batch is sent to the run once complete.
- **The gate allows the profile's formatter on explicit paths.** When the profile's format command is
  `prettier --write` (or `eslint --fix`), the same tool in its writing form is allowed on any explicit paths inside
  the project or its worktrees — never `..`, an absolute path outside, a glob, or an unknown option.
- **A background run no longer stops on a permission nobody can answer.** In a detached drive the engine sets
  `COHORTE_DETACHED=1` on the agent; the gate then DENIES a command it would leave to the permission prompt, with a
  reason the agent follows (use Read/Grep/Glob, Write/Edit, and the project's declared commands) — the stage goes
  on, no CP2. Gate ask/deny rules, the Claude Code settings' allow rules and the run's own grants keep their
  behaviour; the foreground is unchanged. Each denial is logged, counted in the autonomy metrics ("denied in
  background") and listed by `autopilot --status`, so the profile or the gate can learn it.

## 1.5.3 — 2026-12-16

- **A typed decision with `--detach` runs in the background (COH-47).** `cohorte checkpoint <id> correct
  --detach` at CP3, and `continue`, `correct` or `defer --detach` at CP2, typed at a terminal, are recorded there
  and what they start (the fix, the review → verify, the rest of the autopilot) runs in a detached drive — as CP3
  approve and merge already did. Closing the terminal no longer kills the stage ("cohorte restarted while this
  feature was running").
- **A question survives its driver (COH-47).** A question a stage asked and nobody answered before its drive
  stopped or died is kept on the feature (`questions`), with any answer already sent from `--follow`. `cohorte
  autopilot <id> --follow` with no drive running asks it; the answer (or a CP2 `--note`, handed over with it)
  reaches the stage when it resumes — never silently dropped.

## 1.5.2 — 2026-12-16

- **The gate allows what agents really run (COH-45).** A background drive no longer stops at CP2 on a read-only
  command: the gate now answers `allow` for read-only `gh` (`pr view|checks|list|diff|status`, `run
  view|list|watch`, `repo view`, `gh api` GET only), read-only `cohorte` verbs (`ticket show|list`, `--status`,
  `doctor`, `version`, `--help`), `git -C <worktree>` / `--no-pager` / `-c color.*` before a read-only subcommand,
  the check-only form of the profile's tools (`prettier --check`, `eslint` without `--fix`, `tsc --noEmit`, `vitest
  run`) on paths inside the project, and `bash -c '<literal script>'` whose script is itself entirely safe. Gate
  rules and settings deny/ask rules still win.
- **Continue after a merge finishes the close-out (COH-45).** A CP2 over a merged feature, or one whose
  learn/reconcile was cut short, resumes learn (or closes it) on `continue` — it never goes back through the build
  path to CP3.
- **The journal leaves `.claude/` (COH-45).** `/cohorte-journal` writes `specs/reports/<id>.journal.md`; the flow
  files it into the main checkout's `specs/journal/<date>-<id>.md` (gitignored by `cohorte sync`). Claude Code
  asks before any write under `.claude/`, so unattended runs lost their entries. `/cohorte-learn` and
  `journal-count.sh` read the new place and still the old `.claude/journal/`.
- **Ship does not ask after CP3 (COH-45).** The gate allows `gh --version` and `gh auth status`; once CP3 is
  approved the ship run may, without asking, `git push [-u] origin <the feature's own branch>` and `gh pr create
  --base <default> --head <that branch> …` — exact shapes, never the default branch, never a force-push. (A denied
  `gh --version` made ship conclude gh was missing and open no PR.)
- **Nothing a stage writes lives under `.claude/` any more (COH-45).** The product/profile update queue moves to
  `specs/_product-updates.md` (the old `.claude/product-updates.md` is still read); `cohorte sync` allows Reads of
  `.claude/pipeline-metrics.jsonl`, `.claude/journal/**` and the old queue, so learn never stops on them. When the
  merged feature's worktree is kept, the close-out's last line gives the exact `scripts/remove-feature.sh <id>`.
- **A stop is not a failure (COH-39 follow-up).** A stage stopped at CP2 (a permission ask, a pause, a restart)
  that you answer with `continue` runs again on the same model; escalation stays for a genuine agent failure.

## 1.5.1 — 2026-12-16

- **Ship outlives the terminal that approved it (COH-41).** A ship whose CP3 approval is on file resumes ship
  directly after its process died — no CP2 "cohorte restarted…", no second CP3. A question ship asks with nobody
  to type it (open DoD items, the release level) is parked like the others: exit 3, the ship goes on in a
  background drive, answer with `cohorte autopilot <id> --follow` (security/irreversible/cost stay terminal-only).
- **`cohorte run --status` shows where a ticket is now (COH-42).** The ticket line carries the feature's current
  checkpoint and its reason, never a rest reason kept from an earlier failure; a reason or error is one line, and a
  failed command's full output goes to `<data>/logs/<project>/<id>.<what>.log`, named on the line.
- **Local dev env and spill files (COH-43).** `scripts/new-feature.sh` creates the local `.dev.vars` / `.env` from a
  committed `.dev.vars.example` / `.env.example` with safe local values only (`DEV_LOGIN=1`, a fresh
  `SESSION_SECRET`, `MAIL_TRANSPORT=log`), keeps it out of git and copies it into each worktree; `/cohorte-setup`
  says so. With no `commands.migrate_down` (a forward-only DB such as D1) the DoD's rollback item is N/A, not an
  open item at ship. `cohorte sync` allows Reads of tool-results spill files at the real path of a symlinked
  `<config>/projects`, and the gate allows `cp <spill file> specs/reports/…` outright.
- **No PR, no `pr` phase (COH-44).** A ship that ends "done" with no PR on the branch (a refused `gh pr create`)
  fails its stage and rests at CP3 with the cause; the tracker does not move. The release agent writes the PR body
  to `specs/reports/<id>.pr.md` and uses `gh pr create --body-file` — never a multi-line `--body`.

## 1.5.0 — 2026-12-15

- **The review converges (COH-37).** After a fix round the review reads that round's diff first and checks each
  earlier finding is resolved; the rest of the feature is re-reviewed only for CRITICAL/HIGH/security. From the
  second review on only CRITICAL/HIGH/security block — MEDIUM/LOW go to the report's Deferred block, listed at
  CP3 so you can file them as tickets (profile `autopilot.block_after_first_round`). Past `maxRounds` fix rounds or
  `autopilot.review_budget_usd` (default $10), CP2 says "the review is not converging" and offers `defer` (park the
  rest, then verify and CP3) or `abandon`. On a security BLOCK, CP2 no longer offers `continue` (it said nothing
  new and `cohorte run` looped on it): correct or abandon.
- **`cohorte run --status` measures autonomy (COH-38).** Per ticket: your decisions by type (CP0–CP3, merge,
  questions the decider handed over, replies to the lead), permission asks (granted/denied), build/fix/review
  rounds with failures, BLOCKs and model escalations, cost by stage and the most expensive model, total time and
  time waiting on you. A run line gives the totals, the average per closed ticket and the target: 4 decisions,
  0 permissions. In `--json` as optional `autonomy` fields of `cohorte.run/1`.
- **Model escalation is capped (COH-39).** A retry climbs at most `autopilot.max_escalation` models above the
  stage's own (default 1), and an environmental failure — command not found, `npm ci` failed, permission denied,
  an invalid worktree — is never retried on a bigger model: CP2 opens with the cause.

## 1.4.0 — 2026-12-15

- **The gate allows safe commands outright (COH-36).** Autopilot stages no longer stop on a
  permission prompt for a read-only pipeline (`printf … | LC_ALL=C sort | shasum -a 256 | cut -c1-16`,
  `grep … | head`), a `cat > /tmp/x <<'EOF'` scratch file, a core pipeline script by its absolute
  path, or a profile test/lint/typecheck/build/format/generate command: the gate answers `allow`
  when every part of the command is read-only, a profile command, a pipeline script, or writes
  only under `/tmp`/`$TMPDIR`. Anything else — a write in the code, `$(…)` that isn't safe, `xargs`,
  `eval`, network, `git push` — still goes through the gate's rules and Claude Code's
  permissions, and gate deny/ask rules keep priority. See docs/reference/gate.md §Allowed without
  asking. Run `cohorte sync` (or `/cohorte-update`) in each project to copy the new gate.
- **No prompt on Claude Code's own spill files.** `cohorte sync` allows Read of
  `<config dir>/projects/**/tool-results/**` (absolute and `~` forms), where Claude Code saves a large tool
  output a stage then reads back.

## 1.3.1 — 2026-12-15

- **No more permission prompts on format commands or absolute script paths (COH-35).** `cohorte sync` now allows
  each surface's `format_cmd` and `commands.format` (unless a gate ask/deny pattern covers it), and every pipeline
  script by its absolute path as well as its `~` form, and the read-only commands the prompts run (`shasum`,
  `sha256sum`, `test`, `stat`, `diff`, `jq`, `command -v`). Run `cohorte sync` in each project to pick it up.

## 1.3.0 — 2026-12-15

- **Surface agents write files with Write/Edit, never through Bash (COH-34).** The gate now denies a surface agent's
  shell write inside the checkout — a redirection, heredoc, `tee`, `sed -i`/`perl -i`, `cp`/`mv`/`rm`/`mkdir`/`touch`,
  or an inline `python`/`node` script that opens a file for writing — even in its own tree: those writes prompted the
  developer and skipped the ownership check. The project's own commands (`npm test`, `npm run generate`) still run.
  The implementer template and the build/fix dispatch say so up front.
- **Fewer prompts on reads.** `cohorte sync` adds read-only shell commands to the project's allow list: `cat`, `ls`,
  `head`, `tail`, `wc`, `grep`, `rg`, `pwd`.
- Run `/cohorte-update` (or `cohorte sync`) in each project to pick up the new gate and allow rules, and re-render the
  surface agents.

## 1.2.2 — 2026-12-15

- **`continue` at CP2 moves the feature again (COH-33).** After "3 fix rounds and the preflight is still red",
  answering `continue` gives the fix loop a fresh budget instead of reopening the same CP2 at once; and when the build
  never finished (stopped or failed), it builds again rather than starting another fix round.
- **`cohorte run` no longer asks the same checkpoint forever.** If an answer leaves a ticket at the same checkpoint for
  the same reason, the run says so once (`answering continue did not move <id>: … — try correct/reframe/abandon`) and
  moves on to other work, or exits 2 as on anything that waits on you.

## 1.2.1 — 2026-12-15

- **A Jira create is never doubled.** A `ticket create` whose session created the issue but returned no key could
  leave two issues once retried. Each issue now carries the label `cohorte-<ticket id>`, and a create first looks for
  it: a retry updates the issue already made and keeps its key. When the mirror fails, `ticket create` says to run
  `cohorte ticket push <id>` (not to create the ticket again), and the product owner never creates Jira issues itself.
- Pushed descriptions always use the English headings (Need, Value, Acceptance criteria, Out of scope), whatever the
  ticket's language.

## 1.2.0 — 2026-12-14

- **`cohorte run` starts a dependent ticket once what it depends on is merged**, no longer when its PR opens: its branch
  starts from the default branch and missed that code. A new worktree now fetches that branch first.
- **`cohorte run … --detach`**: the orchestrator runs in the background until every ticket has ended. It starts what
  becomes ready as you answer, and closes a ticket whose PR you merged on GitHub.
- `cohorte ticket list --json` gains `jira` (`project`, `site`) when the provider is Jira.
- **Jira follows an autopilot on its own**, not only under `cohorte run`: in progress, in review, done. Fewer sessions:
  framing, building and checkpoint are one Jira status, so one push. A failed push is no longer retried in a loop, and
  a ticket with no key no longer risks a new issue at each change.

## 1.1.1 — 2026-12-14

- **`cohorte run --pause` holds on a live run.** The orchestrator overwrote the pause and went on starting tickets.
  `--cancel` now stops new tickets too, until `--resume`. `cohorte.run/1` gains `run.paused`.
- **A lead killed mid-turn is seen as lost**, instead of "the lead waits for your reply". `cohorte autopilot <id>`
  recovers it: reply to the lead to go on, or take the ticket again if the lead had not started.

## 1.1.0 — 2026-12-14

- **`cohorte ticket create --key ORB-412`** links the new ticket to an issue that already exists in the team's tracker,
  instead of creating a second one. A key already linked to a ticket is refused.

## 1.0.1 — 2026-12-14

- **Jira pulls and pushes cost about four times less** (measured: $0.22 → $0.06 for a small pull). The session loads
  only the Atlassian MCP server when your Claude Code config declares it, and no skills or built-in tools.
- **Jira sections titled in French** ("Besoin", "Critères d'acceptation"…) are read as need, value, criteria and out of
  scope.

## 1.0.0 — 2026-12-13

A new start under a new package name, `@plica/cohorte` (the command stays `cohorte`): Cohorte is narrowed to two uses — a product owner writes tickets in plain
language, a developer hands them to an orchestrator or drives one step by step — and the agents improve as the
project ships. No compatibility with 4.x: projects are set up again. Plan: `docs/design/scope-1.0.md`.

- **`cohorte ui` is gone** (the web dashboard, its HTTP server, Docker status, dev servers). The flow engine stays,
  driven by the CLI; it moved to `engine/` (`npm run build:engine`).
- **Removed commands:** `/cohorte-refactor`, `/cohorte-revert`, `/cohorte-align-ds`, `/cohorte-acceptance`,
  `/cohorte-vision`, `/cohorte-foundation`, `/cohorte-scaffold`, the `/cohorte-loop` workflow, and the verbs
  `cohorte accept` and `cohorte new-project`. A merged feature is done after its journal (no CP4); a feature runs
  unattended with `cohorte autopilot`. `--panel` is removed: read `--json`.
- **Renamed commands** (no aliases): `/cohorte-init-pipeline` → `/cohorte-setup`, `/cohorte-update-pipeline` →
  `/cohorte-update`, `/cohorte-doctor` → `/cohorte-check`, `/cohorte-po` → `/cohorte-ticket`, `/cohorte-product-map` →
  `/cohorte-product`, `/cohorte-lead` → `/cohorte-plan`, `/cohorte-retro` → `/cohorte-learn`. The journal a merged
  feature leaves is written by `/cohorte-journal` (the former `/cohorte-learn`), run by the flow and by `/cohorte-ship`.
- **New package `@plica/cohorte`** (`npm i -g @plica/cohorte`), repository `plica-app/cohorte`. Development
  versions (`x.y.z-dev.N`) are never published; the gate recognises `npx @plica/cohorte …` like `npx cohorte …`.
- **State writes fail loudly.** A feature record or a decision-log line that cannot be written stops the transition
  with an error instead of being lost silently; a run file or a preference that cannot be saved is said on stderr.
- **A killed driver is seen at once.** When the process driving a feature dies mid-run (SIGKILL, a crash),
  `autopilot --status`, `ticket show` and `watch` say so right away (`rest.waiting: "lost"`, a `lost` item in what
  waits on you, `lost: true` on the feature); `cohorte autopilot <id>` resumes it from CP2.
- **Real-model checks, ready to run.** `scripts/ci/llm-e2e.sh` gains `LLM_E2E_MODE=autopilot` (ticket → take →
  CP1 → build → review → fix → verify → CP3 → ship, by the flow itself) and runs `claude` in a throwaway config only
  (it needs `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`). `scripts/ci/claude-contract.mjs` checks the stream-json
  protocol the autopilot reads; `cohorte doctor` reports the Claude Code version against the one last checked.
- **One ticket format** (`docs/reference/tickets.md`): epics (`--type epic`), dependencies (`--depends-on`,
  `depends_on:` in the note), and rules checked by code — a proposal for the requester's validation must carry its
  need and acceptance criteria; an incomplete product-owner proposal is filed with what to complete.
- **The autopilot runs unattended, proven with a real model.** `LLM_E2E_MODE=autopilot scripts/ci/llm-e2e.sh` now goes
  ticket → CP1 → build → review → fix → verify → CP3 → ship → push with a real `claude` (≈ $0.60). What it took:
  - **a feature branch no longer tracks the default branch** (`git worktree add --no-track`): a plain `git push`
    from it would have gone to `main` — the gate caught it;
  - **the pipeline scripts' allow rules matched nothing** (`Bash(<scripts>/:*)` is not a prefix of
    `<scripts>/x.sh`): one rule per script, plus `<sync>`, and Read rules for the core and the installed commands;
  - **a worktree inherits its main checkout's trust** — Claude Code ignored its allow rules otherwise;
  - **`$ARGUMENTS` is the feature id alone**: free text (a reason, a correction) reached shell lines;
  - **the engine resolves the path tokens** (`<core>`, `<state>`…) before an agent reads a command;
  - **a verify with nothing to run writes `SKIPPED`**, and the engine never restarts a verify that left no report
    (it looped);
  - **agents run one plain command per call** (no chains, no `git -C`, files edited with Edit/Write) — said to
    the autopilot's stages, the implementers and the release agent;
  - **after CP3 the ship stage may commit and push** without asking again; the gate still checks every call.
- **The decider is measured** (`scripts/ci/decider-eval.mjs`, `docs/design/decider-eval.md`): 11/12 right against
  9/12 for the plain "take the recommended option" rule, whose misses decide on the developer's behalf. It stays.
- **Ticket providers** (`tickets.provider` in the profile, asked by `/cohorte-setup`): the flow works on the local
  store, a provider mirrors it to the team's tracker. `cohorte ticket pull [--epic KEY]` / `cohorte ticket push <id>`;
  a remote provider is pushed on create and move. `markdown` (Obsidian / local notes) is the default.
- **The pipeline learns from every ticket (COH-25, COH-26, COH-27).** `/cohorte-journal` runs at the end of every
  ticket — the flow's learn stage, or `/cohorte-ship` once the merge is confirmed — and writes each finding, red
  check and correction with a stable motif, at most once per feature. `/cohorte-learn` counts motifs with
  `journal-count.sh` over the local journal and the new committed history `specs/_journal/` (so the count spans the
  whole team): a motif across two features or one blocking entry is a candidate, a convention violated despite
  existing is flagged ineffective; rules are ratified one by one with stable ids, rejected ones are recorded, and a
  rule for an implementer lands in its surface stanza and re-rendered agent. After a merge, `/cohorte-ship` queues
  the `PRODUCT.md` update and any technical-profile drift in `.claude/product-updates.md` — the product owner sees
  it, `/cohorte-product` and `/cohorte-update`'s new reconcile step 0 propose it; nothing is rewritten unconfirmed.
- **Jira provider** (`tickets.provider: jira`, COH-19): `cohorte ticket pull --epic COH-3` brings an epic and its issues into the local store (keys kept, parent and "is blocked by" links as local ids, matched by key on later pulls); `ticket create|move|push` send the ticket to Jira and keep the returned key. Each operation is one `claude -p` session on the developer's own Atlassian MCP server, following the new fixed agent `cohorte-tracker-jira` — Cohorte holds no credential; a server not connected, a missing block or a timeout fails the command with a clear error.
- **Fewer entry commands: `/cohorte-ticket`, `/cohorte-spec`, `/cohorte-audit` produce the work (COH-20, COH-21).** `/cohorte-ticket` now also triages raw material (an email, a trace, a thread) and challenges the idea before writing it, never talks about code, and proposes epics and tickets in the canonical format (`parent`, `dependsOn`), filed with `cohorte ticket create --status validate` in a plain session; `/cohorte-intake` and `/cohorte-brainstorm` are gone. `/cohorte-spec` given a bug writes the short patch spec (`kind: patch`) `/cohorte-patch` wrote, and `/cohorte-patch` is gone. `/cohorte-audit` ends by proposing the backlog's top items as `tech` or `bug` tickets, filed to the backlog only once the developer confirms each.
- **`cohorte run <epic|ticket…>` — the orchestrator** (COH-22, COH-23, COH-24): an epic's tickets in dependency
  order (a loop is refused, named), independent ones in parallel (`--parallel N`, default 2) through the detached
  drives; a dependent starts once what it depends on has shipped, merges follow the dependencies. The developer is
  asked only what waits on them, grouped; `--status [--json]` (`cohorte.run/1`), `cohorte watch` (`run` events) and
  `--pause|--cancel|--resume` cover the whole run; a ticket at CP2/CP3 reads `checkpoint` on the board, and each
  status change goes to a remote tracker when the project has one.
- **A clean repository (COH-28).** The README and the docs describe the two uses and the current commands and
  verbs (one reference entry per command, `cohorte run` included); pages, design notes, templates and prose about
  what is gone (`cohorte ui`, the dashboard, removed and renamed commands) are removed, with a few unused exports
  and types; `cohorte --help` lists `cohorte run` and `ticket pull|push`.
- **No migration code.** Nothing reads or converts a 1.x–4.x install any more (machine-wide 2.x core, vendored
  cores, 2.x gate registrations and agent names, `.cohorte/gate-config.json`, `--runtime`/`--global`, the
  `telemetry:` scrub, local→vault ticket migration). Set a project up again with `/cohorte-setup`.
