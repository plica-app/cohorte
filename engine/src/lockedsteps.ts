// A plan must not hold a step no background stage may run. Build, review, fix and verify never commit, push, open a PR
// or start a CI workflow: the gate refuses it with nobody to ask, and only ship does it, after CP3. A real spec had
// "commit and push the branch, then `gh workflow run ci.yml`" as a build step: the build did all the rest, then stopped
// on a question no answer could unlock. The lead is told (core/commands/cohorte-plan.md §2); this reads the spec it
// wrote and says it at CP1, before anything is built.

const COMMAND = /(?:^|[.,:;] +|\b(?:then|and) +)(?:run +)?`?(git +(?:commit|push)\b|gh +(?:workflow +run|run +rerun|pr +(?:create|merge))\b)/i;
const PROSE = /(?:^|[.,:;] +|\bthen +)(commit +(?:and|then|&) +push|push +(?:(?:the|this) +)?(?:feature +|ticket's +)?(?:branch\b|`[\w.-]+\/))/i;

/** The steps of the spec's §6 that tell a stage to commit, push, or start a workflow (the first words of each). An
 *  instruction only: a task about a product that itself runs `git commit` is not one. */
export function lockedSteps(spec: string): string[] {
  const from = /^## 6\b.*$/m.exec(spec);
  if (!from) return [];
  const rest = spec.slice(from.index + from[0].length);
  const end = /^## /m.exec(rest);
  const found: string[] = []; let fence = false;
  for (const raw of (end ? rest.slice(0, end.index) : rest).split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue; }
    if (fence || /^\s*>/.test(raw)) continue;
    const line = raw.replace(/^\s*(?:[-*+]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?/, '').replace(/\*\*/g, '').trim();
    if (COMMAND.test(line) || PROSE.test(line)) found.push(line.length > 90 ? `${line.slice(0, 89)}…` : line);
  }
  return found;
}

/** The line CP1 shows in "To look at before approving", or null. */
export function lockedCoherence(spec: string): string | null {
  const s = lockedSteps(spec);
  if (!s.length) return null;
  return `the spec asks a stage to commit, push or start a CI workflow (${s.slice(0, 2).map((x) => `"${x}"`).join(', ')}${s.length > 2 ? `, and ${s.length - 2} more` : ''}): no background stage may, only ship does, after CP3 — the build would stop there. Ask the lead to make it a criterion the PR's checks prove (\`· pr-checks\`).`;
}
