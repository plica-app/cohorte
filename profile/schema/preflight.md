## Preflight — the deterministic phase gate

`/cohorte-review` starts by running `pipeline/scripts/preflight.cjs` — a plain Node script (no
agent) that executes the profile's mechanical checks in order (typecheck → lint → tests, quiet
variants, then any `commands.security` scans — below) with all output redirected to `specs/reports/<id>.preflight.txt`:

- **Any check red** ⇒ the script prints the last 40 lines raw and exits 1. The command **aborts
  there: zero agents are spawned.** A reviewer dispatched onto code that doesn't compile burns its
  whole run rediscovering what `tsc` already printed for free — the failure goes straight to the
  human (or `/cohorte-fix`) instead.
- **Nothing ran** (no command given, every argument empty, or a command that needs a shell where there is no bash — below —
  ⇒ exit 2; or the call was denied by the gate or the permission system) ⇒ the abort is `pipeline-misconfigured`, not a red preflight: a
  cohorte setup problem, the code was never judged. The message says so and points at
  `/cohorte-check` then `/cohorte-update`; the loop leaves the spec status untouched.
- **Files changed while the checks ran** (exit 2, no stamp) ⇒ the checks are green, but what they checked is not what is
  there now: somebody edited the checkout, or a check writes files the digest holds. The files are named. The caller runs it
  **once more**: a formatter or a snapshot has nothing left to change. Twice ⇒ `pipeline-misconfigured`: a check that
  writes on every run needs its form that only checks (`prettier --check`, `eslint` without `--fix`, `jest --ci`), and what
  it generates belongs in `.gitignore`.
- **An empty command** next to others is nothing to run: it is skipped, not counted, and the output says how many were.
- **All green** ⇒ the script stamps `<state>/preflight.ok` (`<epoch> <HEAD sha> <tree digest>` —
  local and **gitignored**; a versioned stamp describes the tree *before* its own commit and rides
  into every clone and worktree, which breaks the gate both ways).

`hooks/gate.py` enforces the stamp as a **phase gate** (the `preflight` block of `gate-config.json`,
generated from `gate.preflight`): an `Agent` (formerly `Task`) dispatch of a listed `subagent_type` (default
`cohorte-review`) with a missing/stale stamp — older than `max_age_minutes`, or the digest no longer
matches the working tree of the whole checkout (the top-level `.claude` and `specs` excluded, so the pipeline's own writes and a
commit of already-verified code do not invalidate it) — gets an
"ask", so a lead can't accidentally skip the gate but a human can consciously override it. The gate
hook fires for **every** agent in the session, including subagents spawned by the Workflow runtime
(they run in `acceptEdits` whatever the session mode — Write/Edit auto-approved — but shell calls and Agent
still pass through hooks). In `bypassPermissions` (headless runs) every gate "ask" is escalated to a
hard deny, because nobody is there to answer a prompt.

### What a command may use — on every OS

The profile's commands (`commands.*`, `verify.*`) run exactly as `bash -o pipefail -c` would run them.
`preflight.cjs` and `verify-run.cjs` read each one themselves and start its programs directly, without a
shell, the same way on macOS, Linux and Windows, when it is written with:

| Written | Meaning |
| --- | --- |
| words, `'single'` and `"double"` quotes, `\` escapes | the program and its arguments |
| `KEY=value cmd` | a variable for that command |
| `$NAME`, `${NAME}`, a leading `~/` | the environment, the home folder |
| `a && b` | `b` runs when `a` passed; `cd <dir> && cmd` enters a folder; what `a` left running is stopped at the end of the line |
| `a \| b`, `2>&1` | a pipe, always with pipefail: a red `a` stays red (a leading `set -o pipefail;` is accepted and not needed) |

Anything else a shell would interpret (`;`, `\|\|`, `&`, `>`, `<`, `( )`, `$( )`, backticks, an unquoted `*` or
`?`, `{a,b}`, a line break, an unquoted `$NAME` whose value holds blanks, `$UID` and the shell's other own variables,
`export`, `source`, `test`, `printf`…) needs a shell. macOS and Linux run it with bash. **Windows (a Git Bash is
never used) and a machine without bash refuse it before anything runs**: exit 2, the reason, and the line to
write instead when there is a mechanical one. So write new commands with the table above. A URL with a query string needs quotes
(`curl -sf 'http://localhost:3000/health?full=1'`). Quotes inside a command are single ones: the call hands it over as
one argument, and PowerShell 5.1 takes the double quotes out of an argument. What really needs logic goes in a script of the
project, which the profile calls (`npm run check:all`, `node scripts/check.mjs`). `cohorte doctor` reads the whole
profile the same way and prints each command to change for Windows (row `commands`).

### Security scans — `commands.security`

`commands.security: []` is a list of commands, empty by default. The preflight runs them
**after** typecheck → lint → tests, in the same script call, into the same report. They are just
more arguments to `preflight.cjs`. The caller passes a no-op marker, `: cohorte-security-scans`,
ahead of them. The marker shows up in the report as the line `$ : cohorte-security-scans`, which
opens the **security section**.

- **A scan is a gate like any other check.** A non-zero exit means a dependency advisory at the
  command's threshold or a secret in the feature's diff. It turns the preflight red, the review
  aborts, and no agent is spawned. So pick thresholds that the default branch passes today.
  Otherwise every review is blocked by debt the feature didn't add.
- **Green scans still leave output behind**, such as advisories below the threshold. The
  `cohorte-review` agent's security pass reads the security section, found by grepping for the
  marker. The threshold is the project's choice, so nothing below it blocks. An advisory on a
  dependency that the reviewer's own staged diff adds or bumps becomes one non-blocking
  `quality` finding. Advisories on untouched dependencies are ignored: they are neither findings
  nor backlog items.
- **Quoting.** Pass each command as one argument. Single-quote any command that contains `$`,
  a backtick or `\` (a `'` inside becomes `'\''`). Inside double quotes the calling shell would
  expand the command's own variables before `preflight.cjs` ever read it.
- **A command path must be static.** A script path computed at run time (`node "$CORE/x.cjs"`,
  `node "${CLAUDE_CONFIG_DIR:-…}/…"`) matches no allow rule: it waits for a person, and is refused in
  headless runs. Write `~/.claude/cohorte/…`. If `CLAUDE_CONFIG_DIR` is set, write its literal
  value instead.
- **Secret scans target the feature only, never history.** Feature work is uncommitted until
  `/cohorte-ship`, so `gitleaks git`, `trufflehog git --since-commit …` and any other log-based
  scan see none of it, and a whole-history scan reports every old leak on every review.
  `pipeline/scripts/secret-scan.cjs <gitleaks|trufflehog> --default <branch>` scans the
  `feature-diff.cjs --patch` output (`<core>/pipeline/schema/feature-diff.md`): untracked files are
  included and the base is the merge-base; `.claude/` and `specs/` are in it too, since they are
  committed (all but `specs/reports/`). It hands the
  scanner the added lines only, so that a feature *removing* a secret does not fail. The patch is
  written under `specs/reports/`, which is gitignored and excluded from both the stamp digest and the
  feature diff, so it changes neither. It is deleted on a pass. On a hit `security-scan.patch` and
  `.patch.added` are kept, because the scanner read only the added lines and its line numbers point
  into `.added`: use the patch to find the file. No base, no scanner installed, no patch ⇒ exit 2:
  a scan that did not happen is never a pass. It takes no other scanner option (they write files, or turn
  a leak green): the project's own rules go in `.gitleaks.toml` at the top of the checkout.
- **What a scan did not read is named,** in a `secret-scan: note — …` line: a file that is not text, a git repository
  inside the checkout, a file whose `filter=` makes git store another text, a changed file marked assume-unchanged or
  skip-worktree. trufflehog's results that it does not hold for live are no failure; one line counts them. An error in
  its log ⇒ exit 2: the scan may be incomplete.
- **The old recipe.** Before the scripts were Node programs, this table held a line that began
  `P=specs/reports/security-scan.patch; …feature-diff.sh …`. A profile that still has it, word for
  word, keeps its secret scan for one version: `preflight.cjs` runs `secret-scan.cjs` in its place and
  says which line to write (so does `cohorte doctor`). A recipe somebody edited is run like any other command that needs a shell: by bash, or refused.
- **A feature that changes the scan is named.** When the diff touches `.gitleaks.toml`, `.gitleaksignore` or the
  file `GITLEAKS_CONFIG` names, or adds a line with `GITLEAKS_CONFIG`, `gitleaks:allow` or `trufflehog:ignore`, the
  report gets a `secret-scan: note — …` line. It is not a failure: the reviewer reads it and judges.

**Detected defaults** `/cohorte-setup` proposes, one per detected manifest or tool.
Never add one silently. `<default_branch>` is filled in at init.

| Detected | Command | Threshold / scope |
| --- | --- | --- |
| `package-lock.json` | `npm audit --omit=dev --audit-level=high` | production deps, high+ |
| `pnpm-lock.yaml` | `pnpm audit --prod --audit-level high` | production deps, high+ |
| `yarn.lock` (Yarn ≥ 2) | `yarn npm audit --all --recursive --environment production --severity high` | all workspaces, transitive, production, high+ |
| `yarn.lock` (Yarn 1) | `yarn audit --groups dependencies --level high` | the exit code is a severity bitmask, so check it on the project before relying on it |
| `requirements*.txt` / `pyproject.toml` | `pip-audit -r requirements.txt` (or `pip-audit` in the project env) | no severity filter, so any known vuln is red |
| `go.mod` | `govulncheck ./...` | only vulnerabilities the code actually reaches |
| `Cargo.lock` | `cargo audit` | needs `cargo install cargo-audit` |
| `gitleaks` on PATH | `node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default <default_branch>` | the feature diff only, secrets redacted from the report (`gitleaks stdin --redact --no-banner`) |
| `trufflehog` on PATH | `node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs trufflehog --default <default_branch>` | the feature diff only (`trufflehog stdin --fail --no-update --results=verified,unknown,unverified --json`: without `--fail` it always exits 0; its results are printed without the secret) |

Offer at most one secret scanner. A scanner that isn't installed is not proposed. Say how to
install it, and let the human decide. The release agent's own check (no `.env` or credential
file staged at ship) still applies; these scans don't replace it.
