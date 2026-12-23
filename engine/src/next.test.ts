// nextStep's fix loop: what it measures between two reviews (audit BLOCKING-COUNT-VS-FIX-LOOP). Pure, no I/O.
import { describe, expect, it } from 'vitest';
import { fixLoad, nextStep, reviewed, type Memory, type Signals } from './next';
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
    expect(nextStep('f', sig(ship(2)), mem({ rounds: 2, lastBlocking: 2 }), DEFAULTS)).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'not-converging', reason: expect.stringMatching(/2 blocking findings, not going down/) });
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
    // …where a second real review defers them (the default threshold after the first round: high)
    expect(nextStep('f', sig(ship(0, 3)), mem({ rounds: 1 }), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'verify' });
  });
});
