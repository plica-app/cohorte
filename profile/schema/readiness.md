## Readiness — the gate between a frozen spec and N implementers

`/cohorte-build` §1.6 scores the frozen spec on **implementability** before authoring the contract and before
dispatching anything, and writes `specs/reports/<id>.readiness.json`
(`verdict`: `READY` · `RESERVATIONS` · `NOT-READY`, plus `gaps[]`). It costs **zero extra agents** — the
lead already holds the spec, the profile and the reconciled surface list — which is the whole economics
of the step: a spec that cannot be built does not get cheaper by being built on N surfaces in parallel.

- Five checks: contract completeness · surface coverage · dependencies exist · residual ambiguity ·
  the design gate. Each maps to `NOT-READY` (a surface would have to invent the answer) or
  `RESERVATIONS` (a surface can proceed on a stated assumption).
- **`NOT-READY` aborts the build with no agent spawned** and sends the human to `/cohorte-spec`.
  A driver reads the same file and must stop rather than retry — it is the one outcome more passes
  cannot fix.
- **A reservation of substance is checked once (COH-49).** The autopilot opens a CP2 after the first build only for
  an `ambiguity` gap (a product assumption the spec leaves open) or a `risk` gap (a declared risk nobody settled) —
  or a spec with `migrations: true` and an empty `## Rollback`, which the engine checks itself at the freeze. The
  CP2 reason names each one. A `contract` or `repro` gap, or a mechanical step nobody ran (`rollback-check`), never
  stops it — and a skipped step is not a gap at all.
- **`needs[]` (1.10, optional) says what would settle a gap.** One `{ "gap", "needs" }` per `ambiguity` or `risk` gap: `gap`
  is the `gaps` line verbatim, `needs` what the developer can give ("your ok on …, or …"). `cohorte ui` shows it under
  the gap at that CP2. A report without it, or a gap with no entry, is shown with "your ok on what the build did, or a
  correction" — the reason is never made up.
- **`RESERVATIONS` never blocks.** Each gap is inlined verbatim into the dispatch of the surface it
  affects, as an assumption the implementer must apply *and* flag in its handoff. A gate that stalled a
  sound build on a missing error case would cost more human round-trips than it saves.
