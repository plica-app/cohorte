// What the engine calls clean is what the ship takes: every verdict is put through nextStep AND the real ship-check.sh,
// so that the two rules cannot drift apart (a full re-review's MEDIUM was "clean" here, and refused there).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { KEPT, nextStep, PARKED, REWRITTEN, type Memory, type Step } from './next';
import { pipelineOf, reportsOf, verdictRefusal } from './pipeline';
import { DEFAULTS, POLICY } from './settings';
import type { StageRecord } from '../shared/api';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const CHECK = path.join(__dirname, '..', '..', 'scripts', 'ship-check.sh');
type Threshold = 'critical' | 'high' | 'medium';
const SHIP = { id: 'f', verdict: 'SHIP', blocking: 0, security: 0, unreviewed: [] as string[], severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 } as Record<string, unknown> };
const st = (stage: string, o: Partial<StageRecord> = {}): StageRecord => ({ stage, runId: `${stage}-${Math.random()}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: '', endedAt: '', ...o });

let wt = '';
const git = (...a: string[]): void => { execFileSync('git', a, { cwd: wt, stdio: 'ignore' }); };
const report = (k: string, v: unknown): void => { fs.mkdirSync(path.join(wt, 'specs', 'reports'), { recursive: true }); fs.writeFileSync(path.join(wt, 'specs', 'reports', `f.${k}.json`), JSON.stringify(v)); };
beforeAll(() => {
  wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-shipverdict-')));
  git('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 't@t.t'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git('config', k, v);
  fs.mkdirSync(path.join(wt, 'specs')); fs.writeFileSync(path.join(wt, 'specs', 'f.md'), '---\nfeature_id: f\nstatus: in-review\n---\n# f\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init'); git('checkout', '-q', '-b', 'feature/f');
  report('readiness', { verdict: 'READY' }); report('build', { surfaces: { api: 'ok' }, dead: [] }); report('verify', { verdict: 'PASS' });
});
afterAll(() => fs.rmSync(wt, { recursive: true, force: true }));

const said = new Map<string, boolean>();
/** The `verdict` line of the real ship-check for the verdict on disk. */
const shipTakes = (v: unknown): boolean => {
  const key = JSON.stringify(v);
  if (!said.has(key)) {
    const r = spawnSync('sh', [CHECK, 'f', '--json'], { cwd: wt, encoding: 'utf8' });
    const line = (JSON.parse(r.stdout) as { checks: { name: string; status: string }[] }).checks.find((c) => c.name === 'verdict');
    if (!line) throw new Error(`ship-check has no verdict line: ${r.stdout}${r.stderr}`);
    said.set(key, line.status === 'pass');
  }
  return said.get(key)!;
};
const step = (v: Record<string, any>, stages: StageRecord[], threshold: Threshold, o: { parkable?: boolean; rounds?: number } = {}): Step => {
  report('verdict', v);
  const sev = v.severity || {};
  const mem: Memory = { rounds: o.rounds ?? stages.filter((x) => x.stage === 'fix').length, lastBlocking: null, reservationsAck: true, failures: {}, stages };
  return nextStep('f', { pipeline: pipelineOf(wt, { id: 'f', status: 'in-review' }), readiness: 'READY', verify: 'PASS', buildDead: false, parkable: o.parkable, refused: verdictRefusal(reportsOf(wt, 'f').verdict, 'f'),
    verdict: { verdict: v.verdict, blocking: v.blocking, high: Number(sev.HIGH) || 0, medium: Number(sev.MEDIUM) || 0, aborted: v.aborted || null } }, mem, DEFAULTS, { ...POLICY, blockAfterFirstRound: threshold });
};
const clean = (s: Step): boolean => s.kind === 'checkpoint' && s.cp === 'cp3';

/** The review whose verdict is read: the first one, one after a fix round, one of new code, the short runs after them. */
const ROUNDS: Record<string, (t: Threshold) => StageRecord[]> = {
  'the first review': () => [st('build'), st('review')],
  'after a fix round': (t) => [st('build'), st('review'), st('fix'), st('review', { parks: t })],
  'after main was merged in': (t) => [st('build'), st('review'), st('fix'), st('review', { parks: t }), st('verify'), st('sync'), st('review')],
  'after a run that parked': (t) => [st('build'), st('review'), st('fix'), st('review', { parks: t }), st('review', { parks: t, note: PARKED })],
  'after a run that kept a class': (t) => [st('build'), st('review'), st('fix'), st('review', { parks: t }), st('review', { parks: t, note: KEPT })],
  'after a defer': () => [st('build'), st('review'), st('fix'), st('review', { parks: 'critical' })],
};

describe.skipIf(process.platform === 'win32')('a verdict nextStep calls clean is one ship-check takes — and the other way round', () => {
  for (const [round, stages] of Object.entries(ROUNDS)) for (const t of ['critical', 'high', 'medium'] as const) {
    it(`${round}, threshold ${t}`, () => {
      for (const HIGH of [0, 1]) for (const MEDIUM of [0, 2]) for (const LOW of [0, 3]) for (const parkable of [true, false]) {
        const v = { ...SHIP, severity: { CRITICAL: 0, HIGH, MEDIUM, LOW } };
        const s = step(v, stages(t), t, { parkable });
        expect(clean(s), `${JSON.stringify(v.severity)} → ${JSON.stringify(s)}`).toBe(shipTakes(v));
      }
    });
  }
  it('a verdict file the ship cannot use: refused by both, never clean', () => {
    const { severity: _s, ...noSeverity } = SHIP; const { unreviewed: _u, ...noList } = SHIP;
    for (const v of [SHIP, noSeverity, noList, { ...SHIP, id: 'g' }, { ...SHIP, unreviewed: ['web'] }, { ...SHIP, aborted: 'preflight' }, { ...SHIP, verdict: 'REVISE' }, { ...SHIP, verdict: 'BLOCK', blocking: 1 },
      { ...SHIP, severity: {} }, { ...SHIP, severity: { HIGH: '1' } }, { ...SHIP, severity: { MEDIUM: 'two' } }, { ...SHIP, severity: { MEDIUM: null } }]) {
      const s = step(v, ROUNDS['the first review']('high'), 'high');
      const takes = shipTakes(v);
      expect(verdictRefusal(v as never, 'f') === null, JSON.stringify(v)).toBe(takes);
      expect(clean(s), `${JSON.stringify(v)} → ${JSON.stringify(s)}`).toBe(takes);
    }
  });
});

describe('where such a verdict goes', () => {
  const sev = (HIGH: number, MEDIUM: number) => ({ ...SHIP, severity: { HIGH, MEDIUM } });
  it('a review of new code: its MEDIUM is a finding, like in a first round — one fix, on the fix model', () => {
    expect(step(sev(0, 1), ROUNDS['after main was merged in']('high'), 'high', { parkable: true })).toMatchObject({ kind: 'run', stage: 'fix', model: DEFAULTS.models.fix, note: '' });
    expect(step(sev(1, 0), ROUNDS['after main was merged in']('critical'), 'critical', { parkable: true })).toMatchObject({ kind: 'run', stage: 'fix' });
  });
  it('…within the limits there are: out of rounds, CP2 says what is open', () => {
    expect(step(sev(0, 1), ROUNDS['after main was merged in']('high'), 'high', { rounds: DEFAULTS.maxRounds })).toMatchObject({ cp: 'cp2', cause: 'not-converging', reason: expect.stringMatching(/1 MEDIUM finding still open/) });
  });
  it('a review told to park it: a short run parks it, once; then, or when it cannot be parked safely, it is a finding', () => {
    const after = ROUNDS['after a fix round']('high');
    expect(step(sev(0, 1), after, 'high', { parkable: true })).toMatchObject({ stage: 'review', note: PARKED, args: expect.stringMatching(/^f PARK-BELOW: .* every non-security MEDIUM finding/) });
    expect(step(sev(0, 1), after, 'high', { parkable: false })).toMatchObject({ stage: 'fix' });
    expect(step(sev(0, 1), ROUNDS['after a run that parked']('high'), 'high', { parkable: true })).toMatchObject({ stage: 'fix' });
    expect(step(sev(1, 1), after, 'high', { parkable: true })).toMatchObject({ stage: 'fix' }); // a HIGH is due a fix anyway
    expect(step(sev(1, 1), ROUNDS['after a fix round']('critical'), 'critical', { parkable: true })).toMatchObject({ note: PARKED, args: expect.stringMatching(/HIGH and MEDIUM/) });
    // the two short runs never alternate
    expect(step(sev(0, 1), [...after, st('review', { parks: 'high', note: PARKED }), st('review', { parks: 'high', note: KEPT })], 'high', { parkable: true })).toMatchObject({ stage: 'fix' });
  });
  it('a verdict file the ship cannot use is written again by a review, once, then a person looks', () => {
    const { severity: _s, ...bad } = SHIP; const first = ROUNDS['the first review']('high');
    expect(step(bad, first, 'high')).toMatchObject({ kind: 'run', stage: 'review', note: REWRITTEN });
    expect(step(bad, [...first, st('review', { note: REWRITTEN })], 'high')).toMatchObject({ cp: 'cp2', reason: expect.stringMatching(/`severity` is missing/) });
  });
});
