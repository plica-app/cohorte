// COH-48: open features follow the default branch — a sibling's merge is merged into them (never a rebase), conflicts
// start a targeted fix stage, duplicate migration numbers are renumbered, and CP3 never ships a stale branch.
// Real git repos with a bare "origin"; no `claude` (startStage is recorded, not spawned).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import { featureDiff } from './carry';
import { conflictState, finishMerge, migrationParser, renumberMigrations, reserveMigration, syncWithDefault, mergeJournal, mergeRemediation, commitWork, pushBranch, GIT_BOUNDS } from './basesync';
import type { StageRecord } from '../shared/api';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (f: string, s: string): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const iso = (): string => new Date().toISOString();

/** origin (bare) ← proj (main checkout, on main) ; worktrees of feature branches started from origin/main. */
function repos() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-sync-')));
  const origin = path.join(base, 'origin.git'); const proj = path.join(base, 'proj');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  git(base, 'clone', '-q', origin, proj);
  for (const [k, v] of [['user.email', 't@t.t'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(proj, 'config', k, v);
  git(proj, 'checkout', '-q', '-b', 'main');
  write(path.join(proj, 'PIPELINE.md'), '# p\n');
  write(path.join(proj, 'app.txt'), 'one\ntwo\nthree\n');
  write(path.join(proj, 'migrations', '0001_init.sql'), 'create table a(x int);\n');
  write(path.join(proj, '.gitignore'), 'specs/reports/\n.claude/preflight.ok\n');
  git(proj, 'add', '-A'); git(proj, 'commit', '-q', '-m', 'init'); git(proj, 'push', '-q', '-u', 'origin', 'main');
  const worktree = (id: string): string => {
    const wt = path.join(base, `proj-${id}`);
    git(proj, 'fetch', '-q', 'origin');
    git(proj, 'worktree', 'add', '-q', '--no-track', '-b', `feature/${id}`, wt, 'origin/main');
    return wt;
  };
  /** A sibling's PR merged on the host: main moves on origin. */
  const landOnMain = (files: Record<string, string>, msg = 'sibling'): void => {
    for (const [f, s] of Object.entries(files)) write(path.join(proj, f), s);
    git(proj, 'add', '-A'); git(proj, 'commit', '-q', '-m', msg); git(proj, 'push', '-q', 'origin', 'main');
  };
  return { base, origin, proj, worktree, landOnMain };
}

function flowFor(proj: string, base: string) {
  const globalDir = path.join(base, 'claude'); fs.mkdirSync(globalDir, { recursive: true });
  const { project } = registry.add(globalDir, proj);
  const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(base, 'data'), by: 'cli' });
  const started: { stage: string; args: string }[] = [];
  (flow as unknown as { startStage: unknown }).startStage = (_p: unknown, f: { stages: StageRecord[] }, st: string, model: string, args: string) => {
    started.push({ stage: st, args });
    f.stages.push({ stage: st, runId: `run-${started.length}`, model, status: 'running', costUsd: null, startedAt: iso(), endedAt: null });
    return { id: `run-${started.length}` };
  };
  return { project, flow, started };
}

/** What the engine keeps when a review ends: the diff it read. */
const certify = (f: { worktree?: string | null; reviewed?: unknown }): void => { const wt = f.worktree as string; const d = featureDiff(wt, git(wt, 'merge-base', 'origin/main', 'HEAD'))!; f.reviewed = { base: d.base, digest: d.digest }; };

describe('COH-48 — a sibling merged: every open feature takes the new default branch', () => {
  it('clean: main is merged into the open feature (a merge commit, no rebase), the preflight stamp is dropped', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wtA = r.worktree('a'); const wtB = r.worktree('b');
      write(path.join(wtB, 'b.txt'), 'b\n'); git(wtB, 'add', '-A'); git(wtB, '-c', 'user.email=t@t.t', '-c', 'user.name=T', 'commit', '-q', '-m', 'b work');
      const bHead = git(wtB, 'rev-parse', 'HEAD');
      write(path.join(wtB, 'wip.txt'), 'uncommitted work\n'); // the autopilot's work stays uncommitted until ship
      git(wtB, 'add', 'wip.txt');
      write(path.join(wtB, '.claude', 'preflight.ok'), '1 x y\n');
      const a = flow.features.create(project.id, 'a', 'A'); a.worktree = wtA; a.branch = 'feature/a';
      flow.features.phase(a, 'pr');
      const b = flow.features.create(project.id, 'b', 'B'); b.worktree = wtB; b.branch = 'feature/b';
      flow.features.phase(b, 'cp2', { kind: 'cp2', reason: 'x', openedAt: iso() });
      r.landOnMain({ 'a.txt': 'a\n' }, 'a merged');
      const main = git(r.proj, 'rev-parse', 'HEAD');
      flow.syncSiblings(project, a);
      expect(git(wtB, 'merge-base', '--is-ancestor', main, 'HEAD')).toBe('');
      expect(git(wtB, 'rev-list', '--parents', '-1', 'HEAD').split(' ')).toEqual([git(wtB, 'rev-parse', 'HEAD'), bHead, main]);
      expect(fs.readFileSync(path.join(wtB, 'wip.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('uncommitted work\n'); // core.autocrlf on Windows
      expect(fs.existsSync(path.join(wtB, '.claude', 'preflight.ok'))).toBe(false);
      const g = flow.features.get(project.id, 'b')!;
      expect(g.phase).toBe('cp2');
      expect(g.baseStale).toBeNull();
      expect(started).toEqual([]);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('an open PR gets the merge commit pushed normally (no force)', () => {
    const r = repos();
    try {
      const wt = r.worktree('p');
      write(path.join(wt, 'p.txt'), 'p\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'p');
      git(wt, 'push', '-q', 'origin', 'feature/p');
      r.landOnMain({ 'z.txt': 'z\n' });
      const res = syncWithDefault(wt, 'main', { push: 'feature/p' });
      expect(res).toMatchObject({ status: 'merged', pushed: true });
      expect(git(r.origin, 'rev-parse', 'feature/p')).toBe(git(wt, 'rev-parse', 'HEAD'));
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('a run in flight: the feature is marked stale, merged before its next stage', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('c');
      const before = git(wt, 'rev-parse', 'HEAD');
      const a = flow.features.create(project.id, 'a', 'A');
      const c = flow.features.create(project.id, 'c', 'C'); c.worktree = wt; c.branch = 'feature/c'; c.currentRunId = 'live';
      flow.features.phase(c, 'autopilot');
      (flow.runs as unknown as { get: (id: string) => unknown }).get = (id: string) => (id === 'live' ? { status: 'running' } : undefined);
      r.landOnMain({ 'a.txt': 'a\n' });
      flow.syncSiblings(project, a);
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(before);
      expect(flow.features.get(project.id, 'c')!.baseStale).toMatchObject({ after: 'a' });
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('conflicts: the merge is left in progress with its markers and a targeted fix stage starts instead of a CP2', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('d');
      write(path.join(wt, 'app.txt'), 'one\nTWO from d\nthree\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'd');
      const before = git(wt, 'rev-parse', 'HEAD');
      const a = flow.features.create(project.id, 'a', 'A');
      const d = flow.features.create(project.id, 'd', 'D'); d.worktree = wt; d.branch = 'feature/d';
      flow.features.phase(d, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      write(path.join(wt, 'specs', 'reports', 'd.verify.json'), '{"verdict":"PASS"}');
      r.landOnMain({ 'app.txt': 'one\nTWO from a\nthree\n' });
      flow.syncSiblings(project, a);
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(before); // nothing committed yet: cohorte commits once the markers are gone
      expect(git(wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).not.toBe('');
      expect(fs.readFileSync(path.join(wt, 'app.txt'), 'utf8')).toMatch(/^<<<<<<< /m);
      expect(started).toHaveLength(1);
      expect(started[0].stage).toBe('fix');
      expect(started[0].args).toMatch(/^d resolve conflicts.*merged origin\/main.*keeping BOTH.*regenerate them.*Do not run git.*app\.txt/);
      const g = flow.features.get(project.id, 'd')!;
      expect(g.phase).toBe('autopilot');
      expect(fs.existsSync(path.join(wt, 'specs', 'reports', 'd.verify.json'))).toBe(false); // verify runs again
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('audit sibling-stage-orphaned — a process that drives one ticket never runs a sibling\'s stage', () => {
  const frozen = (wt: string, id: string): void => write(path.join(wt, 'specs', `${id}.md`), `---\nfeature_id: ${id}\nstatus: frozen\n---\n# ${id}\n`);
  /** A sibling resting at CP3 on clean reports, and the merged ticket `a`. */
  const atCp3 = (r: ReturnType<typeof repos>, flow: Flow, projectId: string, id: string, body: string) => {
    const wt = r.worktree(id); frozen(wt, id);
    write(path.join(wt, 'app.txt'), body);
    for (const [k, v] of Object.entries({ readiness: { verdict: 'READY' }, build: { surfaces: { api: 'ok' }, dead: [] }, verdict: { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} }, verify: { verdict: 'PASS' } }))
      write(path.join(wt, 'specs', 'reports', `${id}.${k}.json`), JSON.stringify(v));
    const f = flow.features.create(projectId, id, id.toUpperCase()); f.worktree = wt; f.branch = `feature/${id}`; f.reservationsAck = true;
    f.stages.push({ stage: 'build', runId: 'b', model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso() });
    flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'review and verification are clean — ready to ship', openedAt: iso() });
    return { wt, a: flow.features.create(projectId, 'a', 'A') };
  };

  it('with handOff set (a CLI verb, a detached drive): the sibling is marked and handed over, nothing starts here; its own drive follows', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const { wt, a } = atCp3(r, flow, project.id, 'b', 'one\ntwo\nthree\nfour from b\n');
      const before = git(wt, 'rev-parse', 'HEAD');
      const handed: string[] = [];
      flow.handOff = (_p, id) => { handed.push(id); };
      r.landOnMain({ 'a.txt': 'a\n' }, 'a merged');
      flow.syncSiblings(project, a);
      await new Promise((res) => setTimeout(res, 50));
      let g = flow.features.get(project.id, 'b')!;
      expect(handed).toEqual(['b']);
      expect(started).toEqual([]); // no run of b in the process that closes a
      expect(g.phase).toBe('cp3');
      expect(g.baseStale).toMatchObject({ after: 'a' });
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(before);
      expect(flow.leases.holder(project.id, 'b')).toBeNull(); // free for its own drive

      // b's own drive (bin/flow.js drive → followBase): the default branch is taken there, and the review runs there
      flow.handOff = null;
      flow.followBase(project.id, 'b');
      await new Promise((res) => setTimeout(res, 50));
      g = flow.features.get(project.id, 'b')!;
      expect(git(wt, 'merge-base', '--is-ancestor', git(r.proj, 'rev-parse', 'HEAD'), 'HEAD')).toBe('');
      expect(g.baseStale).toBeNull();
      expect(g.phase).toBe('autopilot');
      expect(started.map((x) => x.stage)).toEqual(['review']);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('…a conflict too: the fix that resolves it starts in the sibling\'s own drive', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const { wt, a } = atCp3(r, flow, project.id, 'c', 'one\nTWO from c\nthree\n');
      git(wt, 'add', 'app.txt'); git(wt, 'commit', '-q', '-m', 'c');
      flow.handOff = () => {};
      r.landOnMain({ 'app.txt': 'one\nTWO from a\nthree\n' }, 'a merged');
      flow.syncSiblings(project, a);
      expect(started).toEqual([]);
      expect(flow.features.get(project.id, 'c')!.phase).toBe('cp3');
      expect(git(wt, 'status', '--porcelain', '--untracked-files=no')).toBe(''); // no merge left in progress by a process that leaves
      flow.followBase(project.id, 'c');
      expect(started.map((x) => x.stage)).toEqual(['fix']);
      expect(flow.features.get(project.id, 'c')!.phase).toBe('autopilot');
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('followBase does nothing on a feature no merge left behind, or one in flight', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const { wt } = atCp3(r, flow, project.id, 'd', 'one\ntwo\nthree\n');
      const before = git(wt, 'rev-parse', 'HEAD');
      r.landOnMain({ 'a.txt': 'a\n' });
      expect(flow.followBase(project.id, 'd').phase).toBe('cp3'); // not marked: left as it is
      const f = flow.features.get(project.id, 'd')!;
      f.baseStale = { at: iso(), after: 'a' };
      flow.features.phase(f, 'shipping'); // its PR is being opened: the default branch is taken before its merge (COH-62)
      flow.followBase(project.id, 'd');
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(before);
      expect(started).toEqual([]);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('audit sibling-conflict-overrides-cp2 — a sibling\'s merge never answers a CP2 for the developer', () => {
  const paused = (r: ReturnType<typeof repos>, flow: Flow, projectId: string, id: string, cp: { reason: string; cause?: 'security' }) => {
    const wt = r.worktree(id);
    write(path.join(wt, 'app.txt'), 'one\nTWO from the feature\nthree\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', id);
    const f = flow.features.create(projectId, id, id.toUpperCase()); f.worktree = wt; f.branch = `feature/${id}`;
    flow.features.phase(f, 'cp2', { kind: 'cp2', openedAt: iso(), ...cp });
    return { a: flow.features.create(projectId, 'a', 'A') };
  };

  it('paused at CP2, then a sibling\'s merge conflicts: still at CP2, no fix stage — the conflict joins the reason, the pause is kept', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const { a } = paused(r, flow, project.id, 'p', { reason: 'paused from a terminal — resume (continue) to go on' });
      r.landOnMain({ 'app.txt': 'one\nTWO from a\nthree\n' }, 'a merged');
      flow.syncSiblings(project, a);
      const g = flow.features.get(project.id, 'p')!;
      expect(started).toEqual([]);
      expect(g.phase).toBe('cp2');
      expect(g.checkpoint).toMatchObject({ kind: 'cp2', cause: 'conflict' });
      expect(g.checkpoint!.reason).toMatch(/a merged: merging origin\/main left conflicts in 1 file \(app\.txt\).* — it was already waiting on you: paused from a terminal/);
      // a second sibling merges meanwhile: the reason does not pile up
      flow.syncSiblings(project, a);
      expect(flow.features.get(project.id, 'p')!.checkpoint!.reason.match(/it was already waiting on you/g)).toHaveLength(1);
      expect(started).toEqual([]);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('waiting for the answer to a question: nothing is merged under it — the default branch is taken once it is answered, and the answer stays for the stage that asked', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const { a } = paused(r, flow, project.id, 'q', { reason: 'build asks: who may export? — answered only at the terminal' });
      const g = flow.features.get(project.id, 'q')!; const wt = g.worktree as string;
      write(path.join(wt, 'specs', 'q.md'), '---\nfeature_id: q\nstatus: frozen\n---\n# q\n');
      g.stages.push({ stage: 'build', runId: 'b', model: 'sonnet', status: 'stopped', costUsd: 0, startedAt: iso(), endedAt: iso() });
      g.questions = [{ runId: 'b', requestId: 'q1', stage: 'build', at: iso(), questions: [{ question: 'who may export?', header: 'security', multiSelect: false, options: [] }], answers: null, answeredAt: null }] as typeof g.questions;
      flow.features.save(g);
      r.landOnMain({ 'app.txt': 'one\nTWO from a\nthree\n' }, 'a merged');
      const before = git(wt, 'rev-parse', 'HEAD');
      flow.syncSiblings(project, a); flow.followBase(project.id, 'q');
      expect(g).toMatchObject({ phase: 'cp2', baseStale: { after: 'a' }, checkpoint: { reason: expect.stringMatching(/^build asks: who may export\?/) } });
      expect(g.checkpoint!.cause).toBeUndefined();
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(before); expect(conflictState(wt)).toEqual({ merging: false, unmerged: [], markers: [] });
      flow.answerKept(project.id, 'q', 'q1', { 'who may export?': 'admins' });
      flow.checkpoint(project.id, 'q', { action: 'continue' }); await new Promise((res) => setTimeout(res, 50));
      expect(started.map((x) => x.stage)).toEqual(['fix']); expect(started[0].args).toMatch(/app\.txt/); // the conflict, now
      expect(g.questions).toHaveLength(1);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('a security CP2 stays one: continue is still refused after the conflict', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const { a } = paused(r, flow, project.id, 's', { reason: 'the review found a security issue (BLOCK)', cause: 'security' });
      r.landOnMain({ 'app.txt': 'one\nTWO from a\nthree\n' }, 'a merged');
      flow.syncSiblings(project, a);
      expect(flow.features.get(project.id, 's')!.checkpoint).toMatchObject({ cause: 'security', reason: expect.stringMatching(/left conflicts.*security issue/) });
      expect(() => flow.checkpoint(project.id, 's', { action: 'continue' })).toThrow(/does not clear a security finding/);
      expect(started).toEqual([]);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-62 — a PR behind the default branch is never merged as it is', () => {
  const pr = (r: ReturnType<typeof repos>, flow: Flow, projectId: string, id: string, file: string, body: string) => {
    const wt = r.worktree(id);
    write(path.join(wt, file), body); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', id); git(wt, 'push', '-q', 'origin', `feature/${id}`);
    const f = flow.features.create(projectId, id, id.toUpperCase()); f.worktree = wt; f.branch = `feature/${id}`;
    f.pr = { number: 13, url: '', state: 'OPEN', checks: 'success' };
    flow.features.phase(f, 'pr');
    return wt;
  };

  it('a sibling merged while it shipped: it is marked, and takes the default branch before its merge', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('s'); const before = git(wt, 'rev-parse', 'HEAD');
      const a = flow.features.create(project.id, 'a', 'A');
      const sh = flow.features.create(project.id, 's', 'S'); sh.worktree = wt; sh.branch = 'feature/s';
      flow.features.phase(sh, 'shipping');
      r.landOnMain({ 'a.txt': 'a\n' });
      flow.syncSiblings(project, a);
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(before);
      expect(flow.features.get(project.id, 's')!.baseStale).toMatchObject({ after: 'a' });
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('clean: the default branch is merged in and pushed, and the PR waits for its checks instead of merging', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = pr(r, flow, project.id, 'm', 'm.txt', 'm\n');
      r.landOnMain({ 'z.txt': 'z\n' });
      expect(flow.merge(project.id, 'm')).toBeNull();
      const g = flow.features.get(project.id, 'm')!;
      expect(g.phase).toBe('pr');
      expect(g.pr?.checks).toBe('pending');
      expect(g.warning).toMatch(/merged into the PR first/);
      expect(git(r.origin, 'rev-parse', 'feature/m')).toBe(git(wt, 'rev-parse', 'HEAD'));
      expect(started).toHaveLength(0);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('COH-64: approved again at CP3 with its PR open, the branch is pushed to it — never a second ship', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = pr(r, flow, project.id, 'q', 'q.txt', 'q\n');
      write(path.join(wt, 'q.txt'), 'q resolved\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'resolved');
      const f = flow.features.get(project.id, 'q')!;
      flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      flow.checkpoint(project.id, 'q', { action: 'approve', text: '' });
      const g = flow.features.get(project.id, 'q')!;
      expect(started.map((x) => x.stage)).not.toContain('ship');
      expect(g.phase).toBe('pr');
      expect(g.pr?.checks).toBe('pending');
      expect(git(r.origin, 'rev-parse', 'feature/q')).toBe(git(wt, 'rev-parse', 'HEAD'));
      expect(g.stages.at(-1)?.note).toMatch(/pushed to PR #13/);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('audit sync-push-failure-not-retried: a sync that could not push is pushed again before the merge — never merged on the PR head that lacks it', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    const GH = process.env.COHORTE_GH_BIN;
    process.env.COHORTE_GH_BIN = 'true'; // (a program of Git for Windows too) `gh pr merge` stands for itself: the test is whether it is run
    try {
      const wt = pr(r, flow, project.id, 'u', 'migrations/0002_u.sql', 'create table u(x int);\n');
      // the forge refuses pushes to feature branches (a hook, an expired token); main still moves
      const hook = path.join(r.origin, 'hooks', 'pre-receive');
      fs.writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/feature/*) echo "refused by the forge" >&2; exit 1;; esac; done\n', { mode: 0o755 });
      const a = flow.features.create(project.id, 'a', 'A');
      r.landOnMain({ 'migrations/0002_a.sql': 'create table a2(x int);\n' }, 'a merged');
      flow.syncSiblings(project, a);
      const local = git(wt, 'rev-parse', 'HEAD');
      expect(fs.existsSync(path.join(wt, 'migrations', '0003_u.sql'))).toBe(true); // merged and renumbered here…
      expect(git(r.origin, 'rev-parse', 'feature/u')).not.toBe(local);            // …but the PR's head still has 0002_u.sql
      const g = flow.features.get(project.id, 'u')!;
      expect(g).toMatchObject({ phase: 'pr', baseStale: null, warning: expect.stringMatching(/\(not pushed\)$/) });
      expect(Flow.unpushed(g)).toBe(true);

      // `cohorte merge`: the push is tried again; it fails again: nothing is merged, and the feature says why
      expect(flow.merge(project.id, 'u')).toBeNull();
      expect(flow.features.get(project.id, 'u')).toMatchObject({ phase: 'pr', error: expect.stringMatching(/not merged: PR #13 does not have what cohorte merged into this branch, and the push failed again/) });
      expect(flow.jobs.find(project.id, 'merge', 'u')).toBeNull();

      // the forge takes pushes again: pushed first, and the PR waits for its checks on that tree
      fs.rmSync(hook);
      expect(flow.merge(project.id, 'u')).toBeNull();
      expect(git(r.origin, 'rev-parse', 'feature/u')).toBe(local);
      expect(flow.features.get(project.id, 'u')).toMatchObject({ phase: 'pr', error: null, pr: { checks: 'pending' } });
      expect(Flow.unpushed(flow.features.get(project.id, 'u')!)).toBe(false);

      // checks green: now it merges
      const h = flow.features.get(project.id, 'u')!; h.pr = { ...h.pr!, checks: 'success' }; flow.features.save(h);
      expect(flow.merge(project.id, 'u')).toMatchObject({ kind: 'merge' });
      expect(flow.features.get(project.id, 'u')!.phase).toBe('merging');
    } finally { if (GH === undefined) delete process.env.COHORTE_GH_BIN; else process.env.COHORTE_GH_BIN = GH; flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('audit T01-gh-checks-mapping: red checks refuse the merge — no decision recorded, no job, the PR stays open', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      pr(r, flow, project.id, 'red', 'red.txt', 'r\n');
      const f = flow.features.get(project.id, 'red')!; f.pr = { ...f.pr!, checks: 'failure' }; flow.features.save(f);
      expect(() => flow.merge(project.id, 'red')).toThrow(/the PR checks are red/);
      expect(() => flow.merge(project.id, 'red', { defer: true })).toThrow(/the PR checks are red/);
      const g = flow.features.get(project.id, 'red')!;
      expect(g.phase).toBe('pr');
      expect(g.pending ?? null).toBeNull();
      expect(flow.jobs.find(project.id, 'merge', 'red')).toBeNull();
      expect(flow.human.has(project.id, 'red', 'merge')).toBe(false); // a refused merge is not a decision on file
      expect(flow.leases.holder(project.id, 'red')).toBeNull();
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  // Audit T02-merge-failure-path: a `gh pr merge` the forge refuses. The stand-in gh keeps its arguments, says what the
  // test gives it and exits 1; the job's end reaches the flow as in a host (engine.ts wires jobs.onChange).
  describe('audit T02-merge-failure-path — a merge the forge refuses', () => {
    const refusing = (base: string, says: string): { args: () => string[]; restore: () => void } => {
      const argsFile = path.join(base, 'gh-args');
      const gh = standIn(path.join(base, 'bin'), 'gh-refuses', `require('fs').writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join('\\n') + '\\n'); console.error(${JSON.stringify(says)}); process.exitCode = 1;`);
      const GH = process.env.COHORTE_GH_BIN;
      process.env.COHORTE_GH_BIN = gh;
      return { args: () => fs.readFileSync(argsFile, 'utf8').trim().split('\n'), restore: () => { if (GH === undefined) delete process.env.COHORTE_GH_BIN; else process.env.COHORTE_GH_BIN = GH; } };
    };
    const ended = async (flow: Flow, projectId: string, id: string): Promise<void> => {
      for (let i = 0; i < 200 && (flow.features.get(projectId, id)!.phase === 'merging' || flow.jobs.find(projectId, 'merge', id)); i += 1) await new Promise((res) => setTimeout(res, 25));
    };

    it('refused for another reason: back to `pr` with what gh said, the lease free, nothing started — and it can be merged again', async () => {
      const r = repos();
      const { project, flow, started } = flowFor(r.proj, r.base);
      const gh = refusing(r.base, 'GraphQL: Required status check "ci" is expected. (mergePullRequest)');
      flow.jobs.onChange = (j) => { flow.onMergeJob(j); };
      try {
        pr(r, flow, project.id, 'n', 'n.txt', 'n\n');
        flow.settings.set(project.id, { mergeMethod: 'merge' });
        expect(flow.merge(project.id, 'n')).toMatchObject({ kind: 'merge', tag: 'n' });
        expect(flow.features.get(project.id, 'n')).toMatchObject({ phase: 'merging', driver: { pid: process.pid } });
        await ended(flow, project.id, 'n');
        expect(gh.args()).toEqual(['pr', 'merge', '13', '--merge']); // the PR of this feature, the project's merge method
        const g = flow.features.get(project.id, 'n')!;
        expect(g.phase).toBe('pr');
        expect(g.error).toMatch(/^the merge failed:\n.*Required status check "ci" is expected/);
        expect(g.driver).toBeNull();
        expect(flow.leases.holder(project.id, 'n')).toBeNull();
        expect(started).toEqual([]);
        expect(flow.merge(project.id, 'n')).toMatchObject({ kind: 'merge' }); // not stuck: the person merges again
        await ended(flow, project.id, 'n');
      } finally { gh.restore(); flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
    });

    it('refused as not mergeable, and the default branch does conflict: it is taken in now and a fix stage resolves it', async () => {
      const r = repos();
      const { project, flow, started } = flowFor(r.proj, r.base);
      const gh = refusing(r.base, 'GraphQL: Pull Request is not mergeable (mergePullRequest)');
      flow.jobs.onChange = (j) => { flow.onMergeJob(j); };
      try {
        const wt = pr(r, flow, project.id, 'x', 'app.txt', 'one\nTWO from x\nthree\n');
        expect(flow.merge(project.id, 'x')).toMatchObject({ kind: 'merge' }); // main had not moved yet: the merge is tried
        r.landOnMain({ 'app.txt': 'one\nTWO from main\nthree\n' });             // …a sibling lands while gh answers
        await ended(flow, project.id, 'x');
        expect(gh.args()).toEqual(['pr', 'merge', '13', '--squash']);
        const g = flow.features.get(project.id, 'x')!;
        expect(started.map((s) => s.stage)).toEqual(['fix']);
        expect(started[0].args).toMatch(/app\.txt/);
        expect(g.phase).toBe('autopilot');
        expect(g.warning).toMatch(/the merge was refused for a conflict/);
        expect(conflictState(wt).unmerged).toEqual(['app.txt']);
      } finally { gh.restore(); flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
    });

    it('refused as not mergeable with nothing to take from the default branch: `pr`, the failure said, no stage', async () => {
      const r = repos();
      const { project, flow, started } = flowFor(r.proj, r.base);
      const gh = refusing(r.base, 'Pull request #13 is not mergeable: the base branch policy prohibits the merge.');
      flow.jobs.onChange = (j) => { flow.onMergeJob(j); };
      try {
        pr(r, flow, project.id, 'y', 'y.txt', 'y\n');
        flow.merge(project.id, 'y');
        await ended(flow, project.id, 'y');
        const g = flow.features.get(project.id, 'y')!;
        expect(g).toMatchObject({ phase: 'pr', error: expect.stringMatching(/the merge failed:\n.*base branch policy/), driver: null });
        expect(started).toEqual([]);
        expect(flow.leases.holder(project.id, 'y')).toBeNull();
      } finally { gh.restore(); flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
    });
  });

  it('a conflict: no merge is tried, a fix stage resolves it', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      pr(r, flow, project.id, 'k', 'app.txt', 'one\nTWO from k\nthree\n');
      r.landOnMain({ 'app.txt': 'one\nTWO from main\nthree\n' });
      expect(flow.merge(project.id, 'k')).toBeNull();
      expect(started.map((x) => x.stage)).toEqual(['fix']);
      expect(flow.features.get(project.id, 'k')!.phase).toBe('autopilot');
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('audit fetch-failure-reads-as-current — a fetch that failed says nothing of the default branch', () => {
  /** A sibling's PR merged on the forge, from elsewhere: origin/main moves, and nothing here has fetched it yet. */
  const mergedOnForge = (r: ReturnType<typeof repos>, file: string): void => {
    const other = path.join(r.base, `other-${file}`);
    git(r.base, 'clone', '-q', r.origin, other);
    write(path.join(other, file), 'a\n');
    git(other, 'add', '-A'); git(other, '-c', 'user.email=t@t.t', '-c', 'user.name=T', 'commit', '-q', '-m', 'a merged'); git(other, 'push', '-q', 'origin', 'HEAD:main');
  };
  it('syncWithDefault: an error, never "already contains origin/main"; with no remote at all, the local branch as before', () => {
    const r = repos();
    try {
      const wt = r.worktree('f');
      mergedOnForge(r, 'a.txt');
      const url = git(r.proj, 'remote', 'get-url', 'origin');
      git(r.proj, 'remote', 'set-url', 'origin', path.join(r.base, 'unreachable.git')); // offline, or no credentials here
      expect(syncWithDefault(wt, 'main')).toMatchObject({ status: 'error', detail: expect.stringMatching(/^origin\/main could not be fetched \(/) });
      expect(syncWithDefault(wt, 'main', { fetch: false })).toMatchObject({ status: 'current' }); // not asked to fetch: what is here
      git(r.proj, 'remote', 'set-url', 'origin', url);
      expect(syncWithDefault(wt, 'main')).toMatchObject({ status: 'merged', fastForward: true });
      expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true);
      git(r.proj, 'remote', 'remove', 'origin');
      expect(syncWithDefault(wt, 'main')).toMatchObject({ status: 'current' }); // a project with no remote is not an error
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('(review) a failed fetch still merges what the last fetch left, and a default branch that is only local is not held back', () => {
    const r = repos();
    try {
      // origin/main is ahead of the branch here already (fetched before the network went): merged, and said unfetched
      const wt = r.worktree('f');
      write(path.join(wt, 'f.txt'), 'f\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'f work');
      r.landOnMain({ 'known.txt': 'k\n' });
      git(r.proj, 'fetch', '-q', 'origin');
      git(r.proj, 'remote', 'set-url', 'origin', path.join(r.base, 'unreachable.git'));
      const known = syncWithDefault(wt, 'main');
      expect(known).toMatchObject({ status: 'merged', unfetched: expect.any(String) });
      expect(fs.existsSync(path.join(wt, 'known.txt'))).toBe(true);
      expect(syncWithDefault(wt, 'main')).toMatchObject({ status: 'error' }); // nothing more is known: not "current"
      // a default branch the remote does not have (no origin/<default> here): the local one, as before — never an error
      git(r.proj, 'branch', '-q', 'develop', 'main');
      expect(syncWithDefault(wt, 'develop')).toMatchObject({ status: 'current', base: 'develop' });
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('in the flow: after a sibling merged, a feature whose fetch failed stays marked, and takes the default branch once it can', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('b');
      write(path.join(wt, 'b.txt'), 'b\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'b work');
      const a = flow.features.create(project.id, 'a', 'A');
      const b = flow.features.create(project.id, 'b', 'B'); b.worktree = wt; b.branch = 'feature/b';
      flow.features.phase(b, 'cp2', { kind: 'cp2', reason: 'paused', openedAt: iso() });
      mergedOnForge(r, 'a.txt');
      const url = git(r.proj, 'remote', 'get-url', 'origin');
      git(r.proj, 'remote', 'set-url', 'origin', path.join(r.base, 'unreachable.git'));
      flow.syncSiblings(project, a);
      let g = flow.features.get(project.id, 'b')!;
      expect(g.baseStale).toMatchObject({ after: 'a' }); // before the fix: null — "already contains origin/main"
      expect(g.warning).toMatch(/a merged: the default branch could not be merged in \(origin\/main could not be fetched/);
      expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(false);
      git(r.proj, 'remote', 'set-url', 'origin', url);
      flow.followBase(project.id, 'b');
      g = flow.features.get(project.id, 'b')!;
      expect(g.baseStale).toBeNull();
      expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-63 — an epic closes with its last ticket', () => {
  it('all its tickets done (a rejected one aside): the epic is done; one open ticket, or none at all: it stays open', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const tr = flow.tracker(project);
      const pilot = tr.create({ title: 'Pilot', type: 'epic' });
      const sale = tr.create({ title: 'Sale', type: 'epic' });
      const empty = tr.create({ title: 'Empty', type: 'epic' });
      tr.create({ title: 'One', parent: pilot.id }, { status: 'done' });
      tr.create({ title: 'Two', parent: pilot.id }, { status: 'rejected' });
      tr.create({ title: 'Three', parent: sale.id }, { status: 'done' });
      tr.create({ title: 'Four', parent: sale.id }, { status: 'pr' });
      expect(flow.syncEpics(project)).toEqual({ closed: [pilot.id], reopened: [] });
      expect(tr.get(pilot.id)!.status).toBe('done');
      expect(tr.get(sale.id)!.status).toBe('backlog');
      expect(tr.get(empty.id)!.status).toBe('backlog');
      expect(flow.syncEpics(project)).toEqual({ closed: [], reopened: [] });
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('COH-66: a done epic reopens when a ticket is filed under it, and closes again when its last one is rejected', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const tr = flow.tracker(project);
      const demo = tr.create({ title: 'Demo', type: 'epic' }, { status: 'done' });
      tr.create({ title: 'Old', parent: demo.id }, { status: 'done' });
      const t = flow.createTicket(project.id, { title: 'Put the demo online', need: 'The demo must be reachable by prospects on a clean address.', criteria: ['it is online'], parent: demo.id, status: 'validate' });
      expect(tr.get(demo.id)!.status).toBe('backlog');
      flow.decideTicket(project.id, t.id, 'reject');
      expect(tr.get(demo.id)!.status).toBe('done');
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('COH-66: a backlog ticket nobody works on may be rejected; one in progress may not', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const tr = flow.tracker(project);
      const dup = tr.create({ title: 'Duplicate' }, { status: 'backlog' });
      expect(flow.decideTicket(project.id, dup.id, 'reject').status).toBe('rejected');
      const busy = tr.create({ title: 'In progress' }, { status: 'backlog' });
      flow.features.create(project.id, busy.id, 'In progress');
      expect(() => flow.decideTicket(project.id, busy.id, 'reject')).toThrow(/already backlog/);
      expect(() => flow.decideTicket(project.id, dup.id, 'validate')).toThrow(/already rejected/);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('COH-66: the PO\'s next turn is told the refs it filed, and to ask through AskUserQuestion', () => {
    const r = repos();
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const t = flow.tracker(project).create({ title: 'Demo venue, reset before each show' }, { status: 'validate', key: 'TEP-19' });
      const ctx = (flow as unknown as { poReplyContext: (p: unknown, run: unknown) => string }).poReplyContext(project, { tickets: { 'demo-venue': t.id } });
      expect(ctx).toMatch(/- demo-venue → .* \(TEP-19\) · Demo venue, reset before each show · validate/);
      expect(ctx).toMatch(/exactly the same "ref"/);
      expect(ctx).toMatch(/AskUserQuestion/);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-48 — duplicate migration numbers are renumbered after the merge', () => {
  it('the feature\'s own 0002/0003 move past main\'s 0002/0003, references fixed, main\'s untouched', () => {
    const r = repos();
    try {
      const wt = r.worktree('m');
      write(path.join(wt, 'migrations', '0002_bookings.sql'), 'create table bookings(x int);\n');
      write(path.join(wt, 'migrations', '0003_slots.sql'), 'create table slots(x int);\n');
      write(path.join(wt, 'src', 'db.ts'), "export const MIGRATIONS = ['0001_init', '0002_bookings', '0003_slots.sql'];\n");
      git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'm');
      r.landOnMain({ 'migrations/0002_users.sql': 'create table users(x int);\n', 'migrations/0003_rooms.sql': 'create table rooms(x int);\n' });
      const res = syncWithDefault(wt, 'main', { migrationsDir: 'migrations' });
      expect(res.status).toBe('merged');
      expect(res.renumbered).toEqual([
        { from: 'migrations/0002_bookings.sql', to: 'migrations/0004_bookings.sql' },
        { from: 'migrations/0003_slots.sql', to: 'migrations/0005_slots.sql' },
      ]);
      expect(fs.readdirSync(path.join(wt, 'migrations')).sort()).toEqual(['0001_init.sql', '0002_users.sql', '0003_rooms.sql', '0004_bookings.sql', '0005_slots.sql']);
      expect(fs.readFileSync(path.join(wt, 'src', 'db.ts'), 'utf8')).toBe("export const MIGRATIONS = ['0001_init', '0004_bookings', '0005_slots.sql'];\n");
      expect(git(wt, 'status', '--porcelain')).toBe(''); // committed work: the renames are committed with it
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('an untracked new migration (uncommitted work) is renamed in place; no clash, nothing moves', () => {
    const r = repos();
    try {
      const wt = r.worktree('u');
      write(path.join(wt, 'migrations', '0002_mine.sql'), 'x\n');
      r.landOnMain({ 'migrations/0002_theirs.sql': 'y\n' });
      const res = syncWithDefault(wt, 'main', { migrationsDir: 'migrations' });
      expect(res.renumbered).toEqual([{ from: 'migrations/0002_mine.sql', to: 'migrations/0003_mine.sql' }]);
      expect(renumberMigrations(wt, 'origin/main', 'migrations')).toEqual([]);
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-48 — CP3 never ships a stale branch', () => {
  it('approve on a branch behind main: main merged, verify runs again, then the ship starts on that approval', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('s');
      write(path.join(wt, 'specs', 's.md'), '---\nfeature_id: s\nstatus: frozen\n---\n# s\n');
      write(path.join(wt, 's.txt'), 's\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 's');
      const rep = (k: string, v: unknown): void => write(path.join(wt, 'specs', 'reports', `s.${k}.json`), JSON.stringify(v));
      rep('readiness', { verdict: 'READY' }); rep('build', { surfaces: { api: 'ok' }, dead: [] });
      rep('verdict', { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} }); rep('verify', { verdict: 'PASS' });
      const f = flow.features.create(project.id, 's', 'S'); f.worktree = wt; f.branch = 'feature/s'; f.reservationsAck = true;
      f.stages.push({ stage: 'verify', runId: 'v1', model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso() });
      flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      r.landOnMain({ 'other.txt': 'o\n' });
      const main = git(r.proj, 'rev-parse', 'HEAD');

      flow.checkpoint(project.id, 's', { action: 'approve' });
      await new Promise((res) => setTimeout(res, 50));
      expect(git(wt, 'merge-base', '--is-ancestor', main, 'HEAD')).toBe('');
      // COH-53: the review and the verify certified the tree before the merge — both run again before the ship
      expect(started.map((x) => x.stage)).toEqual(['review']);
      expect(fs.existsSync(path.join(wt, 'specs', 'reports', 's.verdict.json'))).toBe(false);
      rep('verdict', { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} });
      let h = flow.features.get(project.id, 's')!; certify(h);
      h.stages[h.stages.length - 1].status = 'done'; h.currentRunId = null; flow.features.save(h);
      await flow.advance(project, h);
      expect(started.map((x) => x.stage)).toEqual(['review', 'verify']); // never ship before verifying the merged tree
      let g = flow.features.get(project.id, 's')!;
      expect(g.shipOnClean).toBeTruthy();
      expect(g.phase).toBe('autopilot');

      // the verify run passes on the merged tree: the ship starts without a second CP3
      rep('verify', { verdict: 'PASS' });
      g.stages[g.stages.length - 1].status = 'done'; g.currentRunId = null; flow.features.save(g);
      await flow.advance(project, g);
      expect(started.map((x) => x.stage)).toEqual(['review', 'verify', 'ship']);
      g = flow.features.get(project.id, 's')!;
      expect(g.phase).toBe('shipping');
      expect(g.shipOnClean).toBeNull();
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('approve on a branch that contains main: the ship starts at once', () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('t');
      const f = flow.features.create(project.id, 't', 'T'); f.worktree = wt; f.branch = 'feature/t';
      flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      flow.checkpoint(project.id, 't', { action: 'approve' });
      expect(started.map((x) => x.stage)).toEqual(['ship']);
      expect(flow.features.get(project.id, 't')!.phase).toBe('shipping');
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-50 — parallel tickets never ship two migrations with one number', () => {
  const PROFILE = { name: 'tepida', migrations: { dir: 'apps/api/migrations', pattern: 'NNNN_*.sql' } };
  const profile = (proj: string, prof: unknown = PROFILE): void => write(path.join(proj, '.claude', 'profile.json'), JSON.stringify(prof));
  const d1 = (r: ReturnType<typeof repos>): void => r.landOnMain({ 'apps/api/migrations/0008_rooms.sql': 'create table rooms(x int);\n', 'apps/api/migrations/README.md': 'D1 migrations\n' }, 'up to 0008');

  it('the profile pattern says which files are migrations and where their number is', () => {
    const p = migrationParser('NNNN_*.sql');
    expect(p('0009_planning.sql')).toEqual({ pre: '', digits: '0009', rest: '_planning.sql', n: 9 });
    expect(p('README.md')).toBeNull();
    expect(p('0009_planning.ts')).toBeNull();
    expect(migrationParser('VN__*.sql')('V12__add_classes.sql')).toEqual({ pre: 'V', digits: '12', rest: '__add_classes.sql', n: 12 });
    expect(migrationParser(null)('20261216120000_x.sql')).toBeNull(); // a timestamp never collides
    expect(migrationParser(null)('0004_x.sql')?.n).toBe(4);
  });

  it('TEP-10 / TEP-16: 0009_planning merged, the open sibling\'s 0009_classes becomes 0010 at the merge-follow', () => {
    const r = repos();
    profile(r.proj); d1(r);
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const wtA = r.worktree('tep-10'); const wtB = r.worktree('tep-16');
      write(path.join(wtB, 'apps/api/migrations/0009_classes.sql'), 'create table classes(x int);\n');
      write(path.join(wtB, 'apps/api/src/schema.ts'), "export const LAST = '0009_classes';\n");
      git(wtB, 'add', '-A'); git(wtB, 'commit', '-q', '-m', 'classes');
      const a = flow.features.create(project.id, 'tep-10', 'Planning'); a.worktree = wtA; a.branch = 'feature/tep-10';
      const b = flow.features.create(project.id, 'tep-16', 'Classes'); b.worktree = wtB; b.branch = 'feature/tep-16';
      flow.features.phase(b, 'cp2', { kind: 'cp2', reason: 'x', openedAt: iso() });
      r.landOnMain({ 'apps/api/migrations/0009_planning.sql': 'create table planning(x int);\n' }, 'tep-10 merged');
      flow.syncSiblings(project, a);
      expect(fs.readdirSync(path.join(wtB, 'apps/api/migrations')).sort()).toEqual(['0008_rooms.sql', '0009_planning.sql', '0010_classes.sql', 'README.md']);
      expect(fs.readFileSync(path.join(wtB, 'apps/api/src/schema.ts'), 'utf8')).toBe("export const LAST = '0010_classes';\n");
      const g = flow.features.get(project.id, 'tep-16')!;
      const sync = g.stages.find((x) => x.stage === 'sync');
      expect(sync?.note).toMatch(/renumbered apps\/api\/migrations\/0009_classes\.sql → apps\/api\/migrations\/0010_classes\.sql/); // the drive log
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('a branch that already contains main but reuses one of its numbers: renamed at CP3, verified again, then shipped', async () => {
    const r = repos();
    profile(r.proj); d1(r);
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      // main already had 0008 when the branch started, and the build still wrote 0008 (a conflict fix kept both…)
      const wt = r.worktree('c');
      write(path.join(wt, 'specs', 'c.md'), '---\nfeature_id: c\nstatus: frozen\n---\n# c\n');
      write(path.join(wt, 'apps/api/migrations/0008_classes.sql'), 'create table classes(x int);\n');
      git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'classes');
      const rep = (k: string, v: unknown): void => write(path.join(wt, 'specs', 'reports', `c.${k}.json`), JSON.stringify(v));
      rep('readiness', { verdict: 'READY' }); rep('build', { surfaces: { api: 'ok' }, dead: [] });
      rep('verdict', { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} }); rep('verify', { verdict: 'PASS' });
      const f = flow.features.create(project.id, 'c', 'C'); f.worktree = wt; f.branch = 'feature/c'; f.reservationsAck = true; certify(f);
      f.stages.push({ stage: 'verify', runId: 'v1', model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso() });
      flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });

      flow.checkpoint(project.id, 'c', { action: 'approve' });
      await new Promise((res) => setTimeout(res, 50));
      expect(fs.readdirSync(path.join(wt, 'apps/api/migrations')).sort()).toEqual(['0008_rooms.sql', '0009_classes.sql', 'README.md']);
      expect(git(wt, 'status', '--porcelain', '--untracked-files=no')).toBe(''); // committed with the work
      expect(started.map((x) => x.stage)).toEqual(['verify']); // the order of the migrations changed: verify first
      let g = flow.features.get(project.id, 'c')!;
      expect(g.shipOnClean).toBeTruthy();
      rep('verify', { verdict: 'PASS' });
      g.stages[g.stages.length - 1].status = 'done'; g.currentRunId = null; flow.features.save(g);
      await flow.advance(project, g);
      expect(started.map((x) => x.stage)).toEqual(['verify', 'ship']);
      g = flow.features.get(project.id, 'c')!;
      expect(g.phase).toBe('shipping');
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('no migrations declared and no migrations/ folder: nothing is touched', () => {
    const r = repos();
    try {
      const wt = r.worktree('n');
      write(path.join(wt, 'db', '0002_mine.sql'), 'x\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'n');
      r.landOnMain({ 'db/0002_theirs.sql': 'y\n' });
      const res = syncWithDefault(wt, 'main', { migrationsDir: null });
      expect(res).toMatchObject({ status: 'merged', renumbered: [] });
      expect(fs.readdirSync(path.join(wt, 'db')).sort()).toEqual(['0002_mine.sql', '0002_theirs.sql']);
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('each open ticket of a run gets its own number in its build brief', () => {
    expect(reserveMigration(8, [])).toBe(9);
    expect(reserveMigration(8, [9])).toBe(10);
    expect(reserveMigration(8, [9, 10], 9)).toBe(11); // its old slot was taken since
    expect(reserveMigration(8, [10], 9)).toBe(9); // its own slot stays
    expect(reserveMigration(9, [10], 9)).toBe(11); // main reached it: a new one
    const r = repos();
    profile(r.proj); d1(r);
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const wtA = r.worktree('a'); const wtB = r.worktree('b');
      const a = flow.features.create(project.id, 'a', 'A'); a.worktree = wtA; a.branch = 'feature/a';
      flow.features.phase(a, 'autopilot');
      expect(flow.migrationBrief(project, a)).toBeNull(); // alone: nothing to reserve
      const b = flow.features.create(project.id, 'b', 'B'); b.worktree = wtB; b.branch = 'feature/b';
      flow.features.phase(b, 'autopilot');
      expect(flow.migrationBrief(project, a)).toMatch(/number it 9 \(reserved for it — origin\/main ends at 8\)/);
      expect(flow.migrationBrief(project, b)).toMatch(/number it 10 \(reserved for it — origin\/main ends at 8, siblings hold 9\)/);
      expect(flow.migrationBrief(project, a)).toMatch(/number it 9 /); // stable
      expect(flow.features.get(project.id, 'b')!.migrationSlot).toBe(10);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('the project\'s hooks have the time they need, and are named when they take more', () => {
  const hook = (proj: string, name: string, body: string): void => { const f = path.join(proj, '.git', 'hooks', name); write(f, `#!/bin/sh\n${body}\n`); fs.chmodSync(f, 0o755); };
  const bounded = (b: Partial<typeof GIT_BOUNDS>, run: () => void): void => { const was = { ...GIT_BOUNDS }; Object.assign(GIT_BOUNDS, b); try { run(); } finally { Object.assign(GIT_BOUNDS, was); } };
  const onOrigin = (r: ReturnType<typeof repos>, b: string): string => spawnSync('git', ['-C', r.origin, 'rev-parse', '-q', '--verify', `refs/heads/${b}`], { encoding: 'utf8' }).stdout.trim();

  it('a commit and a push outlast the bound of the other git calls', () => {
    expect(GIT_BOUNDS.hooks).toBe(10 * 60_000);
    const r = repos();
    try {
      const wt = r.worktree('h');
      hook(r.proj, 'pre-commit', 'sleep 2'); hook(r.proj, 'pre-push', 'sleep 2');
      write(path.join(wt, 'app.txt'), 'x\n');
      bounded({ short: 1000 }, () => {
        expect(commitWork(wt, 'fix: x')).toMatchObject({ ok: true, committed: true });
        expect(pushBranch(wt, 'feature/h')).toMatchObject({ ok: true });
      });
      expect(onOrigin(r, 'feature/h')).toBe(git(wt, 'rev-parse', 'HEAD'));
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });
  it('past it, the message names the hook — a commit, a push, a merge — and a stopped merge is no conflict', () => {
    const r = repos();
    try {
      const wt = r.worktree('h');
      write(path.join(wt, 'mine.txt'), 'm\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'mine');
      hook(r.proj, 'pre-push', 'exec sleep 5'); hook(r.proj, 'pre-commit', 'exec sleep 5'); hook(r.proj, 'pre-merge-commit', 'exec sleep 5');
      write(path.join(wt, 'app.txt'), 'x\n');
      bounded({ hooks: 1000 }, () => {
        expect(pushBranch(wt, 'feature/h')).toEqual({ ok: false, detail: "the project's pre-push hook ran more than 1 s" });
        expect(commitWork(wt, 'fix: x')).toMatchObject({ ok: false, committed: false, detail: "the project's pre-commit hook ran more than 1 s" });
      });
      git(wt, 'checkout', '-q', 'HEAD', '--', 'app.txt');
      for (const h of ['pre-push', 'pre-commit']) fs.rmSync(path.join(r.proj, '.git', 'hooks', h));
      fs.renameSync(path.join(r.proj, '.git', 'hooks', 'pre-merge-commit'), path.join(r.base, 'later'));
      r.landOnMain({ 'b.txt': 'b\n' }, 'sibling');
      fs.renameSync(path.join(r.base, 'later'), path.join(r.proj, '.git', 'hooks', 'pre-merge-commit'));
      bounded({ hooks: 1000 }, () => {
        const s = syncWithDefault(wt, 'main');
        expect(s).toMatchObject({ status: 'error', conflicts: [] }); expect(s.detail).toMatch(/pre-merge-commit hook ran more than 1 s/);
      });
      expect(conflictState(wt)).toEqual({ merging: false, unmerged: [], markers: [] });
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });
  it('a commit made before a hook that runs after it was stopped is a commit', () => {
    const r = repos();
    try {
      const wt = r.worktree('h');
      hook(r.proj, 'post-commit', 'exec sleep 5');
      write(path.join(wt, 'app.txt'), 'x\n');
      const before = git(wt, 'rev-parse', 'HEAD');
      bounded({ hooks: 2000 }, () => expect(commitWork(wt, 'fix: x')).toMatchObject({ ok: true, committed: true }));
      expect(git(wt, 'rev-parse', 'HEAD~1')).toBe(before);
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });
  it('every conflict resolved but the merge commit refused or cut by a hook: the CP2 says the commit failed and why, never "left conflicts" — continue commits it', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    const checkpoint = async (hookBody: string) => {
      hook(r.proj, 'pre-commit', hookBody);
      const f = flow.features.get(project.id, 'h')!;
      f.stages.push({ stage: 'fix', runId: `r${f.stages.length}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso(), note: 'resolve conflicts — merge origin/main (sib merged)' });
      flow.features.phase(f, 'autopilot');
      await flow.advance(project, f);
      return flow.features.get(project.id, 'h')!;
    };
    try {
      const wt = r.worktree('h');
      write(path.join(wt, 'app.txt'), 'one\nTWO from h\nthree\n'); write(path.join(wt, 'specs', 'h.md'), '---\nfeature_id: h\nstatus: frozen\n---\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'h');
      const h = flow.features.create(project.id, 'h', 'H'); h.worktree = wt; h.branch = 'feature/h'; flow.features.save(h);
      r.landOnMain({ 'app.txt': 'one\nTWO from main\nthree\n' }, 'sib');
      expect(syncWithDefault(wt, 'main')).toMatchObject({ status: 'conflict', inProgress: true });
      write(path.join(wt, 'app.txt'), 'one\nTWO from both\nthree\n'); // the fix stage's work: no marker left; the merge commit is the engine's
      const g = await checkpoint('echo "error: unused import" >&2; exit 1');
      expect(g).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'conflict' } });
      expect(g.checkpoint!.reason).toMatch(/the merge commit failed: error: unused import/);
      expect(g.checkpoint!.reason).not.toMatch(/left conflicts/);
      const was = GIT_BOUNDS.hooks; GIT_BOUNDS.hooks = 1000;
      try { expect((await checkpoint('exec sleep 5')).checkpoint!.reason).toMatch(/the merge commit failed: the project's pre-commit hook ran more than 1 s/); } finally { GIT_BOUNDS.hooks = was; }
      flow.checkpoint(project.id, 'h', { action: 'correct', text: 'remove the import' });
      expect(started.at(-1)!.args).toMatch(/no conflict is left.*the merge commit failed: the project's pre-commit hook/);
      expect(started.at(-1)!.args).not.toMatch(/0 files/);
      fs.rmSync(path.join(r.proj, '.git', 'hooks', 'pre-commit'));
      expect(finishMerge(wt)).toMatchObject({ clean: true, committed: true });
      expect(fs.readFileSync(path.join(wt, 'app.txt'), 'utf8')).toMatch(/TWO from both/);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
  it('a push that arrived although git was stopped is a push', () => {
    const r = repos();
    try {
      const wt = r.worktree('h');
      write(path.join(wt, 'app.txt'), 'x\n'); commitWork(wt, 'fix: x');
      // the remote has the branch, git still waits: a post-receive hook that does not end
      const f = path.join(r.origin, 'hooks', 'post-receive'); write(f, '#!/bin/sh\nexec sleep 5\n'); fs.chmodSync(f, 0o755);
      bounded({ hooks: 2000 }, () => { const p = pushBranch(wt, 'feature/h'); expect(p.ok, p.detail).toBe(true); });
      expect(onOrigin(r, 'feature/h')).toBe(git(wt, 'rev-parse', 'HEAD'));
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-53 — a follow-main merge never hides a conflict; a ticket waiting on its dependency builds on today\'s main', () => {
  const frozen = (wt: string, id: string): void => write(path.join(wt, 'specs', `${id}.md`), `---\nfeature_id: ${id}\nstatus: frozen\n---\n# ${id}\n`);
  const reports = (wt: string, id: string) => (k: string, v: unknown): void => write(path.join(wt, 'specs', 'reports', `${id}.${k}.json`), JSON.stringify(v));

  it('TEP-12: uncommitted work that conflicts with main — markers in the tree, no UU entry, no stash left, never "merged"', () => {
    const r = repos();
    try {
      const wt = r.worktree('w');
      write(path.join(wt, 'w.txt'), 'w\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'w'); // work of its own
      write(path.join(wt, 'app.txt'), 'one\nTWO from w (uncommitted)\nthree\n'); // the autopilot's uncommitted work
      r.landOnMain({ 'app.txt': 'one\nTWO from main\nthree\n' }, 'sibling merged');
      const res = syncWithDefault(wt, 'main');
      expect(res.status).toBe('conflict');
      expect(res.conflicts).toEqual(['app.txt']);
      expect(res.detail).toMatch(/uncommitted work conflicts/);
      expect(git(wt, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD')).toBe(''); // the merge commit is there
      const text = fs.readFileSync(path.join(wt, 'app.txt'), 'utf8');
      expect(text).toMatch(/^<<<<<<< /m); expect(text).toMatch(/TWO from main/); expect(text).toMatch(/TWO from w/);
      expect(git(wt, 'diff', '--name-only', '--diff-filter=U')).toBe(''); // the index is clean: the markers are plain text
      expect(git(wt, 'stash', 'list')).toBe(''); // no autostash entry left behind
      expect(conflictState(wt).markers).toEqual(['app.txt']);
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  describe('two entries of the ticket\'s own Remediation are not a conflict', () => {
    const SPEC = '---\nfeature_id: w\nstatus: in-review\n---\n# w\n\n## Rollback\nrevert the PR\n\n## Remediation\n';
    const CHECKS = '\n### 2026-12-25 · pr-checks\n\n- [x] HIGH · ci/test · red on Windows\n'; const MERGE = '\n### 2026-12-26 · merge of origin/main\n\n- 2026-12-26 — 1 finding, fixed\n';
    /** pr-checks wrote its entry (uncommitted), a sibling conflicts in app.txt, the merge's fix stage writes its own entry. */
    const played = (put: string, merged: string, base = SPEC) => {
      const r = repos(); const wt = r.worktree('w'); const spec = path.join(wt, 'specs', 'w.md');
      write(spec, base); write(path.join(wt, 'app.txt'), 'one\nTWO from w\nthree\n');
      git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'shipped');
      write(spec, put);
      r.landOnMain({ 'app.txt': 'one\nTWO from main\nthree\n' }, 'sibling merged');
      expect(syncWithDefault(wt, 'main', { spec: 'specs/w.md' })).toMatchObject({ status: 'conflict', inProgress: true, conflicts: ['app.txt'] });
      write(path.join(wt, 'app.txt'), 'one\nTWO from both\nthree\n'); write(spec, merged);
      const fin = finishMerge(wt, 'specs/w.md');
      return { r, wt, spec, fin, text: fs.readFileSync(spec, 'utf8') };
    };
    it('the pr-checks entry put aside and the merge\'s own: both kept, in date order, nobody is asked', () => {
      const { r, wt, fin, text } = played(SPEC + CHECKS, SPEC + MERGE);
      try {
        expect(fin).toMatchObject({ clean: true, committed: true, files: [] });
        expect(text).toBe(SPEC + CHECKS + MERGE);
        expect(git(wt, 'stash', 'list')).toBe(''); expect(conflictState(wt)).toEqual({ merging: false, unmerged: [], markers: [] });
      } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
    });
    it('any other hunk of the spec, or an entry both changed, is still a conflict', () => {
      const over = (t: string, x: string): string => t.replace('revert the PR', x);
      for (const [put, merged, base] of [
        [over(SPEC, 'turn the flag off') + CHECKS, over(SPEC, 'restore the backup') + MERGE, SPEC],                       // Rollback too
        [SPEC + CHECKS.replace('[x]', '[ ]'), SPEC + CHECKS.replace('red on Windows', 'red on Linux'), SPEC + CHECKS],     // the same entry
      ]) {
        const { r, wt, fin, text } = played(put, merged, base);
        try {
          expect(fin).toMatchObject({ clean: false, files: ['specs/w.md'] });
          expect(text).toMatch(/^<<<<<<< /m); expect(conflictState(wt).markers).toEqual(['specs/w.md']);
        } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
      }
    });
    it('reads the hunks: the section only, the date when both have one, one copy of the same entry', () => {
      const hunk = (ours: string, base: string, theirs: string): string => `<<<<<<< a\n${ours}||||||| b\n${base}=======\n${theirs}>>>>>>> c\n`;
      const R = '# s\n\n## Remediation\n';
      expect(mergeRemediation(`${R}${hunk('\n### 2026-01-01 · old\n- a\n', '', '\n### 2026-01-02 · new\n- b\n')}`)).toBe(`${R}\n### 2026-01-01 · old\n- a\n\n### 2026-01-02 · new\n- b\n`);
      expect(mergeRemediation(`${R}${hunk('### Round 2\n- a\n', '', '### Round 1\n- b\n')}`)).toBe(`${R}\n### Round 1\n- b\n\n### Round 2\n- a\n`); // no date: the one put aside is older
      expect(mergeRemediation(`${R}${hunk('### x\n- a\n', '', '### x\n- a\n### y\n')}`)).toBe(`${R}\n### x\n- a\n\n### y\n`);
      expect(mergeRemediation(`# s\n${hunk('\n## Remediation\n### x\n', '', '\n## Remediation\n### y\n')}`)).toBe('# s\n\n## Remediation\n\n### y\n\n### x\n'); // the section is new on both sides
      expect(mergeRemediation(`${R}${hunk('### x\n', '> Filled by /cohorte-fix\n', '### y\n')}`)).not.toBeNull(); // the template's note
      expect(mergeRemediation(`${R}\n## Notes\n${hunk('a\n', '', 'b\n')}`)).toBeNull();
      expect(mergeRemediation(`${R}${hunk('### x\n## Notes\n', '', '### y\n')}`)).toBeNull();
      expect(mergeRemediation(`${R}${hunk('- [x] a\n', '- [ ] a\n', '- [ ] a — out of reach\n')}`)).toBeNull();
      expect(mergeRemediation(`${R}<<<<<<< a\n### x\n`)).toBeNull();
    });
  });

  it('audit conflict-marker-false-positive-loop: a file that QUOTES a conflict is not one — no fix stage, no CP2 loop', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const quote = '# Conflicts\n\n```\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> origin/main\n```\n';
      const wt = r.worktree('q');
      write(path.join(wt, 'specs', 'q.md'), `---\nfeature_id: q\nstatus: frozen\n---\n# q\n\n${quote}`); // untracked: the ticket's own spec
      write(path.join(wt, 'app.txt'), `one\ntwo\nthree\n${quote}`);                                       // a tracked file, changed
      expect(conflictState(wt)).toEqual({ merging: false, unmerged: [], markers: [] });
      expect(finishMerge(wt)).toMatchObject({ clean: true, files: [] });
      // in the flow: the autopilot goes on to its next stage instead of "resolve conflicts left in the tree"
      const f = flow.features.create(project.id, 'q', 'Q'); f.worktree = wt; f.branch = 'feature/q'; f.reservationsAck = true;
      flow.features.phase(f, 'autopilot');
      await flow.advance(project, f);
      expect(started.map((x) => [x.stage, x.args])).toEqual([['build', expect.not.stringMatching(/resolve conflicts/)]]);
      expect(flow.features.get(project.id, 'q')).toMatchObject({ phase: 'autopilot', checkpoint: null });
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('audit conflict-marker-false-positive-loop: a real conflict next to a quoted one — only the real one counts, and resolving it ends the merge', () => {
    const r = repos();
    try {
      const wt = r.worktree('m');
      write(path.join(wt, 'app.txt'), 'one\nTWO from m\nthree\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'm');
      write(path.join(wt, 'docs', 'conflicts.md'), '<<<<<<< HEAD\nan example\n=======\nof a conflict\n>>>>>>> theirs\n'); // untracked, quoted
      // main changes the same line, and brings a doc of its own that quotes a conflict too
      r.landOnMain({ 'app.txt': 'one\nTWO from main\nthree\n', 'HOWTO.md': '<<<<<<< HEAD\nquoted on main\n>>>>>>> x\n' }, 'sibling merged');
      expect(syncWithDefault(wt, 'main')).toMatchObject({ status: 'conflict', inProgress: true, conflicts: ['app.txt'] });
      expect(conflictState(wt)).toEqual({ merging: true, unmerged: ['app.txt'], markers: ['app.txt'] });
      write(path.join(wt, 'app.txt'), 'one\nTWO from both\nthree\n'); // resolved with Edit, no git
      expect(finishMerge(wt)).toMatchObject({ clean: true, committed: true });
      expect(conflictState(wt)).toEqual({ merging: false, unmerged: [], markers: [] });
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('TEP-12 in the flow: a feature at CP3 never stays "ready to ship" over conflicts — a fix resolves them, then a CP2 lists what is left', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('t12'); frozen(wt, 't12');
      write(path.join(wt, 'app.txt'), 'one\nTWO from t12\nthree\n');
      const rep = reports(wt, 't12');
      rep('readiness', { verdict: 'READY' }); rep('build', { surfaces: { api: 'ok' }, dead: [] });
      rep('verdict', { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} }); rep('verify', { verdict: 'PASS' });
      const a = flow.features.create(project.id, 't11', 'T11');
      const f = flow.features.create(project.id, 't12', 'T12'); f.worktree = wt; f.branch = 'feature/t12'; f.reservationsAck = true;
      f.stages.push({ stage: 'build', runId: 'b', model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso() });
      flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'review and verification are clean — ready to ship', openedAt: iso() });
      r.landOnMain({ 'app.txt': 'one\nTWO from t11\nthree\n' }, 't11 merged');
      flow.syncSiblings(project, a);
      let g = flow.features.get(project.id, 't12')!;
      expect(g.phase).toBe('autopilot');
      expect(started.map((x) => x.stage)).toEqual(['fix']);
      expect(started[0].args).toMatch(/resolve conflicts.*app\.txt/);
      // what certified the old tree is gone: the review and the verify run again
      expect(fs.existsSync(path.join(wt, 'specs', 'reports', 't12.verdict.json'))).toBe(false);
      expect(fs.existsSync(path.join(wt, 'specs', 'reports', 't12.verify.json'))).toBe(false);
      // the fix ended but left a marker: a CP2 that names the file — never CP3
      g.stages[g.stages.length - 1].status = 'done'; g.stages[g.stages.length - 1].note = 'resolve conflicts — merge origin/main (t11 merged)'; g.currentRunId = null; flow.features.save(g);
      rep('verdict', { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} }); rep('verify', { verdict: 'PASS' }); // even with clean reports on disk
      await flow.advance(project, g);
      g = flow.features.get(project.id, 't12')!;
      expect(g.phase).toBe('cp2');
      expect(g.checkpoint).toMatchObject({ cause: 'conflict' });
      expect(g.checkpoint!.reason).toMatch(/app\.txt/);
      // the developer resolves it and continues: no marker left — the autopilot goes on, reviewing the new tree again
      write(path.join(wt, 'app.txt'), 'one\nTWO from t11 and t12\nthree\n');
      fs.rmSync(path.join(wt, 'specs', 'reports', 't12.verdict.json')); fs.rmSync(path.join(wt, 'specs', 'reports', 't12.verify.json'));
      flow.checkpoint(project.id, 't12', { action: 'continue' });
      await new Promise((res) => setTimeout(res, 50));
      expect(started.map((x) => x.stage)).toEqual(['fix', 'review']);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('a committed conflict with uncommitted work: the merge waits in progress, cohorte commits it once resolved, then puts the work back', () => {
    const r = repos();
    try {
      const wt = r.worktree('c2');
      write(path.join(wt, 'app.txt'), 'one\nTWO from c2\nthree\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'c2');
      write(path.join(wt, 'wip.txt'), 'wip\n'); git(wt, 'add', 'wip.txt'); // uncommitted
      r.landOnMain({ 'app.txt': 'one\nTWO from main\nthree\n' });
      const res = syncWithDefault(wt, 'main');
      expect(res).toMatchObject({ status: 'conflict', inProgress: true, conflicts: ['app.txt'] });
      expect(fs.existsSync(path.join(wt, 'wip.txt'))).toBe(false); // put aside while the merge waits
      expect(finishMerge(wt)).toMatchObject({ clean: false, committed: false, files: ['app.txt'] });
      write(path.join(wt, 'app.txt'), 'one\nTWO from both\nthree\n'); // what the fix stage does, with Edit
      const fin = finishMerge(wt);
      expect(fin).toMatchObject({ clean: true, committed: true });
      expect(git(wt, 'rev-list', '--parents', '-1', 'HEAD').split(' ')).toHaveLength(3); // a merge commit
      expect(fs.readFileSync(path.join(wt, 'wip.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('wip\n');
      expect(git(wt, 'stash', 'list')).toBe('');
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('TEP-11: a ticket unblocked by its dependency\'s merge fast-forwards onto main before its build — its own spec kept', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('t11'); frozen(wt, 't11'); // framed before t10 merged: nothing committed of its own
      // the stale verdict of the build that started on the old base
      reports(wt, 't11')('readiness', { verdict: 'NOT-READY', gaps: ['dependency: the branch is at aec837e'] });
      // t10 merged — and main got a copy of t11's spec too (the main checkout committed it)
      r.landOnMain({ 'dep.txt': 't10\n', 'specs/t11.md': '---\nfeature_id: t11\nstatus: draft\n---\n# old\n' }, 't10 merged');
      const main = git(r.proj, 'rev-parse', 'HEAD');
      const f = flow.features.create(project.id, 't11', 'T11'); f.worktree = wt; f.branch = 'feature/t11';
      flow.features.phase(f, 'autopilot');
      await flow.advance(project, f);
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(main); // a fast-forward: no merge commit
      expect(fs.readFileSync(path.join(wt, 'specs', 't11.md'), 'utf8')).toMatch(/status: frozen/); // the worktree's spec kept
      expect(fs.existsSync(path.join(wt, 'specs', 'reports', 't11.readiness.json'))).toBe(false); // checked again by the build
      expect(started.map((x) => x.stage)).toEqual(['build']);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('a conflict before the first build is a CP2 "conflict" that lists the files — not a NOT-READY', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('k'); frozen(wt, 'k');
      write(path.join(wt, 'app.txt'), 'one\nTWO from k\nthree\n'); git(wt, 'add', 'app.txt'); git(wt, 'commit', '-q', '-m', 'k');
      r.landOnMain({ 'app.txt': 'one\nTWO from dep\nthree\n' }, 'dependency merged');
      const f = flow.features.create(project.id, 'k', 'K'); f.worktree = wt; f.branch = 'feature/k';
      flow.features.phase(f, 'autopilot');
      await flow.advance(project, f);
      const g = flow.features.get(project.id, 'k')!;
      expect(g.phase).toBe('cp2');
      expect(g.checkpoint).toMatchObject({ cause: 'conflict' });
      expect(g.checkpoint!.reason).toMatch(/before the build.*app\.txt/);
      expect(started).toEqual([]);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('nothing is reviewed, verified or offered to ship before a build of the plan ended', () => {
  type F = NonNullable<ReturnType<Flow['features']['get']>>;
  const rec = (stage: string, over: Partial<StageRecord> = {}): StageRecord => ({ stage, runId: `${stage}-0`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso(), ...over });
  const report = (wt: string, name: string, body: unknown): void => write(path.join(wt, 'specs', 'reports', name), JSON.stringify(body));
  const spec = (wt: string, id: string, status = 'frozen'): void => write(path.join(wt, 'specs', `${id}.md`), `---\nfeature_id: ${id}\nstatus: ${status}\n---\n# ${id}\n`);
  const SHIP = { verdict: 'SHIP', unreviewed: [], blocking: 0, severity: { HIGH: 0, MEDIUM: 0 } };
  const run = async (id: string, go: (x: { r: ReturnType<typeof repos>; flow: Flow; project: ReturnType<typeof flowFor>['project']; wt: string; f: F; ran: () => string[]; end: (status?: string) => Promise<void>; next: () => Promise<void> }) => Promise<void>): Promise<void> => {
    const r = repos(); const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree(id); spec(wt, id);
      const f = flow.features.create(project.id, id, id) as F; f.worktree = wt; f.branch = `feature/${id}`;
      const next = async (): Promise<void> => { flow.features.phase(f, 'autopilot'); await flow.advance(project, f); };
      const end = async (status = 'done'): Promise<void> => {
        const s = f.stages[f.stages.length - 1]; s.status = status as StageRecord['status']; s.endedAt = iso(); f.currentRunId = null; flow.features.save(f);
        if (status === 'done') await next();
      };
      await go({ r, flow, project, wt, f, ran: () => started.map((x) => x.stage), end, next });
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  };
  const settle = (): Promise<unknown> => new Promise((res) => setTimeout(res, 50));

  it.each([['the engine commits the merge', false], ['the fix committed it itself', true]])('a fix that resolved the conflict found before the build leads to the build — %s', (_, itself) => run('k', async ({ r, flow, project, wt, f, ran, end, next }) => {
    write(path.join(wt, 'app.txt'), 'one\nTWO from k\nthree\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'k');
    r.landOnMain({ 'app.txt': 'one\nTWO from dep\nthree\n' }, 'dependency merged');
    await next();
    expect(f.checkpoint).toMatchObject({ cause: 'conflict' });
    flow.checkpoint(project.id, 'k', { action: 'correct', text: 'keep both' });
    write(path.join(wt, 'app.txt'), 'one\nTWO from both\nthree\n');
    if (itself) { git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'merge main'); }
    await end();
    expect(ran()).toEqual(['fix', 'build']);
  }));

  it.each(['review', 'verify'])('a %s stopped on a plan never built: continue builds', (stage) => run('c', async ({ flow, project, f, ran }) => {
    f.stages.push(rec('fix'), rec(stage, { status: 'stopped' }));
    flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'you cancelled it', openedAt: iso() });
    flow.checkpoint(project.id, 'c', { action: 'continue' }); await settle();
    expect(ran()).toEqual(['build']);
  }));

  it('correct after a build that was stopped: the fix, then the build — a report that build left counts for nothing', () => run('s', async ({ flow, project, wt, f, ran, end }) => {
    report(wt, 's.build.json', { surfaces: { api: 'ok' } });
    f.stages.push(rec('build', { status: 'stopped', endedAt: new Date(Date.now() + 5).toISOString() }));
    flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'you stopped the build run', openedAt: iso() });
    flow.checkpoint(project.id, 's', { action: 'correct', text: 'use the other table' });
    await end();
    expect(ran()).toEqual(['fix', 'build']);
  }));

  it('a new plan is built, whatever the reports of the plan before say; those are set aside', () => run('n', async ({ wt, f, ran, next }) => {
    report(wt, 'n.build.json', { surfaces: { api: 'ok' } }); report(wt, 'n.verdict.json', SHIP); report(wt, 'n.verify.json', { verdict: 'PASS' });
    await settle();
    f.stages.push(rec('build'), rec('review'), rec('verify')); Flow.newPlan(f);
    await next();
    expect(ran()).toEqual(['build']);
    expect(['verdict', 'verify'].filter((x) => fs.existsSync(path.join(wt, 'specs', 'reports', `n.${x}.json`)))).toEqual([]);
  }));

  it('built outside the autopilot counts: a report written since the plan, a PR already open', () => run('o', async ({ wt, f, ran, end, next }) => {
    Flow.newPlan(f); await settle(); report(wt, 'o.build.json', { surfaces: { api: 'ok' } });
    await next();
    expect(ran()).toEqual(['review']);
    fs.rmSync(path.join(wt, 'specs', 'reports'), { recursive: true });
    f.stages = [rec('fix')]; f.epoch = 0; f.planAt = null; f.pr = { number: 3, url: '', state: 'OPEN', checks: null } as unknown as F['pr'];
    await next();
    expect(ran()).toEqual(['review', 'review']);
    report(wt, 'o.verdict.json', SHIP);
    await end();
    expect(ran()).toEqual(['review', 'review', 'verify']); // never a build of a PR that is open
  }));

  it('an open PR whose conflict was fixed: `shipped` written back by the fix hides neither the review nor the verify', () => run('p', async ({ wt, f, ran, next }) => {
    report(wt, 'p.build.json', { surfaces: { api: 'ok' } }); spec(wt, 'p', 'shipped');
    f.stages.push(rec('build'), rec('fix'), rec('sync', { note: 'conflicts resolved — merged' })); f.pr = { number: 334, url: '', state: 'OPEN', checks: null } as unknown as F['pr'];
    await next();
    expect(f.phase).toBe('autopilot'); expect(ran()).toEqual(['review']);
    expect(fs.readFileSync(path.join(wt, 'specs', 'p.md'), 'utf8')).toContain('status: in-review');
  }));
});

describe('reframe decided at a terminal that detaches', () => {
  it('the lead is asked by the drive that resumes it; a lead that cannot be asked leaves a CP2 that says so', () => {
    const r = repos(); const { project, flow } = flowFor(r.proj, r.base);
    try {
      const f = flow.features.create(project.id, 'q', 'Q'); f.worktree = r.worktree('q'); f.leadRunId = 'lead';
      const said: string[] = []; let refuse: string | null = null;
      (flow.runs as unknown as { get: unknown }).get = (id: string) => (id === 'lead' ? { id: 'lead', status: 'done' } : undefined);
      (flow.runs as unknown as { reply: unknown }).reply = (_r: unknown, text: string) => { if (!refuse) said.push(text); return refuse; };
      const decide = (): void => {
        flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the review is not converging', openedAt: iso() });
        flow.checkpoint(project.id, 'q', { action: 'reframe', text: 'split it', defer: true });
        expect(f).toMatchObject({ phase: 'framing', checkpoint: null, pending: { stage: 'reframe', decision: 'cp2-reframe' } });
      };
      decide(); expect(said).toEqual([]);
      flow.resume(project.id, 'q');
      expect(said).toHaveLength(1); expect(said[0]).toMatch(/paused at CP2: the review is not converging\.\nThe developer asks you to re-frame: split it\n/);
      expect(f).toMatchObject({ phase: 'framing', pending: null });
      refuse = 'the session is gone'; decide();
      flow.resume(project.id, 'q');
      expect(f.phase).toBe('cp2'); expect(f.checkpoint!.reason).toMatch(/could not be asked to re-frame \(the session is gone\)/);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('a plan approved at a terminal that detaches (CP1, no words)', () => {
  const lead = (flow: Flow, said: string[], refuse: () => string | null): void => {
    (flow.runs as unknown as { get: unknown }).get = (id: string) => (id === 'lead' ? { id: 'lead', status: 'done' } : undefined);
    (flow.runs as unknown as { reply: unknown }).reply = (_r: unknown, text: string) => { const no = refuse(); if (!no) said.push(text); return no; };
  };

  it('the lead freezes the spec in the drive that resumes it; a lead that cannot be asked opens CP1 again', () => {
    const r = repos(); const { project, flow } = flowFor(r.proj, r.base);
    try {
      const f = flow.features.create(project.id, 'q', 'Q'); f.worktree = r.worktree('q'); f.leadRunId = 'lead';
      const said: string[] = []; let no: string | null = null; lead(flow, said, () => no);
      const approve = (): void => {
        flow.features.phase(f, 'cp1', { kind: 'cp1', reason: 'the plan is ready', openedAt: iso() });
        flow.checkpoint(project.id, 'q', { action: 'approve', defer: true });
        expect(f).toMatchObject({ phase: 'freezing', checkpoint: null, pending: { stage: 'freeze', decision: 'cp1-approve' } });
      };
      approve(); expect(said).toEqual([]);
      flow.resume(project.id, 'q');
      expect(said).toHaveLength(1); expect(said[0]).toMatch(/^CP1 APPROVED/); expect(said[0]).not.toMatch(/They add/);
      expect(f).toMatchObject({ phase: 'freezing', pending: null });
      no = 'the session is gone'; approve();
      flow.resume(project.id, 'q');
      expect(f).toMatchObject({ phase: 'cp1', pending: null }); expect(f.checkpoint!.reason).toMatch(/could not be asked to freeze the spec \(the session is gone\)/);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('a plan framed in a plain session: the autopilot waits for the drive too', () => {
    const r = repos(); const { project, flow } = flowFor(r.proj, r.base);
    try {
      const f = flow.features.create(project.id, 's', 'S'); f.worktree = r.worktree('s'); f.sessionLead = true;
      write(path.join(f.worktree, 'specs', 's.md'), '---\nfeature_id: s\nstatus: frozen\n---\n# s\n'); flow.features.phase(f, 'framing');
      flow.checkpoint(project.id, 's', { action: 'approve', defer: true });
      expect(f).toMatchObject({ phase: 'autopilot', pending: { stage: 'advance', decision: 'cp1-approve' }, stages: [] });
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('two tickets that each add their line to a journal of the pipeline', () => {
  const J = 'specs/_decisions.md'; const B = 'specs/refactor-backlog.md';
  const at = '# Decisions\n\n## Live\n\n- 1 · a · one\n';
  const tail = '\n## Superseded\n';
  const setup2 = () => {
    const r = repos(); r.landOnMain({ [J]: at + tail, [B]: `## api\n- old\n` }, 'journals');
    return { r, wt: r.worktree('j') };
  };
  const has = (wt: string, f: string): string => fs.readFileSync(path.join(wt, f), 'utf8').replace(/\r\n/g, '\n');

  it.each([['committed', true], ['uncommitted', false]])('both lines kept, main\'s first, and the merge is made — the ticket\'s work %s', (_, committed) => {
    const { r, wt } = setup2();
    try {
      write(path.join(wt, J), `${at}- 2 · a · mine${'\n'}${tail}`); write(path.join(wt, B), '## api\n- old\n- mine\n');
      if (committed) { git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'mine'); }
      r.landOnMain({ [J]: `${at}- 2 · a · theirs\n${tail}`, [B]: '## api\n- old\n- theirs\n' });
      expect(syncWithDefault(wt, 'main')).toMatchObject({ status: 'merged', conflicts: [] });
      expect(has(wt, J)).toBe(`${at}- 2 · a · theirs\n- 2 · a · mine\n${tail}`);
      expect(has(wt, B)).toBe('## api\n- old\n- theirs\n- mine\n');
      expect(conflictState(wt)).toEqual({ merging: false, unmerged: [], markers: [] });
      expect(git(wt, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD')).toBe('');
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('a line changed on both sides, or another file in conflict, is still a conflict — of those files only', () => {
    const { r, wt } = setup2();
    try {
      write(path.join(wt, J), `${at}- mine\n${tail}`); write(path.join(wt, B), '## api\n- old, mine\n'); write(path.join(wt, 'app.txt'), 'mine\n');
      git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'mine');
      r.landOnMain({ [J]: `${at}- theirs\n${tail}`, [B]: '## api\n- old, theirs\n', 'app.txt': 'theirs\n' });
      const s = syncWithDefault(wt, 'main');
      expect(s.status).toBe('conflict'); expect(s.conflicts.sort()).toEqual(['app.txt', B].sort());
      expect(has(wt, J)).toContain('- theirs\n- mine\n');
    } finally { fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('only added list lines: a heading, prose, or a removed line is not', () => {
    const hunk = (o: string, b: string, t: string): string => `a\n<<<<<<< o\n${o}||||||| b\n${b}=======\n${t}>>>>>>> t\nz`;
    expect(mergeJournal(hunk('- x\n- s\n', '', '- s\n- y\n'), 'ours')).toBe('a\n- x\n- s\n- y\nz');
    for (const h of [hunk('## x\n', '', '- y\n'), hunk('prose\n', '', '- y\n'), hunk('', '- b\n', '- b\n- y\n'), 'a\n<<<<<<< o\n- x\n']) expect(mergeJournal(h, 'ours')).toBeNull();
  });
});

describe('COH-53 — the NOT-READY dead end', () => {
  it('a NOT-READY verdict older than the spec is stale; continue checks again; correct goes to the lead; CP1 approve resets the memory', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('n'); git(wt, 'commit', '-q', '--allow-empty', '-m', 'own'); // contains main: no sync
      const spec = path.join(wt, 'specs', 'n.md');
      write(spec, '---\nfeature_id: n\nstatus: frozen\n---\n# n\n');
      const ready = path.join(wt, 'specs', 'reports', 'n.readiness.json');
      write(ready, JSON.stringify({ verdict: 'NOT-READY' }));
      const old = Date.now() / 1000 - 60; fs.utimesSync(spec, old, old); // the verdict is newer than the spec
      const f = flow.features.create(project.id, 'n', 'N'); f.worktree = wt; f.branch = 'feature/n';
      // the build that only wrote the verdict, then a fix and a review (the TEP-11 memory)
      f.stages.push({ stage: 'build', runId: 'b', model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso(), notReady: true });
      flow.features.phase(f, 'autopilot');
      await flow.advance(project, f);
      let g = flow.features.get(project.id, 'n')!;
      expect(g.checkpoint).toMatchObject({ cause: 'not-ready' });

      // correct: the lead completes the spec (a fix stage never rewrites the verdict)
      const replies: string[] = [];
      (flow.runs as unknown as { get: unknown }).get = (id: string) => (id === 'lead' ? { id: 'lead', status: 'done' } : undefined);
      (flow.runs as unknown as { reply: unknown }).reply = (_r: unknown, text: string) => { replies.push(text); return null; };
      g.leadRunId = 'lead'; flow.features.save(g);
      g = flow.checkpoint(project.id, 'n', { action: 'correct', text: 'the cancellation window is 24h' });
      expect(g.phase).toBe('freezing');
      expect(replies[0]).toMatch(/not ready to build.*n\.readiness\.stale\.json[\s\S]*24h/);
      expect(fs.existsSync(ready)).toBe(false);
      expect(started).toEqual([]);

      // a verdict older than the spec (the spec was completed since) is set aside by itself
      write(ready, JSON.stringify({ verdict: 'NOT-READY' }));
      const older = Date.now() / 1000 - 120; fs.utimesSync(ready, older, older); fs.utimesSync(spec, older + 60, older + 60);
      flow.features.phase(g, 'autopilot');
      await flow.advance(project, g);
      expect(fs.existsSync(ready)).toBe(false);
      expect(started.map((x) => x.stage)).toEqual(['build']); // the stopped build is no build: it runs (and re-checks)

      // CP1 approve on a new plan: the autopilot's memory starts afresh
      g = flow.features.get(project.id, 'n')!;
      g.stages[g.stages.length - 1].status = 'done'; g.currentRunId = null; g.rounds = 3; g.failures = { review: 1 };
      flow.features.phase(g, 'cp1', { kind: 'cp1', reason: 'the plan is ready', openedAt: iso() });
      g = flow.checkpoint(project.id, 'n', { action: 'approve' });
      expect(g.phase).toBe('freezing');
      expect(g.epoch).toBe(g.stages.length);
      expect(g.rounds).toBe(0); expect(g.failures).toEqual({});
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });

  it('continue at a NOT-READY CP2 runs the readiness check again instead of re-reading the verdict', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('c'); git(wt, 'commit', '-q', '--allow-empty', '-m', 'own');
      write(path.join(wt, 'specs', 'c.md'), '---\nfeature_id: c\nstatus: frozen\n---\n# c\n');
      const old = Date.now() / 1000 - 60; fs.utimesSync(path.join(wt, 'specs', 'c.md'), old, old);
      write(path.join(wt, 'specs', 'reports', 'c.readiness.json'), JSON.stringify({ verdict: 'NOT-READY' }));
      const f = flow.features.create(project.id, 'c', 'C'); f.worktree = wt; f.branch = 'feature/c';
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the spec is not ready to build', openedAt: iso(), cause: 'not-ready' });
      flow.checkpoint(project.id, 'c', { action: 'continue' });
      await new Promise((res) => setTimeout(res, 50));
      expect(started.map((x) => x.stage)).toEqual(['build']);
      expect(fs.existsSync(path.join(wt, 'specs', 'reports', 'c.readiness.stale.json'))).toBe(true);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-53 — a CP3 approval that merges main first is no integrity breach', () => {
  it('CP3 approve → sync merge → review → verify → ship → PR merged → the closing reaches done, seen from another process too', async () => {
    const r = repos();
    const { project, flow, started } = flowFor(r.proj, r.base);
    // another cohorte process on the same files (a `cohorte run` board, a host): it reads every step
    const other = new Flow({ globalDir: path.join(r.base, 'claude'), runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(r.base, 'data'), by: 'ui' });
    try {
      const wt = r.worktree('cards');
      write(path.join(wt, 'specs', 'cards.md'), '---\nfeature_id: cards\nstatus: frozen\n---\n# cards\n');
      write(path.join(wt, 'cards.txt'), 'c\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'cards');
      const rep = (k: string, v: unknown): void => write(path.join(wt, 'specs', 'reports', `cards.${k}.json`), JSON.stringify(v));
      rep('readiness', { verdict: 'READY' }); rep('build', { surfaces: { api: 'ok' }, dead: [] });
      rep('verdict', { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} }); rep('verify', { verdict: 'PASS' });
      const f = flow.features.create(project.id, 'cards', 'Cards'); f.worktree = wt; f.branch = 'feature/cards'; f.reservationsAck = true;
      f.stages.push({ stage: 'build', runId: 'b1', model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso() });
      flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      const seen = () => other.features.get(project.id, 'cards')!;
      expect(seen().phase).toBe('cp3');
      r.landOnMain({ 'other.txt': 'o\n' }, 'a sibling merged');

      flow.checkpoint(project.id, 'cards', { action: 'approve' });
      await new Promise((res) => setTimeout(res, 50));
      // the review and verify after the merge take minutes: the approval is well before what the other process sees next
      const back = (iso0: string): string => new Date(new Date(iso0).getTime() - 600000).toISOString();
      const log = path.join(r.base, 'data', 'human', `${project.id}.jsonl`);
      fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => { const e = JSON.parse(l); e.at = back(e.at); return JSON.stringify(e); }).join('\n') + '\n');
      const h0 = flow.features.get(project.id, 'cards')!; h0.shipOnClean = back(h0.shipOnClean as string); flow.features.save(h0);
      expect(seen().phase).toBe('autopilot'); expect(seen().integrity ?? null).toBeNull();
      const finish = async (k: string, v: unknown): Promise<void> => {
        rep(k, v);
        const g = flow.features.get(project.id, 'cards')!;
        if (k === 'verdict') certify(g);
        g.stages[g.stages.length - 1].status = 'done'; g.currentRunId = null; flow.features.save(g);
        expect(seen().integrity ?? null).toBeNull();
        await flow.advance(project, g);
      };
      await finish('verdict', { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} });
      await finish('verify', { verdict: 'PASS' });
      expect(started.map((x) => x.stage)).toEqual(['review', 'verify', 'ship']);
      expect(seen().phase).toBe('shipping');
      expect(seen().integrity ?? null).toBeNull(); // the 1.5.5 regression: "jumped from autopilot to shipping without CP3"

      // the ship opened the PR, which then merged on the host: the closing runs to done
      let g = flow.features.get(project.id, 'cards')!;
      g.stages[g.stages.length - 1].status = 'done'; g.currentRunId = null;
      g.pr = { number: 9, url: 'u', state: 'OPEN', checks: null as never };
      flow.features.phase(g, 'pr');
      expect(seen()).toMatchObject({ phase: 'pr' });
      expect(seen().integrity ?? null).toBeNull();
      await (flow as unknown as { onMerged: (p: unknown, f: unknown) => Promise<void> }).onMerged(project, g);
      expect(started.map((x) => x.stage)).toEqual(['review', 'verify', 'ship', 'learn']);
      g = flow.features.get(project.id, 'cards')!;
      g.stages[g.stages.length - 1].status = 'done'; g.currentRunId = null; flow.features.save(g);
      (flow as unknown as { close: (p: unknown, f: unknown) => void }).close(project, g);
      expect(seen().phase).toBe('done');
      expect(seen().integrity ?? null).toBeNull();
    } finally { other.stop(); flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});

describe('COH-52 — in the flow: the verify brief carries the ticket\'s plan, its end ticks what it proved', () => {
  it('TEP-16: the touched route is captured and, once verify passed, the main flow and mobile-first are ticked', async () => {
    const r = repos();
    write(path.join(r.proj, '.claude', 'profile.json'), JSON.stringify({ commands: { e2e: 'pnpm exec playwright test' },
      verify: { dev_server: { command: 'pnpm dev --port {port}', ready: 'http://localhost:{port}/', port: 5180 }, e2e_env: { MAIL_LOG: '{log}' },
        surfaces: { web: { routes: 'apps/web/src/routes/{route}.tsx' } } } }));
    const { project, flow } = flowFor(r.proj, r.base);
    try {
      const wt = r.worktree('tep-16');
      write(path.join(wt, 'apps/web/src/routes/_app/classes.tsx'), 'export {}\n');
      write(path.join(wt, 'specs', 'tep-16.md'), '---\nstatus: frozen\n---\n## 9. Acceptance criteria / DoD\n- [ ] main flow · runtime: e2e\n- [ ] Mobile-first / responsive verified (if UI) · runtime\n');
      const f = flow.features.create(project.id, 'tep-16', 'Classes'); f.worktree = wt; f.branch = 'feature/tep-16';
      const plan = flow.verifyPlanOf(project, f);
      expect(plan.flags.join(' ')).toMatch(/--screenshot "web\/classes=http:\/\/localhost:\{port\}\/classes"/);
      expect(plan.flags.join(' ')).toContain('--env "MAIL_LOG={log}"');
      write(path.join(wt, 'specs', 'reports', 'tep-16.verify.json'), JSON.stringify({ verdict: 'PASS', checks: [{ name: 'e2e', status: 'PASS' }, { name: 'mobile', status: 'PASS' }] }));
      f.stages.push({ stage: 'verify', runId: 'v', model: 'sonnet', status: 'running', costUsd: null, startedAt: iso(), endedAt: null });
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'x', openedAt: iso() }); // not autopilot: nothing advances after
      await (flow as unknown as { onStageEnd: (r: unknown, f: unknown) => Promise<void> }).onStageEnd({ id: 'v', projectId: project.id, status: 'done', result: null, endedAt: iso(), meta: { stage: 'verify' }, events: [] }, f);
      const spec = fs.readFileSync(path.join(wt, 'specs', 'tep-16.md'), 'utf8');
      expect(spec).toMatch(/- \[x\] main flow/);
      expect(spec).toMatch(/- \[x\] Mobile-first/);
    } finally { flow.stop(); fs.rmSync(r.base, { recursive: true, force: true }); }
  });
});
