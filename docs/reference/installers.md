# Installers & updates

One install mode. The machine gets the commands and the generic core; everything that
describes a project lives in that project and is committed with it.

| Route | Needs | Notes |
| --- | --- | --- |
| `npm i -g @plica/cohorte && cohorte install` | Node ≥ 20 + npm | **The documented route.** Puts the `cohorte` binary on `PATH`. |
| `npx @plica/cohorte@latest install` | Node ≥ 20 + npm | Same CLI, run once from the npm cache; leaves no binary behind. |
| `install.sh` (curl … \| sh) | Node ≥ 20, `git`, POSIX sh | A thin wrapper: clones the **latest release tag** (never the tip of `main`) into a temp dir and runs its `bin/cli.js install`. From a checkout, installs that working tree. Leaves no `cohorte` binary on `PATH`. |
| `install.ps1` (irm … \| iex) | Node ≥ 20, `git`, Windows PowerShell 5.1+ / PowerShell 7 | Same wrapper for Windows. Its Node version probe parses `node --version`, so it works on PowerShell 5.1. Leaves no binary either. |

There is no Node-free install: both scripts check for Node ≥ 20 and stop with the npm command
if it is missing. They exist for machines where you would rather not install a global npm
package; they lay down exactly what the CLI lays down, because they *are* the CLI. Without the
global binary, run the other verbs as `npx @plica/cohorte@latest doctor | sync | uninstall …`. The
pipeline commands (`/cohorte-setup`, `/cohorte-build`, `/cohorte-review`, `/cohorte-ship`…) call `sync`
through `node ~/.claude/cohorte/lib/project.js` and the installed scripts, so they work without it. **The
company flow does not**: `/cohorte-ticket`, `/cohorte-plan` and `/cohorte-spec <ticket>` run `cohorte ticket …`,
`cohorte take`, `cohorte checkpoint` and `cohorte adopt` in your session, and the autopilot, the orchestrator and
the screen are that binary — the `npx` and shell routes install neither it nor the engine it runs. For those,
`npm i -g @plica/cohorte`.

## Commands

```sh
npm i -g @plica/cohorte                         # once per machine — this is what puts `cohorte` on PATH

cohorte install                          # install (or refresh) on this machine — idempotent
cohorte update                           # the same operation
cohorte sync      [project]              # wire one repo (run by /cohorte-setup and /cohorte-update)
cohorte uninstall [--purge]              # remove what install wrote (--purge also removes your config)
cohorte uninstall --project [project]    # remove what sync wrote in one repo
cohorte doctor    [project] [--porcelain | --json]
cohorte specs     [project] [--porcelain | --json]
cohorte metrics   [project] [--days=N] [--since=ISO] [--json [--runs]]
cohorte version
```

Without `[project]`, the project is the nearest folder, from the current one up to the repository's root, that
holds `PIPELINE.md` or `.claude/pipeline.json` — `cohorte sync` from `packages/api` wires the project above it. With
none of them above, it is the current folder; `cohorte sync .` names the current folder whatever is above it.
`cohorte install <path>` is **refused** with a pointer to
`cohorte sync <path>`: the core is installed once per machine, never into a repo.

`CLAUDE_CONFIG_DIR` moves `~/.claude` for every verb. `COHORTE_NO_VERSION_CHECK=1` skips the one
network call (see [The version check](#the-version-check)).

## What `cohorte install` writes

```
~/.claude/commands/cohorte-*.md          the slash commands
~/.claude/agents/cohorte-review.md       the fixed agents (surface agents are never written here)
                 cohorte-release.md
                 cohorte-profile-reader.md
                 cohorte-tracker-jira.md
~/.claude/workflows/cohorte-review.js    the two workflow scripts
                    cohorte-audit.js
~/.claude/cohorte/
  pipeline/      PIPELINE.template.md · SCHEMA.md · cohorte.config.template.yaml ·
                 implementer.template.md · CHANGELOG.md · VERSION
    schema/      the rulebook, one file per topic (SCHEMA.md is its index)
    scripts/     preflight.cjs · feature-diff.cjs · ship-check.cjs · verify-run.cjs · kanban-move.cjs ·
                 phase-clock.cjs · journal-count.cjs · secret-scan.cjs · lib/ (what they share) ·
                 the deprecated <name>.sh wrappers · new-feature.cjs.template · remove-feature.cjs.template
  templates/     decisions, design-brief, patch, pr-body, review-feedback, spec
                 + steps/setup/ and steps/review-pr/ (the routers' step files)
  hooks/         gate.py, the gate, and gate.cjs, which starts it — copied into each project by `cohorte sync`
  lib/project.js the self-contained `sync` (runs without the binary on PATH) + lib/yaml.js, its parser,
                 and lib/package.json (`{"type":"commonjs"}`)
  manifest.json  every file above, with the hash it was written with
~/.claude/cohorte.config.yaml            YOUR config — seeded once (a TTY install asks for the vault
                                         path), never overwritten, never in the manifest
```

Commands and agents are **rendered**, not copied as-is: the sources in `core/commands/` and
`core/agents/` keep only the frontmatter keys Claude Code understands and get one preamble that
resolves the path tokens (`<core>`, `<state>`, `<agents>`, `<fixed-agents>`, `<workflows>`,
`<sync>`…) for this machine. The surface-agent template ships under `pipeline/`, never under
`agents/`, so it is never mistaken for a dispatchable agent.

`install` registers **no hook** in `~/.claude/settings.json`. The gate lives in each project.

### Ownership rules

Each one guards against a bug that once shipped:

- **The manifest is the list of what is ours.** Nothing outside it is ever deleted.
- **Edited files are backed up.** A file of ours you modified — or a file of yours sitting on one
  of our names — is copied to `~/.claude/cohorte/backup/<timestamp>/` before it is refreshed, and
  the run says so.
- **Retired files go only when untouched.** A file the previous version shipped and this one does
  not is deleted if it is byte-for-byte what we wrote; if you edited it, it is kept and listed.
- **An unparseable `settings.json` aborts the run, unchanged.** `install`, `update`, `uninstall`
  and `sync` parse every JSON file they may edit (`~/.claude/settings.json`;
  `.claude/settings.json` and `.claude/pipeline.json` in a project) before writing anything, and
  stop with the parse error instead of resetting your model, env and permissions.
- **Another tool's hook is never touched.** Only registrations of Cohorte's own gate paths are
  recognised as ours — an unrelated `~/tools/gate.py` sharing a matcher group survives.

## `cohorte sync` — wiring one project

`/cohorte-setup` and `/cohorte-update` run it; you can too. It is the same code as
`node ~/.claude/cohorte/lib/project.js sync .`, which the commands call so it works without the
binary on `PATH`. Deterministic and idempotent (a second run prints `already in sync`):

1. copies the gate to **`.claude/hooks/cohorte-gate.py`**, and what starts it to **`.claude/hooks/cohorte-gate.cjs`**;
2. registers it in **`.claude/settings.json`** as two `PreToolUse` groups — matchers
   `Bash|PowerShell|Monitor|Task|Agent` and `Write|Edit|MultiEdit|NotebookEdit` — exactly once (an earlier
   version's registration is replaced), every other hook kept:

   ```json
   {
     "matcher": "Bash|PowerShell|Monitor|Task|Agent",
     "hooks": [{
       "type": "command",
       "command": "node",
       "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs"],
       "onFailure": "block"
     }]
   }
   ```

   One form for macOS, Linux and Windows ([how it starts](gate.md#how-it-starts-on-every-os)). `onFailure: block`
   makes it fail-closed (honoured from Claude Code 2.1.295): if the hook cannot start, the call is refused rather
   than let through; without a Python the launcher refuses it itself;
3. writes the **`.claude/pipeline.json`** pointer (below);
4. adds the local-only artifacts to **`.gitignore`**: `.claude/preflight.ok`, `.claude/ship.ok`,
   `.claude/pipeline-metrics.jsonl`, `.claude/journal/`, `specs/journal/`, `.claude/product-updates.md`,
   `specs/_product-updates.md`, `specs/reports/`, `.claude/settings.local.json`;
5. seeds **`specs/_template.md`** if absent;
6. writes **`.claude/profile.json`** — the `yaml pipeline-profile` block of `PIPELINE.md` parsed to
   JSON, which the implementers, the reviewer, the release agent and the workflows' profile-reader
   read instead of the whole profile. Regenerated on every sync, so every command that edits the
   machine block re-runs sync after it. No `PIPELINE.md` (or no parseable block) ⇒ nothing is
   written and sync says so;
7. writes the allow rules that name a folder of **this machine** (the shipped scripts, the installed commands, under
   `~` or your home) to **`.claude/settings.local.json`**, never to the committed file. Rules an earlier version
   committed there, from any machine, are moved to it: commit that change. Only a rule in the exact form sync writes, for
   a folder named `.claude…`, is moved; any other stays. A `settings.local.json` that is not valid JSON, or a `permissions.allow` that is not a list, is
   left as it is, and sync says so. A run of the autopilot gets these rules on its command line, so a
   teammate who has not synced yet, or a feature's worktree, is not stopped by their absence. On Windows the same rules are
   written there for the `PowerShell` tool too ([Windows](/guide/windows)).

Commit `.claude/settings.json`, `.claude/hooks/cohorte-gate.py`, `.claude/hooks/cohorte-gate.cjs`, `.claude/pipeline.json`,
`.claude/profile.json` and `.gitignore` — a teammate who clones is protected before installing anything.

`sync` never writes `PIPELINE.md`, the surface agents or `gate-config.json`, and of the permission rules only the
pipeline's own allow rules (its scripts — in `settings.local.json` — read-only commands, format commands); the gate's ask/deny rules and the
project's command allowlist are `/cohorte-setup`'s and `/cohorte-update`'s job.

### The pointer — `.claude/pipeline.json`

```json
{ "pipeline": "cohorte", "core_version": "1.0.0", "install": "npm i -g @plica/cohorte && cohorte install" }
```

It tells a teammate which core to install, and lets `cohorte doctor` detect version drift.

## Updating

```sh
npm i -g @plica/cohorte@latest && cohorte update
```

then, in each project, **`/cohorte-update`** — it runs `cohorte sync` and reconciles the
repo's generated files to the new core (new profile fields at their defaults, surface agents
re-rendered, permissions patched additively). `cohorte update` itself never touches a project.

**In a team, everyone who works on a project updates their machine before `/cohorte-update` is committed there.** The gate
and the agents it writes call the scripts of the new version, which an older core does not have. From 1.13.0 on,
`cohorte sync` refuses to put an older gate over a newer one, and `cohorte doctor` says to update the machine; 1.12.0 and
earlier do neither, and their advice (`cohorte sync`) would commit the older gate. To go back to an older version on
purpose: `cohorte uninstall --project`, then `cohorte sync` with that version.

Until a project is synced, its gate and its allow rules are the ones of the version it was synced with. The scripts
became Node files in 1.13.0, which such a gate does not know: at a terminal, Claude Code asks before each
pipeline script, unless your `.claude/settings.local.json` already allows them (a project synced, then an older branch
checked out). `preflight.cjs` then asks that gate about each command it was handed, and refuses the ones it does not
allow. A background run (`cohorte autopilot`, `cohorte run`) is told to call the deprecated `.sh` names
instead, which that gate judges as before. That works on macOS and Linux, and for this version only: run
`/cohorte-update` in each project and commit what it writes. A feature worktree opened before gets the new gate when
the branch follows `main`.

`install` and `update` lay down the core carried by the CLI that runs them, so update the CLI
first. **Restart Claude Code** afterwards: commands and agents are scanned at session start.

### The version check

`cohorte install`, `update` and `sync` end with one read-only lookup of the latest published
version on `registry.npmjs.org`, and tell you when the CLI you ran is behind
(`npm i -g @plica/cohorte@latest`, or `npx @plica/cohorte@latest …` when run through npx) — skipped under `CI`.
`cohorte doctor` makes the same lookup to report the "behind npm" line, under `CI` too.
`COHORTE_NO_VERSION_CHECK=1` turns all of them off. That lookup is the only network call the CLI
makes — there is no telemetry.

### Why `npm i -g`, not `npx`

`npm i -g` installs the package and leaves a **`cohorte` binary on your `PATH`**, pinned to the
version you installed; `npx` fetches it into a cache, runs it once, and leaves nothing behind. The
docs use the first form because tools that drive cohorte (another agent, CI scripts) spawn a bare `cohorte` resolved on
`PATH`. `npx @plica/cohorte@latest <verb>` remains the right call for a one-off on
a machine you do not own.

## Uninstall

```sh
cohorte uninstall                      # everything install wrote
cohorte uninstall --purge              # …and ~/.claude/cohorte.config.yaml
cohorte uninstall --project [path]     # the gate wiring of one repo
```

- **`cohorte uninstall`** deletes every manifest file that is still exactly as written; files you
  modified are kept and listed, and so is `~/.claude/cohorte/` while it still holds backups. Projects
  are not touched.
- **`--purge`** additionally deletes your `~/.claude/cohorte.config.yaml`.
- **`--project`** removes Cohorte's hook registrations from `.claude/settings.json` (foreign hooks
  kept) and this machine's rules from `.claude/settings.local.json` (those for another cohorte folder stay, and it says
  how many), and deletes `.claude/hooks/cohorte-gate.py`, `.claude/hooks/cohorte-gate.cjs`,
  `.claude/pipeline.json` and `.claude/profile.json`. It leaves `PIPELINE.md`,
  `.claude/gate-config.json`, the surface agents, `specs/` (including `specs/_template.md`), the
  isolation scripts and the `.gitignore` lines — those are yours to delete.

Uninstall the projects first if you want the gate gone everywhere: a project whose gate is still
registered keeps running it (it is committed in the repo, not under `~/.claude`).

## The two-minute check

After installing, in a project you have run `/cohorte-setup` in:

```sh
cohorte version            # 1.x
cohorte doctor             # exits 1 when any check is bad
```

What a healthy report shows, and what to do when a line is not `ok`:

| Line | Healthy | When it is not |
| --- | --- | --- |
| Core & pointer | `core <version>` | not installed ⇒ `cohorte install`; pointer behind ⇒ `cohorte sync` and commit |
| Profile (PIPELINE.md) | surfaces counted | missing ⇒ `/cohorte-setup` |
| Profile cache (.claude/profile.json) | `matches PIPELINE.md` | missing, stale (PIPELINE.md edited since the last sync) or differing ⇒ `cohorte sync` and commit; not committed ⇒ `git add .claude/profile.json` |
| Profile commands | none needs a shell, or the ones that work here through bash but not on Windows, with the line to write for every OS | a command calls a pipeline script by its old `.sh` name, or one that does not exist; or there is no bash here (Windows), a command uses `;`, `\|\|`, `>`… and the next review or verify would stop on it ⇒ write the line the row gives in `PIPELINE.md`, then `cohorte sync` ([what a command may use](scripts.md#commands)) |
| Surfaces ↔ agents | every surface has its `.claude/agents/<agent>.md`, no orphans | missing, or an agent still calls the `.sh` scripts ⇒ `/cohorte-update` re-renders |
| Gate config | `gate-config.json` mirrors the profile | missing or drifted ⇒ regenerate it from the profile's `gate` block (doctor prints the command) |
| Gate hook | `registered once (Bash\|PowerShell\|Monitor\|Task\|Agent + Write\|Edit\|MultiEdit\|NotebookEdit), committed` | not committed ⇒ `git add .claude/hooks/cohorte-gate.py .claude/hooks/cohorte-gate.cjs .claude/settings.json`; missing, or in the form of an older cohorte ⇒ `cohorte sync` and commit; no Python ⇒ install one, as the line says for this OS |
| Folder trust | `trusted` (or `trusted through <parent>`) | not trusted ⇒ open `claude` once in the repo (or a parent folder) and accept the trust dialog — until then `claude -p` (CI, a script, another agent) ignores the project's `permissions.allow` |
| Local artifacts | all gitignored | a tracked `preflight.ok` ⇒ `git rm --cached .claude/preflight.ok` |
| Workflows | scripts + `cohorte-profile-reader` installed | `cohorte update` |

Then, in Claude Code, `/cohorte-check` runs the same checks plus the live half (the workflow
runtime in this session, retrieval connectivity, the kanban link). Finally, prove the gate fires:

```sh
node .claude/hooks/cohorte-gate.cjs --check "<a pattern from your gate.deny list>"
# → gate: deny — …   (exit 2)
```

Treat the gate as a strong guard against agent mistakes, not a sandbox: keep **branch
protection** on the default branch in GitHub (require a PR, block force-pushes) as the hard
boundary for the remote.

## Reading a project without a coding agent

`specs` and `doctor` are the read-only half of the pipeline, in the shell. `specs` prints the
board (`id`, `status`, `branch`, `title`) from the frontmatter of `specs/*.md`; `doctor` runs the
checks above and **exits 1 when any check is bad**, so it drops into CI unchanged. Both read
through `lib/`, so every consumer — the CLI, another agent's panel — answers from one implementation.

| Flag | Shape |
| --- | --- |
| `--porcelain` | one record per line, fields separated by `U+001F` — a spec title with a space in it never misaligns a field |
| `--json` | the native document (the full doctor state, the spec list) |

Tools read `--json` ([JSON outputs](json.md)); another agent does so natively.

## Releases (maintainers)

```
package.json (semver source of truth)
  → merge to main → CI green on that commit
    → publish.yml re-runs the suites, waits for a maintainer's approval (npm-publish environment)
      → npm publish --provenance (latest, or `next` for a pre-release) · tag vX.Y.Z · GitHub release
        → cohorte install stamps ~/.claude/cohorte/pipeline/VERSION
          → cohorte doctor compares VERSION ↔ pointer ↔ npm latest
            → /cohorte-update shows the CHANGELOG entries between old and new
```

Bump `"version"` in `package.json` and add its `## X.Y.Z — YYYY-MM-DD` section to `CHANGELOG.md`,
then merge to `main`. `publish.yml` starts only **after CI succeeded** on that commit and publishes
nothing for a version already on the registry. A pre-release version (`1.1.0-rc.1`) is published
under the `next` dist-tag, never `latest`. `install.sh` / `install.ps1` pick up the new `vX.Y.Z`
tag automatically.

## Repo layout (for contributors)

```
package.json            npm package (cohorte) — semver source of truth; `npm test` runs every suite
bin/cli.js              the CLI: install / update / sync / uninstall / doctor / specs / metrics / version
bin/report.js           the three renderings of `specs` / `doctor` (human, porcelain, json)
lib/install.js          the machine install: manifest, ownership rules, uninstall
lib/project.js          `cohorte sync`: wires one repo (copied into the core with its one sibling, yaml.js)
lib/render.js           renders core/commands + core/agents for Claude Code (one preamble of path tokens)
lib/doctor.js           the JS port of /cohorte-check, + versions.js / yaml.js. No dependencies.
install.sh, install.ps1 thin wrappers around bin/cli.js (Node required)
core/                   rendered (commands, agents) or copied (the rest) into ~/.claude by install
  agents/ commands/ hooks/ templates/ workflows/
profile/                PIPELINE.template.md · SCHEMA.md (index) · schema/ · cohorte.config.template.yaml
scripts/                shipped preflight/kanban scripts, isolation templates, metrics, the test suites
docs/                   this site (VitePress → GitHub Pages)
```
