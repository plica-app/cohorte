// What the developer decides on at a checkpoint, read from the reports the stages left in the worktree: the spec's open
// points and what each needs, the things no stage can do, the criteria that are proven and those that are not — with the
// reason on record, never one made up: a report written before 1.10 has no `needs` and no `unproven.json`, and the
// sentence says so. decideOf is pure; decideFor reads the files (nothing is written, nothing is thrown).

import fs from 'fs';
import path from 'path';
import type { Checkpoint, DecisionRecord, FeatureCounters, StageRecord } from '../shared/api';
import type { Decided, DecideFindings, DecideItem, DecideView, Unproven } from '../shared/decide';
import { parseReviewReport } from './findings';
import { outOfReachOf, type OutOfReach } from './outofreach';
import { reservationsOf, rollbackCheck } from './reservations';

type Json = Record<string, any>;
export const NEEDS_OK = 'your ok on what the build did, or a correction';
export const NEEDS_GIVEN = 'what is missing, given by you — or your ok to leave it open';
export const NO_REASON = 'no reason was recorded';

const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
/** One line of a DoD, or of a report about it, whatever its marks, its tags and its case: how two of them are compared. */
const plain = (s: string): string => s.replace(/<!--.*?-->/g, '').replace(/\s*·\s*(?:runtime|pr-checks|post-merge)\b.*$/i, '').replace(/^\s*[-*]\s+(?:\[.\]\s*)?/, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
const norm = (s: string): string => plain(s).toLowerCase().replace(/[.;:]+$/, '');
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const ID = /^([A-Z]{1,4}-?\d+[a-z]?)(?:\s*(?:—|–|-|:|·|\.)\s*|\s+)(?=\S)/;
const NA = /—\s*N\/A\b/;

/** `needs` of readiness.json, by the gap it settles. */
function needsOf(readiness: Json | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of readiness && Array.isArray(readiness.needs) ? readiness.needs.slice(0, 50) : []) {
    const gap = n && typeof n === 'object' ? str(n.gap, 1000).toLowerCase() : ''; const needs = gap ? str(n.needs) : '';
    if (needs) out.set(gap, needs);
  }
  return out;
}

const RANK = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
export function findingsOf(xs: { severity: string; problem: string }[]): DecideFindings | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => RANK.indexOf(a.severity) - RANK.indexOf(b.severity));
  const first = sorted[0].problem.replace(/\*\*|`/g, '').trim();
  return { counts: RANK.map((severity) => ({ severity, n: xs.filter((x) => x.severity === severity).length })).filter((x) => x.n), first: capital(first) };
}

/** Why a criterion is open when verify wrote no reason: what its tag and its check say, nothing more. */
function onRecord(line: string, verify: Json | null): string {
  if (/·\s*pr-checks\b/i.test(line)) return 'only the checks of the PR can prove it';
  if (/·\s*post-merge\b/i.test(line)) return 'only the deployed app can prove it, after the merge';
  const m = /·\s*runtime\b(?::\s*([A-Za-z0-9_-]+))?/i.exec(line);
  if (!m) return NO_REASON;
  if (!verify) return 'the app was not run: no verification is on record';
  if (!m[1]) return 'it takes a person looking at the running app';
  const mine = (Array.isArray(verify.checks) ? verify.checks : []).filter((c: Json) => typeof c?.name === 'string' && (c.name === m[1] || c.name.startsWith(`${m[1]}:`)));
  const bad = mine.find((c: Json) => c.status !== 'PASS');
  if (!mine.length) return `the ${m[1]} check did not run`;
  if (!bad) return NO_REASON;
  return `the ${m[1]} check ${bad.status === 'FAIL' ? 'failed' : 'was skipped'}${str(bad.note, 200) ? `: ${str(bad.note, 200)}` : ''}`;
}

/** What proved the ticked criteria: only what the reports say ran. */
function provedBy(profile: Json, verdict: Json | null, verify: Json | null): string[] {
  const by: string[] = [];
  const has = (c: string): boolean => typeof profile?.commands?.[c] === 'string' && !!profile.commands[c].trim() && !profile.commands[c].trim().startsWith('<');
  // a review that did not abort ran after a green preflight: the project's own tests and lint
  const reviewed = verdict?.verdict === 'SHIP' && !verdict.aborted;
  if (reviewed && has('test')) by.push('tests');
  if (reviewed && has('lint')) by.push('lint');
  const passed = (n: string): boolean => (Array.isArray(verify?.checks) ? verify!.checks : []).some((c: Json) => typeof c?.name === 'string' && c.name.split(':')[0] === n && c.status === 'PASS');
  if (passed('smoke')) by.push('smoke test');
  if (passed('e2e')) by.push('end-to-end tests');
  if (passed('rollback')) by.push('migration rollback');
  if (reviewed) by.push('review');
  return by;
}

/** The decisions a ship signs off: not the developer's own, not contested, not signed off at an earlier CP3. */
export const toSignOff = (xs: DecisionRecord[] | undefined): DecisionRecord[] => (xs || []).filter((d) => d.by !== 'human' && !d.typed && !d.contested && !d.confirmed);
const SETTLED: Record<string, string> = { spec: 'the spec settles it', design: 'the design brief settles it', plan: 'the plan settles it', decision: 'a decision of the project settles it',
  convention: 'a convention of the project settles it', preference: 'you answered it that way before', code: 'the code already does it that way', recommendation: "nothing written settles it: the agent's own recommendation" };
/** A checkpoint answered from elsewhere is a step taken, no choice about the product: counted, the activity lists it. */
export function decidedOf(xs: DecisionRecord[] | undefined): Decided {
  const all = toSignOff(xs); const steps = all.filter((d) => d.header === 'checkpoint').length;
  return { steps, choices: all.filter((d) => d.header !== 'checkpoint').map((d) => ({ question: str(d.question), chosen: str(d.chosen).replace(/\s*\(Recommended\)$/i, ''),
    why: d.by === 'remote' ? 'answered outside this screen' : SETTLED[d.source?.kind || ''] || NO_REASON })) };
}

export interface DecideInput {
  checkpoint: Checkpoint; readiness: Json | null; fix: Json | null; verdict: Json | null; verify: Json | null;
  /** unproven.json, only when it is as recent as verify.json. */
  unproven: Json | null; spec: string; dod: { done: boolean; text: string }[]; review: string; profile: Json;
  /** What the developer left open at CP2; null: the record does not name it (only that something was). */
  left: OutOfReach[] | null; leftSome: boolean;
  stages: Pick<StageRecord, 'startedAt' | 'endedAt'>[]; waitedMs: number;
  /** The report says what the code is now: nothing was built or fixed since that review (reviewStands). */
  standing: boolean;
  /** Why the spec could not be read; '' when it was. */
  unread: string; decisions?: DecisionRecord[];
}

/**
 * Whether the review's report still speaks of this code: only a review rewrites it, so after a fix it lists what was just
 * repaired, and after a reframe the findings of the plan before. What reads the code without changing it does not count.
 */
export function reviewStands(stages: Pick<StageRecord, 'stage' | 'status'>[], epoch = 0): boolean {
  const last = stages.slice(epoch).filter((s) => s.status === 'done' && !['verify', 'ship', 'learn'].includes(s.stage)).pop();
  return last?.stage === 'review';
}

const EMPTY = { points: [], items: [], criteria: { total: 0, open: 0, more: 0 }, unproven: [], proven: { n: 0, ids: [], by: [] }, findings: null, decided: { choices: [], steps: 0 }, time: null };

export function decideOf(o: DecideInput): DecideView {
  const report = parseReviewReport(o.standing ? o.review : '');
  const reason = o.checkpoint.reason || '';
  if (o.checkpoint.kind === 'cp2') {
    const open = findingsOf(report.findings);
    if (o.checkpoint.cause === 'out-of-reach') {
      // the reports may have moved on since: only what the checkpoint itself names is shown
      const seen = new Set<string>();
      const items: DecideItem[] = [...outOfReachOf(o.fix), ...outOfReachOf(o.verdict)].filter((x) => reason.includes(x.item) && !seen.has(x.item) && !!seen.add(x.item))
        .map((x) => ({ item: x.item, why: x.why || NO_REASON, needs: x.needs || NEEDS_GIVEN }));
      if (items.length) return { ...EMPTY, kind: 'out-of-reach', items, findings: open };
    }
    const said = /^the spec had (?:a reservation|(\d+) reservations) — /.exec(reason);
    if (said && !o.checkpoint.cause) {
      const rs = reservationsOf(o.readiness, o.spec ? rollbackCheck(o.spec) : null);
      const needs = needsOf(o.readiness);
      if (rs.length === Number(said[1] || 1)) {
        return { ...EMPTY, kind: 'reservations', points: rs.map((r) => ({ kind: r.check, where: r.where, what: r.what,
          needs: (r.gap && needs.get(str(r.gap, 1000).toLowerCase())) || (r.gap ? NEEDS_OK : 'a way back written by the lead (reframe), or your ok to go on without one') })) };
      }
    }
    return { ...EMPTY, kind: 'stopped', findings: open };
  }

  // CP3: what is proven, what is not
  const workMs = o.stages.reduce((n, s) => { const ms = Date.parse(s.endedAt || '') - Date.parse(s.startedAt); return n + (Number.isFinite(ms) && ms > 0 ? ms : 0); }, 0);
  const kind = /^(review and verification are clean|the review is clean)/.test(reason) ? 'ready' as const : 'held' as const;
  const aside = findingsOf([...report.deferred, ...report.findings]); const time = { workMs, waitedMs: o.waitedMs }; const decided = decidedOf(o.decisions);
  if (o.unread) return { ...EMPTY, kind, unread: o.unread, findings: aside, decided, time };
  const why = new Map<string, { why: string; rests: string }>();
  for (const u of o.unproven && Array.isArray(o.unproven.unproven) ? o.unproven.unproven.slice(0, 100) : []) {
    if (u && typeof u === 'object' && str(u.item)) why.set(norm(str(u.item, 1000)), { why: str(u.why), rests: norm(str(u.out_of_reach, 1000)) });
  }
  const left = o.left || (o.leftSome ? outOfReachOf(o.verdict).concat(outOfReachOf(o.fix)).filter((x, i, a) => a.findIndex((y) => norm(y.item) === norm(x.item)) === i) : []);
  const linked = new Set<OutOfReach>();
  const criteria = o.dod.filter((d) => d.done || !NA.test(d.text));
  const unproven: Unproven[] = criteria.filter((d) => !d.done).map((d) => {
    const mine = norm(d.text); const said = why.get(mine);
    const item = left.find((x) => norm(x.item) === mine || (!!said?.rests && norm(x.item) === said.rests));
    if (item) linked.add(item);
    return { text: plain(d.text).replace(ID, '$1 '), why: said?.why || item?.why || onRecord(d.text, o.verify), deferred: !!item };
  });
  const open = unproven.length;
  for (const x of left) if (!linked.has(x)) unproven.push({ text: capital(plain(x.item)), why: x.why || NO_REASON, deferred: true });
  // what the verification itself says it did not check, when the checkpoint names it (a criterion is above already)
  const gaps = /ready to ship, but (?:not everything was checked: )?(.*?)(?: — still open, left to you at CP2: .*)?$/.exec(reason);
  for (const g of gaps ? gaps[1].split('; ') : []) {
    const m = /^(?!criterion not proven)(.*?)(?: \((.+)\))?$/.exec(g.trim());
    if (m && m[1]) unproven.push({ text: capital(plain(m[1])), why: m[2] || 'it was not checked', deferred: false });
  }
  const idOf = (t: string): string => ID.exec(plain(t))?.[1] || '';
  const openIds = new Set(criteria.filter((d) => !d.done).map((d) => idOf(d.text)));
  const done = criteria.filter((d) => d.done);
  const ids = [...new Set(done.map((d) => idOf(d.text)).filter((x) => x && !openIds.has(x)))];
  return { ...EMPTY, kind,
    criteria: { total: criteria.length, open, more: unproven.length - open }, unproven, proven: { n: done.length, ids: ids.slice(0, 4), by: provedBy(o.profile, o.verdict, o.verify) },
    findings: aside, decided, time };
}

const MAX = 2_000_000;
function read(file: string): string {
  try { const st = fs.statSync(file); return st.isFile() && st.size <= MAX ? fs.readFileSync(file, 'utf8') : ''; } catch { return ''; }
}
const json = (file: string): Json | null => { try { const v = JSON.parse(read(file)); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };

export interface DecideFeature {
  id: string; worktree: string | null; checkpoint: Checkpoint | null; stages: StageRecord[]; epoch?: number; counters?: FeatureCounters;
  outOfReachOpen?: unknown; outOfReachAck?: number; decisions?: DecisionRecord[];
}
const REPORTS = ['readiness.json', 'fix.json', 'verdict.json', 'verify.json', 'unproven.json', 'md'];
const filesOf = (f: DecideFeature): string[] => (f.worktree ? [path.join(f.worktree, 'specs', `${f.id}.md`), ...REPORTS.map((x) => path.join(f.worktree as string, 'specs', 'reports', `${f.id}.${x}`))] : []);
/** Changes when a report the view is read from does. */
export const decideStamp = (f: DecideFeature): string => filesOf(f).map((x) => { try { const s = fs.statSync(x); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } }).join('|');

/** The view of a feature that waits at CP2 or CP3. `dodOf`: the spec's criteria as the flow reads them. */
export function decideFor(f: DecideFeature, profile: Json, dodOf: (spec: string) => { done: boolean; text: string }[]): DecideView | null {
  if (!f.checkpoint || f.checkpoint.kind === 'cp1') return null;
  try {
    const [spec, readiness, fix, verdict, verify, unproven, review] = filesOf(f);
    const v = verify ? json(verify) : null; const text = spec ? read(spec) : '';
    const at = v ? Date.parse(String(v.ts || '')) : NaN;
    // a verify that ran again since wrote its own: an older list speaks of another run
    const fresh = !!unproven && (!Number.isFinite(at) || (() => { try { return fs.statSync(unproven).mtimeMs >= at - 1000; } catch { return false; } })());
    const left = Array.isArray(f.outOfReachOpen) ? outOfReachOf({ out_of_reach: f.outOfReachOpen }) : null;
    return decideOf({ checkpoint: f.checkpoint, readiness: readiness ? json(readiness) : null, fix: fix ? json(fix) : null, verdict: verdict ? json(verdict) : null, verify: v,
      unproven: fresh ? json(unproven) : null, spec: text, dod: dodOf(text), review: review ? read(review) : '', profile: profile || {}, left, leftSome: !left && (f.outOfReachAck || 0) > 0,
      stages: f.stages, waitedMs: f.counters?.humanWaitMs || 0, standing: reviewStands(f.stages, f.epoch || 0), decisions: f.decisions,
      unread: text.trim() ? '' : f.worktree && fs.existsSync(f.worktree) ? 'the spec could not be read' : 'its worktree is gone' });
  } catch { return f.checkpoint.kind === 'cp3' ? { ...EMPTY, kind: 'held', unread: 'its reports could not be read', decided: decidedOf(f.decisions) } : { ...EMPTY, kind: 'stopped' }; }
}
