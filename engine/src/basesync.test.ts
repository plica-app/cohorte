// COH-48: open features follow the default branch — a sibling's merge is merged into them (never a rebase), conflicts
// start a targeted fix stage, duplicate migration numbers are renumbered, and CP3 never ships a stale branch.
// Real git repos with a bare "origin"; no `claude` (startStage is recorded, not spawned).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import { migrationParser, renumberMigrations, reserveMigration, syncWithDefault } from './basesync';
import type { StageRecord } from '../shared/api';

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

  it('conflicts: the merge is aborted and a targeted fix stage starts instead of a CP2', () => {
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
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(before);
      expect(git(wt, 'status', '--porcelain', '--untracked-files=no')).toBe('');
      expect(started).toHaveLength(1);
      expect(started[0].stage).toBe('fix');
      expect(started[0].args).toMatch(/^d .*git merge --no-edit origin\/main.*keeping BOTH.*regenerate generated files.*app\.txt/);
      const g = flow.features.get(project.id, 'd')!;
      expect(g.phase).toBe('autopilot');
      expect(fs.existsSync(path.join(wt, 'specs', 'reports', 'd.verify.json'))).toBe(false); // verify runs again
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
      rep('verdict', { verdict: 'SHIP', blocking: 0, severity: {} }); rep('verify', { verdict: 'PASS' });
      const f = flow.features.create(project.id, 's', 'S'); f.worktree = wt; f.branch = 'feature/s'; f.reservationsAck = true;
      f.stages.push({ stage: 'verify', runId: 'v1', model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso() });
      flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      r.landOnMain({ 'other.txt': 'o\n' });
      const main = git(r.proj, 'rev-parse', 'HEAD');

      flow.checkpoint(project.id, 's', { action: 'approve' });
      await new Promise((res) => setTimeout(res, 50));
      expect(git(wt, 'merge-base', '--is-ancestor', main, 'HEAD')).toBe('');
      expect(started.map((x) => x.stage)).toEqual(['verify']); // never ship before verifying the merged tree
      let g = flow.features.get(project.id, 's')!;
      expect(g.shipOnClean).toBeTruthy();
      expect(g.phase).toBe('autopilot');

      // the verify run passes on the merged tree: the ship starts without a second CP3
      rep('verify', { verdict: 'PASS' });
      g.stages[g.stages.length - 1].status = 'done'; g.currentRunId = null; flow.features.save(g);
      await flow.advance(project, g);
      expect(started.map((x) => x.stage)).toEqual(['verify', 'ship']);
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
      rep('verdict', { verdict: 'SHIP', blocking: 0, severity: {} }); rep('verify', { verdict: 'PASS' });
      const f = flow.features.create(project.id, 'c', 'C'); f.worktree = wt; f.branch = 'feature/c'; f.reservationsAck = true;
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
