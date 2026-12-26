// A finding keeps its class from one review to the next, unless the review says what is new (classed.ts).
import { describe, expect, it } from 'vitest';
import { classedText, classify, stillClassed } from './classed';
import { parseReviewReport } from './findings';
import { KEPT, nextStep, type Memory, type Signals } from './next';
import { DEFAULTS } from './settings';
import type { StageRecord } from '../shared/api';

const report = (findings: string[], deferred: string[] = []) => parseReviewReport(`# REVIEW REPORT\nVerdict: SHIP\n\n## Findings\n\n${findings.join('\n')}\n\n## Deferred\n\n${deferred.join('\n')}\n`);
// the real case: MEDIUM and deferred by one review, HIGH for the next, on the same code
const LOCK = '- **[MEDIUM]** `/w/src/lane.rs:137` · quality · risk: roots are resolved on disk while the groups lock is held (`src/mod.rs:296`) → **Fix:** resolve them once · out of scope: below the blocking threshold';
const RAISED = '- **[HIGH]** `src/mod.rs:296` · quality · snapshot() holds the groups lock while rows() resolves every root → **Fix:** resolve them once · seen: C1';

describe('what reviews classed', () => {
  const first = classify([], report(['- **[HIGH]** `src/a.ts:3` · quality · x → **Fix:** y', '- **[HIGH]** `src/s.ts:1` · security · leak → **Fix:** z'], [LOCK]), '/w').classed;

  it('every finding gets an id, open or deferred — a security one never', () => {
    expect(first.map((c) => [c.id, c.severity, c.file])).toEqual([['C1', 'HIGH', 'src/a.ts'], ['C2', 'MEDIUM', 'src/lane.rs']]);
    expect(classedText(first)).toMatch(/- C2 · MEDIUM · `src\/lane\.rs:137` · quality · risk: roots are resolved/);
  });

  it('stands while its code does — its file, and another one its text names', () => {
    expect(stillClassed(first, ['src/other.rs']).map((c) => c.id)).toEqual(['C1', 'C2']);
    expect(stillClassed(first, ['src/mod.rs']).map((c) => c.id)).toEqual(['C1']);
    expect(stillClassed(first, null)).toEqual([]); // git could not say
  });

  it('seen again under a higher class with nothing new: raised, and its class is unchanged', () => {
    const before = [{ ...first[1], id: 'C1' }];
    const r = classify(before, report([RAISED]), '/w');
    expect(r.raised).toEqual([{ id: 'C1', from: 'MEDIUM', to: 'HIGH', file: 'src/mod.rs', line: 296, problem: 'snapshot() holds the groups lock while rows() resolves every root' }]);
    expect(r.classed).toEqual(before);
  });

  it('new evidence changes the class; so does nobody\'s word for CRITICAL, and a finding with no id is a new one', () => {
    const before = [{ ...first[1], id: 'C1' }];
    expect(classify(before, report([`${RAISED} · new evidence: quitting waits on the same lock`]), '/w')).toMatchObject({ raised: [], classed: [{ id: 'C1', severity: 'HIGH' }] });
    expect(classify(before, report([RAISED.replace('HIGH', 'CRITICAL')]), '/w').raised).toEqual([]);
    expect(classify(before, report([RAISED.replace(' · seen: C1', '')]), '/w')).toMatchObject({ raised: [], classed: [{ id: 'C1' }, { id: 'C2', severity: 'HIGH' }] });
  });
});

describe('the same words are not the same finding', () => {
  const at = (sev: string, line: number, cat = 'quality', extra = '') => `- **[${sev}]** \`src/a.ts:${line}\` · ${cat} · missing null check on user → **Fix:** x${extra}`;
  it('elsewhere in the file it is a new one; at the same place it is the one already classed', () => {
    const before = classify([], report([at('MEDIUM', 10)]), '/w').classed;
    expect(classify(before, report([at('HIGH', 200)]), '/w')).toMatchObject({ raised: [], classed: [{ id: 'C1', severity: 'MEDIUM', line: 10 }, { id: 'C2', severity: 'HIGH', line: 200 }] });
    expect(classify(before, report([at('HIGH', 11)]), '/w').raised).toMatchObject([{ id: 'C1', from: 'MEDIUM', to: 'HIGH' }]);
  });
  it('any category that names security, however it is written, is security: never classed, never put back', () => {
    const before = classify([], report([at('MEDIUM', 10)]), '/w').classed;
    for (const cat of ['security (authz)', 'Security: authz', 'security-headers', '**security**', '[security]', 'authz / security', 'quality, security', 'spec-violation/security', 'authorization']) {
      expect(classify(before, report([at('HIGH', 10, cat, ' · seen: C1')]), '/w')).toEqual({ classed: before, raised: [] });
      expect(classify([], report([at('MEDIUM', 10, cat)]), '/w').classed).toEqual([]);
    }
  });
});

describe('the autopilot does not pay a fix round for a raised class', () => {
  const st = (s: string, o: Partial<StageRecord> = {}): StageRecord => ({ stage: s, runId: s, model: 'sonnet', status: 'done', costUsd: 1, startedAt: '', endedAt: '', ...o });
  const sig = (high: number, raised: number): Signals => ({ pipeline: { stages: [], next: { command: 'cohorte-verify', args: 'f', why: '' }, verdict: null }, readiness: 'READY', verify: null, buildDead: false,
    verdict: { verdict: 'SHIP', blocking: 0, high, medium: 0, aborted: null }, raised: Array.from({ length: raised }, (_, i) => ({ id: `C${i + 1}`, from: 'MEDIUM', to: 'HIGH', file: 'src/mod.rs', line: 296, problem: 'x' })) });
  const mem = (o: Partial<Memory> = {}): Memory => ({ rounds: 1, lastBlocking: 1, reservationsAck: true, failures: {}, stages: [st('build'), st('review'), st('fix'), st('review')], ...o });

  it('all that blocks was raised: a review run puts it back, once', () => {
    expect(nextStep('f', sig(1, 1), mem(), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'review', note: KEPT, args: expect.stringMatching(/^f KEEP-CLASS: .*C1 `src\/mod\.rs:296` stays MEDIUM, not HIGH — do not review again/) });
    expect(nextStep('f', sig(1, 1), mem({ stages: [st('build'), st('review'), st('fix'), st('review'), st('review', { note: KEPT })] }), DEFAULTS)).toMatchObject({ stage: 'fix' });
  });
  it('another finding blocks too: the fix round is due', () => {
    expect(nextStep('f', sig(2, 1), mem(), DEFAULTS)).toMatchObject({ stage: 'fix' });
    expect(nextStep('f', sig(1, 0), mem(), DEFAULTS)).toMatchObject({ stage: 'fix' });
  });
});
