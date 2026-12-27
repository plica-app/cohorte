// The autopilot's routing between two checkpoints, as a pure function: where a feature stands (the pipeline's own
// reports, through pipelineOf) plus what the autopilot remembers (rounds, the last blocking count, failures) in;
// the next stage to run — or the checkpoint to open, and why — out.
//
// CP2 ("course check") opens only on a signal that a human should look before more money is spent:
//   - a stage failed twice (or a human stopped it);
//   - the spec is NOT-READY (the lead has to fix it), or a surface came back dead/failed from a build;
//   - the review found a security issue (BLOCK) — never auto-fixed;
//   - the spec had a reservation OF SUBSTANCE (an open product assumption, a declared risk, migrations with no way
//     back — reservations.ts, COH-49): after the first build, check the direction once before reviewing — the exact
//     reservation is the CP2's reason. A skipped mechanical step (rollback-check not run) never opens it;
//   - the fix loop is out of rounds, over its budget, or treading water: "the review is not converging" (COH-37) —
//     the developer defers the rest and goes to CP3, or abandons;
//   - a stage failed on its environment (a missing command, a broken install): never retried on a bigger model (COH-39);
//   - the fix stage or the review named an item NO stage can do (a tool, an access, a credential the runs do not have:
//     outofreach.ts): at once, with the item and what the person can do — never a fix round, never a bigger model.
// From the second review on, only CRITICAL/HIGH/security send the feature back to a fix round (the profile's
// autopilot.block_after_first_round); MEDIUM/LOW go to the report's Deferred block. What a verdict still counts as HIGH or
// MEDIUM is open at any round: ship-check refuses it, so it is never called clean here.
// CP3 opens when review and verification are clean: what ships is the human's call.

import type { CheckpointCause, CheckpointKind, PipelineInfo, ProjectSettings, StageRecord } from '../shared/api';
import { POLICY, escalateWithin, type AutopilotPolicy } from './settings';
import { reservationsReason } from './reservations';
import { keepClassArgs, parkArgs, type Raised } from './classed';
import { newItems, outOfReachLeft, outOfReachReason, type OutOfReach } from './outofreach';

export type Stage = 'build' | 'review' | 'fix' | 'verify';
export interface Signals {
  pipeline: PipelineInfo;
  readiness: string | null;
  verdict: { verdict: string | null; blocking: number | null; high: number; medium: number; aborted: string | null } | null;
  verify: string | null;
  /** What that verify did not prove, in plain words (verifyplan.ts notChecked): CP3 says it, nothing stops on it. */
  notChecked?: string[];
  buildDead: boolean;
  /** No build of this plan has ended (flow.ts isBuilt): nothing to review, verify or ship yet, whatever the reports say. */
  unbuilt?: boolean;
  /** COH-49: the reservations that deserve a look after the first build, each one exact line (reservations.ts). */
  reservations?: string[];
  /** The items no stage can do (outofreach.ts): what the last fix run reported, what the last review's verdict carries. */
  outOfReach?: { fix: OutOfReach[]; review: OutOfReach[] };
  /** Findings the last review raised above the class an earlier one gave the same code, with no new evidence (classed.ts). */
  raised?: Raised[];
  /** Why ship-check would refuse the last review's verdict (pipeline.ts verdictRefusal): never called clean. */
  refused?: string | null;
  /** The HIGH and MEDIUM findings of that verdict are the ones its report lists, and none is security: they may be parked. */
  parkable?: boolean;
  /** The first finding of the last review's report, in its own words — what "not converging" names as still open. */
  open?: string | null;
}
/** `lastBlocking`: what the last fix round started from (fixLoad of the review BEFORE it) — never the review just read. */
export interface Memory {
  rounds: number; lastBlocking: number | null; reservationsAck: boolean; failures: Record<string, number>; stages: StageRecord[];
  /** The out-of-reach items the person already left open at CP2: only another one stops the line again. */
  outOfReachOpen?: OutOfReach[];
  /** The same from an older record, which kept only how many there were. */
  outOfReachAck?: number;
  /** How many of `stages` the person had before them at their last `continue`: verifications are counted from there. */
  answered?: number;
}
export type Step =
  | { kind: 'run'; stage: Stage; model: string; args: string; note: string }
  | { kind: 'checkpoint'; cp: CheckpointKind; reason: string; cause?: CheckpointCause; /** the out-of-reach items it names */ outOfReach?: OutOfReach[] };

/** The note of the review run that puts raised findings back in their class. */
export const KEPT = 'findings raised with no new evidence keep their class';
/** The note of the short review run that parks what the review before it was told to, and left in its counts. */
export const PARKED = 'findings below the blocking threshold are parked';
/** The note of a review run again because ship-check cannot take the verdict the last one wrote. */
export const REWRITTEN = 'the last review left a verdict the ship cannot use — reviewed again';
const modelFor = (stage: Stage, s: ProjectSettings): string => s.models[stage];

/** What the fix → review loop has cost so far (every fix and review run of the feature). */
export const loopCost = (stages: StageRecord[]): number => stages.filter((x) => x.stage === 'fix' || x.stage === 'review').reduce((n, x) => n + (x.costUsd || 0), 0);

/**
 * Audit BLOCKING-COUNT-VS-FIX-LOOP: what a fix round has to bring down — the verdict's `blocking` (CRITICAL + security,
 * as /cohorte-review counts it) plus the HIGH (and MEDIUM) findings the profile's threshold still sends back to a fix
 * from the second review on. `blocking` alone stays 0 through every loop a SHIP with HIGH findings starts, so it read
 * 4 → 1 HIGH as "not going down". A verdict that counts only findings below the threshold weighs less than one that
 * blocks, and less with each one gone: 3 MEDIUM → 1 is progress, 1 HIGH → 1 MEDIUM too. Null: the verdict carries no count.
 */
export function fixLoad(v: Signals['verdict'], policy: AutopilotPolicy = POLICY): number | null {
  if (!v || v.blocking === null) return null;
  const t = policy.blockAfterFirstRound;
  const load = v.blocking + (t !== 'critical' ? v.high : 0) + (t === 'medium' ? v.medium : 0);
  const below = v.high + v.medium;
  return load || below / (below + 1);
}

/**
 * Audit INCREMENTAL-NOTE-ON-FIRST-REAL-REVIEW: the reviews that did review — done, and not aborted at their preflight
 * (or on an empty diff) before a reviewer read a line. Only these make a "first round": the review after an aborted one
 * is still the first, with its full scope and its MEDIUM threshold.
 */
export const reviewed = (stages: StageRecord[]): StageRecord[] => stages.filter((x) => x.stage === 'review' && x.status === 'done' && !x.aborted);

/**
 * What a review that does not converge still has open, in plain words — never a bare count of `blocking`, which is 0
 * through every loop a SHIP with HIGH findings (or a failing verify) starts: "0 blocking findings, not going down".
 */
export function stillOpen(sig: Signals): string {
  const v = sig.verdict;
  const parts: string[] = [];
  if (v?.blocking) parts.push(`${v.blocking} blocking`);
  if (v?.high) parts.push(`${v.high} HIGH`);
  if (v?.medium) parts.push(`${v.medium} MEDIUM`);
  if (parts.length) {
    const n = (v?.blocking || 0) + (v?.high || 0) + (v?.medium || 0);
    return `${parts.join(', ')} finding${n === 1 ? '' : 's'} still open${sig.open ? ` — ${n === 1 ? '' : 'the first: '}${sig.open}` : ''}`;
  }
  if (sig.verify === 'FAIL') return 'the runtime verification still fails';
  return v?.verdict ? `the review still says ${v.verdict}` : 'the review left no usable verdict';
}

/** CP3's first words: "clean" only when nothing was skipped. */
export const readyToShip = (gaps: string[]): string => (gaps[0]?.startsWith('nothing was checked') ? `the review is clean — ready to ship, but ${gaps.join('; ')}`
  : gaps.length ? `the review is clean and every check that ran passed — ready to ship, but not everything was checked: ${gaps.join('; ')}`
  : 'review and verification are clean — ready to ship');

/**
 * The last stage that ran. Main merged in since is recorded among them (`sync`), and does not make a stopped build a
 * finished one: it hid it, and the review ran next. A conflict resolved by hand does end the fix that was to resolve it.
 */
export function lastStage(stages: StageRecord[]): StageRecord | undefined {
  const i = stages.map((x) => x.stage !== 'sync').lastIndexOf(true);
  const s = stages[i];
  const settled = s?.stage === 'fix' && /^resolve conflicts/.test(s.note || '') ? stages.slice(i + 1).find((x) => /^conflicts resolved/.test(x.note || '')) : undefined;
  return settled || s || stages[stages.length - 1];
}

/** The note of the record that sets a verification aside: the code moved after it, with no stage to say so. */
export const CODE_MOVED = 'the code changed after the last verification — verified again';
/**
 * The verifications that ended one after the other, with nothing built, fixed, reviewed or merged in between (`moved`:
 * one of them was run again because the code had changed). What bounds them whatever makes each one due.
 */
export function verifiesInARow(stages: StageRecord[], answered = 0): { count: number; moved: boolean } {
  let count = 0; let moved = false;
  for (const x of stages.slice(answered).reverse()) {
    if (x.status !== 'done') continue;
    if (x.stage === 'verify') count += 1;
    else if (x.stage === 'sync' && x.note === CODE_MOVED) moved = true;
    else break;
  }
  return { count, moved };
}
const MAX_VERIFIES = 3;
const UNBUILT = 'nothing was built for this plan yet';

export function nextStep(id: string, sig: Signals, mem: Memory, s: ProjectSettings, policy: AutopilotPolicy = POLICY): Step {
  const cp2 = (reason: string, cause?: CheckpointCause): Step => ({ kind: 'checkpoint', cp: 'cp2', reason, ...(cause ? { cause } : {}) });
  const notConverging = (why: string): Step => cp2(`the review is not converging (${why}) — defer the rest and go to CP3, or abandon`, 'not-converging');
  // an item no stage can do stops the line the first time it is named; once the person left it open (defer), only a new one does
  const outOfReach = (items: OutOfReach[]): Step | null => {
    const fresh = mem.outOfReachOpen ? newItems(items, mem.outOfReachOpen) : items.length > (mem.outOfReachAck || 0) ? items : [];
    return fresh.length ? { kind: 'checkpoint', cp: 'cp2', reason: outOfReachReason(fresh), cause: 'out-of-reach', outOfReach: fresh } : null;
  };
  const last = lastStage(mem.stages);

  const build = (note: string): Step => ({ kind: 'run', stage: 'build', model: modelFor('build', s), args: id, note });

  // 1. the stage that just ended did not finish
  if (last && last.status !== 'done' && last.stage !== 'ship') {
    if (last.status === 'stopped') return cp2(`you stopped the ${last.stage} run`);
    // a review or a verify of a plan nobody built had nothing to read: it is not run again, the build is
    if (sig.unbuilt && ['review', 'verify'].includes(last.stage) && sig.readiness !== 'NOT-READY') return build(UNBUILT);
    // COH-45: the person answered the stop with continue — the same stage again, on the same model
    if (last.retrySame && ['build', 'review', 'fix', 'verify'].includes(last.stage)) {
      const st = last.stage as Stage;
      return { kind: 'run', stage: st, model: last.model || modelFor(st, s), args: last.stage === 'fix' ? `${id} the previous fix run stopped before finishing — redo its open Remediation items` : id, note: 'run again after continue at CP2 (same model)' };
    }
    const n = mem.failures[last.stage] || 0;
    // COH-39: a failure of the environment is not the model's — a bigger one would fail the same way, and cost more
    if (last.envCause) return cp2(`the ${last.stage} run failed on its environment, not its code (${last.envCause}) — fix it, then continue`, 'environment');
    if (n >= 2) return cp2(`the ${last.stage} run failed twice${last.note ? `: ${last.note}` : ''}`);
    if (['build', 'review', 'fix', 'verify'].includes(last.stage)) {
      const st = last.stage as Stage;
      const model = escalateWithin(modelFor(st, s), last.model || modelFor(st, s), policy.maxEscalation);
      const up = model !== (last.model || modelFor(st, s));
      return { kind: 'run', stage: st, model, args: last.stage === 'fix' ? `${id} the previous fix run died before finishing — redo its open Remediation items` : id, note: up ? 'retry after a failed run, one model up' : 'retry after a failed run (model escalation capped)' };
    }
  }

  // 2. signals that stop the line
  // COH-53: correct sends the lead back to complete the spec; continue runs the readiness check again
  if (sig.readiness === 'NOT-READY') return cp2('the spec is not ready to build — the lead has to complete it (correct: the lead completes it with your note · continue: check again)', 'not-ready');

  // The pipeline's reports cannot tell a fixed tree from a reviewed one (verdict.json is only rewritten by a review),
  // so the autopilot's own memory routes the loop: after a fix, always a review — before the last verdict is read.
  const lastDone = [...mem.stages].reverse().find((x) => x.status === 'done');
  if (lastDone?.stage === 'fix') {
    // the fix run said an item cannot be done here: a review would only find it open again, and send it to another fix
    const stop = outOfReach(sig.outOfReach?.fix || []);
    if (stop) return stop;
    if (sig.unbuilt) return build(UNBUILT); // it resolved a conflict, or answered a correction, before the build
    // it changed no code: a review of the same digest would only say the same again. Its verdict stands, and routes below
    if (!lastDone.unchanged || !sig.verdict || sig.verdict.aborted) return { kind: 'run', stage: 'review', model: modelFor('review', s), args: id, note: 'after a fix round' };
  }
  if (sig.unbuilt) return build(mem.stages.some((x) => x.stage !== 'sync') ? UNBUILT : '');
  // COH-53: a build that stopped at its readiness check built nothing — it is not a done build
  const builtDone = (x: StageRecord): boolean => x.stage === 'build' && x.status === 'done' && !x.notReady;
  // a review that aborted certifies nothing: a red preflight is a fix round, anything else a human's call
  if (sig.verdict?.aborted && lastDone?.stage === 'review') {
    // COH-53: "empty-diff" right after a build (or with no real build at all): the build wrote nothing — build again, once
    if (sig.verdict.aborted === 'empty-diff') {
      const done = mem.stages.filter((x) => x.status === 'done');
      const before = done[done.length - 2];
      const builds = mem.stages.filter(builtDone).length;
      if ((before?.stage === 'build' || !builds) && builds < 2)
        return { kind: 'run', stage: 'build', model: modelFor('build', s), args: id, note: 'the review found no change after the build — build again' };
    }
    if (sig.verdict.aborted !== 'preflight') return cp2(`the review aborted (${sig.verdict.aborted})`);
    // COH-33: a build that never finished leaves nothing for a fix round to repair — build again
    if (mem.stages.some((x) => x.stage === 'build') && !mem.stages.some(builtDone))
      return { kind: 'run', stage: 'build', model: modelFor('build', s), args: id, note: 'the build never finished and the preflight is red — build again' };
    if (mem.rounds >= s.maxRounds) return cp2(`${mem.rounds} fix rounds and the preflight is still red`);
    return { kind: 'run', stage: 'fix', model: modelFor('fix', s), args: `${id} the review's preflight is red — read specs/reports/${id}.preflight.txt and make typecheck, lint and tests pass`, note: 'preflight red' };
  }
  if (sig.verdict?.verdict === 'BLOCK' && !sig.verdict.aborted) return cp2('the review found a security issue (BLOCK) — not fixed without you: correct it, or abandon (continue does not clear a security finding)', 'security');
  // what the last review (of this plan) marked as out of reach of any fix round: the person, before anything else runs
  const left = reviewed(mem.stages).length && sig.verdict && !sig.verdict.aborted ? sig.outOfReach?.review || [] : [];
  const stop = outOfReach(left);
  if (stop) return stop;

  let next = sig.pipeline.next?.command || null;
  // a verify.json FAIL from before the last fix/review is stale: verify again instead of fixing again
  if (next === 'cohorte-verify' && sig.verify === 'FAIL' && lastDone?.stage !== 'verify') next = 'cohorte-verify-again';
  const built = mem.stages.some(builtDone);

  // a SHIP that still counts HIGH/MEDIUM findings is not a clean bill, at any round: ship-check refuses it. The profile's
  // threshold (COH-37) says what a review after a fix round PARKS, out of those counts — never what may ship in them
  const ship = sig.verdict?.verdict === 'SHIP' ? sig.verdict : null;
  const dirtyShip = !!ship && (ship.high > 0 || ship.medium > 0);
  const parks = [...mem.stages].reverse().find((x) => x.stage === 'review' && x.status === 'done')?.parks || 'medium';
  const over = (parks !== 'critical' ? ship?.high || 0 : 0) + (parks === 'medium' ? ship?.medium || 0 : 0); // not its to park

  if (next === 'cohorte-build') {
    if (built && (sig.buildDead || sig.pipeline.stages.find((x) => x.key === 'build')?.state === 'blocked')) return cp2('a surface failed or died during the build');
    return { kind: 'run', stage: 'build', model: modelFor('build', s), args: id, note: '' };
  }
  if (next === 'cohorte-review') {
    const rs = sig.reservations || [];
    if (rs.length && !mem.reservationsAck && built) return cp2(reservationsReason(rs));
    return { kind: 'run', stage: 'review', model: modelFor('review', s), args: id, note: '' };
  }
  const wantsFix = next === 'cohorte-fix' || dirtyShip || (next === 'cohorte-verify' && sig.verify === 'FAIL');
  // all that blocks is an old finding under a higher class: it goes back to its class, no fix round is paid for it. Once:
  // a review that raises it again after that is read as it is written
  const sinceRead = mem.stages.slice(mem.stages.findLastIndex((x) => x.stage === 'review' && x.status === 'done' && x.note !== KEPT && x.note !== PARKED) + 1);
  const tried = (note: string): boolean => sinceRead.some((x) => x.status === 'done' && x.note === note);
  const raised = (sig.raised || []).filter((r) => (r.to === 'HIGH' ? parks !== 'critical' : parks === 'medium'));
  if (over && next !== 'cohorte-fix' && sig.verify !== 'FAIL' && raised.length >= over && !tried(KEPT)) {
    return { kind: 'run', stage: 'review', model: modelFor('review', s), args: `${id} ${keepClassArgs(raised)}`, note: KEPT };
  }
  // all that is left is what that review was told to park, and counted instead: a short run files it and writes the clean
  // bill (its DoD ticks are a reviewer's to give, not the engine's). Once — still counted after that, it is a finding
  if (dirtyShip && !over && sig.parkable && next !== 'cohorte-fix' && sig.verify !== 'FAIL' && !tried(PARKED))
    return { kind: 'run', stage: 'review', model: modelFor('review', s), args: `${id} ${parkArgs(parks)}`, note: PARKED };
  if (wantsFix) {
    const open = stillOpen(sig);
    const after = `after ${mem.rounds} fix round${mem.rounds === 1 ? '' : 's'}`;
    if (mem.rounds >= s.maxRounds) return notConverging(`${open}, ${after}`);
    // a fix round that found nothing to change will not find more on a second try, nor on a bigger model
    const fixes = mem.stages.filter((x) => x.status === 'done' && (x.stage === 'fix' || x.stage === 'review'));
    if (lastDone?.unchanged || (sig.verify === 'FAIL' && lastDone?.stage === 'verify' && fixes[fixes.length - 1]?.unchanged))
      return notConverging(`${open}, and the last fix round changed no code`);
    const cost = loopCost(mem.stages);
    if (policy.reviewBudgetUsd > 0 && cost >= policy.reviewBudgetUsd) return notConverging(`the fix and review rounds cost $${cost.toFixed(2)}, over the $${policy.reviewBudgetUsd} budget; ${open}`);
    const blocking = fixLoad(sig.verdict, policy);
    // two reviews compare across the fix between them: one that read new code (main merged in) starts its own count
    const read = mem.stages.filter((x) => x.status === 'done' && ['build', 'fix', 'review'].includes(x.stage) && !x.aborted && x.note !== KEPT && x.note !== PARKED);
    const compared = !(read.at(-1)?.stage === 'review' && read.at(-2)?.stage === 'review');
    const stuck = compared && mem.rounds >= 2 && blocking !== null && mem.lastBlocking !== null && blocking >= mem.lastBlocking;
    if (stuck) return notConverging(`${open}, ${after}, no fewer than before the last one`);
    const noProgress = compared && mem.rounds >= 1 && blocking !== null && mem.lastBlocking !== null && blocking >= mem.lastBlocking;
    const model = noProgress ? escalateWithin(modelFor('fix', s), modelFor('fix', s), policy.maxEscalation) : modelFor('fix', s);
    let args = id;
    if (next === 'cohorte-verify' && sig.verify === 'FAIL') args = `${id} the runtime verification failed — read specs/reports/${id}.verify.json for the failing checks`;
    else if (next !== 'cohorte-fix' && dirtyShip) args = `${id} the review passed with HIGH/MEDIUM findings left — fix them (specs/reports/${id}.md)`;
    return { kind: 'run', stage: 'fix', model, args, note: noProgress && model !== modelFor('fix', s) ? 'no progress last round — one model up' : '' };
  }
  // a SHIP whose file ship-check cannot take (a count or a list missing, another ticket's): reviewed again, once
  if (ship && sig.refused) {
    if (mem.stages.slice(mem.answered || 0).some((x) => x.stage === 'review' && x.status === 'done' && x.note === REWRITTEN))
      return cp2(`the review wrote a verdict the ship cannot use, twice (${sig.refused}) — look at specs/reports/${id}.verdict.json, then continue: it is reviewed again`);
    return { kind: 'run', stage: 'review', model: modelFor('review', s), args: id, note: REWRITTEN };
  }
  const inARow = verifiesInARow(mem.stages, mem.answered).count;
  if (next === 'cohorte-verify' || next === 'cohorte-verify-again') {
    // a verify that finished without its verify.json would be started again forever: stop the line instead
    if (lastDone?.stage === 'verify' && next === 'cohorte-verify' && !sig.verify) return cp2('the verify run ended without writing its verify.json');
    if (inARow >= MAX_VERIFIES) return cp2(`the verification ran ${inARow} times in a row, and it is still due — look at specs/reports/${id}.verify.json, and at what changes the code while it runs, then continue`);
    return { kind: 'run', stage: 'verify', model: modelFor('verify', s), args: id, note: '' };
  }
  // COH-52: a verify PASS that never ran the e2e the profile declares proves no flow — verify again; twice, a person looks
  if (next === 'cohorte-ship' && sig.verify === 'INCOMPLETE') {
    if (inARow >= 2) return cp2('the verify ran twice without running the e2e the profile declares (commands.e2e) — check the profile and verify-run.cjs, then continue');
    return { kind: 'run', stage: 'verify', model: modelFor('verify', s), args: `${id} the last verify did not run the e2e the profile declares (commands.e2e) — run it: a failing e2e is a FAIL`, note: 'the e2e never ran' };
  }
  if (next === 'cohorte-ship') return { kind: 'checkpoint', cp: 'cp3', reason: `${readyToShip(sig.notChecked || [])}${outOfReachLeft(left)}` };
  if (next === 'cohorte-spec') return cp2('the spec is not frozen');
  return cp2(sig.pipeline.next ? `unexpected next step: ${sig.pipeline.next.command}` : 'nothing left to run, but nothing shipped either');
}
