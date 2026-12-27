// COH-45: continue after a merge finishes the close-out; the journal never goes under .claude/; a stop answered
// with continue runs again on the same model. In process, no `claude`.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { Flow, shipAllowed } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import { nextStep, type Memory, type Signals } from './next';
import { DEFAULTS } from './settings';
import type { StageRecord } from '../shared/api';

const iso = (dt: number) => new Date(Date.now() + dt).toISOString();
const stage = (s: string, o: Partial<StageRecord>): StageRecord => ({ stage: s, runId: `${s}-${Math.random()}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(-60000), endedAt: iso(-30000), ...o });

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-closing-'));
  const globalDir = path.join(base, 'claude'); const proj = path.join(base, 'proj');
  fs.mkdirSync(globalDir, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
  const { project } = registry.add(globalDir, proj);
  const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(base, 'data'), by: 'cli' });
  // record the stages the flow starts instead of spawning anything
  const started: { stage: string; model: string }[] = [];
  (flow as unknown as { startStage: unknown }).startStage = (_p: unknown, f: { stages: StageRecord[] }, st: string, model: string) => {
    started.push({ stage: st, model });
    f.stages.push(stage(st, { status: 'running', model, runId: `run-${started.length}` }));
    return { id: `run-${started.length}` };
  };
  return { base, proj, project, flow, started };
}

describe('COH-45 — continue after a merge resumes the close-out, never the build path', () => {
  it('a merged feature whose learn stopped on a permission: continue runs learn again, not CP3', () => {
    const { base, project, flow, started } = setup();
    try {
      const wt = path.join(base, 'wt'); fs.mkdirSync(wt);
      const f = flow.features.create(project.id, 'm', 'M');
      f.worktree = wt; f.branch = 'feature/m';
      f.pr = { number: 7, url: 'u', state: 'MERGED', checks: null as never };
      f.stages.push(stage('verify', {}), stage('ship', {}), stage('learn', { status: 'stopped' }));
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'a permission nobody can answer here', openedAt: iso(0) });
      const g = flow.checkpoint(project.id, 'm', { action: 'continue' });
      expect(g.phase).toBe('closing');
      expect(started.map((x) => x.stage)).toEqual(['learn']);
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('learn done, reconcile cut short (no PR state on record): continue closes the feature', () => {
    const { base, project, flow, started } = setup();
    try {
      const f = flow.features.create(project.id, 'r', 'R');
      f.stages.push(stage('learn', {}), stage('reconcile', { status: 'stopped' }));
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'cohorte restarted while this feature was running — continue to resume', openedAt: iso(0) });
      const g = flow.checkpoint(project.id, 'r', { action: 'continue' });
      expect(g.phase).toBe('done');
      expect(started).toEqual([]);
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });
});

describe('COH-45 — the journal is filed by the flow, never under .claude/', () => {
  it('copies specs/reports/<id>.journal.md of the worktree to <main>/specs/journal/<date>-<id>.md, once', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-journal-'));
    try {
      const root = path.join(base, 'main'); const wt = path.join(base, 'wt');
      fs.mkdirSync(path.join(wt, 'specs', 'reports'), { recursive: true });
      fs.writeFileSync(path.join(wt, 'specs', 'reports', 'j.journal.md'), '## j-R1\n\n- motif: x\n');
      const f = { id: 'j', worktree: wt } as never;
      const dest = Flow.fileJournal(root, f);
      expect(dest).toBe(path.join(root, 'specs', 'journal', `${new Date().toISOString().slice(0, 10)}-j.md`));
      expect(fs.readFileSync(dest!, 'utf8')).toMatch(/j-R1/);
      expect(Flow.fileJournal(root, f)).toBeNull(); // journaled already
      expect(fs.existsSync(path.join(root, '.claude'))).toBe(false);
      expect(Flow.fileJournal(root, { id: 'none', worktree: wt } as never)).toBeNull(); // nothing written: nothing filed
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

describe('COH-45 — a stop answered with continue is never escalated', () => {
  const sig: Signals = { pipeline: { stage: 'cohorte-build', status: 'running' } as never, readiness: null, verdict: null, verify: null, buildDead: false };
  const mem = (stages: StageRecord[], failures: Record<string, number> = {}): Memory => ({ rounds: 0, lastBlocking: null, reservationsAck: true, failures, stages });

  it('nextStep: a retried stage keeps its model; a genuine failure still goes one up', () => {
    expect(nextStep('f', sig, mem([stage('build', { status: 'failed', retrySame: true })]), DEFAULTS))
      .toMatchObject({ kind: 'run', stage: 'build', model: 'sonnet' });
    expect(nextStep('f', sig, mem([stage('fix', { status: 'failed', model: 'haiku', retrySame: true, envCause: 'npm ci failed' })]), DEFAULTS))
      .toMatchObject({ kind: 'run', stage: 'fix', model: 'haiku' });
    expect(nextStep('f', sig, mem([stage('build', { status: 'failed' })], { build: 1 }), DEFAULTS))
      .toMatchObject({ kind: 'run', stage: 'build', model: 'opus' });
  });

  it('nextStep: main merged in between does not make the stopped stage a finished one', () => {
    // a real build stopped on a question, answered with continue: `sync` was recorded, and the review ran on a build
    // that never ended — its question, and the answer to it, went to the review
    const sync = stage('sync' as never, { status: 'done', note: 'merged origin/main' });
    const built = { ...sig, pipeline: { stage: 'cohorte-build', status: 'done', stages: [], next: { command: 'cohorte-review', args: 'f', why: '' } } as never };
    expect(nextStep('f', built, mem([stage('build', { status: 'failed', retrySame: true }), sync]), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'build', model: 'sonnet' });
    expect(nextStep('f', built, mem([stage('build', { status: 'stopped' }), sync]), DEFAULTS)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
    expect(nextStep('f', built, mem([stage('build', { status: 'done' }), sync]), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'review' });
    // …but a conflict the developer resolved by hand ends the fix stage that was to resolve it
    const fix = stage('fix', { status: 'failed', retrySame: true, note: 'resolve conflicts — merge origin/main (x merged)' });
    expect(nextStep('f', built, mem([stage('build', { status: 'done' }), fix, { ...sync, note: 'conflicts resolved — the merge is committed' }]), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'review' });
  });

  it('CP2 continue marks the stopped stage even when main was merged in while it waited', () => {
    const { base, project, flow } = setup();
    try {
      const f = flow.features.create(project.id, 'q', 'Q');
      f.stages.push(stage('build', { status: 'stopped' }), stage('sync' as never, { status: 'done', note: 'merged origin/main' }));
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the build asked a question', openedAt: iso(0) });
      flow.checkpoint(project.id, 'q', { action: 'continue' });
      expect(flow.features.get(project.id, 'q')!.stages[0]).toMatchObject({ retrySame: true, status: 'failed' });
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('CP2 continue over a stage stopped on a permission marks it to run again on the same model', async () => {
    const { base, project, flow } = setup();
    try {
      const f = flow.features.create(project.id, 'p', 'P');
      f.stages.push(stage('build', { status: 'stopped' }));
      f.failures = { build: 1 };
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the build asked a permission nobody can answer here', openedAt: iso(0) });
      flow.checkpoint(project.id, 'p', { action: 'continue' });
      const g = flow.features.get(project.id, 'p')!;
      expect(g.stages[0].retrySame).toBe(true);
      expect(g.stages[0].status).toBe('failed');
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });
});

describe('COH-45 — after CP3, ship pushes its own branch and opens its PR without asking', () => {
  it('exact shapes, the feature\'s branch only, never the default branch, never force', () => {
    const a = shipAllowed('feature/tep-5', 'main');
    expect(a).toContain('Bash(gh --version)');
    expect(a).toContain('Bash(gh auth status)');
    expect(a).toContain('Bash(git push -u origin feature/tep-5)');
    expect(a).toContain('Bash(git push origin feature/tep-5)');
    expect(a).toContain('Bash(gh pr create --base main --head feature/tep-5:*)');
    expect(a.some((x) => /git push[^)]*:\*/.test(x) || /--force|main\)$/.test(x))).toBe(false);
    expect(shipAllowed('main', 'main').some((x) => x.includes('push'))).toBe(false);
    expect(shipAllowed('x; rm -rf /', 'main').some((x) => x.includes('push') || x.includes('pr create'))).toBe(false);
    expect(shipAllowed(null, 'main').some((x) => x.includes('push'))).toBe(false);
  });
  it('on Windows the same shapes for the PowerShell tool, and nothing wider', () => {
    const bash = shipAllowed('feature/tep-5', 'main', false);
    expect(bash.every((x) => x.startsWith('Bash('))).toBe(true);
    expect(shipAllowed('feature/tep-5', 'main', true)).toEqual([...bash, ...bash.map((x) => x.replace('Bash(', 'PowerShell('))]);
  });
});
