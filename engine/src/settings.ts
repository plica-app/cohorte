// Per-project settings of the company flow, kept on this machine:
// <globalDir>/cohorte-ui/settings/<projectId>.json. They are the dials a person sets from a host — how much the
// decider may settle alone, which model each role runs on, how many fix rounds the autopilot tries before it asks.
// Nothing here is committed to the project: two teammates may run different models.

import fs from 'fs';
import path from 'path';
import type { Autonomy, ModelRole, ProjectSettings } from '../shared/api';
import { MODEL } from './runs';
import { rename } from './system';

/**
 * Routing defaults. The strongest model where judgment is the product (talking to the business, framing with the
 * developer); the mid one where a frozen spec already did the thinking (build, fix, review); the light one where
 * the work is mechanical or is a vote (verify, the decider's first round). The decider escalates a split vote one
 * step up before it bothers anyone; a fix round that makes no progress escalates its model the same way.
 */
export const DEFAULTS: ProjectSettings = {
  autonomy: 'balanced',
  models: {
    po: 'opus', lead: 'opus', build: 'sonnet', implementer: 'sonnet', review: 'sonnet', fix: 'sonnet', verify: 'haiku',
    ship: 'sonnet', learn: 'sonnet', productMap: 'sonnet', decider: 'haiku', deciderEscalation: 'sonnet',
  },
  deciderVotes: 3, maxRounds: 3, mergeMethod: 'squash', autopilot: true, requester: '',
};
export const AUTONOMY: readonly Autonomy[] = ['prudent', 'balanced', 'autonomous'];
const ROLES = Object.keys(DEFAULTS.models) as ModelRole[];
/** The escalation ladder, by family. A model outside it (a full id) escalates to itself. */
const LADDER = ['haiku', 'sonnet', 'opus', 'fable'];
export const escalate = (model: string): string => {
  const i = LADDER.indexOf(model);
  return i >= 0 && i < LADDER.length - 1 ? LADDER[i + 1] : model;
};

export function normalize(v: unknown, base: ProjectSettings = DEFAULTS): ProjectSettings {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, any>;
  const models = { ...base.models };
  for (const r of ROLES) if (typeof o.models?.[r] === 'string' && MODEL.test(o.models[r].trim())) models[r] = o.models[r].trim();
  const int = (x: unknown, lo: number, hi: number, d: number): number => (typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi ? x : d);
  return {
    autonomy: AUTONOMY.includes(o.autonomy) ? o.autonomy : base.autonomy,
    models,
    deciderVotes: int(o.deciderVotes, 1, 7, base.deciderVotes),
    maxRounds: int(o.maxRounds, 1, 8, base.maxRounds),
    mergeMethod: ['squash', 'merge', 'rebase'].includes(o.mergeMethod) ? o.mergeMethod : base.mergeMethod,
    autopilot: typeof o.autopilot === 'boolean' ? o.autopilot : base.autopilot,
    requester: typeof o.requester === 'string' ? o.requester.trim().slice(0, 80) : base.requester,
  };
}

export class SettingsStore {
  constructor(private dir: string) {}
  private file(projectId: string): string { return path.join(this.dir, `${projectId.replace(/[^A-Za-z0-9._-]/g, '')}.json`); }
  get(projectId: string): ProjectSettings {
    try { return normalize(JSON.parse(fs.readFileSync(this.file(projectId), 'utf8'))); } catch { return normalize({}); }
  }
  /** Merges a partial update (models merged per role) and returns what was stored. */
  set(projectId: string, patch: unknown): ProjectSettings {
    const cur = this.get(projectId);
    const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, any>;
    const next = normalize({ ...cur, ...p, models: { ...cur.models, ...(p.models && typeof p.models === 'object' ? p.models : {}) } }, cur);
    fs.mkdirSync(this.dir, { recursive: true });
    const f = this.file(projectId);
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(next, null, 2));
    rename(`${f}.tmp`, f);
    return next;
  }
}

/**
 * The autopilot's convergence policy, from the project's profile (`autopilot:` in PIPELINE.md's profile block):
 *   block_after_first_round  critical | high | medium — from the second review on, the lowest severity that still
 *                            sends the feature back to a fix round (security always does). Default: high — MEDIUM
 *                            and LOW go to the report's Deferred block (COH-37).
 *   review_budget_usd        what the fix → review loop may cost before CP2 says it is not converging (0: no cap).
 *   max_escalation           how many models above a stage's own a retry or a stuck fix round may climb (COH-39).
 *   web                      whether the lead and the working stages may read the web (COH-60). Default: true.
 *   pr_fix_rounds            how many fix rounds cohorte pushes to an open PR whose checks are red before CP2 says it
 *                            stops (0–5; 0: red checks are never fixed by cohorte — the PR rests as it is). Default: 2 —
 *                            one for the failure, one for what the CI shows next once the first is fixed; a third red
 *                            is not a mechanical failure any more.
 */
export interface AutopilotPolicy { web: boolean; blockAfterFirstRound: 'critical' | 'high' | 'medium'; reviewBudgetUsd: number; maxEscalation: number; prFixRounds: number }
export const POLICY: AutopilotPolicy = { web: true, blockAfterFirstRound: 'high', reviewBudgetUsd: 10, maxEscalation: 1, prFixRounds: 2 };
/**
 * A profile switch written as off. The profile's YAML reader only turns the exact lowercase `true` / `false` into
 * booleans, so `False`, `no`, `off`, `0` or a quoted "false" reach here as text: they turn the switch off like
 * `false` does — the same words the gate accepts for `ownership.enforce` (core/hooks/gate/ownership.py).
 */
export const isOff = (v: unknown): boolean => v === false || v === 0 || (typeof v === 'string' && ['false', 'no', 'off', '0'].includes(v.trim().toLowerCase()));
export function policyOf(profile: unknown): AutopilotPolicy {
  const a = (profile && typeof profile === 'object' ? (profile as Record<string, any>).autopilot : null) || {};
  const t = typeof a.block_after_first_round === 'string' ? a.block_after_first_round.trim().toLowerCase() : '';
  // only a number that was written counts: an empty value (null), "", `~` or a boolean is "not set" — Number() would
  // read each as 0, which here means "no cap" and "never escalate" (audit POLICY-NULL-BECOMES-ZERO)
  const num = (x: unknown): number => (typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN);
  const budget = num(a.review_budget_usd);
  const esc = num(a.max_escalation);
  const prFix = num(a.pr_fix_rounds);
  return {
    web: !isOff(a.web),
    blockAfterFirstRound: ['critical', 'high', 'medium'].includes(t) ? t as AutopilotPolicy['blockAfterFirstRound'] : POLICY.blockAfterFirstRound,
    reviewBudgetUsd: Number.isFinite(budget) && budget >= 0 ? budget : POLICY.reviewBudgetUsd,
    maxEscalation: Number.isInteger(esc) && esc >= 0 && esc <= 3 ? esc : POLICY.maxEscalation,
    prFixRounds: Number.isInteger(prFix) && prFix >= 0 && prFix <= 5 ? prFix : POLICY.prFixRounds,
  };
}

/** One step up from `from`, but never more than `max` steps above the stage's own model `base` (COH-39). */
export const escalateWithin = (base: string, from: string, max: number): string => {
  const up = escalate(from);
  const b = LADDER.indexOf(base); const u = LADDER.indexOf(up);
  if (b < 0 || u < 0) return max > 0 ? up : base; // a full id outside the ladder escalates to itself anyway
  return u - b <= max ? up : LADDER[Math.min(b + max, LADDER.length - 1)];
};

/**
 * A failed run's cause, when it is the environment and not the code (COH-39): a missing command, a broken install,
 * a refused permission, a worktree that is not one. A stronger model fixes none of these — the run rests at CP2.
 */
const ENVIRONMENTAL: [RegExp, string][] = [
  [/command not found|\bsh: \d+: [\w.-]+: not found/i, 'command not found'],
  [/npm (?:ci|install)\b[^\n]{0,80}\b(?:failed|exited)|npm ERR! code (?:E\w+|ERESOLVE)/i, 'npm ci failed'],
  [/\bEACCES\b|permission denied|operation not permitted/i, 'permission denied'],
  [/cohorte: the user denied this tool call/i, 'a permission was denied'],
  [/not a git repository|is not a working tree|invalid worktree|worktree[^\n]{0,40}(?:missing|does not exist|is gone)/i, 'invalid worktree'],
  [/\bENOSPC\b|no space left on device/i, 'disk full'],
];
export function environmentalCause(text: string): string | null {
  for (const [re, why] of ENVIRONMENTAL) { const m = re.exec(text); if (m) return `${why}: ${m[0].trim().slice(0, 120)}`; }
  return null;
}
