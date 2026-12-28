// What the screen shows at a checkpoint, from the reports of the worktree — the reasons on record, and never one made up.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { decidedOf, decideFor, decideOf, decideStamp, NEEDS_OK, NEEDS_GIVEN, NO_REASON, type DecideInput } from './decide';
import { reservationsReason, substantiveReservations } from './reservations';
import { outOfReachReason } from './outofreach';
import { Flow } from './flow';
import type { DecisionRecord, StageRecord } from '../shared/api';

const at = '2026-12-26T10:00:00.000Z';
const base = (o: Partial<DecideInput>): DecideInput => ({ checkpoint: { kind: 'cp2', reason: '', openedAt: at }, readiness: null, fix: null, verdict: null, verify: null, unproven: null, spec: '', dod: [], review: '', profile: {},
  left: null, leftSome: false, stages: [], waitedMs: 0, standing: true, unread: '', ...o });
const REVIEW = '# REVIEW REPORT\nVerdict: REVISE\n\n## Findings\n\n- **[LOW]** `a.ts:1` · quality · naming → **Fix:** rename\n- **[HIGH]** `b.ts:2` · security · one dead `share` blocks the list → **Fix:** cap it\n- **[LOW]** `c.ts` · quality · unused → **Fix:** drop\n\n## Deferred\n\nNone.\n';

describe('CP3: what was decided on the developer\'s behalf', () => {
  const d = (o: Partial<DecisionRecord>): DecisionRecord => ({ id: 'x', at, runId: 'r', stage: 'build', question: 'Which?', header: 'visible', options: [], chosen: 'B (Recommended)', by: 'decider', agreement: 1, category: 'visible',
    source: { kind: 'spec', ref: '', quote: '' }, rationale: '', contested: null, confirmed: false, ...o });
  it('the choices with what settled them; a checkpoint answered from elsewhere is a step, counted', () => {
    expect(decidedOf([d({}), d({ by: 'remote', source: null, question: 'Which\n  colour?', chosen: 'Green' }), d({ source: null }), d({ source: { kind: 'recommendation', ref: '', quote: '' } }),
      d({ by: 'remote', header: 'checkpoint', source: null, question: 'CP1 · the plan is ready', chosen: 'approve' })])).toEqual({ steps: 1, choices: [
      { question: 'Which?', chosen: 'B', why: 'the spec settles it' }, { question: 'Which colour?', chosen: 'Green', why: 'answered outside this screen' },
      { question: 'Which?', chosen: 'B', why: NO_REASON }, { question: 'Which?', chosen: 'B', why: "nothing written settles it: the agent's own recommendation" }] });
  });
  it('nothing the developer decided, typed, contested or already signed off is asked again', () => {
    expect(decidedOf([d({ by: 'human' }), d({ by: 'remote', typed: true }), d({ contested: { at, note: '' } }), d({ confirmed: true })])).toEqual({ steps: 0, choices: [] });
    expect(decidedOf(undefined)).toEqual({ steps: 0, choices: [] });
  });
  it('it is said even when the spec cannot be read, and never at CP2', () => {
    const cp3 = { kind: 'cp3' as const, reason: 'review and verification are clean — ready to ship', openedAt: at };
    expect(decideOf(base({ checkpoint: cp3, unread: 'its worktree is gone', decisions: [d({})] })).decided.choices).toHaveLength(1);
    expect(decideOf(base({ decisions: [d({})] })).decided.choices).toHaveLength(0);
  });
});

describe('CP2: the points the spec left open', () => {
  const readiness = { verdict: 'RESERVATIONS', gaps: ['risk|core|the paid quota has no cap', 'contract|POST /x|no 409', 'ambiguity|web|which date | the first or the last'],
    needs: [{ gap: 'risk|core|the paid quota has no cap', needs: 'your ok on 100 calls a day' }, { gap: 'risk|core|another one', needs: 'nothing' }, 3, null] };
  const reason = reservationsReason(substantiveReservations(readiness, null));

  it('each one in its parts, with what it needs — a sentence for all when the build wrote none', () => {
    const d = decideOf(base({ checkpoint: { kind: 'cp2', reason, openedAt: at }, readiness }));
    expect(d.kind).toBe('reservations');
    expect(d.points).toEqual([{ kind: 'risk', where: 'core', what: 'the paid quota has no cap', needs: 'your ok on 100 calls a day' }, { kind: 'ambiguity', where: 'web', what: 'which date|the first or the last', needs: NEEDS_OK }]);
    const old = decideOf(base({ checkpoint: { kind: 'cp2', reason, openedAt: at }, readiness: { ...readiness, needs: undefined } }));
    expect(old.points.map((p) => p.needs)).toEqual([NEEDS_OK, NEEDS_OK]);
  });

  it('the empty way back of a migration is one, from the engine\'s own check', () => {
    const spec = '---\nmigrations: true\n---\n## Rollback\n\nnone\n';
    const d = decideOf(base({ checkpoint: { kind: 'cp2', reason: 'the spec had a reservation — rollback: x — check', openedAt: at }, spec }));
    expect(d.points).toMatchObject([{ kind: 'rollback', where: '' }]);
  });

  it('a report rewritten since the stop is not taken for it: the reason speaks', () => {
    expect(decideOf(base({ checkpoint: { kind: 'cp2', reason, openedAt: at }, readiness: { verdict: 'READY', gaps: [] } })).kind).toBe('stopped');
    expect(decideOf(base({ checkpoint: { kind: 'cp2', reason: 'the review run failed twice', openedAt: at }, readiness, review: REVIEW }))).toMatchObject({ kind: 'stopped', findings: { first: 'One dead share blocks the list' } });
  });
});

describe('CP2: what no stage can do', () => {
  const items = [{ item: 'check it on Windows', why: 'no Windows in the runs', needs: 'a person on Windows' }, { item: 'open the design', why: '', needs: '' }];
  it('the items the checkpoint names, and what the review still holds open', () => {
    const d = decideOf(base({ checkpoint: { kind: 'cp2', cause: 'out-of-reach', reason: outOfReachReason(items), openedAt: at }, fix: { out_of_reach: [items[0], { item: 'done since' }] }, verdict: { out_of_reach: items }, review: REVIEW }));
    expect(d.items).toEqual([items[0], { item: 'open the design', why: NO_REASON, needs: NEEDS_GIVEN }]);
    expect(d.findings).toEqual({ counts: [{ severity: 'HIGH', n: 1 }, { severity: 'LOW', n: 2 }], first: 'One dead share blocks the list' });
  });
  it('with no report left, the reason speaks', () => {
    expect(decideOf(base({ checkpoint: { kind: 'cp2', cause: 'out-of-reach', reason: outOfReachReason(items), openedAt: at } })).kind).toBe('stopped');
  });
});

describe('CP3: what is proven and what is not', () => {
  const spec = ['## 9. Acceptance criteria / DoD', '- [x] **C1** — it opens · runtime: smoke', '- [ ] **C1** — it looks right · runtime', '- [x] C2 the count', '- [x] C3 the list', '- [ ] C4 `themes` hold · runtime: mobile', '- [ ] No process is left on Windows',
    '- [ ] C6 the CI on Windows · pr-checks', '- [ ] C7 the DNS answers · post-merge', '- [ ] rollback works · runtime: rollback — N/A: forward-only database', '- [x] C8 a', '- [x] C9 b', '- [x] C10 c', '- [ ] C11 something'].join('\n');
  const verify = { verdict: 'PASS', ts: at, checks: [{ name: 'smoke', status: 'PASS' }, { name: 'mobile', status: 'SKIPPED', note: 'no local Playwright' }] };
  const o = base({ checkpoint: { kind: 'cp3', reason: 'review and verification are clean — ready to ship', openedAt: at }, spec, dod: Flow.dodOf(spec), verify, verdict: { verdict: 'SHIP' }, profile: { commands: { test: 'npm test', lint: '<none>' } },
    review: REVIEW, stages: [{ startedAt: at, endedAt: '2026-12-26T10:10:00.000Z' }, { startedAt: at, endedAt: null }], waitedMs: 5000 });

  it('each open criterion with the reason verify wrote, else what is on record, else that none is', () => {
    const d = decideOf({ ...o, unproven: { unproven: [{ item: '- [ ] **C1** — it looks right · runtime', why: 'nobody looked at the app' }, { item: 'x', why: 'no such line' }, { why: 'no item' }, null] } });
    expect(d.kind).toBe('ready');
    expect(d.criteria).toEqual({ total: 12, open: 6, more: 0 });
    expect(d.unproven).toEqual([{ text: 'C1 it looks right', why: 'nobody looked at the app', deferred: false }, { text: 'C4 themes hold', why: 'the mobile check was skipped: no local Playwright', deferred: false },
      { text: 'No process is left on Windows', why: NO_REASON, deferred: false }, { text: 'C6 the CI on Windows', why: 'only the checks of the PR can prove it', deferred: false },
      { text: 'C7 the DNS answers', why: 'only the deployed app can prove it, after the merge', deferred: false }, { text: 'C11 something', why: NO_REASON, deferred: false }]);
    expect(d.proven).toEqual({ n: 6, ids: ['C2', 'C3', 'C8', 'C9'], by: ['tests', 'smoke test', 'review'] }); // C1 is proven in part only; no lint in the profile
    expect(d.time).toEqual({ workMs: 600_000, waitedMs: 5000 });
  });

  it('what was left open at CP2 is said beside its criterion, or as a line of its own', () => {
    const verdict = { verdict: 'SHIP', out_of_reach: [{ item: 'check that no process is left', why: 'no Windows in the runs', needs: 'x' }, { item: 'read the 1.7 capture', why: '', needs: 'x' }] };
    const d = decideOf({ ...o, verdict, leftSome: true, unproven: { unproven: [{ item: 'No process is left on Windows', why: 'no Windows here', out_of_reach: 'check that no process is left' }] } });
    expect(d.unproven.filter((x) => x.deferred)).toEqual([{ text: 'No process is left on Windows', why: 'no Windows here', deferred: true }, { text: 'Read the 1.7 capture', why: NO_REASON, deferred: true }]);
    expect(d.criteria).toEqual({ total: 12, open: 6, more: 1 });
    expect(decideOf({ ...o, verdict }).unproven.some((x) => x.deferred)).toBe(false); // never left open: the review alone says nothing of the person
    expect(decideOf({ ...o, left: [{ item: 'only this', why: 'w', needs: '' }] }).unproven.filter((x) => x.deferred)).toEqual([{ text: 'Only this', why: 'w', deferred: true }]);
  });

  it('what the verification says it did not check is kept, a criterion not twice', () => {
    const reason = 'the review is clean and every check that ran passed — ready to ship, but not everything was checked: no screenshot of `web/` (Playwright is not installed); criterion not proven: C11 something — still open, left to you at CP2: x';
    const d = decideOf({ ...o, checkpoint: { kind: 'cp3', reason, openedAt: at } });
    expect(d.kind).toBe('ready');
    expect(d.unproven.slice(6)).toEqual([{ text: 'No screenshot of web/', why: 'Playwright is not installed', deferred: false }]);
  });

  it('a CP3 opened for something else is not "ready"', () => {
    expect(decideOf({ ...o, checkpoint: { kind: 'cp3', reason: 'the ship failed: push refused', openedAt: at } }).kind).toBe('held');
  });
});

describe('read from the worktree', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-decide-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rep = path.join(dir, 'specs', 'reports'); fs.mkdirSync(rep, { recursive: true });
  const f = { id: 'x', worktree: dir, checkpoint: { kind: 'cp3' as const, reason: 'review and verification are clean — ready to ship', openedAt: at }, stages: [] };
  const go = () => decideFor(f, {}, Flow.dodOf);

  it('an older list of reasons is not used for a newer verification; a broken report never throws', () => {
    fs.writeFileSync(path.join(dir, 'specs', 'x.md'), '## DoD\n- [ ] C1 it opens\n');
    const un = path.join(rep, 'x.unproven.json');
    fs.writeFileSync(un, JSON.stringify({ unproven: [{ item: 'C1 it opens', why: 'nobody opened it' }] }));
    fs.writeFileSync(path.join(rep, 'x.verify.json'), JSON.stringify({ verdict: 'PASS', ts: new Date(Date.now() - 60_000).toISOString() }));
    const was = decideStamp(f);
    expect(go()?.unproven).toEqual([{ text: 'C1 it opens', why: 'nobody opened it', deferred: false }]);
    fs.utimesSync(un, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
    expect(decideStamp(f)).not.toBe(was);
    expect(go()?.unproven[0].why).toBe(NO_REASON);
    for (const n of ['readiness', 'verdict', 'verify', 'unproven', 'fix']) fs.writeFileSync(path.join(rep, `x.${n}.json`), '{ not json');
    expect(go()).toMatchObject({ kind: 'ready', criteria: { total: 1, open: 1 } });
  });

  it('the spec gone or empty, the worktree gone: said, never taken for "nothing left to prove"', () => {
    const none = decideFor({ ...f, id: 'other' }, {}, Flow.dodOf);
    expect(none).toMatchObject({ kind: 'ready', unread: 'the spec could not be read' });
    expect(decideFor({ ...f, worktree: path.join(dir, 'gone') }, {}, Flow.dodOf)).toMatchObject({ unread: 'its worktree is gone' });
    expect(go()?.unread).toBeUndefined();
    expect(decideFor(f, {}, () => { throw new Error('x'); })).toMatchObject({ kind: 'held', unread: 'its reports could not be read' });
  });

  it('the findings of a review are shown only while the code is the one it read', () => {
    fs.writeFileSync(path.join(rep, 'x.md'), REVIEW);
    const st = (stage: string, status = 'done') => ({ stage, runId: stage, model: '', status, costUsd: 0, startedAt: at, endedAt: at }) as StageRecord;
    const at2 = (stages: StageRecord[], epoch = 0) => decideFor({ ...f, epoch, stages, checkpoint: { kind: 'cp2', reason: 'a stage failed', openedAt: at } }, {}, Flow.dodOf)?.findings;
    expect(at2([st('build'), st('review')])?.counts).toHaveLength(2);
    expect(at2([st('build'), st('review'), st('fix', 'stopped')])?.counts).toHaveLength(2); // stopped on its question: nothing says it repaired them
    expect(at2([st('build'), st('review'), st('fix')])).toBeNull(); // repaired, and no review since
    expect(at2([st('build'), st('review'), st('build')], 2)).toBeNull(); // the plan was reframed: they are the old one's
    expect(at2([st('build'), st('review')], 2)).toBeNull();
    const cp3 = (stages: StageRecord[]) => decideFor({ ...f, stages }, {}, Flow.dodOf)?.findings;
    expect(cp3([st('build'), st('review'), st('verify')])?.first).toBe('One dead share blocks the list'); // reading the code changes nothing of it
    expect(cp3([st('build'), st('review'), st('verify'), st('fix'), st('verify')])).toBeNull();
  });

  it('no worktree, no checkpoint, a plan to approve', () => {
    expect(decideFor({ ...f, worktree: null }, {}, Flow.dodOf)).toMatchObject({ kind: 'ready', criteria: { total: 0 }, unread: 'its worktree is gone' });
    expect(decideFor({ ...f, checkpoint: null }, {}, Flow.dodOf)).toBeNull();
    expect(decideFor({ ...f, checkpoint: { ...f.checkpoint, kind: 'cp1' } }, {}, Flow.dodOf)).toBeNull();
  });
});
