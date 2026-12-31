// An open PR with red checks, as the screen shows it: which jobs failed, for how long, their first errors, and what
// asking cohorte to read them would do. Read only: the fix round and its report are flow.ts redChecks. Pure and total.

import type { RedCheck, RedNext } from '../shared/decide';
import { firstError, output, type CheckSurvey } from './prchecks';

export const RED_ERRORS = 3;

/** The first errors a log states, `max` at most, each once — never the runner's own "Process completed with exit code". */
export function errorLines(log: string, max = RED_ERRORS): string[] {
  const out: string[] = [];
  const add = (e: string | null): void => { if (e && !/^Process completed with exit code/i.test(e) && !out.includes(e)) out.push(e); };
  add(firstError(log));
  if (!out.length) return out;
  for (const line of output(log)) {
    if (out.length >= max) break;
    add(firstError(line));
  }
  return out;
}

/** `CI / test (windows-latest)` → `test (windows-latest)`: the workflow says nothing the job does not. */
export const jobName = (name: string): string => { const i = name.indexOf(' / '); return i > 0 && name.length > i + 3 ? name.slice(i + 3) : name; };

/** How many checks passed, and how long each took (by its details URL) — from the rollup `gh pr list` prints. */
export function checkTimes(rollup: unknown): { passed: number; took: Record<string, number> } {
  const out = { passed: 0, took: {} as Record<string, number> };
  for (const v of Array.isArray(rollup) ? rollup.slice(0, 200) : []) {
    if (!v || typeof v !== 'object') continue;
    const c = v as Record<string, unknown>;
    if (String(c.conclusion || c.state || '').toUpperCase() === 'SUCCESS') out.passed += 1;
    const ms = Date.parse(String(c.completedAt || '')) - Date.parse(String(c.startedAt || ''));
    if (typeof c.detailsUrl === 'string' && c.detailsUrl && Number.isFinite(ms) && ms >= 0) out.took[c.detailsUrl] = ms;
  }
  return out;
}

export interface RedInput {
  survey: CheckSurvey | null; cap: number; rounds: number; autonomy: string; autopilot: boolean;
  /** The worktree is there, and its last commit reached the PR (Flow.unpushed says when it did not). */
  worktree: boolean; unpushed: boolean;
  /** The commit of the worktree now, the one the forge ran its checks on, the one the last fix round started from. */
  head: string | null; pullHead: string | null; fixHead: string | null;
}
/** What `o` does, by the rules of flow.ts redChecks, in its order: never a fix round it would not start. */
export function redNext(o: RedInput): RedNext {
  if (o.survey && !o.survey.failed.length) return 'other';
  if (!o.cap) return 'off';
  if (!o.worktree) return 'gone';
  if (o.unpushed) return 'unpushed';
  if (o.pullHead && o.head && o.pullHead !== o.head) return o.rounds > 0 && o.fixHead === o.pullHead ? 'late' : 'elsewhere';
  const at = o.head || o.pullHead;
  if (o.rounds > 0 && !!at && o.fixHead === at) return 'ask'; // the last round pushed nothing new: another one is asked for
  return o.autopilot && o.rounds < o.cap && (o.autonomy === 'autonomous' || (o.autonomy === 'balanced' && !o.rounds)) ? 'start' : 'ask';
}

/** The failing jobs of specs/reports/<id>.pr-checks.md (prchecks.ts reportText): at the CP2 they opened, no log is read again. */
export function redOfReport(md: string): RedCheck[] {
  const out: RedCheck[] = [];
  const parts = md.split(/^## Log — /m);
  for (const line of parts[0].split('\n')) {
    const m = /^- \*\*(.+?)\*\*(?: — first error: `(.*?)`)?(?: — https?:\S+)?$/.exec(line);
    if (!m) continue;
    const log = parts.slice(1).find((x) => x.startsWith(`${m[1]}\n`));
    const block = log && /^````text\n([\s\S]*?)\n````/m.exec(log);
    const errors = block ? errorLines(block[1]) : [];
    const why = log && /^No log could be read \((.*)\)/m.exec(log);
    out.push({ name: jobName(m[1]), tookMs: null, errors: errors.length ? errors : m[2] ? [m[2]] : [], why: why ? why[1] : errors.length || m[2] ? '' : 'its log states no error' });
  }
  return out;
}
