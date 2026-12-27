# Parallel features

Two distinct kinds of parallelism, and the invariants that keep both safe.

## Within a feature: parallel surfaces

`/cohorte-build` dispatches **one implementer per surface in a single message** — build
wall-clock is the slowest surface, not the sum. This is safe because of two invariants the whole
pipeline enforces:

- **One owner per tree.** Each `surfaces[].path` is disjoint; an agent may touch nothing outside
  its own. Shared code (routing, global state, the DS kit + tokens) gets its **own single-owner
  surface** — never two agents in one tree.
- **The frozen contract is the only cross-surface channel.** Authored by the lead before
  dispatch; implementers import it read-only. Cross-slice shapes go through it, never through
  direct imports between slice trees.

### Splitting a bottleneck surface

More agents only help when they let the *slowest* surface's work run concurrently. Split a
surface into specialized sub-surfaces (e.g. `web-checkout`, `web-billing`) only when **both**
hold: it dominates build time, **and** the boundary is clean (feature modules, route groups,
independent services). The evidence lives in `pipeline-metrics.jsonl` — one line per
phase batch — read it before splitting; split what actually dominates wall-clock, not what feels
big. `/cohorte-build` §1.5 proposes and renders the split automatically when a spec warrants it.

## Across features: worktree isolation

With `isolation.enabled`, every feature gets its own checkout, ports, and database:

```sh
node scripts/new-feature.cjs <feature_id>
```

creates a sibling git worktree `../<project-slug>-<id>` on branch
`<feature_branch_prefix><id>`, assigns it a **slot** (tracked in `.worktrees/slots.tsv`; slot 0
is the main checkout), and derives from the slot:

- its own **database** (`<name>_<id>` pattern) — the shared infra stack stays single; only the
  logical DB differs;
- its own **ports** (`port_base.api + slot`, `port_base.web + slot`) — so two features' dev servers
  runs never collide.

Teardown after the merge:

```sh
node scripts/remove-feature.cjs <feature_id>             # worktree + branch + slot
node scripts/remove-feature.cjs <feature_id> --drop-db   # also drop the feature DB
```

Both scripts are rendered from templates by `/cohorte-setup` with your project's slug, DB
pattern, port bases, and compose file substituted in. They are Node files, the same on macOS, Linux and Windows, and
what they do is in the installed core: `cohorte update` brings its fixes. A project set up when they were bash scripts
(`.sh`) keeps working on macOS and Linux; `/cohorte-update` renders the Node ones, which Windows needs.

`/cohorte-ship` proposes the teardown once you confirm the merge — never before.

### Open features follow the default branch (1.5.4)

With `cohorte run --parallel N`, a ticket that merges moves the default branch under the others. Cohorte keeps
them current (COH-48):

- **When a ticket of the project merges**, every other open feature (autopilot, CP2, CP3, PR open) gets the new
  default branch **merged** in — never a rebase, never a force-push. A feature with a run in flight takes it
  before its next stage. An open PR gets the merge commit pushed normally.
- **A clean merge** is recorded as a `sync` stage, and asks for no new review when it leaves the ticket's own diff
  as it was reviewed: every file still in the diff carries the very patch the review read (a file may have left it,
  because main now holds the same content). The review and the verify then stand, on the new base. If main brought
  anything else, the profile's own checks — typecheck, lint, tests, security scans — run on the merged tree, without
  a model: green, the feature goes on where it was — after a new verify when the project has an e2e or a smoke, which
  those checks do not run. The review and the verify start over when a file both sides changed has another patch, when
  those checks are red, or when the profile declares no test command (a lint alone says nothing of what main changed).
- **Conflicts** (1.5.6, COH-53): cohorte runs the merge itself and leaves it **in progress**, its conflict markers
  in the files, then a targeted **fix** stage resolves them with Edit — keeping both sides, regenerating generated
  files (an OpenAPI document, a generated client) with the profile's `generate` command instead of hand-merging
  them — without running git; cohorte commits the merge once no marker is left. Uncommitted work is put aside by
  cohorte around the merge (never `--autostash`, whose failed pop exited 0 and left `UU` files behind a "clean"
  merge); if it conflicts with the new main, its markers stay in the tree and no stash is left behind — except two entries both written in the ticket's own
  spec under `## Remediation`, which are a log: both are kept, the older first. Before any
  step the autopilot checks the tree: a merge in progress, an unmerged file or a conflict marker left in a file that
  merge conflicted on (a file that only quotes a conflict is not one) is never CP3 — one fix stage "resolve conflicts", then a CP2 `conflict` that lists the files. The gate refuses a
  `git commit` with markers, and `ship-check.cjs` a ship with any.
- **Your hooks have time**: a commit, a push or a merge cohorte runs itself goes through the project's own git hooks and
  may take 10 minutes. Past that it is stopped, and the message names the hook (a merge whose
  conflicts are resolved but whose commit a hook refuses says so at CP2, with the reason — never "left conflicts"); a push is checked on the remote before
  it is called failed.
- **A ticket that waited on its dependency** (1.5.6, COH-53) takes the default branch before its lead and again
  before its first build — a fast-forward when it has nothing of its own, its untracked spec kept over main's copy.
  A conflict there is a CP2 `conflict` listing the files, never a NOT-READY of the lead.
- **Numbered migrations** both sides added (two `0004_*`): the feature's own are renumbered past main's —
  see [`migrations`](/reference/profile#migrations-numbering-1-5-4). 1.5.5 (COH-50): each open ticket's build
  brief reserves its own number (`0009` for one, `0010` for the next), the profile may declare a `pattern`
  (`NNNN_*.sql`), and CP3 checks again before the push — a clash is renamed, recorded, verified again.
- **Never ship a stale branch**: at CP3 approve, a branch that does not contain the default branch's head takes
  it first, as above, and the ship starts on that same approval — at once, or after what had to run again passes.
- **Never merge a PR behind main** (1.6.5): `cohorte merge` takes main into the branch first — clean, it is pushed
  and the PR merges once its checks are green again; a conflict starts a fix stage that resolves it, then the review,
  the verify and your CP3. A ticket merged while another was opening its PR is caught the same way.

## The real multiplier: one session per feature

While feature A's `/cohorte-build` runs its agents (minutes of wall-clock you'd otherwise spend
waiting), a second session can `/cohorte-spec` or `/cohorte-review` feature B:

```
session 1:   /cohorte-spec feat-a → /cohorte-build feat-a   (agents run…)
session 2:   /cohorte-spec feat-b → /cohorte-build feat-b   (agents run…)
session 1:   /cohorte-review feat-a → /cohorte-ship feat-a
session 2:   /cohorte-review feat-b → …
```

Rules that keep it safe:

- **One feature per session.** All lead-side state is keyed by feature id **on disk**
  (`specs/<id>.md`, `<contract.path>/<id>.*`, `specs/reports/<id>*`) — sessions never share
  state. A single session interleaving two features accumulates both histories and pays for both.
- **The contract package is the one shared tree** across features — but each feature edits only
  its own `<id>.<ext>` file, so no conflicts. Merge order matters only when a later feature
  *imports* an earlier one's contract: ship the dependency first.
- **`/cohorte-ship` one at a time.** It commits from the feature's branch, and the freshness gate keeps a
  stale verdict from shipping. After each merge, the surviving worktrees need a rebase so their
  eventual reviews diff against reality — `/cohorte-fleet sync` (below) sweeps that for you, or
  `git rebase main` by hand from each worktree's own session.
- **`/cohorte-check` check 6** prints the live slot table (feature · worktree · ports · db · branch
  behind main by N commits) when you lose track — a worktree far behind main means its next
  review diffs against stale code.

## Metrics discipline

`pipeline-metrics.jsonl` always belongs to the **main checkout** — never the worktree, which
dies at teardown while metrics must accumulate across features. Every command resolves it from
anywhere via `$(dirname "$(git rev-parse --git-common-dir)")/<state>/pipeline-metrics.jsonl`;
`/cohorte-check` flags a stray copy inside a worktree.

## `/cohorte-fleet` — the flight controller

Everything above works but lives in your head: which specs collide, which merges first, who
rebases the survivors. `/cohorte-fleet` owns that coordination:

- **`plan <id> <id> …`** — verifies every spec is frozen, builds the *feature × surface* overlap
  matrix from the specs' §5/§6 (contract dependencies ⇒ merge order; same-tree writes ⇒
  serialize or drop one), provisions a worktree per feature via `new-feature.cjs`, writes the
  flight plan to `specs/reports/fleet.json`, and prints one launch line per feature — the
  worktree to open a session in and the first command to run there.
- **`status`** — one row per feature: spec status, review round/outcome, blocking count,
  ahead/behind main, and the *single next action*.
- **`sync`** — after each merge: rebases every surviving worktree onto main (conflicts reported
  verbatim and left to their owner's session, never resolved from outside), and says the part
  everyone forgets — a rebase invalidates the `reviewed_digest`, so `/cohorte-ship` will refuse
  until a fresh `/cohorte-review` re-stamps.

What it deliberately does **not** do is launch the work — each feature's build/review/fix runs in
its own session or under `cohorte autopilot`. The fleet plans, watches and rebases; you fly. To have
the tickets of an epic taken, built and merged in dependency order for you, use `cohorte run <epic>`.
