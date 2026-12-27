// COH-41: an approved ship that did not finish resumes ship — no CP2 detour, no second CP3. In process, no `claude`.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import type { StageRecord } from '../shared/api';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

const iso = (dt: number) => new Date(Date.now() + dt).toISOString();
const stage = (s: string, o: Partial<StageRecord>): StageRecord => ({ stage: s, runId: `${s}-${Math.random()}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(-60000), endedAt: iso(-30000), ...o });

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-ship-'));
  const globalDir = path.join(base, 'claude'); const proj = path.join(base, 'proj');
  fs.mkdirSync(globalDir, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
  const { project } = registry.add(globalDir, proj);
  const dataDir = path.join(base, 'data');
  const make = () => new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir, by: 'cli' });
  return { base, project, make };
}

/** A feature shipping after a CP3 approval (or none), its ship stage left running by a process that died. */
function shipping(flow: Flow, projectId: string, id: string, approved: boolean) {
  const f = flow.features.create(projectId, id, id.toUpperCase());
  if (approved) flow.human.record(projectId, { feature: id, kind: 'cp3-approve', by: 'cli' });
  f.stages.push(stage('verify', {}), stage('ship', { status: 'running', startedAt: iso(0), endedAt: null }));
  f.driver = { pid: 999999, start: 1, by: 'cli', at: iso(0) }; // gone
  flow.features.phase(f, 'shipping');
}

describe('COH-41 — ship survives the terminal that approved it', () => {
  it('a restart resumes an approved ship: pending ship, no CP2, no new CP3', () => {
    const { base, project, make } = setup();
    const first = make();
    try {
      shipping(first, project.id, 'a', true);
      shipping(first, project.id, 'b', false);
      first.stop();
      const next = make(); // recover() runs here
      try {
        const a = next.features.get(project.id, 'a')!;
        expect(a.phase).toBe('shipping');
        expect(a.checkpoint).toBeNull();
        expect(a.pending?.stage).toBe('ship');
        expect(a.stages.at(-1)?.status).toBe('stopped');
        expect(a.driver).toBeNull();
        expect(a.integrity).toBeFalsy();
        // with no approval on file, it is not shipped on a guess: CP2 as before
        expect(next.features.get(project.id, 'b')?.phase).toBe('cp2');
      } finally { next.stop(); }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('an approval older than the stage before the ship is not this ship\'s', () => {
    const { base, project, make } = setup();
    const flow = make();
    try {
      flow.human.record(project.id, { feature: 'c', kind: 'cp3-approve', by: 'cli' });
      const f = flow.features.create(project.id, 'c', 'C');
      f.stages.push(stage('fix', { startedAt: iso(1000), endedAt: iso(5000) }), stage('ship', { status: 'stopped', startedAt: iso(60000), endedAt: null }));
      flow.features.save(f);
      expect(flow.shipApproval(f)).toBeNull();
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('park() during an approved ship keeps it approved and pending (a question nobody can answer here)', async () => {
    const { base, project, make } = setup();
    const flow = make();
    try {
      shipping(flow, project.id, 'd', true);
      const f = flow.features.get(project.id, 'd')!;
      f.driver = null; flow.features.save(f);
      const g = await flow.park(project.id, 'd', 'ship asked a question with no terminal to answer it');
      expect(g.phase).toBe('shipping');
      expect(g.checkpoint).toBeNull();
      expect(g.pending?.stage).toBe('ship');
      // the pending ship is backed by the person's approval: resume() would start it, not flag it
      expect(flow.human.has(project.id, 'd', 'cp3-approve', { since: g.pending!.at })).toBe(true);
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });
});

describe('COH-44 — a ship with no PR is not a PR', () => {
  it('the ship run said done but gh finds no PR for the branch: stage failed, CP3 with the cause, tracker untouched', async () => {
    const { base, project, make } = setup();
    const bin = path.join(base, 'bin');
    fs.mkdirSync(bin);
    // a gh that knows no PR (`pr list` → [], `pr view` → not found)
    standIn(bin, 'gh', `const a = process.argv.slice(2).join(' ');
if (a.startsWith('--version')) console.log('gh version 2'); else if (a.startsWith('pr list')) console.log('[]'); else { console.error('no pull requests found'); process.exitCode = 1; }`);
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
    const flow = make();
    try {
      const wt = path.join(base, 'wt');
      fs.mkdirSync(path.join(wt, 'specs'), { recursive: true });
      fs.writeFileSync(path.join(wt, 'specs', 'e.md'), '---\nfeature_id: e\nstatus: shipped\n---\n# e\n');
      const f = flow.features.create(project.id, 'e', 'E');
      f.worktree = wt; f.branch = 'feature/e';
      f.stages.push(stage('ship', { runId: 'ship-run', status: 'done' }));
      flow.features.phase(f, 'shipping');
      const p = flow.project(project.id);
      await (flow as unknown as { onShipEnd: (p: unknown, f: unknown, r: unknown) => Promise<void> }).onShipEnd(p, flow.features.get(project.id, 'e'), { id: 'ship-run', result: { text: 'PR opened' } });
      const g = flow.features.get(project.id, 'e')!;
      expect(g.phase).toBe('cp3');
      expect(g.checkpoint?.reason).toMatch(/no PR exists for feature\/e/);
      expect(g.pr ?? null).toBeNull();
      expect(g.stages.at(-1)?.status).toBe('failed');
    } finally { process.env.PATH = PATH; flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });
});
