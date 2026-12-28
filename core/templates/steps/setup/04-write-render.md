# /cohorte-setup · 04 Write & render

### Phase 4 — Write & render (after go-ahead)

1. **Write `PIPELINE.md`** at the repo root (source: the installer's `pipeline/PIPELINE.template.md`).
2. **Wire it into `<memory>`:** if `<memory>` exists, ensure it references the profile (add a line
   near the top: `> Project profile & pipeline facts: **@PIPELINE.md**`). If not, create a minimal
   `<memory>` with that reference + a one-paragraph project intro.
3. **Render one agent per surface** — for each surface, follow `<core>/pipeline/schema/rendering.md` (steps 2–3): render `<agents>/<agent>.md` from the installer's
   `pipeline/implementer.template.md`, substituting `<SURFACE_AGENT>`, `<SURFACE_LABEL>`, `<SURFACE_PATH>`,
   `<SURFACE_TOOLS>`, `<SURFACE_MODEL>`, `<PROJECT_NAME>`, `<SURFACE_CONVENTIONS>` (the surface's
   baked convention slice — §Shared + its `### Surface:` stanza + its §Testing lines from the
   PIPELINE.md you just wrote), and the surface-specific blocks
   (`<SURFACE_EXTRA_NEVER>`, `<SURFACE_DESIGN_INPUT>`, `<SURFACE_TDD_STEP1>` — fill design-related ones
   only when `uses_design`).
   Leave the fixed agents as-is (generic, shipped by the installer under `<fixed-agents>/`). Surface
   agents go in `<agents>/` (this repo) — never under `~/.claude/agents`, where two projects with a
   surface of the same name would overwrite each other.
4. **Generate `<state>/gate-config.json`** from the `gate` block — copy its five keys verbatim:
   `{"deny": [...], "ask": [...], "ask_on_default_branch": [...], "default_branch": "<gate.default_branch>",
   "preflight": {"enabled": <gate.preflight.enabled>, "agents": [...], "max_age_minutes": <n>}}`
   (profile has no `preflight` block ⇒ omit the key — the hook then skips the phase gate).
   `gate.default_branch` **is** `vcs.default_branch`: the gate must protect the branch the pull requests merge
   into. If the block you wrote has two different values (the template's `main` left on a `develop` repo), set
   `gate.default_branch` to `vcs.default_branch` in `PIPELINE.md` first — `cohorte doctor` warns on a mismatch.
5. **Write `.claude/settings.json`** permissions (`ask`/`deny` lists mirroring the gate, **plus an
   `allow` list of the project's read-only / verification commands** so agents don't stall on
   permission prompts — including mid-workflow, where nobody is watching a prompt: the detected
   per-surface `test_cmd`/`lint_cmd`/`typecheck_cmd`/`build_cmd` **and their `*_quiet_cmd`
   variants** and repo-wide `commands.*` equivalents as `Bash(<cmd>:*)` rules (each `format_cmd`/`commands.format` is
   written by `<sync>` itself), and the
   retrieval provider's MCP tools when wired (e.g. `mcp__serena`; the design server's read tools are
   written by `<sync>` itself). The pipeline's own rules — its
   scripts (`Bash(node <core>/pipeline/scripts/<name>.cjs:*)` each, in both the `~` and the absolute form), `<sync>`, read-only git, `git switch`, `date` — are written by
   `<sync>` (step 8; the ones that name a folder of this machine go to `.claude/settings.local.json`, which is not committed), never by hand: the gate asks before any edit of `settings.json`. Never allowlist anything matching
   a `gate.ask`/`gate.deny` pattern. Mention the human can widen it later with
   `/fewer-permission-prompts`) + the PostToolUse formatter hook (detected formatter). Do **not**
   write the gate hook here — step 8 (`<sync>`) registers it.
   **The formatter hook formats only files inside this repo.** Write and Edit also touch files
   outside it (an Obsidian board, a note in another vault, `~/.claude/…`), and a formatter run on
   those rewrites them (prettier once reflowed a Kanban board's `%% kanban:settings %%` block). So
   the hook reads the edited path and runs the formatter only when that path is under
   `$CLAUDE_PROJECT_DIR` and has one of the formatter's extensions; anything else is a silent no-op.
   Reference form (adapt the formatter and the extensions to what was detected):
   ```json
   "PostToolUse": [{ "matcher": "Write|Edit|MultiEdit", "hooks": [{ "type": "command",
     "command": "f=$(jq -r '.tool_input.file_path // empty'); case \"$f\" in *..*) exit 0 ;; \"$CLAUDE_PROJECT_DIR\"/*.ts|\"$CLAUDE_PROJECT_DIR\"/*.tsx|\"$CLAUDE_PROJECT_DIR\"/*.md) npx prettier --write \"$f\" >/dev/null 2>&1 || true ;; esac" }] }]
   ```
   It is a POSIX shell line: a team with Windows leaves it out — each implementer then runs its `format_cmd`.
   An existing formatter hook without that path check is upgraded to this form, not kept.
   Preserve any existing custom keys.
6. **Wire the retrieval provider** (skip if `retrieval.provider: none`):
   - **serena:** if the `serena` CLI is missing, have the human install it (`uv tool install -p 3.13
     serena-agent`) — or set the provider to `none` if they decline, and say `/cohorte-update` can wire
     it later. If the binary exists (e.g. `~/.local/bin/serena`) but `command -v serena` fails,
     recommend the PATH fix (`uv tool update-shell`, or add `~/.local/bin` to the shell profile) for
     CLI use. Then register at **project scope** (committed `.mcp.json`, portable —
     `--project-from-cwd` resolves the project at server start) using the **PATH-proof launcher**
     from `<core>/pipeline/schema/retrieval.md` (`sh -c 'exec "$(command -v serena || echo
     "$HOME/.local/bin/serena")" start-mcp-server …'` — a bare `serena` entry dies with ENOENT when
     Claude Code was launched from an environment without `~/.local/bin` on PATH; Windows-native
     teams use the bare form + PATH instead). If `.mcp.json` already has a bare `serena` entry,
     upgrade it to the launcher form rather than skipping. Add `.serena/` to the repo's `.gitignore`
     (per-machine cache/config Serena creates on first launch). On a large repo, offer the one-off
     `serena project index`. Finish with the **health check** from `<core>/pipeline/schema/retrieval.md` and
     report each result — if the static checks pass but the server isn't connected in this session,
     say a session restart is needed; never report Serena wired on registration alone.
   - **graphify:** have the human install it (`uv tool install graphify` then `graphify install`),
     build the initial graph (`/graphify .`), and note it needs incremental rescans (`--update`) after
     big changes.
   - Either way the rendered agents already carry the provider's MCP tools in their `tools:` list
     (step 3 / `<core>/pipeline/schema/rendering.md`); remind the human the new MCP server appears after a session restart.
6b. **Wire design access** (skip if `design.enabled: false`; `<core>/pipeline/schema/design.md`). Nothing to
   write by hand: step 8's `<sync>` adds the design server to `.mcp.json` (Figma: the `figma` entry) and
   allows its read tools. After step 8, run `cohorte doctor` (one shell call; no `cohorte` on PATH ⇒
   `npx -y @plica/cohorte doctor`) and relay its `Design system` row with its fix. The sign-in is the
   developer's: tell them to run `claude mcp login <entry>` in this folder, once — never run it yourself,
   never ask for a token. Until the row is green, say plainly that no stage can open a design file.
7. **Render the isolation scripts** (if `isolation.enabled`) from `<core>/pipeline/scripts/new-feature.cjs.template` and
   `<core>/pipeline/scripts/remove-feature.cjs.template` to this repo's `scripts/new-feature.cjs` and
   `scripts/remove-feature.cjs`. If isolation is disabled, skip and note features build in the main checkout. They are Node
   files, run as `node scripts/new-feature.cjs <id>` on macOS, Linux and Windows (no `chmod`), and short on purpose: the
   work is done by the installed core, so change nothing but the tokens and the stanzas.
   - **Tokens** (every occurrence, the comments too): `__PROJECT_SLUG__` (kebab-case or snake_case, no space),
     `__BRANCH_PREFIX__` (`vcs.feature_branch_prefix`), `__DEFAULT_BRANCH__` (`vcs.default_branch`), `__DB_NAME_PATTERN__`,
     `__API_PORT_BASE__` and `__WEB_PORT_BASE__` (bare numbers, from `isolation.port_base`; a project without one of the
     two ⇒ delete its key in `ports` and its comment line), `__INSTALL_CMD__` / `__MIGRATE_CMD__` / `__DEV_CMD__`
     (`commands.install` / `.migrate` / `.dev` as the profile writes them; none ⇒ an empty string). They sit inside
     double-quoted JS strings: write a `"` of the value as `\"` and a `\` as `\\`.
   - **Stanzas**: the marker comment is replaced by JS statements, in the function it stands in — or deleted when there is
     nothing to do. `w` is that function's argument: `w.id`, `w.slot`, `w.branch`, `w.db`, `w.root` (the main checkout),
     `w.dir` (the worktree), `w.ports.api`, `w.ports.web`.

     | Marker | In | What it becomes |
     | --- | --- | --- |
     | `// __ENV_STANZAS__` | `env(w)` | per surface with an env file nobody commits: `w.copy('apps/api/.env');` (the main checkout's, when it has one), then one `w.setEnv('apps/api/.env', 'PORT', w.ports.api);` per key that differs per worktree (port, database name or URL, the API's URL for the web app: `` `http://localhost:${w.ports.api}` ``) |
     | `// __DB_STANZA__` | `createDb(w)` | with `isolation.db_per_worktree`: create `w.db` in the shared stack, e.g. ``await w.run(`docker compose -f docker-compose.yml exec -T db createdb -U app ${w.db}`, { optional: true });`` (`optional`: it may exist already) |
     | `// __DB_DROP_STANZA__` | `dropDb(w)` | the same with the drop, e.g. ``await w.run(`docker compose -f docker-compose.yml exec -T db dropdb -U app --if-exists ${w.db}`);`` — called with `--drop-db` only, no test of the flag to write |

     `await w.run(cmd, { cwd, env, optional })` runs one command in the main checkout (`cwd: w.dir` for the worktree)
     and ends the script when it fails, unless `optional`. `cmd` is a string in the profile's subset (words, quotes,
     `KEY=value` prefixes, `$NAME`, `&&`, `|`: no `||`, `;`, redirection or `$(…)`, which Windows refuses), or a list of
     words when an argument has quotes of its own: `['psql', '-c', `CREATE DATABASE "${w.db}"`]`. Never `child_process`
     with a shell, never a `.sh`.
   - **Check**: `node --check` both files, and no `__TOKEN__` left in them.
   The script also creates the local dev env file from each committed
   `.dev.vars.example` / `.env.example` (safe local values only, never committed) and copies it into
   the new worktree (COH-43) — nothing to render for it.
8. **Wire the project: run `<sync>`** from the repo root (one shell call) and show its output — always
   AFTER step 1 wrote `PIPELINE.md`, never before: it parses the machine block into
   `<state>/profile.json`, the file the agents read instead of `PIPELINE.md`. It is
   deterministic and idempotent: it copies the gate to `.claude/hooks/` (`cohorte-gate.py`, and `cohorte-gate.cjs`, which starts it), registers it
   in `.claude/settings.json` (matchers `Bash|PowerShell|Monitor|Task|Agent` and `Write|Edit|MultiEdit|NotebookEdit`, exactly once,
   every other hook kept), writes the `<state>/pipeline.json` pointer, adds
   `<state>/preflight.ok`, `<state>/pipeline-metrics.jsonl` and `specs/reports/` to `.gitignore`, and
   seeds `specs/_template.md`, and writes `<state>/profile.json` (it says so if the block does not
   parse — fix `PIPELINE.md` and re-run). If it exits non-zero (e.g. `.claude/settings.json` is not valid JSON),
   stop and show the error — never hand-write those files instead. If `<state>/preflight.ok` is
   already tracked: `git rm --cached <state>/preflight.ok`.
8b. **Keep cohorte's files out of the project's lint and format checks.** `.claude/` and, when rendered,
   `scripts/new-feature.cjs` and `scripts/remove-feature.cjs` are generated: they follow cohorte's style, not the project's.
   When a lint or format check of the project reads the whole repository (`eslint .`, `prettier --check .`, `biome ci`), add
   them to that tool's ignore list — `ignores` in the ESLint config, `.prettierignore`, `files.includes` in `biome.json` —
   beside the project's other generated files. Then run the project's lint and format checks, the ones its CI runs, and say
   what they answer. Never put an `eslint-disable` comment in the files: `<sync>` writes the gate again without it.
9. **Tell the human what to commit:** `PIPELINE.md`, `<agents>/`, `scripts/new-feature.cjs` and `scripts/remove-feature.cjs` (when rendered), `.mcp.json` (the design and retrieval
   servers — a feature's worktree only has them once they are on the default branch), `<state>/gate-config.json`,
   `<state>/settings.json`, `.claude/hooks/cohorte-gate.py`, `.claude/hooks/cohorte-gate.cjs`, `<state>/pipeline.json`,
   `<state>/profile.json` (regenerated by every `<sync>` — commit it with each `PIPELINE.md` change), `.gitignore`,
   `<memory>`. A teammate who clones gets the gate immediately; they need `npm i -g @plica/cohorte`, then
   `cohorte install`, only for the commands.
10. **CI workflow** (if `vcs.host: github` and no existing workflow already runs the profile's
    checks): with the human's go-ahead, generate `.github/workflows/pipeline-ci.yml` — on
    `pull_request` to `<default_branch>`: checkout, set up the `package_manager` toolchain,
    `commands.install`, then `commands.lint` · `commands.typecheck` · `commands.test` (+ per-surface
    `build_cmd`s that are non-empty). Derive the setup steps from the detected stack — mirror what a
    sibling workflow does if one exists. `/cohorte-ship` watches these checks before the merge.
    Add one more step, so a PR that breaks the pipeline's own wiring (gate unregistered or not
    committed, stale `profile.json`, a surface without its agent, a tracked preflight stamp) fails
    in CI instead of in someone's session — pin it to this repo's `core_version`:
    `npx -y @plica/cohorte@<core_version> install && npx -y @plica/cohorte@<core_version> doctor`
    (with `COHORTE_NO_VERSION_CHECK: 1` in its `env`; `doctor` exits 1 on any bad check). On an
    existing workflow, offer to add just that step. `/cohorte-update` bumps the pin.
11. **Kanban** (only if the human opted in at Phase 2): wire it per `<core>/pipeline/schema/kanban.md`, writing into the
    **global** `<config>` (never into this repo — the board points at a
    personal vault). Create the file from `pipeline/cohorte.config.template.yaml` if absent; set
    `kanban.enabled: true` and `obsidian.vault_path` if it was empty. Add a `kanban.boards[<PIPELINE
    name>]` entry with `board: <folder>/Tasks.md`. Then **create the board file**
    `<vault>/<folder>/Tasks.md` (per §Kanban) if it doesn't exist — one column per `kanban.columns`
    stage, in pipeline order. Finally run the §Kanban backfill so any spec already in `specs/` lands on
    the board. Report the board path + the `obsidian://` URI. Skip silently if the human declined.
