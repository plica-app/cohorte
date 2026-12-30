// The flow's state machine, where an audit found it wrong (each case names its finding). In process, no `claude`:
// the stages the flow starts are recorded instead of spawned.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { RunStore } from './history';
import { registry } from './legacy';
import { startOf } from './proc';
import type { Feature } from './features';
import type { StageRecord } from '../shared/api';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

const iso = (dt = 0) => new Date(Date.now() + dt).toISOString();
const stage = (s: string, o: Partial<StageRecord> = {}): StageRecord => ({ stage: s, runId: `${s}-${Math.random()}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(-60000), endedAt: iso(-30000), ...o });
const write = (f: string, s: string): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const frozen = (wt: string, id: string, status = 'frozen'): void => write(path.join(wt, 'specs', `${id}.md`), `---\nfeature_id: ${id}\nstatus: ${status}\n---\n# ${id}\n`);
type Started = { id: string; stage: string; model: string; args: string; note: string };

function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-flowtest-')));
  const globalDir = path.join(base, 'claude'); const proj = path.join(base, 'proj');
  fs.mkdirSync(globalDir, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
  const { project } = registry.add(globalDir, proj);
  const dataDir = path.join(base, 'data');
  const started: Started[] = [];
  /** A flow of its own process (each `make` is one): its constructor recovers what a dead one left. */
  const make = (): Flow => {
    const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir, by: 'cli' });
    (flow as unknown as { startStage: unknown }).startStage = (_p: unknown, f: Feature, st: string, model: string, args: string, note: string) => {
      started.push({ id: f.id, stage: st, model, args, note });
      f.stages.push(stage(st, { status: 'running', model, runId: `run-${started.length}`, endedAt: null, note }));
      flow.features.save(f);
      return { id: `run-${started.length}` };
    };
    return flow;
  };
  const flow = make();
  /** A feature with a worktree folder (no git) and its ticket. */
  const feature = (id: string, o: { spec?: string | null } = {}): Feature => {
    const wt = path.join(base, `wt-${id}`); fs.mkdirSync(wt, { recursive: true });
    if (o.spec !== null) frozen(wt, id, o.spec || 'frozen');
    if (!flow.tracker(project).get(id)) flow.tracker(project).create({ title: id.toUpperCase() }, { id, status: 'backlog' });
    const f = flow.features.create(project.id, id, id.toUpperCase());
    f.worktree = wt; f.branch = `feature/${id}`;
    flow.features.save(f);
    return f;
  };
  // Windows: a child that just exited can still hold the folder for a moment (EPERM/EBUSY) — rmSync retries those.
  const done = () => { flow.stop(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); };
  return { base, proj, project, flow, make, started, feature, done };
}

describe('audit closing-on-stale-learn — a ticket taken again after an abandon is never closed by a CP2 continue', () => {
  it('abandon → take → CP2 before any new stage → continue: the autopilot goes on, the ticket is not done', async () => {
    const { project, flow, started, feature, done } = setup();
    try {
      const f = feature('x');
      f.stages.push(stage('build'));
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'a surface failed', openedAt: iso() });
      flow.checkpoint(project.id, 'x', { action: 'abandon' });
      expect(started.map((s) => s.stage)).toEqual(['learn']); // the abandon's journal: the last stage on the record
      f.stages[f.stages.length - 1].status = 'done'; flow.features.save(f);
      expect(flow.tracker(project).get('x')!.status).toBe('backlog');

      // taken again from a plain session (its worktree is still there), spec frozen, autopilot off: CP2 before any stage
      (flow as unknown as { worktreeFor: unknown }).worktreeFor = () => ({ path: f.worktree, branch: f.branch });
      flow.settings.set(project.id, { autopilot: false });
      flow.take(project.id, 'x', { lead: false });
      flow.checkpoint(project.id, 'x', { action: 'approve' });
      await tick();
      expect(flow.features.get(project.id, 'x')).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(/autopilot is off/) } });
      expect(Flow.closingInterrupted(flow.features.get(project.id, 'x')!)).toBe(false);

      flow.settings.set(project.id, { autopilot: true });
      flow.checkpoint(project.id, 'x', { action: 'continue' });
      await tick();
      const g = flow.features.get(project.id, 'x')!;
      expect(g.phase).toBe('autopilot');
      expect(started.map((s) => s.stage)).toEqual(['learn', 'build']);
      expect(flow.tracker(project).get('x')!.status).toBe('building');
    } finally { done(); }
  });

  it('a learn of THIS attempt cut short still resumes the close-out', () => {
    const { project, flow, started, feature, done } = setup();
    try {
      const f = feature('y');
      f.stages.push(stage('build'), stage('learn', { note: 'abandoned' }));
      Flow.newAttempt(f);
      f.stages.push(stage('ship'), stage('learn', { status: 'stopped' }));
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'cohorte restarted while this feature was running — continue to resume', openedAt: iso() });
      expect(flow.checkpoint(project.id, 'y', { action: 'continue' }).phase).toBe('closing');
      expect(started.map((s) => s.stage)).toEqual(['learn']);
    } finally { done(); }
  });
});

const reports = (wt: string, id: string) => (k: string, v: unknown): void => write(path.join(wt, 'specs', 'reports', `${id}.${k}.json`), JSON.stringify(v));
/** The stage in flight ends `done`: the flow's own hook, then advance — as when its run ends. */
const ends = async (flow: Flow, f: Feature): Promise<void> => {
  const last = f.stages[f.stages.length - 1];
  await (flow as unknown as { onStageEnd: (r: unknown, f: Feature) => Promise<void> }).onStageEnd(
    { id: last.runId, projectId: f.projectId, status: 'done', endedAt: iso(), result: { costUsd: 0.1 }, meta: { role: 'stage', stage: last.stage, featureId: f.id }, events: [] }, f);
};

describe('audit lastblocking-self-compare — a fix round is judged against the review before it, not against itself', () => {
  /** The review in flight ends `done` on this verdict: the flow's own hook, then advance — as when its run ends. */
  const reviewEnds = async (flow: Flow, f: Feature, verdict: Record<string, unknown>): Promise<void> => {
    const last = f.stages[f.stages.length - 1];
    if (last && last.status === 'running') last.status = 'done';
    f.stages.push(stage('review', { status: 'running', runId: `rv-${f.stages.length}`, endedAt: null }));
    f.currentRunId = f.stages[f.stages.length - 1].runId;
    flow.features.save(f);
    reports(f.worktree as string, f.id)('verdict', verdict);
    await (flow as unknown as { onStageEnd: (r: unknown, f: Feature) => Promise<void> }).onStageEnd(
      { id: f.currentRunId, projectId: f.projectId, status: 'done', endedAt: iso(), result: { costUsd: 0.1 }, meta: { role: 'stage', stage: 'review', featureId: f.id }, events: [] }, f);
  };
  const building = (s: ReturnType<typeof setup>, id: string): Feature => {
    const f = s.feature(id);
    const rep = reports(f.worktree as string, id);
    rep('readiness', { verdict: 'READY' }); rep('build', { surfaces: { api: 'ok' }, dead: [] });
    f.stages.push(stage('build')); f.reservationsAck = true;
    s.flow.features.phase(f, 'autopilot');
    return f;
  };

  it('5 → 2 → 1 blocking findings: three fix rounds on the fix model, never "no progress", never "not converging"', async () => {
    const s = setup();
    try {
      const f = building(s, 'conv');
      for (const blocking of [5, 2, 1]) await reviewEnds(s.flow, f, { verdict: 'REVISE', blocking, severity: { CRITICAL: blocking } });
      const fixes = s.started.filter((x) => x.stage === 'fix');
      expect(fixes.map((x) => x.model)).toEqual(['sonnet', 'sonnet', 'sonnet']);
      expect(fixes.map((x) => x.note)).toEqual(['', '', '']);
      expect(s.flow.features.get(s.project.id, 'conv')).toMatchObject({ phase: 'autopilot', rounds: 3, lastBlocking: 1 });
    } finally { s.done(); }
  });

  it('5 → 5: the second fix goes one model up; 5 → 5 → 5: the review is not converging', async () => {
    const s = setup();
    try {
      const f = building(s, 'stuck');
      for (const blocking of [5, 5]) await reviewEnds(s.flow, f, { verdict: 'REVISE', blocking, severity: { CRITICAL: blocking } });
      expect(s.started.filter((x) => x.stage === 'fix').map((x) => [x.model, x.note])).toEqual([['sonnet', ''], ['opus', 'no progress last round — one model up']]);
      await reviewEnds(s.flow, f, { verdict: 'REVISE', blocking: 5, severity: { CRITICAL: 5 } });
      expect(s.flow.features.get(s.project.id, 'stuck')).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'not-converging', reason: expect.stringMatching(/\(5 blocking findings still open, after 2 fix rounds, no fewer than before the last one\)/) } });
    } finally { s.done(); }
  });

  it('audit BLOCKING-COUNT-VS-FIX-LOOP: a SHIP whose HIGH findings go 4 → 1 → 1 is progress, then stuck — `blocking` stays 0 all along', async () => {
    const s = setup();
    try {
      const f = building(s, 'high');
      const ship = (HIGH: number) => ({ verdict: 'SHIP', blocking: 0, severity: { CRITICAL: 0, HIGH, MEDIUM: 0, LOW: 0 }, unreviewed: [] });
      await reviewEnds(s.flow, f, ship(4));
      await reviewEnds(s.flow, f, ship(1));
      expect(s.started.filter((x) => x.stage === 'fix').map((x) => [x.model, x.note])).toEqual([['sonnet', ''], ['sonnet', '']]);
      await reviewEnds(s.flow, f, ship(1));
      expect(s.flow.features.get(s.project.id, 'high')).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'not-converging', reason: expect.stringMatching(/\(1 HIGH finding still open, after 2 fix rounds, no fewer than before the last one\)/) } });
    } finally { s.done(); }
  });
});

describe('an item no stage can do — CP2 at its first occurrence, never round the fix loop', () => {
  // The run this comes from: at CP2 the developer corrected "compare the screen with the Figma frames"; no stage had a
  // Figma tool. The review kept it as a HIGH whose fix was "in a session with Figma access…", and the autopilot ran
  // fix → review → fix (one model up) → review before stopping on "0 blocking findings, not going down".
  const figma = { item: 'compare the Cohorte screen with the Figma frames', why: 'no run of this project can open Figma', needs: 'a Figma server the runs can open' };
  const clean = { verdict: 'SHIP', blocking: 0, severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }, unreviewed: [] };
  const built = (s: ReturnType<typeof setup>, id: string): Feature => {
    const f = s.feature(id);
    const rep = reports(f.worktree as string, id);
    rep('readiness', { verdict: 'READY' }); rep('build', { surfaces: { api: 'ok' }, dead: [] });
    f.stages.push(stage('build')); f.reservationsAck = true;
    return f;
  };
  const reviewEnds = async (s: ReturnType<typeof setup>, f: Feature, verdict: Record<string, unknown>): Promise<void> => {
    reports(f.worktree as string, f.id)('verdict', verdict);
    await ends(s.flow, f);
  };

  it('the fix run of a CP2 correction says it: CP2 at once with the item, why and what to do — no review, no second fix', async () => {
    const s = setup();
    try {
      const f = built(s, 'figma');
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the spec had a reservation', openedAt: iso() });
      expect(() => s.flow.checkpoint(s.project.id, 'figma', { action: 'correct', text: 'x'.repeat(8001) })).toThrow(/at most 8000 characters — nothing was recorded/);
      s.flow.checkpoint(s.project.id, 'figma', { action: 'correct', text: 'compare the screen with the Figma frames' });
      expect(s.started.map((x) => [x.stage, x.note])).toEqual([['fix', 'correction from the developer at CP2']]);
      reports(f.worktree as string, 'figma')('fix', { id: 'figma', phase: 'fix', out_of_reach: [figma] });
      await ends(s.flow, f);
      const g = s.flow.features.get(s.project.id, 'figma')!;
      expect(g).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'out-of-reach',
        reason: 'no stage can do this: compare the Cohorte screen with the Figma frames (no run of this project can open Figma) — it needs a Figma server the runs can open — give what is missing, then correct; or defer it to CP3' } });
      expect(s.started).toHaveLength(1); // nothing ran after the fix: no review, no fix on a bigger model
      expect(g.stages.some((x) => x.escalated)).toBe(false);

      // defer: the item stays open, the line goes on from where it stopped — the review of that fix round
      s.flow.checkpoint(s.project.id, 'figma', { action: 'defer' });
      await tick();
      expect(s.started.map((x) => [x.stage, x.note])).toEqual([['fix', 'correction from the developer at CP2'], ['review', 'after a fix round']]);
      // the review carries it in out_of_reach, in no severity row: no fix load, no CP2 again — verify comes next
      await reviewEnds(s, f, { ...clean, out_of_reach: [figma] });
      expect(s.started.map((x) => x.stage)).toEqual(['fix', 'review', 'verify']);
      expect(s.flow.features.get(s.project.id, 'figma')).toMatchObject({ phase: 'autopilot', outOfReachOpen: [{ ...figma, id: 'OOR-1' }] });
    } finally { s.done(); }
  });

  it('the review marks it: CP2 instead of a fix round; correct tries it again (said in its brief), and an empty fix.json lets the review run', async () => {
    const s = setup();
    try {
      const f = built(s, 'rv');
      s.flow.features.phase(f, 'autopilot');
      await s.flow.advance(s.project, f);
      expect(s.started.map((x) => x.stage)).toEqual(['review']);
      await reviewEnds(s, f, { ...clean, out_of_reach: [figma] });
      expect(s.flow.features.get(s.project.id, 'rv')).toMatchObject({ phase: 'cp2', rounds: 0, checkpoint: { cause: 'out-of-reach', reason: expect.stringMatching(/^no stage can do this: compare the Cohorte screen/) } });
      expect(s.started.map((x) => x.stage)).toEqual(['review']);

      s.flow.checkpoint(s.project.id, 'rv', { action: 'correct', text: 'Figma is signed in now' });
      expect(s.started[1]).toMatchObject({ stage: 'fix', args: expect.stringMatching(/^rv Figma is signed in now — this answers the stop on an item no stage could do: .*marked "out of reach" again/) });
      reports(f.worktree as string, 'rv')('fix', { id: 'rv', phase: 'fix', out_of_reach: [] });
      await ends(s.flow, f);
      expect(s.started.map((x) => x.stage)).toEqual(['review', 'fix', 'review']);
      // still out of reach after the person's answer: said again, once — one fix run per answer, never a loop
      await reviewEnds(s, f, { ...clean, out_of_reach: [figma] });
      expect(s.flow.features.get(s.project.id, 'rv')).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'out-of-reach' } });
      expect(s.started).toHaveLength(3);
      // continue goes on without it, as defer does
      s.flow.checkpoint(s.project.id, 'rv', { action: 'continue' });
      await tick();
      expect(s.started.map((x) => x.stage)).toEqual(['review', 'fix', 'review', 'verify']);
    } finally { s.done(); }
  });

  it('a fix.json older than the fix run that just ended says nothing about this round', async () => {
    const s = setup();
    try {
      const f = built(s, 'old');
      reports(f.worktree as string, 'old')('fix', { id: 'old', phase: 'fix', out_of_reach: [figma] });
      const past = new Date(Date.now() - 3600000);
      fs.utimesSync(path.join(f.worktree as string, 'specs', 'reports', 'old.fix.json'), past, past);
      f.stages.push(stage('fix', { status: 'running', runId: 'fx', endedAt: null }));
      s.flow.features.phase(f, 'autopilot');
      await ends(s.flow, f);
      expect(s.started.map((x) => x.stage)).toEqual(['review']);
    } finally { s.done(); }
  });

  it('defer stays refused at a CP2 that is neither', () => {
    const s = setup();
    try {
      const f = built(s, 'no');
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'a surface failed', openedAt: iso() });
      expect(() => s.flow.checkpoint(s.project.id, 'no', { action: 'defer' })).toThrow(/defer is offered only when the review is not converging, or on an item no stage can do/);
    } finally { s.done(); }
  });
});

describe('audit stale-pending-after-recover — a step decided before a checkpoint is never carried out after it', () => {
  /** Its background drive never came up: the pending is older than the two minutes a starting drive is given. */
  const aged = (flow: Flow, f: Feature): void => { f.pending = { ...f.pending!, at: iso(-300000) }; flow.features.save(f); };

  it('a CP3 approve --detach whose drive never started stays approved and pending across a restart (no CP2)', () => {
    const s = setup();
    try {
      const f = s.feature('a'); f.stages.push(stage('verify'));
      s.flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'a', { action: 'approve', defer: true });
      expect(f).toMatchObject({ phase: 'shipping', pending: { stage: 'ship' } });
      aged(s.flow, f); s.flow.stop();
      const next = s.make(); // recover() runs here
      try {
        expect(next.features.get(s.project.id, 'a')).toMatchObject({ phase: 'shipping', checkpoint: null, pending: { stage: 'ship' } });
        next.resume(s.project.id, 'a'); // the next drive: the ship starts on that approval
        expect(s.started.map((x) => x.stage)).toEqual(['ship']);
      } finally { next.stop(); }
    } finally { s.done(); }
  });

  it('a CP2 continue --detach that never ran: the restart CP2 drops it, and a correction answered there ends at CP3 with nothing pending', () => {
    const s = setup();
    try {
      const f = s.feature('b'); f.stages.push(stage('build', { status: 'stopped' }));
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'paused', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'b', { action: 'continue', defer: true });
      expect(f).toMatchObject({ phase: 'autopilot', pending: { stage: 'advance' } });
      aged(s.flow, f); s.flow.stop();
      const next = s.make();
      try {
        const g = next.features.get(s.project.id, 'b')!;
        expect(g).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(/cohorte restarted/) } });
        expect(g.pending).toBeNull();
      } finally { next.stop(); }
    } finally { s.done(); }
  });

  it('resume() does not start a pending ship once the feature is back at a checkpoint — a record from before this fix', () => {
    const s = setup();
    try {
      const f = s.feature('c'); f.stages.push(stage('verify'));
      s.flow.human.record(s.project.id, { feature: 'c', kind: 'cp3-approve', by: 'cli' });
      s.flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      f.pending = { stage: 'ship', at: iso(-1000), by: 'cli' }; s.flow.features.save(f); // as 1.7.2 left it: kept across the restart CP2
      const g = s.flow.resume(s.project.id, 'c');
      expect(s.started).toEqual([]);
      expect(g).toMatchObject({ phase: 'cp3', pending: null });
    } finally { s.done(); }
  });

  it('abandon drops a pending ship; taking the ticket again drops the approval a branch behind was to ship on', () => {
    const s = setup();
    try {
      const f = s.feature('d'); f.stages.push(stage('verify'));
      s.flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'd', { action: 'approve', defer: true });
      s.flow.checkpoint(s.project.id, 'd', { action: 'abandon' });
      expect(s.flow.features.get(s.project.id, 'd')).toMatchObject({ phase: 'abandoned', pending: null });
      f.shipOnClean = iso(); s.flow.features.save(f); // a record abandoned while it took the default branch before its ship
      (s.flow as unknown as { worktreeFor: unknown }).worktreeFor = () => ({ path: f.worktree, branch: f.branch });
      s.flow.take(s.project.id, 'd', { lead: false });
      expect(s.flow.features.get(s.project.id, 'd')!.shipOnClean).toBeNull();
    } finally { s.done(); }
  });
});

describe('audit freezing-recover-loop — a freeze cut short goes back to CP1, never to a CP2 that loops', () => {
  const gone = { pid: 999999, start: 1, by: 'cli' as const, at: iso() };

  it('the driver died while the lead froze the spec: a draft reopens CP1; a spec already frozen resumes at CP2', () => {
    const s = setup();
    try {
      for (const [id, status] of [['draft', 'draft'], ['froze', 'frozen']]) {
        const f = s.feature(id, { spec: status });
        f.driver = gone; f.leadRunId = 'lead-1';
        s.flow.features.phase(f, 'freezing');
      }
      s.flow.stop();
      const next = s.make(); // recover() runs here
      try {
        expect(next.features.get(s.project.id, 'draft')).toMatchObject({ phase: 'cp1', driver: null, checkpoint: { kind: 'cp1', reason: expect.stringMatching(/still a draft — approve again/) } });
        expect(next.features.get(s.project.id, 'froze')).toMatchObject({ phase: 'cp2', checkpoint: { kind: 'cp2', reason: expect.stringMatching(/continue to resume/) } });
      } finally { next.stop(); }
    } finally { s.done(); }
  });

  it('take-over during the freeze of a draft: CP1 too', () => {
    const s = setup();
    try {
      const f = s.feature('t', { spec: 'draft' });
      s.flow.features.phase(f, 'freezing');
      expect(s.flow.takeOver(s.project.id, 't').feature).toMatchObject({ phase: 'cp1', checkpoint: { kind: 'cp1' } });
    } finally { s.done(); }
  });
});

describe('audit reopened-ticket-untakeable — a delivered ticket moved back to the backlog is taken again', () => {
  it('done stays refused (with the way to reopen it); once moved back, take starts a new attempt on the same record', () => {
    const s = setup();
    try {
      const f = s.feature('r');
      f.stages.push(stage('build'), stage('ship'), stage('learn'), stage('reconcile'));
      f.pr = { number: 7, url: 'u', state: 'MERGED', checks: 'success' };
      s.flow.features.phase(f, 'done');
      const tr = s.flow.tracker(s.project);
      tr.update('r', { status: 'done' });
      (s.flow as unknown as { worktreeFor: unknown }).worktreeFor = () => ({ path: f.worktree, branch: f.branch });
      expect(() => s.flow.take(s.project.id, 'r', { lead: false })).toThrow(/this ticket is done — move it back first/);

      tr.update('r', { status: 'backlog' }); // cohorte ticket move r backlog
      const g = s.flow.take(s.project.id, 'r', { lead: false });
      expect(g).toMatchObject({ phase: 'framing', pr: null, epoch: 4, rounds: 0 });
      expect(Flow.closingInterrupted(g)).toBe(false); // a CP2 continue builds, it does not close it again
      expect(tr.get('r')!.status).toBe('framing');
    } finally { s.done(); }
  });
});

describe('audit merging-lost-no-exit — a merge whose process died is read again from its PR', () => {
  it('merging with a dead driver goes back to pr at the next restart, where its PR is read again', () => {
    const s = setup();
    try {
      const f = s.feature('m'); f.stages.push(stage('ship'));
      f.pr = { number: 7, url: 'u', state: 'OPEN', checks: 'success' };
      f.driver = { pid: 999999, start: 1, by: 'cli', at: iso() }; // gone
      s.flow.features.phase(f, 'merging');
      s.flow.stop();
      const next = s.make(); // recover() runs here
      try {
        const g = next.features.get(s.project.id, 'm')!;
        expect(g).toMatchObject({ phase: 'pr', driver: null, checkpoint: null, pr: { state: 'OPEN' } });
        expect(next.lostDriver(g)).toBeNull();
        expect(next.leases.holder(s.project.id, 'm')).toBeNull();
      } finally { next.stop(); }
    } finally { s.done(); }
  });
});

describe('audit freezing-lead-question-dropped — a question the lead asks while it completes the frozen spec is kept, and nothing is built', () => {
  /** The lead's run, resting on an AskUserQuestion nobody can answer here (a background drive, a pipe). */
  const leadAsking = (s: ReturnType<typeof setup>, f: Feature) => {
    const q = { question: 'One file or one per month?', header: 'contract', multiSelect: false, options: [{ label: 'One', description: '' }, { label: 'Per month', description: '' }] };
    const r = { id: 'lead-1', projectId: s.project.id, command: `/cohorte-plan ${f.id}`, status: 'running', child: {} as unknown, sessionId: 'sess', endedAt: null as string | null, result: null,
      pending: new Map([['q1', { kind: 'question', requestId: 'q1', questions: [q], at: Date.now() }]]), meta: { role: 'lead', featureId: f.id }, events: [] as unknown[] };
    const runs = s.flow.runs as unknown as { runs: Map<string, unknown>; get: unknown; stop: unknown; reply: unknown };
    runs.runs.set(r.id, r);
    runs.get = (id: string) => (id === r.id ? r : null);
    runs.stop = (x: typeof r) => { x.status = 'stopped'; x.child = null; x.pending.clear(); return true; };
    runs.reply = (x: typeof r) => { x.status = 'running'; return null; };
    f.leadRunId = r.id;
    return r;
  };
  const leadEnds = (s: ReturnType<typeof setup>, r: unknown, f: Feature) => (s.flow as unknown as { onLeadEnd: (r: unknown, f: Feature) => Promise<void> }).onLeadEnd(r, f);

  it('parked on the lead\'s question during the freeze: no build, the question waits; the reply resumes the freeze, then the build starts', async () => {
    const s = setup();
    try {
      const f = s.feature('q'); // its spec is frozen already: the lead was sent back to complete it (## Rollback, a NOT-READY)
      const r = leadAsking(s, f);
      s.flow.features.phase(f, 'freezing');
      await s.flow.park(s.project.id, 'q', 'the lead asks: One file or one per month? — answer it with: cohorte lead q --note "…"');
      await leadEnds(s, r, f);
      await tick();
      let g = s.flow.features.get(s.project.id, 'q')!;
      expect(s.started).toEqual([]); // nothing built on a spec the lead was still completing
      expect(g.phase).toBe('framing');
      expect((g.questions || []).map((k) => [k.stage, k.questions[0].question])).toEqual([['lead', 'One file or one per month?']]);

      s.flow.replyLead(s.project.id, 'q', 'one file'); // cohorte lead q --note "one file"
      g = s.flow.features.get(s.project.id, 'q')!;
      expect(g.phase).toBe('freezing'); // CP1 stands: this turn ends the freeze
      expect(g.questions).toEqual([]);
      r.status = 'done';
      await leadEnds(s, r, g);
      await tick();
      expect(s.flow.features.get(s.project.id, 'q')!.phase).toBe('autopilot');
      expect(s.started.map((x) => x.stage)).toEqual(['build']);
    } finally { s.done(); }
  });

  it('a lead stopped (Ctrl-C) while it completed the frozen spec: CP2, never the build', async () => {
    const s = setup();
    try {
      const f = s.feature('k');
      const r = leadAsking(s, f); r.pending.clear();
      s.flow.features.phase(f, 'freezing');
      await s.flow.park(s.project.id, 'k', 'stopped from the terminal — continue to resume');
      await leadEnds(s, r, f);
      await tick();
      expect(s.started).toEqual([]);
      expect(s.flow.features.get(s.project.id, 'k')).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(/the lead run stopped while it completed the frozen spec/) } });
    } finally { s.done(); }
  });
});

describe('audit PO-REF-LINKS-UNRESOLVED — the PO\'s parent and dependsOn are refs: they are stored as ticket ids', () => {
  const block = (o: unknown): string => '```cohorte-ticket\n' + JSON.stringify(o) + '\n```';
  const poEnds = (s: ReturnType<typeof setup>, r: unknown) => (s.flow as unknown as { onPOEnd: (r: unknown) => Promise<void> }).onPOEnd(r);

  it('children name their epic and each other by ref — whatever the order of the blocks; a link to nothing is dropped and said', async () => {
    const s = setup();
    try {
      const tr = s.flow.tracker(s.project);
      const old = tr.create({ title: 'Already there', type: 'tech' });
      const text = [
        block({ ref: 'send', title: 'Send the welcome email', type: 'feature', need: 'a new client hears from us', criteria: ['an email leaves'], parent: 'onboarding', dependsOn: ['form', old.id, 'made-up'] }),
        block({ ref: 'form', title: 'Shorter sign-up form', type: 'feature', need: 'fewer drop-offs', criteria: ['three fields'], parent: 'onboarding' }),
        block({ ref: 'onboarding', title: 'Simplify the onboarding of new clients', type: 'epic', need: 'half of them give up' }),
      ].join('\n');
      const r = { id: 'po-1', projectId: s.project.id, meta: { role: 'po' }, tickets: {} as Record<string, string>, events: [{ kind: 'text', text }] };
      await poEnds(s, r);
      const epic = 'simplify-the-onboarding-of-new-clients';
      expect(r.tickets).toEqual({ send: 'send-the-welcome-email', form: 'shorter-sign-up-form', onboarding: epic });
      expect(tr.get(epic)).toMatchObject({ type: 'epic', parent: null, status: 'validate' });
      expect(tr.list().filter((t) => t.parent === epic).map((t) => t.id).sort()).toEqual(['send-the-welcome-email', 'shorter-sign-up-form']);
      const send = tr.get('send-the-welcome-email')!;
      expect(send.dependsOn).toEqual(['shorter-sign-up-form', old.id]);
      expect(send.notes).toMatch(/Links dropped — "made-up" names no ticket/);
      expect(tr.get('shorter-sign-up-form')!.notes).toBe('');

      // the next turn revises one of them: still by ref, still its ids
      r.events.push({ kind: 'text', text: block({ ref: 'send', title: 'Send the welcome email', type: 'feature', need: 'a new client hears from us', criteria: ['an email leaves'], parent: 'onboarding', dependsOn: ['form'] }) });
      await poEnds(s, r);
      expect(tr.get('send-the-welcome-email')).toMatchObject({ parent: epic, dependsOn: ['shorter-sign-up-form'], notes: '' });
    } finally { s.done(); }
  });
});

describe('audit INCREMENTAL-NOTE-ON-FIRST-REAL-REVIEW — the review after an aborted one and its fix is a first review', () => {
  /** The flow's own startStage (the stub of setup() aside), its run recorded instead of spawned: the prompt it sends. */
  const realStart = (s: ReturnType<typeof setup>, f: Feature, st: string, note = ''): string => {
    let prompt = '';
    write(path.join(s.base, 'claude', 'commands', `cohorte-${st}.md`), `# ${st} $ARGUMENTS\n`);
    (s.flow.runs as unknown as { start: unknown }).start = (o: { prompt: string }) => { prompt = o.prompt; return { id: `real-${f.stages.length}`, startedAt: iso() }; };
    (s.flow as unknown as { trustOf: unknown }).trustOf = () => {}; // the folder-trust check reads Claude Code's own user store: not this test's business
    (Flow.prototype as unknown as { startStage: (...a: unknown[]) => unknown }).startStage.call(s.flow, s.project, f, st, 'sonnet', f.id, note);
    return prompt;
  };
  const gitWt = (f: Feature): void => {
    const git = (...a: string[]) => spawnSync('git', ['-C', f.worktree as string, ...a], { encoding: 'utf8' });
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    write(path.join(f.worktree as string, 'a.ts'), 'export const a = 1;\n'); git('add', '-A'); git('commit', '-qm', 'base');
  };
  const endReview = async (s: ReturnType<typeof setup>, f: Feature, verdict: Record<string, unknown>): Promise<void> => {
    f.stages.push(stage('review', { status: 'running', runId: `rv-${f.stages.length}`, endedAt: null }));
    f.currentRunId = f.stages[f.stages.length - 1].runId; s.flow.features.save(f);
    write(path.join(f.worktree as string, 'specs', 'reports', `${f.id}.verdict.json`), JSON.stringify(verdict));
    await (s.flow as unknown as { onStageEnd: (r: unknown, f: Feature) => Promise<void> }).onStageEnd(
      { id: f.currentRunId, projectId: f.projectId, status: 'done', endedAt: iso(), result: { costUsd: 0.1 }, meta: { role: 'stage', stage: 'review', featureId: f.id }, events: [] }, f);
  };

  it('the answers kept for a stopped stage pass over the fix of a conflict, to the stage after it', () => {
    const s = setup();
    try {
      const f = s.feature('kept'); gitWt(f);
      f.questions = [{ runId: 'b', requestId: 'q1', stage: 'build', at: iso(), questions: [{ question: 'who may export?', header: 'security', multiSelect: false, options: [] }], answers: { 'who may export?': 'admins' }, answeredAt: iso() }] as typeof f.questions;
      expect(realStart(s, f, 'fix', 'resolve conflicts — merge origin/main')).not.toContain('who may export?');
      expect(realStart(s, f, 'build')).toContain('who may export? → answer: admins');
      expect(f.questions).toEqual([]);
    } finally { s.done(); }
  });

  it('the note typed with CP3 approve reaches the ship run as the developer\'s decision, with what it may settle — a relayed one, or none, does not', () => {
    const s = setup();
    try {
      const f = s.feature('note'); gitWt(f);
      const approve = (body: Record<string, unknown>): string => {
        s.flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
        s.flow.checkpoint(s.project.id, f.id, { action: 'approve', defer: true, ...body });
        return realStart(s, s.flow.features.get(s.project.id, f.id)!, 'ship');
      };
      const p = approve({ text: 'ship it, the two runtime items\nare for after the merge' });
      expect(p).toContain('the developer wrote (their own decision, quoted):\n\n  > ship it, the two runtime items\n  > are for after the merge\n');
      expect(p).toMatch(/do not ask those again, pass their names \(`dod`, `verify`\) to `--confirmed`/);
      expect(p).toMatch(/It settles nothing else: a security finding, a `fail` of ship-check or a refusal of the gate stands/);
      expect(realStart(s, f, 'review')).not.toContain('runtime items');
      for (const body of [{}, { text: 'an agent says so', relayed: true }]) {
        const q = approve(body);
        expect(q).toContain('APPROVED shipping at CP3'); expect(q).not.toMatch(/the developer wrote|runtime items|an agent says so/);
      }
    } finally { s.done(); }
  });

  it('preflight red → fix → review: no INCREMENTAL note; after a review that did review, the note is there', async () => {
    const s = setup();
    try {
      const f = s.feature('inc'); gitWt(f);
      f.stages.push(stage('build'));
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'held for the test', openedAt: iso() }); // the stage ends are recorded, nothing is routed
      await endReview(s, f, { id: 'inc', phase: 'review', aborted: 'preflight', verdict: 'BLOCK', blocking: null });
      expect(f.stages[f.stages.length - 1]).toMatchObject({ stage: 'review', status: 'done', aborted: 'preflight' });

      const fix = (): void => {
        realStart(s, f, 'fix'); // records the tree the round starts from
        write(path.join(f.worktree as string, 'a.ts'), `export const a = ${f.stages.length};\n`);
        f.stages[f.stages.length - 1].status = 'done'; s.flow.features.save(f);
      };
      fix();
      expect(realStart(s, f, 'review')).not.toMatch(/INCREMENTAL REVIEW/); // the first review that reviews: the whole feature, MEDIUM included
      expect(f.stages.at(-1)!.parks).toBeUndefined();
      f.stages.pop();

      await endReview(s, f, { id: 'inc', phase: 'review', verdict: 'REVISE', blocking: 1, severity: { CRITICAL: 1 } });
      expect(f.stages[f.stages.length - 1].aborted).toBeUndefined();
      fix();
      expect(realStart(s, f, 'review')).toMatch(/INCREMENTAL REVIEW[\s\S]*inc\.round\.diff/);
      expect(f.stages.at(-1)).toMatchObject({ stage: 'review', parks: 'high' }); // what it was told to park is on its record
    } finally { s.done(); }
  });

  it('any later review gets what the earlier ones classed in code that has not changed since', async () => {
    const s = setup();
    try {
      const f = s.feature('cl'); gitWt(f);
      f.stages.push(stage('build'));
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'held for the test', openedAt: iso() });
      const rep = (name: string): string => path.join(f.worktree as string, 'specs', 'reports', `cl.${name}`);
      write(rep('md'), '## Findings\n\n- **[HIGH]** `a.ts:1` · quality · wrong → **Fix:** x\n\n## Deferred\n\n- **[MEDIUM]** `b.ts:2` · quality · slow → **Fix:** y · out of scope: later\n');
      await endReview(s, f, { id: 'cl', phase: 'review', verdict: 'SHIP', blocking: 0, severity: { HIGH: 1 } });
      expect(f.classed!.map((c) => `${c.id} ${c.severity} ${c.file}`)).toEqual(['C1 HIGH a.ts', 'C2 MEDIUM b.ts']);
      write(path.join(f.worktree as string, 'a.ts'), 'export const a = 2;\n'); // the fix round changed a.ts
      expect(realStart(s, f, 'review')).toMatch(/ALREADY CLASSED — specs\/reports\/cl\.classed\.md[\s\S]*new evidence/);
      expect(fs.readFileSync(rep('classed.md'), 'utf8')).toMatch(/- C2 · MEDIUM · `b\.ts:2`/);
      expect(fs.readFileSync(rep('classed.md'), 'utf8')).not.toMatch(/C1/);
      f.stages.pop();
      write(rep('md'), '## Findings\n\n- **[HIGH]** `b.ts:2` · quality · blocks everything → **Fix:** y · seen: C2\n');
      await endReview(s, f, { id: 'cl', phase: 'review', verdict: 'SHIP', blocking: 0, severity: { HIGH: 1 } });
      expect(f.raised).toMatchObject([{ id: 'C2', from: 'MEDIUM', to: 'HIGH' }]);
    } finally { s.done(); }
  });

  it('items the developer left open reach the next fix and review with their ids; the fix\'s own list only adds the others', () => {
    const s = setup();
    try {
      const f = s.feature('lo'); gitWt(f);
      f.stages.push(stage('build'), stage('review'));
      f.outOfReachOpen = [{ item: 'check on Windows that no process is left', why: 'no Windows here', needs: 'a person on Windows', id: 'OOR-1' }];
      expect(realStart(s, f, 'verify')).not.toMatch(/OOR-1/);
      f.stages.pop();
      expect(realStart(s, f, 'fix')).toMatch(/- OOR-1: check on Windows that no process is left — needs: a person on Windows\nEach one still open goes into specs\/reports\/lo\.fix\.json's `out_of_reach` with its `id`/);
      f.stages[f.stages.length - 1].status = 'done';
      write(path.join(f.worktree as string, 'specs', 'reports', 'lo.fix.json'), JSON.stringify({ out_of_reach: [{ item: 'quit and look on Windows', id: 'OOR-1' }, { item: 'call the bank' }] }));
      const review = realStart(s, f, 'review');
      expect(review).toMatch(/OOR-1: check on Windows[\s\S]*lo\.verdict\.json's `out_of_reach`[\s\S]*never restated in other words/);
      expect(review).toMatch(/Items the fix run before this review could not do[^\n]*\n- call the bank\n/);
      expect(review).not.toMatch(/quit and look on Windows/);
    } finally { s.done(); }
  });

  it('a CP2 opened by an earlier version kept no item: leaving it open keeps what the report names', () => {
    const s = setup();
    try {
      const f = s.feature('leg');
      write(path.join(f.worktree as string, 'specs', 'reports', 'leg.verdict.json'), JSON.stringify({ verdict: 'SHIP', out_of_reach: [{ item: 'call the bank' }] }));
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', cause: 'out-of-reach', reason: 'no stage can do this: call the bank', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'leg', { action: 'defer', defer: true });
      expect(s.flow.features.get(s.project.id, 'leg')!.outOfReachOpen).toEqual([{ item: 'call the bank', why: '', needs: '', id: 'OOR-1' }]);
    } finally { s.done(); }
  });
});

describe('audit PLAN-QUESTIONS-NOT-HONOURED — a plan that still asks is not announced as ready', () => {
  const planEnds = async (s: ReturnType<typeof setup>, f: Feature, questions: string[]): Promise<Feature> => {
    const plan = { summary: 'A CSV button.', criteria: [{ id: 'C1', text: 'export works' }], contract: 'none', surfaces: [], risks: [], assumptions: [], questions, size: 'S' };
    s.flow.features.phase(f, 'framing');
    await (s.flow as unknown as { onLeadEnd: (r: unknown, f: Feature) => Promise<void> }).onLeadEnd(
      { id: 'lead-1', projectId: s.project.id, status: 'done', meta: { role: 'lead', featureId: f.id }, pending: new Map(), events: [{ kind: 'text', text: 'The plan.\n```cohorte-plan\n' + JSON.stringify(plan) + '\n```' }] }, f);
    return s.flow.features.get(s.project.id, f.id)!;
  };

  it('CP1 names the open questions; with none, the plan is ready', async () => {
    const s = setup();
    try {
      const f = s.feature('pq', { spec: 'draft' });
      const asking = await planEnds(s, f, ['One file or one per month?', 'Who may export?']);
      expect(asking).toMatchObject({ phase: 'cp1', plan: { questions: ['One file or one per month?', 'Who may export?'] } });
      expect(asking.checkpoint!.reason).toMatch(/^the lead still asks 2 questions — answer .*or approve the plan as it stands: One file or one per month\? · Who may export\?$/);
      expect((await planEnds(s, f, [])).checkpoint!.reason).toBe('the plan is ready');
    } finally { s.done(); }
  });
});

describe('design access — a spec that names design files no stage can open says so at CP1, not after the build', () => {
  const PROFILE = (tools: string) => JSON.stringify({ name: 'P', surfaces: [{ key: 'frontend', path: 'src', agent: 'frontend', tools: tools.split(' '), uses_design: true }], design: { enabled: true, provider: 'figma' } });
  const SPEC = (id: string, files: string) => `---\nfeature_id: ${id}\nstatus: draft\ndesign_files: ${files}\n---\n# ${id}\n`;
  const FIGMA = '{"mcpServers":{"serena":{},"figma":{"type":"http","url":"https://mcp.figma.com/mcp"}}}';
  const planEnds = async (s: ReturnType<typeof setup>, f: Feature, o: { coherence?: string[]; mcpDown?: { name: string; status: string }[] } = {}): Promise<string[] | undefined> => {
    const plan = { summary: 'A screen.', criteria: [{ id: 'C1', text: 'x' }], contract: 'none', surfaces: [], risks: [], assumptions: [], coherence: o.coherence || [], questions: [], size: 'S' };
    s.flow.features.phase(f, 'framing');
    await (s.flow as unknown as { onLeadEnd: (r: unknown, f: Feature) => Promise<void> }).onLeadEnd(
      { id: 'lead-1', projectId: s.project.id, status: 'done', meta: { role: 'lead', featureId: f.id }, pending: new Map(), mcpDown: o.mcpDown, events: [{ kind: 'text', text: 'The plan.\n```cohorte-plan\n' + JSON.stringify(plan) + '\n```' }] }, f);
    return s.flow.features.get(s.project.id, f.id)!.plan?.coherence;
  };
  const wire = (f: Feature, o: { tools: string; mcp: string; files: string }): void => {
    const wt = f.worktree as string;
    write(path.join(wt, '.claude', 'profile.json'), PROFILE(o.tools));
    write(path.join(wt, '.mcp.json'), o.mcp);
    write(path.join(wt, 'specs', `${f.id}.md`), SPEC(f.id, o.files));
  };
  const LINK = '[https://www.figma.com/design/abc/App?node-id=1-2]';

  it('the incident: figma enabled, .mcp.json holds only serena, the agent lists the connector\'s tools', async () => {
    const s = setup();
    try {
      const f = s.feature('d1', { spec: 'draft' });
      wire(f, { tools: 'Read mcp__claude_ai_Figma__get_design_context', mcp: '{"mcpServers":{"serena":{}}}', files: LINK });
      const co = await planEnds(s, f, { coherence: ['C3 has no task'] });
      expect(co).toHaveLength(2);
      expect(co![0]).toMatch(/cannot open the design files[\s\S]*no "figma" server in[\s\S]*cohorte sync[\s\S]*claude mcp login figma/);
      expect(co![1]).toBe('C3 has no task');
    } finally { s.done(); }
  });

  it('a spec with a step no background stage may run says so at CP1', async () => {
    const s = setup();
    try {
      const f = s.feature('d0', { spec: 'draft' });
      const file = path.join(f.worktree as string, 'specs', 'd0.md');
      write(file, `${SPEC('d0', '[]')}\n## 6. Surface tasks\n### lead\n1. Commit and push \`feat/d0\`.\n2. Run \`gh workflow run ci.yml\`.\n`);
      const co = await planEnds(s, f, { coherence: ['C3 has no task'] });
      expect(co).toHaveLength(2); expect(co![1]).toMatch(/asks a stage to commit, push or start a CI workflow[\s\S]*pr-checks/);
      write(file, SPEC('d0', '[]'));
      expect(await planEnds(s, f)).toEqual([]);
    } finally { s.done(); }
  });

  it('the server is in the file but the agent lists tools no run loads', async () => {
    const s = setup();
    try {
      const f = s.feature('d2', { spec: 'draft' });
      wire(f, { tools: 'Read mcp__claude_ai_Figma__get_design_context', mcp: FIGMA, files: LINK });
      expect((await planEnds(s, f))![0]).toMatch(/frontend agent lists no tool of the "figma" server[\s\S]*\/cohorte-update/);
    } finally { s.done(); }
  });

  it('all wired, but the lead\'s own run started without the server (not signed in): CP1 gives the login command', async () => {
    const s = setup();
    try {
      const f = s.feature('d3', { spec: 'draft' });
      wire(f, { tools: 'Read mcp__figma__get_design_context', mcp: FIGMA, files: LINK });
      expect((await planEnds(s, f, { mcpDown: [{ name: 'figma', status: 'needs-auth' }] }))![0]).toMatch(/did not connect[\s\S]*needs-auth[\s\S]*claude mcp login figma/);
      expect(await planEnds(s, f, { mcpDown: [{ name: 'serena', status: 'failed' }] })).toEqual([]); // another server's trouble is not design's
    } finally { s.done(); }
  });

  it('the stages whose agents open designs (build, fix) are told, in their own prompt, whether their run can open them', () => {
    const s = setup();
    try {
      const f = s.feature('d8');
      wire(f, { tools: 'Read mcp__claude_ai_Figma__get_design_context', mcp: '{"mcpServers":{"serena":{}}}', files: LINK });
      const promptOf = (st: string): string => {
        let prompt = '';
        write(path.join(s.base, 'claude', 'commands', `cohorte-${st}.md`), `# ${st} $ARGUMENTS\n`);
        (s.flow.runs as unknown as { start: unknown }).start = (o: { prompt: string }) => { prompt = o.prompt; return { id: `real-${f.stages.length}`, startedAt: iso() }; };
        (s.flow as unknown as { trustOf: unknown }).trustOf = () => {};
        (Flow.prototype as unknown as { startStage: (...a: unknown[]) => unknown }).startStage.call(s.flow, s.project, f, st, 'sonnet', f.id, '');
        return prompt;
      };
      expect(promptOf('build')).toMatch(/Design files: NO ACCESS — no "figma" server in/);
      expect(promptOf('fix')).toMatch(/Design files: NO ACCESS/);
      write(path.join(f.worktree as string, '.mcp.json'), FIGMA);
      write(path.join(f.worktree as string, '.claude', 'profile.json'), PROFILE('Read mcp__figma__get_design_context'));
      expect(promptOf('build')).toMatch(/Design files: this run and its subagents open them through the MCP server `figma`/);
      expect(promptOf('review')).not.toMatch(/Design files:/); // it reads the code, not the frames
      expect(promptOf('ship')).not.toMatch(/Design files:/);
    } finally { s.done(); }
  });

  it('says nothing when the stages can open the files, when the spec names none, or when the lead already said it', async () => {
    const s = setup();
    try {
      const ok = s.feature('d4', { spec: 'draft' });
      wire(ok, { tools: 'Read mcp__figma', mcp: FIGMA, files: LINK });
      expect(await planEnds(s, ok)).toEqual([]);
      const none = s.feature('d5', { spec: 'draft' });
      wire(none, { tools: 'Read', mcp: '{"mcpServers":{}}', files: '[]' });
      expect(await planEnds(s, none)).toEqual([]);
      const said = s.feature('d6', { spec: 'draft' });
      wire(said, { tools: 'Read', mcp: '{"mcpServers":{}}', files: LINK });
      expect(await planEnds(s, said, { coherence: ['The design frames cannot be opened by the stages: sign in to figma first.'] })).toHaveLength(1);
      const off = s.feature('d7', { spec: 'draft' }); // design off: a link in a spec is nobody's to open
      write(path.join(off.worktree as string, 'specs', 'd7.md'), SPEC('d7', LINK));
      expect(await planEnds(s, off)).toEqual([]);
    } finally { s.done(); }
  });
});

describe('audit JOURNAL-ID-SUFFIX-COLLISION — a journal is "filed already" only under its own id', () => {
  it('csv-export journaled, then export: export is filed too — once', () => {
    const s = setup();
    try {
      const f = s.feature('export');
      write(path.join(f.worktree as string, 'specs', 'reports', 'export.journal.md'), '## export-R1\n\n- motif: x\n');
      write(path.join(s.proj, 'specs', 'journal', '2026-12-01-csv-export.md'), '## csv-export-R1\n');
      write(path.join(s.proj, 'specs', 'journal', 'processed', '2026-11-02-pdf-export.md'), '## pdf-export-R1\n');
      const dest = Flow.fileJournal(s.proj, f);
      expect(dest).toBe(path.join(s.proj, 'specs', 'journal', `${iso().slice(0, 10)}-export.md`));
      expect(fs.readFileSync(dest as string, 'utf8')).toMatch(/export-R1/);
      expect(Flow.fileJournal(s.proj, f)).toBeNull(); // its own: journaled already
      fs.renameSync(dest as string, path.join(s.proj, 'specs', 'journal', 'processed', path.basename(dest as string)));
      expect(Flow.fileJournal(s.proj, f)).toBeNull(); // …and once /cohorte-learn processed it
    } finally { s.done(); }
  });
});

describe('audit DETAIL-LISTS-MISREAD — the DoD and the assumptions a host reads follow the formats the commands write', () => {
  it('dod: the Definition of Done section only — never the Remediation items (severity first), fixed or open', () => {
    const spec = ['---', 'status: frozen', '---', '# f', '', '## 3. Acceptance criteria', '- [x] C1 the export downloads', '', '## 5. Tasks', '- [ ] api: the endpoint', '',
      '## 9. Definition of Done', '- [x] Each surface\'s tests (TDD) green', '- [ ] The app starts and the feature\'s main flow works · runtime: e2e', '',
      '## Remediation', '- [ ] CRITICAL · apps/api/x.ts:3 · quality · validate the input', '- [x] HIGH · apps/web/y.tsx:9 · a11y · label the button',
      '### Decisions — build', '- [ ] MEDIUM · api · decision · apply "one file" to the format question', ''].join('\n');
    expect(Flow.dodOf(spec)).toEqual([
      { done: true, text: 'C1 the export downloads' },
      { done: true, text: 'Each surface\'s tests (TDD) green' },
      { done: false, text: 'The app starts and the feature\'s main flow works · runtime: e2e' },
    ]);
    // a short spec with no such heading (a patch): its checkboxes, the Remediation still aside
    expect(Flow.dodOf('# p\n- [ ] the crash is gone\n## Remediation\n- [ ] HIGH · a.ts:1 · quality · x\n- [ ] no severity here\n')).toEqual([{ done: false, text: 'the crash is gone' }]);
  });

  it('the DoD whole: under its sub-headings too, however long, and nothing of the sections after it', () => {
    const spec = ['# Export', '## 3. Scope', '- [ ] not a criterion', '### Definition of done', '- [x] C0 ok', '## 9. Acceptance criteria / DoD', '- [x] C1 ok', '### On Windows', '- [ ] C2 opens on Windows', '#### In dark mode', '- [ ] C3 readable',
      '### Remediation', '- [ ] left by a review', '#### Round 2', '- [ ] left again', '## 10. Notes', '- [ ] a note', '### On Windows', '- [ ] another note'].join('\n');
    expect(Flow.dodOf(spec).map((d) => d.text)).toEqual(['C0 ok', 'C1 ok', 'C2 opens on Windows', 'C3 readable']);
    const long = `## DoD\n${Array.from({ length: 60 }, (_, i) => `- [x] C${i + 1} ok`).join('\n')}\n- [ ] C61 open\n- [ ] C62 open\n`;
    expect(Flow.dodOf(long).filter((d) => !d.done).map((d) => d.text)).toEqual(['C61 open', 'C62 open']);
  });

  it('assumptions: the surfaces\' assumptions — not their learnings, the decisions, nor "none"', () => {
    const notes = ['## api · build', 'Assumptions', '- the export is UTF-8', '- none', 'Learnings', '- the test DB needs a seed before each run', '',
      '## web · build', '- Assumptions: the button sits in the toolbar', '- Learnings: vitest needs jsdom here', '',
      '## web · fix 1', '### Assumptions', '- None.', '### Learnings', '- none', '',
      '## worker · build', '- a job per export is enough', '',
      '## Decisions', '- One file or one per month? → one file', ''].join('\n');
    expect(Flow.assumptionsOf(notes)).toEqual(['the export is UTF-8', 'the button sits in the toolbar', 'a job per export is enough']);
  });

  it('detail() returns them', async () => {
    const s = setup();
    try {
      const f = s.feature('d');
      write(path.join(f.worktree as string, 'specs', 'd.md'), '---\nfeature_id: d\nstatus: frozen\n---\n# d\n## 9. Definition of Done\n- [ ] tests green\n## Remediation\n- [ ] HIGH · a.ts:1 · quality · fix it\n');
      write(path.join(f.worktree as string, 'specs', 'reports', 'd.notes.md'), '## api · build\nAssumptions\n- UTF-8\nLearnings\n- none\n## Decisions\n- q → a\n');
      expect(await s.flow.detail(s.project.id, 'd')).toMatchObject({ dod: [{ done: false, text: 'tests green' }], assumptions: ['UTF-8'] });
    } finally { s.done(); }
  });
});

describe('audit take-leaves-orphan-provisioning-record — a take the gate or an existing folder refuses records nothing', () => {
  /** A project whose isolation script exists and whose gate answers `ask` (exit 1) for it. */
  const gated = (s: ReturnType<typeof setup>): void => {
    write(path.join(s.proj, 'scripts', 'new-feature.cjs'), 'process.exitCode = 0;\n');
    write(path.join(s.proj, '.claude', 'hooks', 'cohorte-gate.py'), 'import sys\nprint("the isolation script is asked about")\nsys.exit(1)\n');
  };

  it('the gate asks: nothing is recorded, and the confirmed retry takes the ticket', () => {
    const s = setup();
    try {
      gated(s);
      s.flow.tracker(s.project).create({ title: 'G' }, { id: 'g', status: 'backlog' });
      let asked: (Error & { needsConfirmation?: boolean }) | null = null;
      try { s.flow.take(s.project.id, 'g'); } catch (e) { asked = e as Error; }
      expect(asked).toMatchObject({ needsConfirmation: true });
      expect(s.flow.features.get(s.project.id, 'g')).toBeNull();
      expect(s.flow.tracker(s.project).get('g')!.status).toBe('backlog');
      // the person said yes: the same take, confirmed — before the fix "this ticket is already being worked on"
      const f = s.flow.take(s.project.id, 'g', { confirmed: true });
      expect(f).toMatchObject({ phase: 'provisioning', driver: { pid: process.pid } });
      expect(s.flow.tracker(s.project).get('g')!.status).toBe('framing');
    } finally { s.done(); }
  });

  it('the worktree folder already exists: nothing is recorded — not for a new ticket, not over an abandoned record', () => {
    const s = setup();
    try {
      fs.mkdirSync(`${s.proj}-n`); fs.mkdirSync(`${s.proj}-old`);
      s.flow.tracker(s.project).create({ title: 'N' }, { id: 'n', status: 'backlog' });
      expect(() => s.flow.take(s.project.id, 'n')).toThrow(/already exists/);
      expect(s.flow.features.get(s.project.id, 'n')).toBeNull();
      const old = s.feature('old');
      old.worktree = null; old.stages.push(stage('build'));
      s.flow.features.phase(old, 'abandoned', null, 'left as it was');
      expect(() => s.flow.take(s.project.id, 'old')).toThrow(/already exists/);
      expect(s.flow.features.get(s.project.id, 'old')).toMatchObject({ phase: 'abandoned', error: 'left as it was' });
      expect(s.flow.features.get(s.project.id, 'old')!.epoch).toBeUndefined(); // no new attempt was opened on it
    } finally { s.done(); }
  });

  it('a record an earlier refused take left provisioning (no worktree, no driver) is taken again', () => {
    const s = setup();
    try {
      gated(s);
      s.flow.tracker(s.project).create({ title: 'O' }, { id: 'o', status: 'backlog' });
      s.flow.features.create(s.project.id, 'o', 'O'); // what 1.7.2 left behind
      expect(s.flow.take(s.project.id, 'o', { confirmed: true })).toMatchObject({ phase: 'provisioning', driver: { pid: process.pid } });
      // …but never one that is being provisioned: its job runs in this process
      expect(() => s.flow.take(s.project.id, 'o', { confirmed: true })).toThrow(/already being worked on/);
    } finally { s.done(); }
  });
});

describe('audit orphaned-claude-never-reaped — the agent a dead driver left at work is stopped before the feature resumes', () => {
  /** A stand-in for `claude` that outlives its driver: its own process group, as Runs spawns it. */
  const agent = () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const gone = new Promise<NodeJS.Signals | number | null>((res) => child.on('exit', (code, signal) => res(signal || code)));
    return { child, gone, start: Math.round(Date.now() / 1000) };
  };
  const STOPPED = process.platform === 'win32' ? 1 : 'SIGTERM'; // (Windows: taskkill, no signal)
  /** The run file a driver that died (pid 999999) left: still `running`, its child on record. */
  const orphanRun = (dataDir: string, projectId: string, id: string, featureId: string, role: string, a: { child: { pid?: number }; start: number }, o: Record<string, unknown> = {}): void =>
    write(path.join(dataDir, 'runs', projectId, `${id}.json`), JSON.stringify({ v: 1, id, projectId, cwd: '/', command: '/cohorte-build x', permissionMode: 'default', status: 'running', startedAt: iso(-5000), endedAt: null,
      events: [], pid: 999999, pidStart: 1, meta: { role, stage: role === 'stage' ? 'build' : undefined, featureId }, childPid: a.child.pid, childStart: a.start, ...o }));
  const world = () => {
    const s = setup();
    const dataDir = path.join(s.base, 'data');
    const restart = (): Flow => new Flow({ globalDir: path.join(s.base, 'claude'), runs: new Runs({ bin: '/nonexistent', store: new RunStore(path.join(dataDir, 'runs')) }), jobs: new Jobs(), dataDir, by: 'cli' });
    return { ...s, dataDir, restart };
  };
  const within = <T>(pr: Promise<T>, ms = 5000): Promise<T | 'still alive'> => Promise.race([pr, new Promise<'still alive'>((res) => setTimeout(() => res('still alive'), ms))]);

  it('a build whose driver died: its agent is stopped, then CP2 opens', async () => {
    const w = world(); const a = agent(); let next: Flow | null = null;
    try {
      const f = w.feature('b');
      f.stages.push(stage('build', { status: 'running', runId: 'run-b', endedAt: null }));
      f.currentRunId = 'run-b'; f.driver = { pid: 999999, start: 1, by: 'cli', at: iso() };
      w.flow.features.phase(f, 'autopilot');
      orphanRun(w.dataDir, w.project.id, 'run-b', 'b', 'stage', a);
      next = w.restart(); // recover() runs here
      expect(next.features.get(w.project.id, 'b')).toMatchObject({ phase: 'cp2', driver: null });
      expect(await within(a.gone)).toBe(STOPPED);
    } finally { try { process.kill(-(a.child.pid as number), 'SIGKILL'); } catch { /* stopped, as it should */ } next?.stop(); w.done(); }
  });

  it('a lead whose driver died before CP1: stopped too', async () => {
    const w = world(); const a = agent(); let next: Flow | null = null;
    try {
      const f = w.feature('l');
      f.leadRunId = 'run-l'; f.driver = { pid: 999999, start: 1, by: 'cli', at: iso() };
      w.flow.features.phase(f, 'framing');
      orphanRun(w.dataDir, w.project.id, 'run-l', 'l', 'lead', a, { sessionId: 'sess' });
      next = w.restart();
      expect(next.features.get(w.project.id, 'l')).toMatchObject({ phase: 'framing', driver: null, error: expect.stringMatching(/died mid-turn/) });
      expect(await within(a.gone)).toBe(STOPPED);
    } finally { try { process.kill(-(a.child.pid as number), 'SIGKILL'); } catch { /* stopped */ } next?.stop(); w.done(); }
  });

  it('never the agent of a run a live process drives, nor a pid that names another process now', async () => {
    const w = world(); const live = agent(); const reused = agent(); let next: Flow | null = null;
    try {
      const f = w.feature('k');
      f.stages.push(stage('build', { status: 'running', runId: 'run-dead', endedAt: null }));
      f.currentRunId = 'run-dead'; f.driver = { pid: 999999, start: 1, by: 'cli', at: iso() };
      w.flow.features.phase(f, 'autopilot');
      orphanRun(w.dataDir, w.project.id, 'run-live', 'k', 'stage', live, { pid: process.pid, pidStart: Math.round(Date.now() / 1000 - process.uptime()) }); // written by a process that runs: this one
      orphanRun(w.dataDir, w.project.id, 'run-dead', 'k', 'stage', { child: reused.child, start: reused.start - 3600 }); // same pid, started an hour "later" than on file
      next = w.restart();
      expect(next.features.get(w.project.id, 'k')!.phase).toBe('cp2');
      expect(await within(Promise.race([live.gone, reused.gone]), 800)).toBe('still alive');
    } finally { for (const x of [live, reused]) { try { process.kill(-(x.child.pid as number), 'SIGKILL'); } catch { /* gone */ } } next?.stop(); w.done(); }
  });
});

describe('audit ship-gh-failure-read-as-no-pr — a gh that cannot say is not "no PR"', () => {
  const PR = '[{"number":7,"state":"OPEN","url":"https://example.test/pr/7","title":"feat","isDraft":false,"reviewDecision":null,"statusCheckRollup":[]}]';
  /** A `gh` whose `pr list` gives, call after call, the answers listed in its plan file (the last one repeats): `fail`, `none` or `pr`. */
  const world = (plan: string) => {
    const s = setup();
    const bin = path.join(s.base, 'bin'); const planFile = path.join(s.base, 'gh-plan');
    fs.writeFileSync(planFile, plan);
    standIn(bin, 'gh', `const fs = require('fs'); const plan = ${JSON.stringify(planFile)}; const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('gh version 2'); process.exit(0); }
if (a[0] !== 'pr' || a[1] !== 'list') process.exit(1);
const left = fs.readFileSync(plan, 'utf8').split('\\n').filter(Boolean);
if (left.length > 1) fs.writeFileSync(plan, left.slice(1).join('\\n') + '\\n');
if (left[0] === 'fail') { console.error('HTTP 502: Bad Gateway (https://api.github.com/graphql)'); process.exit(1); }
console.log(left[0] === 'none' ? '[]' : ${JSON.stringify(PR)});`);
    const PATH = process.env.PATH; const retry = Flow.ghRetryMs;
    process.env.PATH = `${bin}${path.delimiter}${PATH}`; Flow.ghRetryMs = [20, 20];
    const f = s.feature('e', { spec: 'shipped' });
    f.stages.push(stage('ship', { runId: 'ship-run' }));
    s.flow.features.phase(f, 'shipping');
    const shipEnds = (): Promise<void> => (s.flow as unknown as { onShipEnd: (p: unknown, f: unknown, r: unknown) => Promise<void> }).onShipEnd(s.flow.project(s.project.id), f, { id: 'ship-run', result: { text: 'PR opened' } });
    const answers = (a: string): void => fs.writeFileSync(planFile, a);
    return { ...s, f, shipEnds, answers, done: () => { process.env.PATH = PATH; Flow.ghRetryMs = retry; s.done(); } };
  };

  it('gh fails once, then lists the PR: the ship is a ship — asked again, never "no PR exists"', async () => {
    const w = world('fail\npr\n');
    try {
      await w.shipEnds();
      expect(w.flow.features.get(w.project.id, 'e')).toMatchObject({ phase: 'pr', checkpoint: null, pr: { number: 7, state: 'OPEN' } });
      expect(w.f.stages.at(-1)).toMatchObject({ stage: 'ship', status: 'done' });
      expect(w.flow.tracker(w.project).get('e')).toMatchObject({ status: 'pr', pr: '#7' });
    } finally { w.done(); }
  });

  it('gh keeps failing: the feature rests at pr, saying the PR could not be read — and the next read that works fills it in', async () => {
    const w = world('fail\n');
    try {
      await w.shipEnds();
      const g = w.flow.features.get(w.project.id, 'e')!;
      expect(g).toMatchObject({ phase: 'pr', checkpoint: null, pr: null, warning: expect.stringMatching(/the PR could not be read: HTTP 502.* — cohorte autopilot e reads it again/) });
      expect(g.stages.at(-1)).toMatchObject({ stage: 'ship', status: 'done' }); // not failed: no second ship is asked for
      expect(w.flow.tracker(w.project).get('e')!.status).toBe('pr');
      w.answers('pr\n');
      await w.flow.checkPR(w.project.id, 'e');
      expect(w.flow.features.get(w.project.id, 'e')).toMatchObject({ phase: 'pr', pr: { number: 7 }, warning: null });
      expect(w.flow.tracker(w.project).get('e')!.pr).toBe('#7');
    } finally { w.done(); }
  });

  it('…or finds that none exists: then, and only then, the ship failed and CP3 asks again (COH-44)', async () => {
    const w = world('fail\n');
    try {
      await w.shipEnds();
      w.answers('none\n');
      await w.flow.checkPR(w.project.id, 'e');
      const g = w.flow.features.get(w.project.id, 'e')!;
      expect(g).toMatchObject({ phase: 'cp3', pr: null, checkpoint: { reason: expect.stringMatching(/no PR exists for feature\/e/) } });
      expect(g.stages.at(-1)).toMatchObject({ stage: 'ship', status: 'failed', note: 'no PR exists for feature/e' });
      expect(w.flow.tracker(w.project).get('e')!.status).toBe('checkpoint');
    } finally { w.done(); }
  });
});

describe('audit park-does-not-stop-jobs — Ctrl-C while the worktree is being created stops it', () => {
  it('park stops the isolation script, the take reads failed, and no lead starts when the script ends', async () => {
    const s = setup();
    try {
      const mark = path.join(s.base, 'script-ran-to-its-end');
      write(path.join(s.proj, 'scripts', 'new-feature.cjs'), `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(mark)}, ''), 6000);\n`); // npm ci, docker compose: minutes in a real project
      s.flow.jobs.onChange = (j) => s.flow.onJob(j); // as the engine wires it
      let lead = false;
      (s.flow as unknown as { startLead: unknown }).startLead = () => { lead = true; };
      s.flow.tracker(s.project).create({ title: 'P' }, { id: 'p', status: 'backlog' });
      expect(s.flow.take(s.project.id, 'p')).toMatchObject({ phase: 'provisioning' });
      const job = s.flow.jobs.find(s.project.id, 'worktree-create', 'p')!;
      await tick(300);
      const parked = await Promise.race([s.flow.park(s.project.id, 'p', 'stopped from the terminal — continue to resume'), tick(3000).then(() => 'still waiting for the script' as const)]);
      expect(parked).toMatchObject({ phase: 'failed', driver: null, error: 'stopped from the terminal while its worktree was being created — cohorte take p starts it again' });
      expect(job.status).toBe('stopped');
      expect(s.flow.leases.holder(s.project.id, 'p')).toBeNull();
      expect(s.flow.active(s.project.id, 'p')).toBe(false);
      await tick(200);
      expect([lead, fs.existsSync(mark)]).toEqual([false, false]);
    } finally { s.flow.jobs.stopAll(true); s.done(); }
  });
});

describe('audit T03-integrity-positive-branches — a record another process rewrote never carries a decision nobody took', () => {
  /** What an agent (or any other process) does: the feature's JSON rewritten on disk; this process then reads it again. */
  const forge = (s: ReturnType<typeof setup>, id: string, patch: (rec: Feature) => void): Feature => {
    const file = path.join(s.base, 'data', 'features', s.project.id, `${id}.json`);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as Feature;
    patch(rec);
    fs.writeFileSync(file, JSON.stringify(rec, null, 1));
    const t = Date.now() / 1000 + 5; fs.utimesSync(file, t, t); // another stamp, whatever the grain of the file system's clock
    return s.flow.features.get(s.project.id, id)!;
  };
  const onDisk = (s: ReturnType<typeof setup>, id: string): Feature => JSON.parse(fs.readFileSync(path.join(s.base, 'data', 'features', s.project.id, `${id}.json`), 'utf8'));
  const pr = { number: 9, url: 'u', state: 'OPEN', checks: 'success' as const };
  const decision = (id: string, by: 'human' | 'decider') => ({ id, at: iso(), runId: '', stage: 'build', question: 'Ship without the migration?', header: 'scope', options: [], chosen: 'yes', by, agreement: null, category: null, source: null, rationale: '', contested: null, confirmed: false });

  it('moved past CP3 from the autopilot or a CP2 — to its PR, to shipping — with no approval on file: flagged, and nothing runs on it', async () => {
    const s = setup();
    try {
      const a = s.feature('a'); a.stages.push(stage('build')); s.flow.features.phase(a, 'autopilot');
      const g = forge(s, 'a', (r) => { r.phase = 'pr'; r.pr = pr; });
      expect(g.integrity?.reason).toBe('changed outside cohorte: it jumped from autopilot to pr without CP3');
      expect(onDisk(s, 'a').integrity?.reason).toMatch(/jumped from autopilot to pr without CP3/); // every other process reads it flagged

      const b = s.feature('b'); b.stages.push(stage('review'));
      s.flow.features.phase(b, 'cp2', { kind: 'cp2', reason: 'paused', openedAt: iso() });
      const h = forge(s, 'b', (r) => { r.phase = 'shipping'; r.checkpoint = null; r.pending = { stage: 'ship', at: iso(), by: 'cli' }; });
      expect(h.integrity?.reason).toMatch(/jumped from cp2 to shipping without CP3; a pending ship with no decision of yours on file/);
      // the drive that would carry the pending ship out refuses, and the autopilot starts nothing on a flagged record
      expect(() => s.flow.resume(s.project.id, 'b')).toThrow(/changed outside cohorte.*nothing runs on it until you act on it yourself/);
      s.flow.features.phase(h, 'autopilot');
      await s.flow.advance(s.project, h);
      expect(s.started).toEqual([]);
      expect(s.flow.leases.holder(s.project.id, 'b')).toBeNull();
    } finally { s.done(); }
  });

  it('…the same moves with the approval on file (a CP3 this process did not see, an adopted shipped spec) are not flagged', () => {
    const s = setup();
    try {
      const a = s.feature('a'); s.flow.features.phase(a, 'autopilot');
      s.flow.human.record(s.project.id, { feature: 'a', kind: 'cp3-approve', by: 'cli' }); // approved at another terminal since
      expect(forge(s, 'a', (r) => { r.phase = 'pr'; r.pr = pr; }).integrity ?? null).toBeNull();

      const b = s.feature('b'); s.flow.features.phase(b, 'abandoned');
      s.flow.human.record(s.project.id, { feature: 'b', kind: 'adopt', by: 'cli' });
      expect(forge(s, 'b', (r) => { r.phase = 'pr'; r.pr = pr; }).integrity ?? null).toBeNull();
      // …an adoption excuses a dead record that reappears at its PR, nothing else
      const c = s.feature('c'); s.flow.features.phase(c, 'autopilot');
      s.flow.human.record(s.project.id, { feature: 'c', kind: 'adopt', by: 'cli' });
      expect(forge(s, 'c', (r) => { r.phase = 'pr'; r.pr = pr; }).integrity?.reason).toMatch(/jumped from autopilot to pr without CP3/);
    } finally { s.done(); }
  });

  it('CP3 → shipping with no ship approval since that CP3 opened: flagged; with it: not', () => {
    const s = setup();
    try {
      for (const id of ['a', 'b']) {
        const f = s.feature(id);
        if (id === 'a') s.flow.human.record(s.project.id, { feature: id, kind: 'cp3-approve', by: 'cli' }); // an approval of an earlier CP3
        s.flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso(id === 'a' ? 60000 : 0) });
      }
      expect(forge(s, 'a', (r) => { r.phase = 'shipping'; r.checkpoint = null; }).integrity?.reason).toBe('changed outside cohorte: it moved from CP3 to shipping with no ship approval on file');
      s.flow.human.record(s.project.id, { feature: 'b', kind: 'cp3-approve', by: 'cli' });
      expect(forge(s, 'b', (r) => { r.phase = 'shipping'; r.checkpoint = null; }).integrity ?? null).toBeNull();
    } finally { s.done(); }
  });

  it('pr → merging with no merge decision on file: flagged; decided at another terminal: not', () => {
    const s = setup();
    try {
      for (const id of ['a', 'b']) { const f = s.feature(id); f.pr = pr; s.flow.features.phase(f, 'pr'); }
      const g = forge(s, 'a', (r) => { r.phase = 'merging'; });
      expect(g.integrity?.reason).toBe('changed outside cohorte: it moved to merging with no merge decision on file');
      s.flow.human.record(s.project.id, { feature: 'b', kind: 'merge', by: 'cli' });
      expect(forge(s, 'b', (r) => { r.phase = 'merging'; }).integrity ?? null).toBeNull();
    } finally { s.done(); }
  });

  it('a decision written as the person\'s own, which they never gave: flagged — the decider\'s, or one they did give, is not', () => {
    const s = setup();
    try {
      for (const id of ['a', 'b', 'c']) { const f = s.feature(id); s.flow.features.phase(f, 'autopilot'); }
      const g = forge(s, 'a', (r) => { r.decisions.push(decision('d-forged', 'human')); });
      expect(g.integrity?.reason).toBe('changed outside cohorte: "Ship without the migration?" is recorded as your answer, but you did not give it');
      expect(forge(s, 'b', (r) => { r.decisions.push(decision('d-decider', 'decider')); }).integrity ?? null).toBeNull();
      s.flow.human.record(s.project.id, { feature: 'c', kind: 'answer', by: 'cli', ref: 'd-given' }); // answered at another terminal
      expect(forge(s, 'c', (r) => { r.decisions.push(decision('d-given', 'human')); }).integrity ?? null).toBeNull();
      // one said to be typed by them, which keeps it off the list they sign off at CP3
      const t = s.feature('t'); s.flow.features.phase(t, 'autopilot');
      expect(forge(s, 't', (r) => { r.decisions.push({ ...decision('d-typed', 'decider'), by: 'remote', typed: true }); }).integrity?.reason).toMatch(/you did not give it/);
      // an answer on file for another decision does not cover this one
      expect(forge(s, 'c', (r) => { r.decisions.push(decision('d-other', 'human')); }).integrity?.reason).toMatch(/you did not give it/);
    } finally { s.done(); }
  });

  it('a person who answers the flagged feature clears the flag (they looked); an observer flags nothing', () => {
    const s = setup();
    try {
      const a = s.feature('a'); s.flow.features.phase(a, 'cp2', { kind: 'cp2', reason: 'paused', openedAt: iso() });
      const g = forge(s, 'a', (r) => { r.decisions.push(decision('d-forged', 'human')); });
      expect(g.integrity).toBeTruthy();
      s.flow.checkpoint(s.project.id, 'a', { action: 'abandon' });
      expect(s.flow.features.get(s.project.id, 'a')).toMatchObject({ phase: 'abandoned', integrity: null });

      const b = s.feature('b'); b.pr = pr; s.flow.features.phase(b, 'pr');
      const watcher = new Flow({ globalDir: path.join(s.base, 'claude'), runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(s.base, 'data'), by: 'cli', readOnly: true });
      try {
        watcher.features.get(s.project.id, 'b');
        const file = path.join(s.base, 'data', 'features', s.project.id, 'b.json');
        const rec = JSON.parse(fs.readFileSync(file, 'utf8')); rec.phase = 'merging';
        fs.writeFileSync(file, JSON.stringify(rec)); const t = Date.now() / 1000 + 5; fs.utimesSync(file, t, t);
        expect(watcher.features.get(s.project.id, 'b')).toMatchObject({ phase: 'merging' });
        expect(onDisk(s, 'b').integrity ?? null).toBeNull();       // `cohorte watch`, `--status` write nothing
        expect(s.flow.features.get(s.project.id, 'b')!.integrity?.reason).toMatch(/no merge decision on file/); // the next driver to read it does
      } finally { watcher.stop(); }
    } finally { s.done(); }
  });
});

describe('audit T06-pending-resume-branches — what a detached decision left pending is started by the drive, once, and only if a person decided it', () => {
  it('CP2 correct --detach: the fix runs in the drive, with the correction; CP3 correct too', () => {
    const s = setup();
    try {
      const f = s.feature('a'); f.stages.push(stage('review'));
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: '3 fix rounds and the review still blocks', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'a', { action: 'correct', text: 'require the\nadmin role', defer: true });
      expect(f).toMatchObject({ phase: 'autopilot', checkpoint: null, pending: { stage: 'fix', decision: 'cp2-correct', input: 'a require the admin role' } });
      expect(s.started).toEqual([]); // nothing runs in the terminal that typed it
      const g = s.flow.resume(s.project.id, 'a');
      expect(s.started).toEqual([expect.objectContaining({ id: 'a', stage: 'fix', args: 'a require the admin role', note: 'correction from the developer at CP2' })]);
      expect(g).toMatchObject({ phase: 'autopilot', pending: null });
      expect(g.integrity ?? null).toBeNull();
      s.flow.resume(s.project.id, 'a'); // a second drive: nothing left to start
      expect(s.started).toHaveLength(1);

      const c = s.feature('c'); c.stages.push(stage('verify'));
      s.flow.features.phase(c, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'c', { action: 'correct', text: 'rename the button', defer: true });
      expect(c).toMatchObject({ phase: 'autopilot', pending: { stage: 'fix', decision: 'cp3-correct' } });
      s.flow.resume(s.project.id, 'c');
      expect(s.started[1]).toMatchObject({ id: 'c', stage: 'fix', args: 'c rename the button', note: 'correction from the developer at CP3' });
      expect(c.pending).toBeNull();
    } finally { s.done(); }
  });

  it('CP2 defer --detach (a review not converging): the DEFER-REST review runs in the drive', () => {
    const s = setup();
    try {
      const f = s.feature('d'); f.rounds = 3; f.stages.push(stage('review'));
      s.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the review is not converging', openedAt: iso(), cause: 'not-converging' });
      s.flow.checkpoint(s.project.id, 'd', { action: 'defer', defer: true });
      expect(f).toMatchObject({ phase: 'autopilot', pending: { stage: 'review', decision: 'cp2-defer' } });
      const input = f.pending!.input;
      expect(input).toMatch(/DEFER-REST/);
      s.flow.resume(s.project.id, 'd');
      expect(s.started).toEqual([expect.objectContaining({ id: 'd', stage: 'review', args: input })]);
      expect(s.flow.features.get(s.project.id, 'd')).toMatchObject({ phase: 'autopilot', pending: null });
    } finally { s.done(); }
  });

  it('a pending fix, review or merge with no decision of the person on file is not started: flagged, 409', () => {
    const s = setup();
    try {
      for (const st of ['fix', 'review', 'merge'] as const) {
        const f = s.feature(st);
        if (st === 'merge') f.pr = { number: 9, url: 'u', state: 'OPEN', checks: 'success' };
        // as an agent would write it: the stage, and the decision it claims
        f.pending = { stage: st, at: iso(), by: 'cli', ...(st === 'merge' ? {} : { decision: st === 'fix' ? 'cp2-correct' : 'cp2-defer', input: `${st} do it` }) };
        s.flow.features.phase(f, st === 'merge' ? 'merging' : 'autopilot');
        expect(() => s.flow.resume(s.project.id, st)).toThrow(new RegExp(`a pending ${st} with no decision of yours on file`));
        const g = s.flow.features.get(s.project.id, st)!;
        expect(g.integrity?.reason).toBe(`changed outside cohorte: a pending ${st} with no decision of yours on file`);
        expect(g.pending).toMatchObject({ stage: st }); // kept: what was forged stays visible
        expect(s.flow.leases.holder(s.project.id, st)).toBeNull();
        expect(s.flow.jobs.find(s.project.id, 'merge', st)).toBeNull();
      }
      expect(s.started).toEqual([]);
    } finally { s.done(); }
  });

  it('merge --detach: the drive starts `gh pr merge` on the decision on file — the PR\'s number, the project\'s merge method', async () => {
    const s = setup();
    const GH = process.env.COHORTE_GH_BIN;
    const argsFile = path.join(s.base, 'gh-args');
    process.env.COHORTE_GH_BIN = standIn(path.join(s.base, 'bin'), 'gh', `require('fs').writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join('\\n') + '\\n');`);
    try {
      const f = s.feature('m'); f.pr = { number: 31, url: 'u', state: 'OPEN', checks: 'success' };
      s.flow.features.phase(f, 'pr');
      s.flow.settings.set(s.project.id, { mergeMethod: 'rebase' });
      expect(s.flow.merge(s.project.id, 'm', { defer: true })).toBeNull();
      expect(f).toMatchObject({ phase: 'merging', pending: { stage: 'merge' } });
      expect(s.flow.jobs.find(s.project.id, 'merge', 'm')).toBeNull(); // not in the terminal that decided it
      const g = s.flow.resume(s.project.id, 'm');
      const job = s.flow.jobs.find(s.project.id, 'merge', 'm');
      expect(job).toMatchObject({ kind: 'merge', tag: 'm' });
      expect(g).toMatchObject({ phase: 'merging', pending: null, driver: { pid: process.pid } });
      for (let i = 0; i < 200 && s.flow.jobs.find(s.project.id, 'merge', 'm'); i += 1) await tick(25);
      expect(fs.readFileSync(argsFile, 'utf8').trim().split('\n')).toEqual(['pr', 'merge', '31', '--rebase']);
    } finally { if (GH === undefined) delete process.env.COHORTE_GH_BIN; else process.env.COHORTE_GH_BIN = GH; s.done(); }
  });
});

describe('1.17.0 — at the merge, what the PR\'s checks proved is ticked in its description', () => {
  it('the spec says which; a forge that refuses does not hold the closing back', async () => {
    const s = setup(); const PATH = process.env.PATH;
    const sent = path.join(s.base, 'sent.md');
    standIn(path.join(s.base, 'gh-bin'), 'gh', `const fs = require('fs'); const a = process.argv.slice(2);
      if (a[1] === 'view') { process.stdout.write(JSON.stringify({ body: '- [ ] It passes on Windows\\n- [ ] It fits in 720 px\\n', statusCheckRollup: [{ conclusion: 'SUCCESS' }] })); }
      else if (a[1] === 'edit') { fs.copyFileSync(a[a.indexOf('--body-file') + 1], ${JSON.stringify(sent)}); process.exit(1); }`);
    process.env.PATH = `${path.join(s.base, 'gh-bin')}${path.delimiter}${PATH}`;
    try {
      const f = s.feature('m'); f.pr = { number: 31, url: 'u', state: 'OPEN', checks: 'success' };
      s.flow.features.phase(f, 'pr');
      fs.mkdirSync(path.join(f.worktree!, 'specs'), { recursive: true });
      fs.writeFileSync(path.join(f.worktree!, 'specs', 'm.md'), '# M\n\n## 9. Acceptance criteria\n\n- [ ] It passes on Windows · pr-checks\n- [ ] It fits in 720 px\n');
      await (s.flow as unknown as { onMerged(p: unknown, f: unknown): Promise<void> }).onMerged(s.project, f);
      expect(fs.readFileSync(sent, 'utf8')).toBe('- [x] It passes on Windows — proven: every check of this PR passed\n- [ ] It fits in 720 px\n');
      expect(f).toMatchObject({ phase: 'closing', pr: { state: 'MERGED' } });
    } finally { process.env.PATH = PATH; s.done(); }
  });
});

describe('audit T11-recover-branches — what a restart leaves alone, and what it does not', () => {
  const dead = () => ({ pid: 999999, start: 1, by: 'cli' as const, at: iso() }); // a driver that is gone

  it('a step decided a moment ago, whose background drive is starting: left as it is by any other process that starts', () => {
    const s = setup();
    try {
      const a = s.feature('a'); a.stages.push(stage('verify'));
      s.flow.features.phase(a, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'a', { action: 'approve', defer: true });   // CP3 approve --detach
      const m = s.feature('m'); m.pr = { number: 9, url: 'u', state: 'OPEN', checks: 'success' };
      s.flow.features.phase(m, 'pr');
      s.flow.merge(s.project.id, 'm', { defer: true });                            // merge --detach
      const c = s.feature('c'); c.stages.push(stage('build', { status: 'stopped' }));
      s.flow.features.phase(c, 'cp2', { kind: 'cp2', reason: 'paused', openedAt: iso() });
      s.flow.checkpoint(s.project.id, 'c', { action: 'continue', defer: true });   // CP2 continue --detach
      s.flow.stop();
      const next = s.make(); // another cohorte process starts (a host, a second terminal): recover() runs here
      try {
        expect(next.features.get(s.project.id, 'a')).toMatchObject({ phase: 'shipping', checkpoint: null, pending: { stage: 'ship' } });
        expect(next.features.get(s.project.id, 'm')).toMatchObject({ phase: 'merging', checkpoint: null, pending: { stage: 'merge' } });
        expect(next.features.get(s.project.id, 'c')).toMatchObject({ phase: 'autopilot', checkpoint: null, pending: { stage: 'advance' } });
        for (const id of ['a', 'm', 'c']) expect(next.leases.holder(s.project.id, id)).toBeNull(); // free for the drive that comes up
      } finally { next.stop(); }
    } finally { s.done(); }
  });

  it('…a pending step older than that with no decision of the person on file is not kept: CP2', () => {
    const s = setup();
    try {
      const f = s.feature('x'); f.stages.push(stage('verify'));
      f.pending = { stage: 'ship', at: iso(-300000), by: 'cli' }; // nobody approved it
      s.flow.features.phase(f, 'shipping');
      s.flow.stop();
      const next = s.make();
      try {
        const g = next.features.get(s.project.id, 'x')!;
        expect(g).toMatchObject({ phase: 'cp2', checkpoint: { kind: 'cp2', reason: expect.stringMatching(/cohorte restarted/) } });
        expect(g.pending).toBeNull();
      } finally { next.stop(); }
    } finally { s.done(); }
  });

  it('a feature a live process drives (it holds the lease) is left alone: no CP2, its stage still running', async () => {
    const s = setup();
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      await tick(200);
      const start = startOf(holder.pid as number);
      const f = s.feature('l'); f.stages.push(stage('build', { status: 'running', endedAt: null }));
      f.currentRunId = f.stages[0].runId;
      f.driver = { pid: holder.pid as number, start: start as number, by: 'cli', at: iso() };
      s.flow.features.phase(f, 'autopilot');
      write(path.join(s.base, 'data', 'leases', s.project.id, 'l.lock'), JSON.stringify({ pid: holder.pid, start, by: 'cli', at: iso(), token: 'held' }));
      const p = s.feature('p'); p.driver = { ...f.driver }; // …and one it is provisioning
      s.flow.features.save(p);
      write(path.join(s.base, 'data', 'leases', s.project.id, 'p.lock'), JSON.stringify({ pid: holder.pid, start, by: 'cli', at: iso(), token: 'held' }));
      s.flow.stop();
      const next = s.make();
      try {
        const g = next.features.get(s.project.id, 'l')!;
        expect(g).toMatchObject({ phase: 'autopilot', checkpoint: null, driver: { pid: holder.pid } });
        expect(g.stages[0].status).toBe('running');
        expect(next.leases.holder(s.project.id, 'l')).toMatchObject({ pid: holder.pid, token: 'held' }); // not taken from it
        expect(next.features.get(s.project.id, 'p')).toMatchObject({ phase: 'provisioning', error: null });
      } finally { next.stop(); }
      // the same records once that process is gone: the stage is stopped and CP2 opens; the take is said failed
      holder.kill('SIGKILL');
      await new Promise((r) => holder.once('exit', r));
      const after = s.make();
      try {
        const g = after.features.get(s.project.id, 'l')!;
        expect(g).toMatchObject({ phase: 'cp2', driver: null, currentRunId: null, checkpoint: { reason: 'cohorte restarted while this feature was running — continue to resume' } });
        expect(g.stages[0].status).toBe('stopped');
        expect(after.leases.holder(s.project.id, 'l')).toBeNull();
        expect(after.features.get(s.project.id, 'p')).toMatchObject({ phase: 'failed' });
      } finally { after.stop(); }
    } finally { holder.kill('SIGKILL'); s.done(); }
  });

  it('the process died before the lead could start (provisioning, or framing with no conversation): failed, with the command that takes it again', () => {
    const s = setup();
    try {
      const a = s.feature('a'); a.driver = dead(); s.flow.features.save(a);                      // its worktree was being created
      const b = s.feature('b'); b.driver = dead(); b.leadRunId = 'never-started'; s.flow.features.phase(b, 'framing'); // the lead had no session yet
      const c = s.feature('c'); s.flow.features.save(c);                                        // no driver on record: nobody died on it
      s.flow.stop();
      const next = s.make();
      try {
        for (const id of ['a', 'b']) {
          const g = next.features.get(s.project.id, id)!;
          expect(g).toMatchObject({ phase: 'failed', driver: null, error: `the process died before the lead could start — cohorte take ${id} starts it again` });
          expect(next.lostDriver(g)).toBeNull();
          expect(next.leases.holder(s.project.id, id)).toBeNull();
        }
        expect(next.features.get(s.project.id, 'c')).toMatchObject({ phase: 'provisioning', error: null });
      } finally { next.stop(); }
    } finally { s.done(); }
  });
});

describe('yieldStage — a detached drive leaves the next stage to a fresh process (cohorte was updated under it)', () => {
  it('advance() starts nothing while the drive yields: the feature stays in the autopilot, free; the next advance starts the stage', async () => {
    const s = setup();
    try {
      const f = s.feature('yield');
      const rep = reports(f.worktree as string, 'yield');
      rep('readiness', { verdict: 'READY' }); rep('build', { surfaces: { api: 'ok' }, dead: [] });
      f.stages.push(stage('build')); f.reservationsAck = true;
      s.flow.features.phase(f, 'autopilot');
      const asked: string[] = [];
      s.flow.yieldStage = (pid, id) => { asked.push(`${pid}/${id}`); return true; };
      await s.flow.advance(s.project, f);
      const g = s.flow.features.get(s.project.id, 'yield') as Feature;
      expect(asked).toEqual([`${s.project.id}/yield`]);
      expect(s.started).toEqual([]);
      expect(g).toMatchObject({ phase: 'autopilot', checkpoint: null });
      expect(typeof g.yielded?.at).toBe('string');
      expect(g.stages.map((x) => x.status)).toEqual(['done']); // the stage that ended is as it ended
      expect(s.flow.leases.holder(s.project.id, 'yield')).toBeNull();
      expect(s.flow.active(s.project.id, 'yield')).toBe(false);
      // the process that takes it over (or this one, when the new version would not start) starts the stage
      s.flow.yieldStage = null;
      await s.flow.advance(s.project, g);
      expect(s.started.map((x) => x.stage)).toEqual(['review']);
      expect((s.flow.features.get(s.project.id, 'yield') as Feature).yielded).toBeNull();
    } finally { s.done(); }
  });

  it('the process that takes it over does not read a dead driver in that idle autopilot — for two minutes; after them, CP2 as after any restart', async () => {
    const s = setup();
    try {
      const f = s.feature('heir');
      f.stages.push(stage('build'));
      s.flow.features.phase(f, 'autopilot');
      s.flow.yieldStage = () => true;
      await s.flow.advance(s.project, f);
      const next = s.make(); // the fresh drive: its engine recovers what dead drivers left
      try {
        expect(next.features.get(s.project.id, 'heir')).toMatchObject({ phase: 'autopilot', checkpoint: null });
        const g = next.features.get(s.project.id, 'heir') as Feature;
        g.yielded = { at: iso(-180000) }; next.features.save(g);
      } finally { next.stop(); }
      const late = s.make(); // nobody took it: it is not left there for ever
      try { expect(late.features.get(s.project.id, 'heir')).toMatchObject({ phase: 'cp2', checkpoint: { kind: 'cp2' } }); } finally { late.stop(); }
    } finally { s.done(); }
  });
});

describe('the lead reads the main checkout — PRODUCT.md, the profile, specs/ — and writes nothing in it', () => {
  it('a new lead and one resumed from an earlier version both get the folder; the worktree\'s own PRODUCT.md comes first', () => {
    const s = setup();
    try {
      const t = s.flow.tracker(s.project).create({ title: 'Export', type: 'feature' });
      const f = s.feature(t.id);
      const started: { prompt: string; addDirs?: unknown }[] = [];
      write(path.join(s.base, 'claude', 'commands', 'cohorte-plan.md'), '# plan $ARGUMENTS\n');
      const runs = s.flow.runs as unknown as { start: unknown; reply: unknown; get: unknown };
      runs.start = (o: { prompt: string }) => { started.push(o); return { id: 'lead-1', startedAt: iso() }; };
      const on = s.flow as unknown as { trustOf: unknown; syncBeforeLead: unknown; startLead: (...a: unknown[]) => void };
      on.trustOf = () => {}; on.syncBeforeLead = () => {};
      write(path.join(s.project.root, 'PRODUCT.md'), '# main\n');
      on.startLead(s.project, f);
      expect(started[0].addDirs).toEqual([{ dir: s.project.root, write: [] }]);
      expect(started[0].prompt).toContain(`Product map: ${path.join(s.project.root, 'PRODUCT.md')}`);
      write(path.join(f.worktree as string, 'PRODUCT.md'), '# mine\n');
      on.startLead(s.project, f);
      expect(started[1].prompt).toContain(`Product map: ${path.join(f.worktree as string, 'PRODUCT.md')}`);

      const old = { id: 'lead-1', status: 'done', meta: { role: 'lead' } } as { addDirs?: unknown };
      runs.get = () => old; runs.reply = () => null;
      s.flow.replyLead(s.project.id, f.id, 'go on');
      expect(old.addDirs).toEqual([{ dir: s.project.root, write: [] }]);
    } finally { s.done(); }
  });
});
