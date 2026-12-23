// The flow's state machine, where an audit found it wrong (each case names its finding). In process, no `claude`:
// the stages the flow starts are recorded instead of spawned.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import type { Feature } from './features';
import type { StageRecord } from '../shared/api';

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
  const done = () => { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); };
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
