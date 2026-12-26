// COH-37 (the review converges), COH-38 (autonomy measured), COH-39 (model escalation capped) — in process, no `claude`.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { nextStep, PARKED, type Memory, type Signals } from './next';
import { DEFAULTS, POLICY, environmentalCause, escalateWithin, policyOf } from './settings';
import { autonomyOf, runAutonomy } from './autonomy';
import { incrementalNote, snapshotTree, writeRound } from './rounds';
import { FeatureStore } from './features';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import type { PipelineInfo, StageRecord } from '../shared/api';
import type { HumanEntry } from './humanlog';

const pipe = (command: string | null): PipelineInfo => ({ stages: [{ key: 'spec', label: 'Spec', state: 'done' }, { key: 'build', label: 'Build', state: 'done' }], next: command ? { command, args: 'f', why: '' } : null, verdict: null });
const sig = (o: Partial<Signals> = {}): Signals => ({ pipeline: pipe('cohorte-build'), readiness: null, verdict: null, verify: null, buildDead: false, ...o });
const mem = (o: Partial<Memory> = {}): Memory => ({ rounds: 0, lastBlocking: null, reservationsAck: false, failures: {}, stages: [], ...o });
const st = (stage: string, o: Partial<StageRecord> = {}): StageRecord => ({ stage, runId: `${stage}-${Math.random()}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: '', endedAt: '', ...o });
const s = DEFAULTS;
const ship = (high: number, medium: number) => ({ verdict: 'SHIP', blocking: 0, high, medium, aborted: null });

describe('COH-37 — the review converges', () => {
  it('first review: a HIGH or MEDIUM left on a SHIP is fixed', () => {
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: ship(0, 1) }), mem({ stages: [st('build'), st('review')] }), s)).toMatchObject({ kind: 'run', stage: 'fix' });
  });
  // audit YAML-BOOL-STRICT-FALSE: the profile reader leaves `False`, `no`, `off`, "false" as text — still off
  it('autopilot.web is off however the profile spells false', () => {
    for (const off of [false, 'False', 'FALSE', 'false', ' no ', 'off', 'Off', '0', 0]) expect(policyOf({ autopilot: { web: off } }).web, String(off)).toBe(false);
    for (const on of [true, 'True', 'yes', 'on', 'x', '', null, undefined, 1]) expect(policyOf({ autopilot: { web: on } }).web, String(on)).toBe(true);
  });
  // audit POLICY-NULL-BECOMES-ZERO: `review_budget_usd:` left empty is "not set", not "no cap"
  it('an empty, null or boolean budget or escalation keeps the default; a written 0 is kept', () => {
    for (const unset of [null, '', '  ', true, false, undefined, 'x', -1]) {
      expect(policyOf({ autopilot: { review_budget_usd: unset } }).reviewBudgetUsd, String(unset)).toBe(POLICY.reviewBudgetUsd);
      expect(policyOf({ autopilot: { max_escalation: unset } }).maxEscalation, String(unset)).toBe(POLICY.maxEscalation);
    }
    expect(policyOf({ autopilot: { review_budget_usd: 0, max_escalation: 0 } })).toMatchObject({ reviewBudgetUsd: 0, maxEscalation: 0 });
    expect(policyOf({ autopilot: { review_budget_usd: '2.5', max_escalation: '2' } })).toMatchObject({ reviewBudgetUsd: 2.5, maxEscalation: 2 });
    expect(policyOf({ autopilot: { max_escalation: 4 } }).maxEscalation).toBe(POLICY.maxEscalation);
  });
  it('after the first round only CRITICAL/HIGH/security block: MEDIUMs are parked, never counted and shipped', () => {
    const after = (parks: 'critical' | 'high' | 'medium') => [st('build'), st('review'), st('fix'), st('review', { parks })];
    const stages = after('high');
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: ship(0, 0) }), mem({ rounds: 1, stages }), s)).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: ship(0, 2), parkable: true }), mem({ rounds: 1, stages }), s)).toMatchObject({ kind: 'run', stage: 'review', note: PARKED });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: ship(1, 0) }), mem({ rounds: 1, stages }), s)).toMatchObject({ kind: 'run', stage: 'fix' });
    // the threshold is the profile's
    expect([policyOf(null).web, policyOf({ autopilot: { web: false } }).web, policyOf({ autopilot: { web: 'x' } }).web]).toEqual([true, false, true]); // COH-60
    const critical = policyOf({ autopilot: { block_after_first_round: 'critical' } });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: ship(1, 0), parkable: true }), mem({ rounds: 1, stages: after('critical') }), s, critical)).toMatchObject({ kind: 'run', stage: 'review', note: PARKED });
    const medium = policyOf({ autopilot: { block_after_first_round: 'medium' } });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: ship(0, 1), parkable: true }), mem({ rounds: 1, stages: after('medium') }), s, medium)).toMatchObject({ kind: 'run', stage: 'fix' });
  });
  it('out of rounds, over budget or treading water: "the review is not converging", with defer offered', () => {
    const v = { verdict: 'REVISE', blocking: 2, high: 0, medium: 0, aborted: null };
    const rounds = nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v }), mem({ rounds: 3, lastBlocking: 3, stages: [st('review')] }), s);
    expect(rounds).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'not-converging' });
    expect((rounds as { reason: string }).reason).toMatch(/not converging.*defer the rest and go to CP3, or abandon/);
    const pricey = [st('review', { costUsd: 4 }), st('fix', { costUsd: 4 }), st('review', { costUsd: 3 })];
    const budget = nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v }), mem({ rounds: 1, lastBlocking: 4, stages: pricey }), s);
    expect(budget).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'not-converging' });
    expect((budget as { reason: string }).reason).toMatch(/\$11\.00, over the \$10 budget/);
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v }), mem({ rounds: 1, lastBlocking: 4, stages: pricey }), s, { ...POLICY, reviewBudgetUsd: 0 })).toMatchObject({ kind: 'run', stage: 'fix' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v }), mem({ rounds: 2, lastBlocking: 2, stages: [st('review')] }), s)).toMatchObject({ cause: 'not-converging' });
  });
  it('a security BLOCK opens a CP2 marked security', () => {
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: { verdict: 'BLOCK', blocking: 1, high: 0, medium: 0, aborted: null } }), mem({ stages: [st('review')] }), s))
      .toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'security' });
  });
  it('the review after a fix round gets the round\'s diff and the previous report', () => {
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-round-'));
    const git = (...a: string[]) => spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    fs.writeFileSync(path.join(wt, 'a.ts'), 'export const a = 1;\n');
    git('add', '-A'); git('commit', '-qm', 'base');
    fs.writeFileSync(path.join(wt, 'b.ts'), 'export const b = 0;\n'); // the build's work, uncommitted
    const before = snapshotTree(wt);
    expect(before).toMatch(/^[0-9a-f]{40,64}$/);
    fs.mkdirSync(path.join(wt, 'specs', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'specs', 'reports', 'f.md'), '## Findings\n- **[HIGH]** `b.ts:1` · quality · b is 0 → **Fix:** make it 2\n');
    fs.writeFileSync(path.join(wt, 'b.ts'), 'export const b = 2;\n'); // the fix round
    const round = writeRound(wt, 'f', before as string);
    expect(round).toMatchObject({ diff: 'specs/reports/f.round.diff', previous: 'specs/reports/f.previous.md', files: 1 });
    const diff = fs.readFileSync(path.join(wt, 'specs', 'reports', 'f.round.diff'), 'utf8');
    expect(diff).toContain('+export const b = 2;'); expect(diff).not.toContain('a.ts'); expect(diff).not.toContain('specs/');
    expect(git('status', '--porcelain').stdout).toContain('?? b.ts'); // the real index was never touched
    const note = incrementalNote('f', round!, 'high');
    expect(note).toMatch(/INCREMENTAL REVIEW/); expect(note).toMatch(/f\.round\.diff/); expect(note).toMatch(/f\.previous\.md/); expect(note).toMatch(/only CRITICAL, HIGH and security findings block/);
    fs.rmSync(wt, { recursive: true, force: true });
  });
});

describe('COH-39 — model escalation is capped, never on an environmental failure', () => {
  it('escalates at most max_escalation steps above the stage\'s model', () => {
    expect(escalateWithin('sonnet', 'sonnet', 1)).toBe('opus');
    expect(escalateWithin('sonnet', 'opus', 1)).toBe('opus');
    expect(escalateWithin('sonnet', 'opus', 2)).toBe('fable');
    expect(escalateWithin('sonnet', 'sonnet', 0)).toBe('sonnet');
    expect(policyOf({}).maxEscalation).toBe(1); expect(policyOf({ autopilot: { max_escalation: 0 } }).maxEscalation).toBe(0); expect(policyOf({ autopilot: { max_escalation: 'x' } }).maxEscalation).toBe(1);
  });
  it('a retry of a run already escalated stays on its model', () => {
    const m = mem({ stages: [st('fix', { status: 'failed', model: 'opus' })], failures: { fix: 1 } });
    expect(nextStep('f', sig(), m, s)).toMatchObject({ kind: 'run', stage: 'fix', model: 'opus', note: expect.stringMatching(/capped/) });
    expect(nextStep('f', sig(), mem({ stages: [st('build', { status: 'failed' })], failures: { build: 1 } }), s, { ...POLICY, maxEscalation: 0 })).toMatchObject({ kind: 'run', stage: 'build', model: 'sonnet' });
  });
  it('an environmental failure rests at CP2 with its cause — no retry, no bigger model', () => {
    const m = mem({ stages: [st('build', { status: 'failed', envCause: 'command not found: pnpm: command not found' })], failures: { build: 1 } });
    const step = nextStep('f', sig(), m, s);
    expect(step).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'environment' });
    expect((step as { reason: string }).reason).toMatch(/failed on its environment.*pnpm: command not found/);
  });
  it('tells an environmental failure from a code one', () => {
    expect(environmentalCause('sh: pnpm: command not found')).toMatch(/^command not found/);
    expect(environmentalCause('npm ERR! code ERESOLVE\nunable to resolve')).toMatch(/^npm ci failed/);
    expect(environmentalCause('Error: EACCES: permission denied, open \'/x\'')).toMatch(/^permission denied/);
    expect(environmentalCause('fatal: not a git repository (or any of the parent directories)')).toMatch(/^invalid worktree/);
    expect(environmentalCause('FAIL src/a.test.ts > expected 2 to be 3')).toBeNull();
  });
});

describe('COH-38 — autonomy measured', () => {
  const human = (kind: HumanEntry['kind']): HumanEntry => ({ at: '2026-12-15T10:00:00.000Z', feature: 'f', kind, by: 'cli', pid: 1 });
  it('counts decisions by type, permissions, rounds, cost and time waiting on the person', () => {
    const store = new FeatureStore(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-aut-')));
    const f = store.create('p1', 'f', 'F');
    f.stages = [st('build', { status: 'failed', costUsd: 1 }), st('build', { model: 'opus', escalated: true, costUsd: 4 }), st('review', { verdict: 'BLOCK', costUsd: 0.5 }),
      st('fix', { costUsd: 1 }), st('review', { verdict: 'SHIP', costUsd: 0.5 })];
    f.decisions = [
      { id: 'a', at: '', runId: 'r', stage: 'build', question: 'Which lib?', header: 'visible', options: [], chosen: 'zod', by: 'human', agreement: null, category: null, source: null, rationale: '', contested: null, confirmed: false },
      { id: 'b', at: '', runId: 'r', stage: 'build', question: 'Name?', header: 'visible', options: [], chosen: 'x', by: 'decider', agreement: 1, category: null, source: null, rationale: '', contested: null, confirmed: false },
      { id: 'c', at: '', runId: '', stage: 'cp3', question: 'CP3', header: 'checkpoint', options: [], chosen: 'approve', by: 'human', agreement: null, category: null, source: null, rationale: '', contested: null, confirmed: false },
    ];
    f.counters = { permissions: { asked: 3, granted: 2, denied: 1 }, humanWaitMs: 60000 };
    f.createdAt = new Date(Date.now() - 3600000).toISOString();
    // a checkpoint that closes adds its open time to the wait
    store.phase(f, 'cp2', { kind: 'cp2', reason: 'x', openedAt: new Date(Date.now() - 120000).toISOString() });
    store.phase(f, 'autopilot');
    expect(f.counters.humanWaitMs).toBeGreaterThanOrEqual(180000);
    const a = autonomyOf(f, [human('cp0-validate'), human('cp1-approve'), human('lead-reply'), human('cp2-continue'), human('cp3-approve'), human('merge'), human('answer'), human('take-over')], Date.now());
    expect(a.decisions).toEqual({ total: 7, cp0: 1, cp1: 1, cp2: 1, cp3: 1, merge: 1, questions: 1, leadReplies: 1 });
    expect(a.permissions).toEqual({ asked: 3, granted: 2, denied: 1 });
    expect(a.rounds).toEqual({ build: 2, buildFailed: 1, escalations: 1, fix: 1, review: 2, blocks: 1 });
    expect(a.cost).toMatchObject({ totalUsd: 7, byStage: { build: 5, review: 1, fix: 1 }, topModel: 'opus' });
    expect(a.duration.totalMs).toBeGreaterThanOrEqual(3600000);
    expect(a.duration.waitingOnHumanMs).toBeGreaterThanOrEqual(180000);
    const run = runAutonomy([{ state: 'done', autonomy: a }, { state: 'running', autonomy: { ...a, decisions: { ...a.decisions, total: 1 } } }, { state: 'waiting' }]);
    expect(run).toMatchObject({ tickets: 2, closed: 1, totals: { decisions: 8, permissions: 6, costUsd: 14 }, average: { decisions: 7, permissions: 3, costUsd: 7 }, target: { decisions: 4, permissions: 0 } });
  });
});

describe.skipIf(process.platform === 'win32')('COH-37 — CP2 on a security BLOCK takes no continue', () => {
  it('refuses continue (named, so `cohorte run` never loops on it), and defer outside a review that is not converging', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-cp2-'));
    const globalDir = path.join(base, 'claude'); const proj = path.join(base, 'proj');
    fs.mkdirSync(globalDir, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
    const { project } = registry.add(globalDir, proj);
    const dataDir = path.join(base, 'data');
    const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir, by: 'cli' });
    try {
      const f = flow.features.create(project.id, 'f', 'F');
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the review found a security issue', openedAt: new Date().toISOString(), cause: 'security' });
      expect(() => flow.checkpoint(project.id, 'f', { action: 'continue' })).toThrow(/continue does not clear a security finding: correct it.*or abandon/);
      expect(() => flow.checkpoint(project.id, 'f', { action: 'defer' })).toThrow(/defer is offered only when the review is not converging/);
      expect(flow.features.get(project.id, 'f')?.phase).toBe('cp2');
      expect(flow.human.has(project.id, 'f', 'cp2-continue')).toBe(false);
      flow.checkpoint(project.id, 'f', { action: 'abandon' });
      expect(flow.features.get(project.id, 'f')?.phase).toBe('abandoned');
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });
});
