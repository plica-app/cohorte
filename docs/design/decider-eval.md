# The decider, measured (COH-13)

Question: does the decider (`engine/src/decider.ts` — three haiku votes on what the spec, the plan, the project's
decisions, its conventions and the developer's past answers already settle) earn its place, or would a plain rule do?

The rule it was measured against: *a reversible or visible question with a `(Recommended)` option takes it; anything
else waits for the developer.*

`scripts/ci/decider-eval.mjs` asks both twelve questions whose right handling is known (11 December 2026, Claude Code
2.1.345, haiku, balanced autonomy, about a cent):

| | right | wrong — and how |
| --- | --- | --- |
| decider | 11/12 | 1: handed the date format to the developer although criterion C2 settles it (safe: it asks) |
| rule | 9/12 | 3: picked a column and a button label nothing settles, and took the agent's recommendation (joi) over the project's convention (zod) |

**Decision: keep the decider.** Its one miss is the safe kind (a question asked that could have been answered); the
rule's misses are the unsafe kind (a choice made on the developer's behalf that nothing backs, one of them against a
convention). Re-run the script when the decider's prompt or model changes.

The real-model runs of the autopilot (`scripts/ci/llm-e2e.sh`) asked the decider nothing on the toy feature: the eval
is what measures it, not the e2e.

## The larger set

The twelve questions above are now the first entries of `scripts/ci/decider-eval.cases.json`, with about a hundred
more: other domains (an API, a CLI, a data migration, a mobile app), each autonomy level, multi-select questions,
sources that disagree, misleading `(Recommended)` labels, near-duplicates of a past answer, and questions really asked
during runs (`source: "real"`). The result recorded above is the twelve-question one; the larger set has not been run
against a model yet.

A `behavior` question used to wait without a vote. It is now voted, and settled only on words the developer wrote (see
the header of `engine/src/decider.ts`). A case that expects such a question to be answered carries the `quote` that
settles it, and `--dry` checks that the quote is in its context. The `board-*` cases hold both sides: the same screen,
once with the answer written, once with sources that disagree or a case the text does not cover. **Not yet run against
a model**: do it before loosening any of these rules.

    node scripts/ci/decider-eval.mjs --dry        # checks the cases file, runs the plain rule only (part of npm test)
    npm run build:engine && COHORTE_DECIDER_CONFIRM=yes CLAUDE_CODE_OAUTH_TOKEN=… node scripts/ci/decider-eval.mjs

The second prints, for the decider and for the rule, the score per category, how each was wrong (answered what should
have waited or the wrong option — unsafe; asked what was settled — safe) and the misses. `--only <category|id,…>`
narrows it, `--json <file>` keeps every result.
