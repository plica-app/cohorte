## <type>(<scope>): <feature title>

**feature_id:** `<feature_id>` · closes/relates: <issue if any>

### What & why

<2–4 lines: what this ships and the value, from the spec goal>

### Changes

> One bullet per surface (from `PIPELINE.md` §surfaces), plus the shared contract.

- **<surface.key>:** <what changed>
- **Shared:** `<contract.path>/<feature_id>.<ext>` <(new/changed types: names only; omit if contract.enabled is false)>

### Tests

- <per surface: test runner · coverage>
- <PIPELINE.md commands.lint · typecheck · test> — green

### Still to prove

> The spec's open DoD items tagged `· pr-checks` or `· post-merge`, and any other item shipped open, each in the spec's own words. Omit the section when there is none.

- [ ] <item> — <proven by this PR's `<job>` check | to try after the merge: what to do, what to see>

### Review

Verdict: **SHIP** · remediation rounds: <n>

🤖 Generated with [Claude Code](https://claude.com/claude-code)
