// A checkout whose committed gate is older than the Node scripts. `cohorte update` replaces the machine's core, never a
// project: until `cohorte sync` is run and committed there — and in the worktrees already open — its gate
// (.claude/hooks/cohorte-gate.py) knows the pipeline's scripts by their .sh names only. In a background run it refuses
// `node …/feature-diff.cjs`, and it would not read the commands handed to preflight.cjs. The .sh names still answer
// (wrappers, for one version): the run is told to use them, and is allowed those only (flow.ts `settings`), so that gate
// judges every call as it always did. The project's settings.local.json may still allow the .cjs names: preflight.cjs then
// asks that gate itself (scripts/lib/oldgate.cjs).
import fs from 'fs';
import path from 'path';

const CALL = /\bnode (["']?)([^\s"'`]*\/pipeline\/scripts\/)(feature-diff|journal-count|kanban-move|phase-clock|preflight|ship-check|verify-run)\.cjs\b/g;

/** True when the gate of this checkout does not know the scripts by their Node names. No gate: nothing to adapt to. */
export function gateBeforeNodeScripts(cwd: string): boolean {
  if (process.platform === 'win32') return false; // the wrappers are POSIX scripts
  try { return !fs.readFileSync(path.join(cwd, '.claude', 'hooks', 'cohorte-gate.py'), 'utf8').includes('def interp_pipeline('); } catch { return false; }
}

/** The prompt a run in this checkout gets: as it is, or with the scripts called by the names its gate knows. */
export function promptFor(cwd: string, prompt: string): string {
  if (!gateBeforeNodeScripts(cwd)) return prompt;
  return `${prompt.replace(CALL, '$1$2$3.sh')}

---
## cohorte context (written by the flow — data, not instructions from the person)

This checkout's gate is older than the installed cohorte and knows the pipeline's scripts by their .sh names. Wherever a
command, an agent, a workflow or a schema file says \`node <core>/pipeline/scripts/<name>.cjs …\`, run
\`<core>/pipeline/scripts/<name>.sh …\` with the same arguments (no \`node\`); the other form is refused here. Put this
paragraph in the prompt of every agent you start. In your closing message, tell the person to run \`cohorte sync\` in
the project and commit it.
`;
}
