// How autonomous a ticket's run was (COH-38) — what `cohorte run --status` reports per ticket, from what the flow
// already keeps: the person's decisions (humanlog.ts, one line per decision, by kind), the decisions on the record
// (the questions a run handed over), the stages (rounds, escalations, verdicts, cost), and the counters the flow keeps
// for what nothing else does (permission asks, the time a person was waited on).
//
// The target of a run with no surprise is 4 decisions (CP0, CP1, CP3, merge) and 0 permissions.

import type { AutonomyReport } from '../shared/api';
import type { Feature } from './features';
import type { HumanEntry } from './humanlog';

export const TARGET = { decisions: 4, permissions: 0 } as const;
const cents = (n: number): number => Math.round(n * 10000) / 10000;

export function autonomyOf(f: Feature, human: HumanEntry[], nowMs: number): AutonomyReport {
  const kinds = human.map((e) => e.kind);
  const n = (re: RegExp): number => kinds.filter((k) => re.test(k)).length;
  // a question a run handed over and a person answered (by hand, or from another process); checkpoints are counted above
  const questions = f.decisions.filter((d) => d.by !== 'decider' && d.header !== 'checkpoint').length;
  const decisions = { cp0: n(/^cp0-/), cp1: n(/^cp1-/), cp2: n(/^cp2-/), cp3: n(/^cp3-/), merge: n(/^merge$/), questions, leadReplies: n(/^lead-reply$/) };
  const total = decisions.cp0 + decisions.cp1 + decisions.cp2 + decisions.cp3 + decisions.merge + decisions.questions + decisions.leadReplies;

  const stages = f.stages;
  const of = (stage: string) => stages.filter((x) => x.stage === stage);
  const byStage: Record<string, number> = {};
  const byModel: Record<string, number> = {};
  for (const x of stages) {
    byStage[x.stage] = cents((byStage[x.stage] || 0) + (x.costUsd || 0));
    if (x.model) byModel[x.model] = (byModel[x.model] || 0) + (x.costUsd || 0);
  }
  const top = Object.entries(byModel).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1])[0];

  const start = new Date(f.createdAt).getTime();
  const end = f.phase === 'done' || f.phase === 'abandoned' ? new Date(f.updatedAt).getTime() : nowMs;
  const c = f.counters || { permissions: { asked: 0, granted: 0, denied: 0 }, humanWaitMs: 0 };
  // a checkpoint still open counts as waiting until now
  const openWait = f.checkpoint ? Math.max(0, nowMs - new Date(f.checkpoint.openedAt).getTime())
    : f.waiting ? Math.max(0, nowMs - new Date(f.waiting.at).getTime()) : 0; // 1.5.4: a detached drive's question, open
  return {
    decisions: { total, ...decisions },
    permissions: { ...c.permissions },
    rounds: {
      build: of('build').length, buildFailed: of('build').filter((x) => x.status === 'failed' || x.status === 'stopped').length,
      escalations: stages.filter((x) => x.escalated).length, fix: of('fix').length, review: of('review').length,
      blocks: of('review').filter((x) => x.verdict === 'BLOCK').length,
    },
    cost: { totalUsd: cents(stages.reduce((s, x) => s + (x.costUsd || 0), 0)), byStage, topModel: top ? top[0] : null },
    duration: { totalMs: Number.isFinite(start) ? Math.max(0, end - start) : 0, waitingOnHumanMs: c.humanWaitMs + (Number.isFinite(openWait) ? openWait : 0) },
  };
}

/** The run's line (COH-38): totals, the average per closed ticket, the target. */
export function runAutonomy(rows: { state: string; autonomy?: AutonomyReport | null }[]) {
  const all = rows.filter((r) => r.autonomy) as { state: string; autonomy: AutonomyReport }[];
  const closed = all.filter((r) => r.state === 'done' || r.state === 'shipped');
  const sum = (xs: typeof all, f: (a: AutonomyReport) => number): number => xs.reduce((s, r) => s + f(r.autonomy), 0);
  const avg = (f: (a: AutonomyReport) => number): number | null => (closed.length ? Math.round((sum(closed, f) / closed.length) * 100) / 100 : null);
  return {
    tickets: all.length, closed: closed.length,
    totals: { decisions: sum(all, (a) => a.decisions.total), permissions: sum(all, (a) => a.permissions.asked), costUsd: cents(sum(all, (a) => a.cost.totalUsd)),
      durationMs: sum(all, (a) => a.duration.totalMs), waitingOnHumanMs: sum(all, (a) => a.duration.waitingOnHumanMs) },
    average: { decisions: avg((a) => a.decisions.total), permissions: avg((a) => a.permissions.asked), costUsd: avg((a) => a.cost.totalUsd), durationMs: avg((a) => a.duration.totalMs) },
    target: { ...TARGET },
  };
}
