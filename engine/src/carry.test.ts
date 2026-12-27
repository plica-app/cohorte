// A merge of the default branch that leaves the ticket's own diff as it was reviewed asks for no new review (carry.ts):
// real git repos with a bare "origin", the repo's own preflight and feature-diff scripts, stages recorded, not spawned.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import { checkCommands, contentTree, featureDiff, restamp, stampOf, specDigest } from './carry';
import type { StageRecord } from '../shared/api';

const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (f: string, s: string): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const read = (f: string): string => fs.readFileSync(f, 'utf8');
vi.setConfig({ testTimeout: 30000 }); // real git repositories: slow on a loaded machine
const iso = (): string => new Date().toISOString();
const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');
/** A shipped script, whatever its form (a shell script, or a Node one). */
const script = (name: string): { file: string; args: string[]; base: string } => {
  const js = ['cjs', 'js', 'mjs'].map((x) => `${name}.${x}`).find((n) => fs.existsSync(path.join(SCRIPTS, n)));
  return js ? { file: process.execPath, args: [path.join(SCRIPTS, js)], base: js } : { file: 'sh', args: [path.join(SCRIPTS, `${name}.sh`)], base: `${name}.sh` };
};

/** A project whose feature `f` is reviewed (SHIP) and verified (PASS), at CP3; its work is uncommitted. */
function reviewed(o: { commands?: Record<string, string>; stamp?: boolean; preflight?: boolean } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-carry-')));
  const origin = path.join(base, 'origin.git'); const proj = path.join(base, 'proj'); const wt = path.join(base, 'proj-f');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  git(base, 'clone', '-q', origin, proj);
  for (const [k, v] of [['user.email', 't@t.t'], ['user.name', 'T'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(proj, 'config', k, v);
  git(proj, 'checkout', '-q', '-b', 'main');
  write(path.join(proj, 'PIPELINE.md'), '# p\n');
  write(path.join(proj, 'app.txt'), 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n');
  write(path.join(proj, '.gitignore'), 'specs/reports/\n.claude/preflight.ok\n.claude/fast\n');
  git(proj, 'add', '-A'); git(proj, 'commit', '-q', '-m', 'init'); git(proj, 'push', '-q', '-u', 'origin', 'main');
  write(path.join(proj, '.claude', 'profile.json'), JSON.stringify({ name: 'p', vcs: { default_branch: 'main' }, commands: o.commands ?? { test: 'node check.js' } }));
  git(proj, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/f', wt, 'origin/main');

  write(path.join(wt, 'mine.txt'), 'the feature\n');
  write(path.join(wt, 'shared.txt'), 'carried by both\n');
  write(path.join(wt, 'check.js'), 'process.exit(require("fs").existsSync("broken.txt") ? 1 : 0);\n');
  const b = git(wt, 'rev-parse', 'HEAD'); const d = featureDiff(wt, b)!;
  write(path.join(wt, 'specs', 'f.md'), `---\nfeature_id: f\nstatus: frozen\n${o.stamp === false ? '' : `reviewed_base: ${b}\nreviewed_digest: ${d.digest}\n`}---\n# f\n`);
  for (const [k, v] of Object.entries({ readiness: { verdict: 'READY' }, build: { surfaces: { api: 'ok' }, dead: [] }, verdict: { verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {} }, verify: { verdict: 'PASS', digest: d.digest, digest_base: b } }))
    write(path.join(wt, 'specs', 'reports', `f.${k}.json`), JSON.stringify(v));
  if (o.preflight !== false) write(path.join(wt, '.claude', 'preflight.ok'), `1 ${b} ${contentTree(wt)}\n`);

  const globalDir = path.join(base, 'claude'); const installed = script('preflight');
  fs.mkdirSync(path.join(globalDir, 'cohorte', 'pipeline', 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(SCRIPTS, installed.base), path.join(globalDir, 'cohorte', 'pipeline', 'scripts', installed.base));
  fs.cpSync(path.join(SCRIPTS, 'lib'), path.join(globalDir, 'cohorte', 'pipeline', 'scripts', 'lib'), { recursive: true }); // what the Node scripts share
  const { project } = registry.add(globalDir, proj);
  const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(base, 'data'), by: 'cli' });
  const started: string[] = [];
  (flow as unknown as { startStage: unknown }).startStage = (_p: unknown, f: { stages: StageRecord[] }, st: string, model: string) => {
    started.push(st);
    f.stages.push({ stage: st, runId: `run-${started.length}`, model, status: 'running', costUsd: null, startedAt: iso(), endedAt: null });
    return { id: `run-${started.length}` };
  };
  const f = flow.features.create(project.id, 'f', 'F'); f.worktree = wt; f.branch = 'feature/f'; f.reservationsAck = true;
  for (const s of ['build', 'review', 'verify']) f.stages.push({ stage: s, runId: s, model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso() });
  flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
  const landOnMain = (files: Record<string, string>): void => {
    for (const [n, s] of Object.entries(files)) write(path.join(proj, n), s);
    git(proj, 'add', '-A'); git(proj, 'commit', '-q', '-m', 'sibling'); git(proj, 'push', '-q', 'origin', 'main');
  };
  const rest = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 20)); await flow.idle(project.id, 'f'); };
  return { base, proj, wt, project, flow, started, landOnMain, rest, get: () => flow.features.get(project.id, 'f')!, digest: d.digest,
    report: (k: string) => path.join(wt, 'specs', 'reports', `f.${k}.json`), done: () => { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); } };
}

describe('a merge of the default branch after the review', () => {
  it('brings only what the branch already carried: approved at CP3, it ships — no review, no verify, no check', async () => {
    const t = reviewed({ commands: { test: 'exit 1' } }); // a check that ran would be red
    try {
      t.landOnMain({ 'shared.txt': 'carried by both\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['ship']);
      expect(t.get()).toMatchObject({ phase: 'shipping', recheck: null, warning: expect.stringMatching(/nothing changed for this ticket: the review stands/) });
      // what the ship checks holds on the new base: the stamps in the spec, the verify, the preflight
      const stamp = stampOf(path.join(t.wt, 'specs', 'f.md'))!;
      expect(stamp.base).toBe(git(t.proj, 'rev-parse', 'HEAD'));
      expect(stamp.digest).not.toBe(t.digest); // shared.txt left the diff
      expect(featureDiff(t.wt, stamp.base)!.digest).toBe(stamp.digest);
      expect(JSON.parse(read(t.report('verify')))).toMatchObject({ verdict: 'PASS', digest: stamp.digest, digest_base: stamp.base, carried_from: { digest: t.digest } });
      expect(read(path.join(t.wt, '.claude', 'preflight.ok'))).toContain(contentTree(t.wt)!);
    } finally { t.done(); }
  });

  it.skipIf(process.platform === 'win32')('brings other files: the project\'s checks run on the merged tree without a model; green, the approval ships', async () => {
    const t = reviewed();
    try {
      git(t.wt, 'add', '-A'); git(t.wt, 'commit', '-q', '-m', 'the feature, committed'); // a merge commit, no fast-forward
      t.landOnMain({ 'elsewhere.txt': 'x\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['ship']);
      expect(t.get().stages.filter((s) => s.stage === 'sync').map((s) => s.note)).toEqual([
        expect.stringMatching(/^merged origin\/main — this ticket's own changes are the ones reviewed: the review stands, the checks run again$/),
        expect.stringMatching(/^the checks are green after merging origin\/main/)]);
      expect(read(path.join(t.wt, 'specs', 'reports', 'f.preflight.txt'))).toContain('$ node check.js');
      expect(read(path.join(t.wt, '.claude', 'preflight.ok'))).toContain(contentTree(t.wt)!);
    } finally { t.done(); }
  });

  it.skipIf(process.platform === 'win32')('…red: what main brought breaks this ticket — the review starts over, and the approval still ships once it is clean', async () => {
    const t = reviewed();
    try {
      t.landOnMain({ 'broken.txt': 'x\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['review']);
      expect(t.get().shipOnClean).toBeTruthy();
      expect(t.get().stages.at(-2)!.note).toMatch(/they are red \(specs\/reports\/f\.preflight\.txt\) — reviewed again/);
      expect(fs.existsSync(t.report('verdict'))).toBe(false);
      expect(fs.existsSync(t.report('verify'))).toBe(false);
    } finally { t.done(); }
  });

  it.skipIf(process.platform === 'win32').each(['pause', 'cancel'] as const)('a %s filed while those checks run is obeyed: no ship starts; continue ships on the approval', async (action) => {
    const t = reviewed({ commands: { test: 'sleep 1' } });
    try {
      t.landOnMain({ 'elsewhere.txt': 'x\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      const checks = () => t.flow.jobs.find(t.project.id, 'checks', 'f');
      for (let i = 0; i < 200 && !checks(); i += 1) await new Promise((r) => setTimeout(r, 10));
      expect(checks()).toBeTruthy();
      expect(t.flow.requestControl(t.project.id, 'f', action)).toBe(true);
      await t.rest();
      expect(t.started).toEqual([]);
      expect(t.get()).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(action === 'pause' ? /^paused/ : /^cancelled/) } });
      expect(t.flow.controlRequest(t.project.id, 'f')).toBeNull();
      t.flow.checkpoint(t.project.id, 'f', { action: 'continue' });
      await t.rest();
      expect(t.started).toEqual(['ship']);
    } finally { t.done(); }
  });

  it('a pause filed while the default branch is merged in is obeyed when that merge conflicts: no fix starts until continue', async () => {
    const t = reviewed();
    try {
      git(t.wt, 'add', '-A'); write(path.join(t.wt, 'app.txt'), 'mine\n'); git(t.wt, 'add', '-A'); git(t.wt, 'commit', '-q', '-m', 'mine');
      t.landOnMain({ 'app.txt': 'theirs\n' });
      const f = t.get(); t.flow.features.phase(f, 'autopilot'); f.baseStale = { at: iso(), after: 'sib' }; t.flow.features.save(f);
      expect(t.flow.requestControl(t.project.id, 'f', 'pause')).toBe(true);
      const seen = vi.spyOn(t.flow, 'controlRequest').mockReturnValueOnce(null); // it was not there when the merge began
      await t.flow.advance(t.project, f);
      seen.mockRestore();
      expect(t.started).toEqual([]);
      expect(t.get()).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(/^paused/) } });
      t.flow.checkpoint(t.project.id, 'f', { action: 'continue' });
      await t.rest();
      expect(t.started).toEqual(['fix']);
    } finally { t.done(); }
  });

  it.skipIf(process.platform === 'win32')('a lint or a typecheck alone does not answer for what main brought: reviewed again', async () => {
    const t = reviewed({ commands: { lint: 'true', typecheck: 'true' } });
    try {
      t.landOnMain({ 'elsewhere.txt': 'x\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['review']);
      expect(t.get().stages.at(-2)!.note).toMatch(/declares no test command — reviewed again/);
    } finally { t.done(); }
  });

  it.skipIf(process.platform === 'win32').each(['e2e', 'smoke'])('the project has a %s: the review stands on green tests, the app is run again', async (kind) => {
    const t = reviewed({ commands: { test: 'node check.js', [kind]: 'true' } });
    try {
      t.landOnMain({ 'elsewhere.txt': 'x\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['verify']);
      expect(t.get().shipOnClean).toBeTruthy();
      expect(fs.existsSync(t.report('verdict'))).toBe(true);
      expect(t.get().stages.at(-2)!.note).toMatch(/the checks are green after merging origin\/main — the review stands, the app is verified again/);
    } finally { t.done(); }
  });

  it('no check to run in the profile: nothing answers for what main brought — reviewed again', async () => {
    const t = reviewed({ commands: {} });
    try {
      t.landOnMain({ 'elsewhere.txt': 'x\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['review']);
    } finally { t.done(); }
  });

  it('changed a file this ticket changed too: another patch — reviewed again', async () => {
    const t = reviewed();
    try {
      write(path.join(t.wt, 'app.txt'), 'one\ntwo\nthree\nfour\nfive\nsix\nseven\nEIGHT\n');
      const b = git(t.wt, 'rev-parse', 'HEAD'); restamp(path.join(t.wt, 'specs', 'f.md'), featureDiff(t.wt, b)!);
      t.landOnMain({ 'app.txt': 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['review']);
    } finally { t.done(); }
  });

  it('code changed since the review: nothing certifies it — reviewed again, whatever the merge brought', async () => {
    const t = reviewed();
    try {
      write(path.join(t.wt, 'mine.txt'), 'edited after the review\n');
      t.landOnMain({ 'shared.txt': 'carried by both\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await t.rest();
      expect(t.started).toEqual(['review']);
    } finally { t.done(); }
  });

  it.skipIf(process.platform === 'win32')('a sibling merged while it rested at CP3: back at CP3 without a stage — and it stays there when nothing changed', async () => {
    for (const files of [{ 'elsewhere.txt': 'x\n' }, { 'shared.txt': 'carried by both\n' }] as Record<string, string>[]) {
      const t = reviewed();
      try {
        const a = t.flow.features.create(t.project.id, 'a', 'A');
        t.landOnMain(files);
        t.flow.syncSiblings(t.project, a);
        await t.rest();
        expect(t.started).toEqual([]);
        expect(t.get()).toMatchObject({ phase: 'cp3', baseStale: null, recheck: null });
        expect(git(t.wt, 'merge-base', '--is-ancestor', git(t.proj, 'rev-parse', 'HEAD'), 'HEAD')).toBe('');
      } finally { t.done(); }
    }
  });

  it('a review whose verdict left no stamp (findings to fix): its verdict stands too, by what the engine kept of it', async () => {
    const t = reviewed({ stamp: false });
    try {
      const f = t.get(); f.reviewed = { base: git(t.wt, 'rev-parse', 'HEAD'), digest: t.digest };
      write(t.report('verdict'), JSON.stringify({ verdict: 'REVISE', blocking: 1, severity: { CRITICAL: 1 } }));
      t.flow.features.phase(f, 'autopilot'); f.baseStale = { at: iso(), after: 'a' }; t.flow.features.save(f);
      t.landOnMain({ 'shared.txt': 'carried by both\n' });
      await t.flow.advance(t.project, f);
      expect(t.started).toEqual(['fix']); // not a second review of the same code
    } finally { t.done(); }
  });

  it.skipIf(process.platform === 'win32')('cancelled while the checks run: they stop, the feature rests at CP2, and they run again when it goes on', async () => {
    const t = reviewed({ commands: { test: 'node slow.js' } });
    try {
      write(path.join(t.wt, 'slow.js'), 'if (!require("fs").existsSync(".claude/fast")) setTimeout(() => {}, 60000);\n');
      restamp(path.join(t.wt, 'specs', 'f.md'), featureDiff(t.wt, git(t.wt, 'rev-parse', 'HEAD'))!);
      t.landOnMain({ 'elsewhere.txt': 'x\n' });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' });
      await new Promise((r) => setTimeout(r, 300));
      expect(t.flow.jobs.find(t.project.id, 'checks', 'f')).not.toBeNull();
      expect(t.flow.requestControl(t.project.id, 'f', 'cancel')).toBe(true);
      await t.rest();
      expect(t.get()).toMatchObject({ phase: 'cp2', recheck: { base: 'origin/main' } });
      expect(t.started).toEqual([]);
      write(path.join(t.wt, '.claude', 'fast'), '');
      t.flow.checkpoint(t.project.id, 'f', { action: 'continue' });
      await t.rest();
      expect(t.get().recheck).toBeNull();
      expect(t.started).not.toContain('review');
    } finally { t.done(); }
  });
});

describe('the digest and the checks are the pipeline\'s own', () => {
  it.skipIf(process.platform === 'win32')('featureDiff prints what scripts/feature-diff prints — untracked, renamed, binary and non-ASCII files included', () => {
    const t = reviewed();
    try {
      git(t.wt, 'mv', 'app.txt', 'moved.txt');
      write(path.join(t.wt, 'résumé.md'), 'é\n'); fs.writeFileSync(path.join(t.wt, 'logo.bin'), Buffer.from([0, 1, 2, 255, 10, 0]));
      const b = git(t.wt, 'rev-parse', 'HEAD'); const s = script('feature-diff');
      const r = spawnSync(s.file, [...s.args, '--base', b, '--digest'], { cwd: t.wt, encoding: 'utf8' });
      expect(featureDiff(t.wt, b)!.digest).toBe(r.stdout.trim());
      expect(featureDiff(t.wt, b)!.files.size).toBe(7); // app.txt → moved.txt is two files here
    } finally { t.done(); }
  });

  it('the tree and the digest are those of the scripts, and miss no edit: same size and second as a `git add`, flags, a sparse checkout', async () => {
    const lib = await import(path.join(SCRIPTS, 'lib', 'index.cjs')) as { treeDigest: (d: string) => string | null };
    const t = reviewed();
    try {
      for (const f of ['a.txt', 'dir/é.txt', 'far/z.txt']) write(path.join(t.wt, f), 'one\n');
      git(t.wt, 'add', '-A'); git(t.wt, 'commit', '-qm', 'files');
      const b = git(t.wt, 'rev-parse', 'HEAD'); const s = script('feature-diff'); const seen = new Set([contentTree(t.wt)]);
      const moved = (): void => {
        const tree = contentTree(t.wt); const r = spawnSync(s.file, [...s.args, '--base', b, '--digest'], { cwd: t.wt, encoding: 'utf8' });
        expect(tree).toBe(lib.treeDigest(t.wt)); expect(featureDiff(t.wt, b)!.digest).toBe(r.stdout.trim());
        expect(tree).toMatch(/^[0-9a-f]{40}$/); expect(seen.has(tree)).toBe(false); seen.add(tree);
      };
      git(t.wt, 'config', 'core.trustctime', 'false');
      const at = Math.floor(Date.now() / 1000) - 100; const a = path.join(t.wt, 'a.txt'); const index = path.resolve(t.wt, git(t.wt, 'rev-parse', '--git-path', 'index'));
      write(a, 'two\n'); fs.utimesSync(a, at, at); git(t.wt, 'add', 'a.txt'); fs.utimesSync(index, at, at); moved();
      write(a, 'six\n'); fs.utimesSync(a, at, at); moved();
      git(t.wt, 'update-index', '--assume-unchanged', 'dir/é.txt'); write(path.join(t.wt, 'dir', 'é.txt'), 'two\n'); moved();
      git(t.wt, 'update-index', '--no-assume-unchanged', 'dir/é.txt'); git(t.wt, 'update-index', '--skip-worktree', 'far/z.txt'); write(path.join(t.wt, 'far', 'z.txt'), 'two\n'); moved();
      git(t.wt, 'update-index', '--no-skip-worktree', 'far/z.txt'); git(t.wt, 'add', '-A'); git(t.wt, 'commit', '-qm', 'more');
      const whole = contentTree(t.wt); const note = path.join(t.wt, 'specs', 'note.md');
      write(note, 'one\n'); git(t.wt, 'add', 'specs/note.md'); write(note, 'two\n');
      expect(contentTree(t.wt)).toBe(whole); git(t.wt, 'rm', '-q', '-f', 'specs/note.md'); // staged, then edited again
      git(t.wt, 'sparse-checkout', 'set', 'dir', 'specs', '.claude');
      expect(fs.existsSync(path.join(t.wt, 'far', 'z.txt'))).toBe(false); expect(contentTree(t.wt)).toBe(whole);
      write(path.join(t.wt, 'far', 'z.txt'), 'six\n'); moved();
    } finally { t.done(); }
  });

  it('what a submodule holds is part of the tree and of the digest, as in the scripts and in the gate', async () => {
    const lib = await import(path.join(SCRIPTS, 'lib', 'index.cjs')) as { treeDigest: (d: string, o?: { rev?: string }) => string | null };
    const python = ['python3', 'python'].find((c) => spawnSync(c, ['--version']).status === 0);
    const gate = (at: string): string => spawnSync(python!, ['-B', '-c', "import sys, importlib.util as u; s = u.spec_from_file_location('g', sys.argv[1]); g = u.module_from_spec(s); s.loader.exec_module(g); print(g.tree_digest(sys.argv[2], g.DIGEST_EXCLUDES))",
      path.join(SCRIPTS, '..', 'core', 'hooks', 'gate.py'), at], { encoding: 'utf8' }).stdout.trim().replace('None', 'null');
    const t = reviewed();
    try {
      const who = ['-c', 'user.name=T', '-c', 'user.email=t@t.t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'protocol.file.allow=always'];
      const add = (at: string, from: string, name: string): void => { git(at, ...who, 'submodule', 'add', '-q', from.split('\\').join('/'), name); git(at, ...who, 'commit', '-qm', name); };
      const repo = (name: string): string => { const d = path.join(t.wt, '..', name); write(path.join(d, 'code.txt'), 'one\n'); write(path.join(d, 'specs', 's.md'), 'one\n'); git(d, 'init', '-q'); git(d, 'add', '-A'); git(d, ...who, 'commit', '-qm', 'x'); return d; };
      const mid = repo('mid'); add(mid, repo('deep'), 'in side');
      git(t.wt, 'add', '-A'); add(t.wt, mid, 'vendor/my lib'); git(t.wt, ...who, 'submodule', 'update', '-q', '--init', '--recursive');
      const my = path.join(t.wt, 'vendor', 'my lib'); const b = git(t.wt, 'rev-parse', 'HEAD'); const s = script('feature-diff');
      const trees = new Set<string | null>(); const digests = new Set<string>();
      const agree = (at = t.wt): string | null => {
        const tree = contentTree(at); const r = spawnSync(s.file, [...s.args, '--base', git(at, 'rev-parse', 'HEAD'), '--digest'], { cwd: at, encoding: 'utf8' });
        expect(tree).toBe(lib.treeDigest(at)); if (python) expect(gate(at)).toBe(String(tree)); expect(featureDiff(at, git(at, 'rev-parse', 'HEAD'))?.digest ?? '').toBe(r.stdout.trim());
        return tree;
      };
      const moved = (): void => { const tree = agree(); const d = featureDiff(t.wt, b)!.digest; expect(tree).toMatch(/^[0-9a-f]{40}$/); expect(trees.has(tree)).toBe(false); expect(digests.has(d)).toBe(false); trees.add(tree); digests.add(d); };
      moved(); const clean = contentTree(t.wt); expect(clean).toBe(lib.treeDigest(t.wt, { rev: 'HEAD' }));
      write(path.join(my, 'code.txt'), 'two\n'); moved();
      const index = path.join(git(my, 'rev-parse', '--absolute-git-dir'), 'index'); fs.utimesSync(path.join(my, 'specs', 's.md'), 1e9, 1e9);
      const was = fs.readFileSync(index); contentTree(t.wt); expect(fs.readFileSync(index).equals(was)).toBe(true);
      git(my, 'add', 'code.txt'); expect(trees.has(agree())).toBe(true); // staged: the same content
      write(path.join(my, 'new é.txt'), 'new\n'); moved();
      write(path.join(my, 'specs', 's.md'), 'two\n'); moved();
      write(path.join(my, 'in side', 'code.txt'), 'two\n'); moved();
      git(my, ...who, 'submodule', 'foreach', '-q', 'git reset -q --hard'); git(my, 'reset', '-q', '--hard'); git(my, 'clean', '-qfd'); expect(agree()).toBe(clean);
      write(path.join(t.wt, 'a repo', 'f.txt'), 'one\n'); git(path.join(t.wt, 'a repo'), 'init', '-q'); git(path.join(t.wt, 'a repo'), 'add', '-A'); git(path.join(t.wt, 'a repo'), ...who, 'commit', '-qm', 'x'); moved();
      write(path.join(t.wt, 'a repo', 'f.txt'), 'two\n'); moved();
      const bare = path.join(t.wt, '..', 'bare'); git(t.wt, 'clone', '-q', t.wt, bare); expect(agree(bare)).toBe(clean);
      git(my, 'config', 'filter.bad.clean', 'false'); git(my, 'config', 'filter.bad.required', 'true'); write(path.join(path.dirname(index), 'info', 'attributes'), 'bad.txt filter=bad\n');
      write(path.join(my, 'bad.txt'), 'x\n'); expect(agree()).toBeNull(); fs.rmSync(path.join(my, 'bad.txt')); expect(agree()).not.toBeNull(); // a file git cannot add
      fs.rmSync(path.join(my, '.git')); // hidden on Windows, where a hidden file cannot be written over
      write(path.join(my, '.git'), 'gitdir: ../nowhere\n'); expect(agree()).toBeNull();
    } finally { t.done(); }
  }, 180000);

  it('checkCommands: the quiet forms, no placeholder, the security scans behind their marker', () => {
    expect(checkCommands({ commands: { typecheck: 'tsc', lint: 'eslint .', lint_quiet: 'eslint --quiet .', test: 'vitest', test_quiet: '<none>', security: ['gitleaks', ''] } }))
      .toEqual(['tsc', 'eslint --quiet .', 'vitest', ': cohorte-security-scans', 'gitleaks']);
    expect(checkCommands({})).toEqual([]);
  });
});

describe('a fix round after the review', () => {
  /** The fix the person's correction starts at CP3, ended after `change` touched the worktree. */
  const corrected = async (change: (t: ReturnType<typeof reviewed>) => void) => {
    const t = reviewed();
    const f = t.get();
    f.reviewed = { base: git(t.wt, 'rev-parse', 'HEAD'), digest: t.digest };
    f.reviewedSpec = specDigest(path.join(t.wt, 'specs', 'f.md'));
    t.flow.features.save(f);
    t.flow.checkpoint(t.project.id, 'f', { action: 'correct', text: 'is this the right wording?' });
    change(t);
    const rec = t.get().stages.at(-1)!;
    await (t.flow as unknown as { onStageEnd: (r: unknown, f: unknown) => Promise<void> }).onStageEnd(
      { id: rec.runId, projectId: t.project.id, status: 'done', endedAt: iso(), result: { costUsd: 0.1 }, meta: { role: 'stage', stage: 'fix', featureId: 'f' }, events: [] }, t.get());
    await t.rest();
    return t;
  };

  it('no code changed (the spec only got its Remediation log): the review stands, and the round says so', async () => {
    const t = await corrected((x) => {
      const spec = path.join(x.wt, 'specs', 'f.md');
      write(spec, `${read(spec).replace('status: frozen', 'status: in-review')}\n## Remediation\n\n- [x] MEDIUM · the wording is the spec's\n`);
    });
    try {
      expect(t.started).toEqual(['fix']);
      expect(t.get().stages.at(-1)).toMatchObject({ stage: 'fix', unchanged: true, note: expect.stringMatching(/no code changed: the last review stands$/) });
      expect(t.get()).toMatchObject({ phase: 'cp3' });
    } finally { t.done(); }
  });
  it('code changed, or what the spec asks: reviewed again', async () => {
    for (const change of [(x: { wt: string }) => write(path.join(x.wt, 'mine.txt'), 'another\n'),
      (x: { wt: string }) => { const s = path.join(x.wt, 'specs', 'f.md'); write(s, `${read(s)}\n## 9. Acceptance criteria / DoD\n- [ ] C9 a new one\n`); }]) {
      const t = await corrected(change);
      try { expect(t.started).toEqual(['fix', 'review']); } finally { t.done(); }
    }
  });
});

describe('specDigest', () => {
  it('is what the spec asks: the front matter, ticks and the Remediation log aside', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-spec-')); const file = path.join(dir, 's.md');
    const of = (t: string): string | null => { write(file, t); return specDigest(file); };
    const a = of('---\nstatus: frozen\n---\n# S\n\n- [ ] C1\n\n## Remediation\n');
    expect(of('---\nstatus: in-review\nx: 1\n---\n# S\n\n- [x] C1\n\n## Remediation\n\n### round 1\n- [x] done\n')).toBe(a);
    expect(of('---\nstatus: frozen\n---\n# S\n\n- [ ] C2\n\n## Remediation\n')).not.toBe(a);
    expect(of('---\nstatus: frozen\n---\n# S\n\n- [ ] C1\n\n## Remediation\n\n## Annex\nmore\n')).not.toBe(a);
    expect(specDigest(path.join(dir, 'none.md'))).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('a verification counts only for the code it ran on', () => {
  const FIGMA = { item: 'compare the rendered screens with the frames', why: 'no design tool', needs: 'a person', id: 'OOR-1' };
  type T = ReturnType<typeof reviewed>;
  /** A stage of this feature ended: a fix that changed the code, the review that certifies it (`oor`: its out_of_reach). */
  const ran = (t: T, stage: string, o: Partial<StageRecord> = {}): void => { const f = t.get(); f.stages.push({ stage, runId: `${stage}-${f.stages.length}`, model: 'sonnet', status: 'done', costUsd: 0, startedAt: iso(), endedAt: iso(), ...o }); t.flow.features.save(f); };
  const review = (t: T, oor: unknown[] = []): void => {
    const base = git(t.wt, 'merge-base', 'origin/main', 'HEAD');
    restamp(path.join(t.wt, 'specs', 'f.md'), { base, digest: featureDiff(t.wt, base)!.digest });
    write(t.report('verdict'), JSON.stringify({ verdict: 'SHIP', blocking: 0, unreviewed: [], severity: {}, out_of_reach: oor }));
    ran(t, 'review');
  };
  const verify = (t: T, o: Record<string, unknown> = {}): void => {
    const base = git(t.wt, 'merge-base', 'origin/main', 'HEAD'); const digest = featureDiff(t.wt, base)!.digest;
    write(t.report('verify'), JSON.stringify({ verdict: 'PASS', digest, digest_base: base, ...o })); ran(t, 'verify');
  };
  const go = async (t: T): Promise<void> => { const f = t.get(); f.currentRunId = null; t.flow.features.phase(f, 'autopilot'); await t.flow.advance(t.project, f); };

  it('corrected at CP3, fixed, reviewed, then an item left open at CP2: the verify runs again before CP3', async () => {
    const t = reviewed();
    try {
      write(path.join(t.wt, 'mine.txt'), 'the feature, corrected\n'); ran(t, 'fix'); review(t, [{ ...FIGMA, id: undefined }]);
      await go(t);
      expect(t.get()).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'out-of-reach' } });
      t.flow.checkpoint(t.project.id, 'f', { action: 'defer' });
      await t.rest();
      expect(t.started).toEqual(['verify']);
      expect(fs.existsSync(t.report('verify'))).toBe(false); // the old one is set aside, for whoever reads the reports
      const f = t.get(); f.stages.pop(); t.flow.features.save(f); verify(t);
      await go(t);
      expect(t.get()).toMatchObject({ phase: 'cp3', checkpoint: { reason: expect.stringMatching(/^review and verification are clean/) } });
      // a second correction: the item left open comes back with its id, in other words — it stops nothing
      write(path.join(t.wt, 'mine.txt'), 'corrected twice\n'); ran(t, 'fix'); write(t.report('fix'), JSON.stringify({ out_of_reach: [{ ...FIGMA, item: 'visual match against Figma' }] }));
      review(t, [{ ...FIGMA, item: 'the visual match with the design is still open' }]);
      await go(t);
      expect(t.started).toEqual(['verify', 'verify']);
    } finally { t.done(); }
  });

  const verdictOf = (t: T, severity: Record<string, number>, findings: string, o: Partial<StageRecord> = {}): void => {
    review(t); const f = t.get(); Object.assign(f.stages.at(-1)!, o); t.flow.features.save(f);
    write(t.report('verdict'), JSON.stringify({ id: 'f', verdict: 'SHIP', blocking: 0, security: 0, unreviewed: [], severity }));
    write(t.report('verdict').replace('.verdict.json', '.md'), `## Findings\n\n${findings}`);
  };
  const MEDIUM = '- **[MEDIUM]** `mine.txt:1` · quality · the wording repeats → **Fix:** say it once\n';

  // seen on a real run: a ship was paid for, refused by ship-check, and CP3 opened again on the same verdict
  it.skipIf(process.platform === 'win32')('approved at CP3, main moved, reviewed again: a MEDIUM is fixed first — no ship, then one on that approval', async () => {
    const t = reviewed();
    try {
      t.landOnMain({ 'broken.txt': 'x\n' }); // the checks are red on the merged tree: a full review
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' }); await t.rest();
      expect(t.started).toEqual(['review']);
      let f = t.get(); f.stages.pop(); t.flow.features.save(f);
      verdictOf(t, { HIGH: 0, MEDIUM: 1, LOW: 3 }, MEDIUM); await go(t);
      expect(t.started).toEqual(['review', 'fix']);
      expect(t.get()).toMatchObject({ phase: 'autopilot', shipOnClean: expect.any(String) });
      f = t.get(); f.stages.pop(); t.flow.features.save(f); write(path.join(t.wt, 'mine.txt'), 'said once\n'); ran(t, 'fix');
      verdictOf(t, { HIGH: 0, MEDIUM: 0, LOW: 3 }, '', { parks: 'high' }); verify(t); await go(t);
      expect(t.started).toEqual(['review', 'fix', 'ship']);
    } finally { t.done(); }
  });

  it('approve at a CP3 opened on such a verdict starts no ship: what it found comes first, and it is said', async () => {
    const t = reviewed();
    try {
      verdictOf(t, { HIGH: 0, MEDIUM: 1 }, MEDIUM); verify(t);
      const f = t.get(); t.flow.features.phase(f, 'cp3', { kind: 'cp3', reason: 'ready', openedAt: iso() });
      t.flow.checkpoint(t.project.id, 'f', { action: 'approve' }); await t.rest();
      expect(t.started).toEqual(['fix']);
      expect(t.get()).toMatchObject({ phase: 'autopilot', warning: expect.stringMatching(/^approved, not shipped yet: .*1 MEDIUM finding/) });
    } finally { t.done(); }
  });

  it('continue on an approved ship that was stopped takes the same way', async () => {
    const t = reviewed();
    try {
      verdictOf(t, { HIGH: 0, MEDIUM: 1 }, MEDIUM); verify(t);
      t.flow.human.record(t.project.id, { feature: 'f', kind: 'cp3-approve', by: 'cli' }); ran(t, 'ship', { status: 'stopped', endedAt: null });
      const f = t.get(); t.flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'stopped', openedAt: iso() });
      expect(t.flow.shipApproval(f)).toBeTruthy();
      t.flow.checkpoint(t.project.id, 'f', { action: 'continue' }); await t.rest();
      expect(t.started).toEqual(['fix']);
      expect(t.get()).toMatchObject({ phase: 'autopilot', shipOnClean: expect.any(String) });
    } finally { t.done(); }
  });

  it('left in the counts by a review told to park it: parked by a short run — never when one is a security finding, or the counts disagree', async () => {
    for (const [findings, medium, stage] of [[MEDIUM, 1, 'review'], [MEDIUM.replace('quality', 'security'), 1, 'fix'], [MEDIUM, 2, 'fix']] as const) {
      const t = reviewed();
      try {
        write(path.join(t.wt, 'mine.txt'), 'changed\n'); ran(t, 'fix'); verdictOf(t, { HIGH: 0, MEDIUM: medium }, findings, { parks: 'high' }); await go(t);
        expect(t.started, findings).toEqual([stage]);
      } finally { t.done(); }
    }
  });

  it('continue and a resumed drive go the same way; a fix that changed nothing leaves the verification standing', async () => {
    const t = reviewed();
    try {
      ran(t, 'fix', { unchanged: true });
      await go(t);
      expect(t.get().phase).toBe('cp3');
      write(path.join(t.wt, 'mine.txt'), 'x\n'); ran(t, 'fix'); review(t);
      t.flow.features.phase(t.get(), 'cp2', { kind: 'cp2', reason: 'paused', openedAt: iso() });
      t.flow.checkpoint(t.project.id, 'f', { action: 'continue' });
      await t.rest();
      expect(t.started).toEqual(['verify']);
    } finally { t.done(); }
  });

  it('a report with no digest: the order of the stages says it', async () => {
    const t = reviewed();
    try {
      write(t.report('verify'), JSON.stringify({ verdict: 'PASS', digest: null }));
      await go(t);
      expect(t.get().phase).toBe('cp3');
      ran(t, 'fix'); review(t);
      await go(t);
      expect(t.started).toEqual(['verify']);
    } finally { t.done(); }
  });

  it('the code changed by hand since: verified again, once — code that changes at every verify is said at CP3, never "clean"', async () => {
    const t = reviewed();
    try {
      write(path.join(t.wt, 'mine.txt'), 'by hand\n');
      await go(t);
      expect(t.started).toEqual(['verify']);
      const f = t.get(); f.stages.pop(); t.flow.features.save(f);
      verify(t); write(path.join(t.wt, 'late.txt'), 'written after the verify\n');
      await go(t);
      expect(t.started).toEqual(['verify']);
      expect(t.get()).toMatchObject({ phase: 'cp3', checkpoint: { reason: expect.stringMatching(/not everything was checked: the code as it is now \(it changed after the verification\)/) } });
    } finally { t.done(); }
  });

  /** The stage in flight ends; `after`: what it left. Until the feature rests, or 12 stages ran. */
  const drive = async (t: T, after: () => void): Promise<void> => {
    for (let i = 0; i < 12; i += 1) {
      const f = t.get(); f.currentRunId = null; t.flow.features.save(f);
      await (f.phase === 'autopilot' ? t.flow.advance(t.project, f) : go(t));
      if (t.get().phase !== 'autopilot') return;
      const g = t.get(); const l = g.stages.at(-1)!; l.status = 'done'; l.endedAt = iso(); after(); t.flow.features.save(g);
    }
  };
  const report = (t: T, o: Record<string, unknown> = {}): void => {
    const base = git(t.wt, 'merge-base', 'origin/main', 'HEAD');
    write(t.report('verify'), JSON.stringify({ verdict: 'PASS', digest: featureDiff(t.wt, base)!.digest, digest_base: base, ...o }));
  };
  let k = 0;
  const move = (t: T): void => write(path.join(t.wt, 'gen.txt'), `generated ${k += 1}\n`);

  it.each([['a PASS without the declared e2e', { checks: [{ name: 'smoke', status: 'PASS' }] }, 'cp2'], ['a PASS', { checks: [{ name: 'e2e', status: 'PASS' }] }, 'cp3'],
    ['no digest', { digest: null, digest_base: null, checks: [{ name: 'smoke', status: 'PASS' }] }, 'cp2']] as [string, Record<string, unknown>, string][])('the code changes at every verification (%s): it stops after two', async (_n, o, cp) => {
    const t = reviewed({ commands: { test: 'node check.js', e2e: 'x' } });
    try {
      report(t, o); move(t);
      await drive(t, () => { report(t, o); move(t); });
      expect(t.get().phase).toBe(cp);
      expect(t.started.length).toBeLessThanOrEqual(2);
      expect(new Set(t.started)).toEqual(new Set(['verify']));
    } finally { t.done(); }
  });

  it('continue at "the verify ran twice without the e2e" verifies again — the profile may be repaired — and stops again after two', async () => {
    const t = reviewed({ commands: { test: 'node check.js', e2e: 'x' } });
    try {
      const o = { checks: [{ name: 'smoke', status: 'PASS' }] };
      report(t, o);
      await drive(t, () => report(t, o));
      expect(t.get()).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(/^the verify ran twice without running the e2e/) } });
      const n = t.started.length;
      t.flow.checkpoint(t.project.id, 'f', { action: 'continue' }); await t.rest();
      expect(t.started.length).toBe(n + 1);
    } finally { t.done(); }
  });

  it('changed by hand after the review and verified again: CP3 says no review read it', async () => {
    const t = reviewed();
    try {
      write(path.join(t.wt, 'mine.txt'), 'by hand\n'); report(t);
      await go(t);
      expect(t.get().checkpoint!.reason).toBe('the review is clean and every check that ran passed — ready to ship, but not everything was checked: the code as it is now was not reviewed (it changed after the review)');
    } finally { t.done(); }
  });

  it.each([['skipped', { verdict: 'SKIPPED', reason: 'the database could not be brought up to date (exit 1)' }, false], ['of older code', {}, true]] as [string, Record<string, unknown>, boolean][])(
    'approved at CP3, main merged in since, and the new verification is %s: CP3 again, never shipped on the first approval', async (_n, o, moves) => {
      const t = reviewed({ commands: { test: 'true', smoke: 'true' } });
      try {
        t.landOnMain({ 'elsewhere.txt': 'x\n' });
        t.flow.checkpoint(t.project.id, 'f', { action: 'approve' }); await t.rest();
        expect(t.started).toEqual(['verify']);
        const f = t.get(); const l = f.stages.at(-1)!; l.status = 'done'; l.endedAt = iso(); report(t, o); if (moves) move(t); t.flow.features.save(f);
        await drive(t, () => { report(t, o); if (moves) move(t); });
        expect(t.started).not.toContain('ship');
        expect(t.get()).toMatchObject({ phase: 'cp3', shipOnClean: null });
      } finally { t.done(); }
    });

  it('the verify plan reads `migrations: true` in the front matter only', () => {
    const t = reviewed({ commands: { test: 'x', migrate: 'npm run migrate', e2e: 'npx e2e' } });
    try {
      const plan = (spec: string): string[] => { write(path.join(t.wt, 'specs', 'f.md'), spec); return t.flow.verifyPlanOf(t.project, t.get()).flags.filter((x) => /migrate/.test(x)); };
      const body = '\n```yaml\nmigrations: true\n```\n\n---\n\nmigrations: true\n';
      const yes = plan('---\nmigrations: true\n---\n# f\n'); const no = plan('---\nmigrations: false\n---\n# f\n');
      expect(yes).not.toEqual(no);
      expect(plan(`---\nmigrations: false\n---\n# f\n${body}`)).toEqual(no);
      expect(plan(`---\nfeature_id: f\n---\n# f\n${body}`)).toEqual(no);
    } finally { t.done(); }
  });

  it('…a project with nothing to run: its verification is always skipped, the approval ships', async () => {
    const t = reviewed({ commands: { test: 'node check.js' } });
    try {
      const f = t.get(); f.shipOnClean = iso(); t.flow.features.phase(f, 'autopilot'); report(t, { verdict: 'SKIPPED', reason: 'no runtime commands in the profile', checks: [] }); t.flow.features.save(f);
      await t.flow.advance(t.project, f);
      expect(t.started).toEqual(['ship']);
    } finally { t.done(); }
  });
});
