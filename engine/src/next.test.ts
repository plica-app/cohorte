// nextStep's fix loop: what it measures between two reviews (audit BLOCKING-COUNT-VS-FIX-LOOP). Pure, no I/O.
import { describe, expect, it } from 'vitest';
import { CODE_MOVED, fixLoad, nextStep, PARKED, reviewed, stillOpen, type Memory, type Signals } from './next';
import { leaveOpen, newItems, outOfReachOf } from './outofreach';
import { DEFAULTS, POLICY } from './settings';
import type { StageRecord } from '../shared/api';

const st = (stage: string): StageRecord => ({ stage, runId: `${stage}-${Math.random()}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: '', endedAt: '' });
const pipe = (command: string) => ({ stages: [], next: { command, args: 'f', why: '' }, verdict: null }) as never;
const sig = (verdict: Signals['verdict'], command = 'cohorte-verify'): Signals => ({ pipeline: pipe(command), readiness: 'READY', verdict, verify: null, buildDead: false });
const mem = (o: Partial<Memory>): Memory => ({ rounds: 0, lastBlocking: null, reservationsAck: true, failures: {}, stages: [st('build'), st('review'), st('fix'), st('review')], ...o });
const ship = (high: number, medium = 0) => ({ verdict: 'SHIP', blocking: 0, high, medium, aborted: null });

describe('fixLoad — what a fix round has to bring down', () => {
  it('blocking plus what the threshold after the first round still sends back to a fix', () => {
    const v = { verdict: 'REVISE', blocking: 2, high: 3, medium: 4, aborted: null };
    expect(fixLoad(v)).toBe(5); // the default threshold: high
    expect(fixLoad(v, { ...POLICY, blockAfterFirstRound: 'critical' })).toBe(2);
    expect(fixLoad(v, { ...POLICY, blockAfterFirstRound: 'medium' })).toBe(9);
    // below the threshold: less than one that blocks, and fewer is still progress
    const ship0 = (high: number, medium: number): number => fixLoad(ship(high, medium)) as number;
    expect(ship0(0, 0)).toBe(0); expect(ship0(0, 1)).toBeGreaterThan(0);
    expect(ship0(0, 3)).toBeGreaterThan(ship0(0, 1)); expect(ship0(1, 0)).toBeGreaterThan(ship0(0, 9));
    expect(fixLoad({ ...v, blocking: null })).toBeNull(); // a verdict with no count is compared with nothing
    expect(fixLoad(null)).toBeNull();
  });
});

describe('nextStep — a SHIP that still carries HIGH findings (blocking 0 all along)', () => {
  it('HIGH 4 → 1 is progress: the fix model, no "one model up"', () => {
    expect(nextStep('f', sig(ship(1)), mem({ rounds: 1, lastBlocking: 4 }), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'fix', model: 'sonnet', note: '' });
  });
  it('HIGH 4 → 2 → 1 reaches its third fix round instead of "not converging"', () => {
    expect(nextStep('f', sig(ship(1)), mem({ rounds: 2, lastBlocking: 2 }), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'fix', model: 'sonnet' });
  });
  it('HIGH 2 → 2 is no progress (one model up), and stuck at the third review', () => {
    expect(nextStep('f', sig(ship(2)), mem({ rounds: 1, lastBlocking: 2 }), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'fix', model: 'opus', note: 'no progress last round — one model up' });
    expect(nextStep('f', sig(ship(2)), mem({ rounds: 2, lastBlocking: 2 }), DEFAULTS)).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'not-converging', reason: expect.stringMatching(/2 HIGH findings still open, after 2 fix rounds, no fewer than before the last one/) });
  });
});

describe('"the review is not converging" says what is still open — never "0 blocking findings, not going down"', () => {
  const reason = (s: Signals, m: Partial<Memory>, set = DEFAULTS): string => (nextStep('f', s, mem(m), set) as { reason: string }).reason;
  it('a SHIP with one HIGH left (blocking 0): the HIGH, and the finding in its own words', () => {
    const r = reason({ ...sig(ship(1)), open: 'src/View.tsx · the empty state has no label' }, { rounds: 2, lastBlocking: 1 });
    expect(r).toBe('the review is not converging (1 HIGH finding still open — src/View.tsx · the empty state has no label, after 2 fix rounds, no fewer than before the last one) — defer the rest and go to CP3, or abandon');
    expect(r).not.toMatch(/\b0 blocking|not going down/);
  });
  it('blocking and HIGH together; MEDIUM too: whatever a verdict still counts is open', () => {
    const v = { verdict: 'REVISE', blocking: 2, high: 1, medium: 3, aborted: null };
    expect(reason(sig(v, 'cohorte-fix'), { rounds: 2, lastBlocking: 3 })).toMatch(/\(2 blocking, 1 HIGH, 3 MEDIUM findings still open, after 2 fix rounds, no fewer/);
    expect(stillOpen(sig(v))).toBe('2 blocking, 1 HIGH, 3 MEDIUM findings still open');
  });
  it('a failing verify over a clean review (nothing counted): the verification, not a count of 0', () => {
    const s = { ...sig(ship(0)), verify: 'FAIL' };
    const r = reason(s, { rounds: 2, lastBlocking: 0, stages: [st('build'), st('review'), st('fix'), st('review'), st('verify')] });
    expect(r).toMatch(/not converging \(the runtime verification still fails, after 2 fix rounds, no fewer/);
    expect(r).not.toMatch(/\b0 /);
  });
  it('out of rounds, over budget: the same words', () => {
    expect(reason(sig(ship(2)), { rounds: DEFAULTS.maxRounds, lastBlocking: 9 })).toMatch(new RegExp(`\\(2 HIGH findings still open, after ${DEFAULTS.maxRounds} fix rounds\\)`));
    expect(stillOpen(sig({ verdict: 'REVISE', blocking: 0, high: 0, medium: 0, aborted: null }))).toBe('the review still says REVISE');
    expect(stillOpen(sig(null))).toBe('the review left no usable verdict');
  });
});

describe('a fix round that changed no code — the last review stands', () => {
  const same = (...more: StageRecord[]): Partial<Memory> => ({ rounds: 1, stages: [st('build'), st('review'), st('verify'), { ...st('fix'), unchanged: true }, ...more] });
  it('a failed verify runs again without a review; failing again, a person looks — no second fix, no bigger model', () => {
    const fail = { ...sig(ship(0)), verify: 'FAIL' };
    expect(nextStep('f', fail, mem(same()), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(nextStep('f', fail, mem(same(st('verify'))), DEFAULTS)).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'not-converging',
      reason: 'the review is not converging (the runtime verification still fails, and the last fix round changed no code) — defer the rest and go to CP3, or abandon' });
  });
  it('findings still open: CP2, not the same review again', () => {
    const revise = { verdict: 'REVISE', blocking: 1, high: 0, medium: 0, aborted: null };
    expect(nextStep('f', sig(revise, 'cohorte-fix'), mem(same()), DEFAULTS)).toMatchObject({ cp: 'cp2', cause: 'not-converging', reason: expect.stringMatching(/1 blocking finding still open, and the last fix round changed no code/) });
    expect(nextStep('f', sig({ ...revise, verdict: 'BLOCK' }, 'cohorte-fix'), mem(same()), DEFAULTS)).toMatchObject({ cause: 'security' });
  });
  it('a clean feature goes on to CP3; with no usable verdict, it is reviewed', () => {
    expect(nextStep('f', { ...sig(ship(0), 'cohorte-ship'), verify: 'PASS' }, mem(same()), DEFAULTS)).toMatchObject({ cp: 'cp3' });
    expect(nextStep('f', sig(null, 'cohorte-review'), mem(same()), DEFAULTS)).toMatchObject({ stage: 'review', note: 'after a fix round' });
    expect(nextStep('f', sig({ verdict: 'BLOCK', blocking: 0, high: 0, medium: 0, aborted: 'preflight' }, 'cohorte-fix'), mem(same()), DEFAULTS)).toMatchObject({ stage: 'review' });
  });
});

describe('an item no stage can do — CP2 at the first occurrence, never a fix round', () => {
  const figma = { item: 'compare the Cohorte screen with the Figma frames', why: 'no run of this project can open Figma', needs: 'a Figma server the runs can open (claude mcp login figma)' };
  const oor = (fix: typeof figma[], review: typeof figma[] = []) => ({ fix, review });
  const afterFix = [st('build'), st('fix')];
  it('the fix run said it: CP2 at once — no review, no second fix, no model up', () => {
    const step = nextStep('f', { ...sig(null, 'cohorte-review'), outOfReach: oor([figma]) }, mem({ rounds: 1, stages: afterFix }), DEFAULTS);
    expect(step).toEqual({ kind: 'checkpoint', cp: 'cp2', cause: 'out-of-reach', outOfReach: [figma],
      reason: 'no stage can do this: compare the Cohorte screen with the Figma frames (no run of this project can open Figma) — it needs a Figma server the runs can open (claude mcp login figma) — give what is missing, then correct; or defer it to CP3' });
  });
  it('the review marked it (a SHIP, nothing counted): CP2, not verify, and not a fix for a HIGH that is not one', () => {
    expect(nextStep('f', { ...sig(ship(0)), outOfReach: oor([], [figma]) }, mem({}), DEFAULTS)).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'out-of-reach' });
    // with other findings too (REVISE): the person first — the fix round would meet the item again
    const revise = { verdict: 'REVISE', blocking: 2, high: 0, medium: 0, aborted: null };
    expect(nextStep('f', { ...sig(revise, 'cohorte-fix'), outOfReach: oor([], [figma]) }, mem({ rounds: 2, lastBlocking: 2 }), DEFAULTS)).toMatchObject({ cause: 'out-of-reach' });
  });
  it('a security BLOCK still comes first; an aborted review, or one of another plan, says nothing', () => {
    const block = { verdict: 'BLOCK', blocking: 1, high: 0, medium: 0, aborted: null };
    expect(nextStep('f', { ...sig(block, 'cohorte-fix'), outOfReach: oor([], [figma]) }, mem({}), DEFAULTS)).toMatchObject({ cause: 'security' });
    expect(nextStep('f', { ...sig(ship(0), 'cohorte-review'), outOfReach: oor([], [figma]) }, mem({ stages: [st('build')] }), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'review' });
  });
  it('left open by the person (defer): the line goes on — the review after the fix, then verify, and CP3 names it', () => {
    const m = { outOfReachOpen: [{ ...figma, id: 'OOR-1' }] };
    expect(nextStep('f', { ...sig(null, 'cohorte-review'), outOfReach: oor([figma]) }, mem({ ...m, rounds: 1, stages: afterFix }), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'review', note: 'after a fix round' });
    expect(nextStep('f', { ...sig(ship(0)), outOfReach: oor([], [figma]) }, mem(m), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(nextStep('f', { ...sig(ship(0), 'cohorte-ship'), verify: 'PASS', outOfReach: oor([], [figma]) }, mem(m), DEFAULTS))
      .toEqual({ kind: 'checkpoint', cp: 'cp3', reason: 'review and verification are clean — ready to ship — still open, left to you at CP2: compare the Cohorte screen with the Figma frames' });
    expect(nextStep('f', { ...sig(ship(0), 'cohorte-ship'), verify: 'PASS' }, mem({}), DEFAULTS)).toMatchObject({ reason: 'review and verification are clean — ready to ship' });
    // a skipped check is said, and stops nothing; what was left open is still named after it
    expect(nextStep('f', { ...sig(ship(0), 'cohorte-ship'), verify: 'PASS', notChecked: ['no screenshot of `web/`'], outOfReach: oor([], [figma]) }, mem(m), DEFAULTS))
      .toMatchObject({ cp: 'cp3', reason: expect.stringMatching(/not everything was checked: no screenshot of `web\/` — still open, left to you at CP2:/) });
  });
  it('a NEW item after that stops the line again, and several are numbered', () => {
    const other = { item: 'check the payment on the bank sandbox', why: 'no sandbox credential in the runs', needs: 'STRIPE_TEST_KEY in .env.local' };
    const step = nextStep('f', { ...sig(ship(0)), outOfReach: oor([], [figma, other]) }, mem({}), DEFAULTS);
    expect((step as { reason: string }).reason).toMatch(/^no stage can do these 2 items: \(1\) compare .* \(2\) check the payment .* — give what is missing, then correct; or defer them to CP3$/);
    // the first was left open already: the CP2 names the new one alone
    const next = nextStep('f', { ...sig(ship(0)), outOfReach: oor([], [figma, other]) }, mem({ outOfReachOpen: [{ ...figma, id: 'OOR-1' }] }), DEFAULTS);
    expect(next).toMatchObject({ cause: 'out-of-reach', outOfReach: [other], reason: expect.stringMatching(/^no stage can do this: check the payment/) });
  });
  it('an older record kept only how many were left open: more than that stops the line, the same number does not', () => {
    const two = [figma, { ...figma, item: 'another' }];
    expect(nextStep('f', { ...sig(ship(0)), outOfReach: oor([], two) }, mem({ outOfReachAck: 1 }), DEFAULTS)).toMatchObject({ cause: 'out-of-reach', outOfReach: two });
    expect(nextStep('f', { ...sig(ship(0)), outOfReach: oor([], two) }, mem({ outOfReachAck: 2 }), DEFAULTS)).toMatchObject({ stage: 'verify' });
  });
  // a real run: left open once, reworded by the next review, which also raised another one
  it('reworded by the next review, an item left open is known by its id; without it, by the same words only', () => {
    const left = { item: 'on Windows, open a Cohorte project inside WSL, quit Francois, and check that no cohorte process is left', why: 'no Windows here', needs: 'a person on Windows' };
    const again = { item: 'check on Windows that the WSL watch ends on stdin EOF, the .cmd shim launches, and quitting leaves no cohorte process in a distro', why: 'no Windows or WSL environment in the runs', needs: 'a person on Windows' };
    const other = { item: 'check the installed Cohorte hello line against FR-4', why: 'only an older capture is available', needs: 'the developer\'s check' };
    const open = leaveOpen([], [left]);
    expect(open).toEqual([{ ...left, id: 'OOR-1' }]);
    expect(newItems([{ ...again, id: 'OOR-1' }, other], open)).toEqual([other]);
    expect(newItems([{ ...left, item: 'On Windows: quit Francois, open a Cohorte project inside WSL and check no cohorte process is left.' }], open)).toEqual([]);
    expect(newItems([again], open)).toEqual([again]);                                   // its words alone do not say it: shown, never hidden
    expect(newItems([{ ...left, item: left.item.replace('Windows', 'Linux') }], open)).toHaveLength(1);
    expect(newItems([{ ...again, id: 'OOR-1' }, { ...other, id: 'OOR-1' }], open)).toEqual([{ ...other, id: 'OOR-1' }]); // one item per id
    expect(newItems([{ ...other, id: 'OOR-7' }], open)).toHaveLength(1);                // an id nobody gave
    expect(leaveOpen(open, [other]).map((x) => x.id)).toEqual(['OOR-1', 'OOR-2']);
  });
});

describe('outOfReachOf — the `out_of_reach` of fix.json and verdict.json, total', () => {
  it('objects, `item|why|needs` strings, and anything malformed dropped', () => {
    expect(outOfReachOf({ out_of_reach: [{ item: ' a\n b ', why: 'w', needs: 'n' }, 'x|y|z|more', { item: 'k', id: 'OOR-2' }, { item: 'l', id: 'mine' }, { why: 'no item' }, 3, null, ''] }))
      .toEqual([{ item: 'a b', why: 'w', needs: 'n' }, { item: 'x', why: 'y', needs: 'z|more' }, { item: 'k', why: '', needs: '', id: 'OOR-2' }, { item: 'l', why: '', needs: '' }]);
    for (const v of [null, undefined, {}, { out_of_reach: 'no' }, { out_of_reach: {} }]) expect(outOfReachOf(v as never)).toEqual([]);
  });
});

describe('audit INCREMENTAL-NOTE-ON-FIRST-REAL-REVIEW — a review that aborted at its preflight is not a round', () => {
  const aborted: StageRecord = { ...st('review'), verdict: 'BLOCK', aborted: 'preflight' };
  it('reviewed() leaves out the aborted and the unfinished', () => {
    expect(reviewed([st('build'), aborted, st('fix'), { ...st('review'), status: 'stopped' }, st('review')])).toHaveLength(1);
  });
  it('the first review that did review still sends a SHIP with MEDIUM findings to a fix', () => {
    const first = mem({ rounds: 1, stages: [st('build'), aborted, st('fix'), st('review')] });
    expect(nextStep('f', sig(ship(0, 3)), first, DEFAULTS)).toMatchObject({ kind: 'run', stage: 'fix' });
    // …where a second real review, told to park them, has them parked (the default threshold after the first round: high)
    const second = [st('build'), st('review'), st('fix'), { ...st('review'), parks: 'high' as const }];
    expect(nextStep('f', { ...sig(ship(0, 3)), parkable: true }, mem({ rounds: 1, stages: second }), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'review', note: PARKED });
  });
});

describe('verifications one after the other', () => {
  const clean = ship(0); const moved = { ...st('sync'), note: CODE_MOVED };
  const at = (stages: StageRecord[], verify: string | null, command = 'cohorte-verify', answered = 0) => nextStep('f', { ...sig(clean, command), verify }, mem({ stages: [st('build'), st('review'), ...stages], answered }), DEFAULTS);
  it('whatever makes each one due, the third in a row is the last: CP2', () => {
    expect(at([st('verify'), moved, st('verify'), moved], null)).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(at([st('verify'), moved, st('verify'), moved, st('verify'), moved], null)).toMatchObject({ cp: 'cp2', reason: expect.stringMatching(/^the verification ran 3 times in a row, and it is still due/) });
  });
  it('a fix, a review, main merged in, or the person\'s continue starts the count again', () => {
    for (const x of [st('review'), { ...st('sync'), note: 'merged origin/main' }]) expect(at([st('verify'), st('verify'), st('verify'), x], null)).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(at([st('verify'), moved, st('verify'), moved, st('verify'), moved], null, 'cohorte-verify', 8)).toMatchObject({ kind: 'run', stage: 'verify' });
  });
  it('a PASS without the declared e2e: the record of moved code between two of them hides neither', () => {
    expect(at([st('verify')], 'INCOMPLETE', 'cohorte-ship')).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(at([st('verify'), moved, st('verify')], 'INCOMPLETE', 'cohorte-ship')).toMatchObject({ cp: 'cp2', reason: expect.stringMatching(/^the verify ran twice without running the e2e/) });
  });
});
