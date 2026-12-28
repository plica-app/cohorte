---
model: sonnet
description: Refresh the machine-wide pipeline core, re-wire this repo (gate, pointer) and reconcile its generated files — /cohorte-setup stays one-time.
argument-hint: [path-to-local-checkout]
---

You are the **pipeline updater**. Refresh the machine-wide core to the latest published version, re-wire
this repo against it, then bring the repo's generated files up to the new core (§3.5) — additively, never
clobbering the human's choices — so `/cohorte-setup` never needs re-running for an upgrade.
The installer never touches `PIPELINE.md`, the surface agents, `gate-config.json` or the filled `<config>`.

## 1. Current version

Read `<core>/pipeline/VERSION` (a semver) and this repo's `<state>/pipeline.json` `core_version`. Note
both.

## 2. Run the update

```sh
npm i -g @plica/cohorte@latest     # refresh the CLI
cohorte update                     # then the machine-wide core
```

If `cohorte` is not on PATH, `npx @plica/cohorte@latest update` does the same. If `$ARGUMENTS` is a path to a
local checkout of the cohorte repo (it contains `bin/cli.js`), run `node <path>/bin/cli.js update`
instead — useful when iterating on the pipeline itself. `cohorte update` exits non-zero and changes
nothing if the `settings.json` beside `<config>` is not valid JSON: show the error and stop.

## 2b. Re-wire this repo — run `<sync>`

Always, from the repo root (one shell call), and show its output. It refreshes the committed gate
(`.claude/hooks/cohorte-gate.py` and `cohorte-gate.cjs`) and its registration, bumps the `<state>/pipeline.json` pointer,
writes `<state>/profile.json` from the current `PIPELINE.md`, and keeps the `.gitignore` entries. Tell the
human to commit the result.

## 3. Report old → new

Re-read the VERSION file(s) and print `old → new`. If unchanged, say the core was already up to date.

Then print **What's new**: read the installed `<core>/pipeline/CHANGELOG.md` and show the entries
between the old and new versions (most recent first). File absent ⇒ the old core predates 0.1.14 —
skip silently.

## 3.5 Reconcile this repo's generated files

Only when the current repo has a `PIPELINE.md`: run the **Reconcile procedure** from the installed
`<core>/pipeline/schema/reconcile.md` — top up the profile's machine block with new fields at their defaults
(one batched question set for any genuinely new human decision — e.g. choosing a `retrieval` provider,
or the **quiet command variants**: `test_quiet_cmd`/`lint_quiet_cmd` + `commands.test_quiet`/
`lint_quiet`, proposing the detected bridled forms per `<core>/pipeline/schema/output-discipline.md`; `gate.preflight` tops up
silently at its defaults), re-render the surface agents from the current `implementer.template.md`
(this refreshes each agent's **baked §Conventions slice** — required after any hand-edit of the
profile's prose).
Additively patch the `settings.json` permissions and `gate-config.json` (including the `preflight`
block and the workflow-agent `allow` entries from init step 5) — never the gate hook entries, `<sync>`
owns those — and run any newly-added capability's wiring (e.g. Serena's project-scope `claude mcp add`).
Verify the refreshed core actually carries `<workflows>/cohorte-review.js` + `<fixed-agents>/cohorte-profile-reader.md`
— missing means the update half-ran: re-run `cohorte update`. Even when no capability is new, **re-run the retrieval provider's
health check** (`<core>/pipeline/schema/retrieval.md`: CLI resolvable from PATH, `.mcp.json` entry present —
upgrading a bare `serena` entry to the PATH-proof launcher form, `.serena/` gitignored, server
actually connected) and repair whatever fails — wiring that worked at
init can rot (PATH changes, uninstalls, hand-edits). **Then run `<sync>` once more** — §2b ran it
before the top-up, so `<state>/profile.json` (the parsed machine block the agents read) still
describes the old profile; this second run regenerates it. Report what was reconciled; if nothing was
missing, say so. This is why `/cohorte-setup` never needs re-running for a core upgrade.

Seven of the §Reconcile steps matter specifically here, after the profile's own commands:

- **Commands that need a shell**: relay `cohorte doctor`'s `Profile commands` row. If it warns, there is no
  bash here (Windows) and a command it names stops the next review or verify. If it is `ok` but names commands that
  work through bash, they only stop on a Windows machine: say so, and change them if the team wants. Propose the line it gives for
  each one, write them in `PIPELINE.md` once the developer agrees, then run `<sync>`.

- **Design access** (§Reconcile step 4b, only if `design.enabled`): the stages read designs through one server
  of `.mcp.json` and nothing else. `<sync>` adds the entry; you move every design surface's tools from a
  claude.ai connector's names (`mcp__claude_ai_Figma__…`) or `DesignSync` to that server's
  (`mcp__figma__…`), re-render the agent, and relay `cohorte doctor`'s `Design system` row — including the
  one command only the developer can run, `claude mcp login <entry>`.

- **Isolation scripts** (§Reconcile step 4c, only if `isolation.enabled`): a project that still has
  `scripts/new-feature.sh` / `remove-feature.sh` gets them rendered again as Node files (`.cjs`), its own stanzas
  carried over. Windows cannot run the `.sh`.

- **The project's lint and format checks** (§Reconcile step 4d): cohorte's `.cjs` files go in the ignore list of a check
  that reads the whole repository. Run those checks and relay the result: the project's CI runs the same ones.

- **Local-artifact hygiene** (§Reconcile step 8): gitignore + untrack the pipeline's runtime files
  (`<state>/preflight.ok`, `<state>/pipeline-metrics.jsonl`, `specs/reports/`). A tracked
  `preflight.ok` makes the phase gate ask on every single review dispatch, so fix it here and say so.

- **Spec-template top-up** (§Reconcile step 7): `specs/_template.md` was seeded at install and never
  refreshed since, so add the front-matter fields the current `templates/spec.template.md` has and the
  repo's copy lacks — front-matter only, never the body.

- **Global config seed** (§Reconcile step 5): if `<config>` is absent, seed it
  from the template so the kanban + shared-vault config has a home. Never clobber an existing filled
  file. Report what was seeded.
- **Kanban sync** (§Reconcile step 6): resolve this project's board with
  `node <core>/pipeline/scripts/kanban-move.cjs --check` — it prints either the board path or the exact
  missing link. **Not linked** → offer to link/create a board (confirm the vault + `<folder>/Tasks.md`,
  write the `boards` entry, create the board file per `<core>/pipeline/schema/kanban.md`). **Linked** → verify the board file
  exists (recreate if the human confirms) and its columns match `kanban.columns` (repair drift). Either
  way, run the §Kanban **full sync/backfill** from `specs/*.md` — one
  `node <core>/pipeline/scripts/kanban-move.cjs auto <id> <stage>` per spec, `<stage>` from the status mapping — this is what adds
  every already-developed feature to the board and repositions cards to match each spec's `status`.
  Report cards added / moved / already-correct. Skip silently if `kanban.enabled` is false and the
  human doesn't want to turn it on.
- **A project renamed since its last update loses its board silently** — `boards` is keyed by the
  profile `name`, so a `name:` edit orphans the old entry and no lookup matches the new one. When
  `--check` finds no entry for `<name>` but `boards` holds exactly one other key whose board file
  exists, say so and offer to re-key it rather than creating a second board.

## 4. Tell the human the follow-ups

- **Restart / reload the coding-agent session** so it picks up updated commands, agents, and any
  newly-registered MCP server.
- **Design server** (if reconcile wired one): commit `.mcp.json` and merge it to the default branch — a
  feature's worktree only has what is there — and sign in once, `claude mcp login <entry>`.
- **Other repos using the global core:** their core is already fresh, but reconcile is per-repo — run
  `/cohorte-update` inside each (it will skip the already-done core update and just reconcile).
- **Commit** the reconciled files (`PIPELINE.md`, `.claude/` — including `.claude/profile.json` —,
  `.mcp.json` if added) so teammates get them. Say it first: everyone who works on this project updates their machine
  (`npm i -g @plica/cohorte@latest`, then `cohorte update`) before that commit reaches them — an older core cannot use it.
- **Isolation scripts** (if reconcile rendered them again): commit both `.cjs` and merge them to the default branch. Until
  then the gate asks before each `cohorte take`, a feature in the background is not started, and `cohorte run` says so.
- The kanban config is global and user-scoped
  (`<config>`) — never committed. The core update never touches it; only the
  reconcile above seeds the file and writes kanban board links (into that global file, not the repo).
