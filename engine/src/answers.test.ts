// What crosses processes through the run store, and what never does: a question's answer may come from another
// process (recorded `remote`); a permission ask is answered only by the process that runs it — a file dropped in
// answers/ (by an agent's background shell, say) must not approve it. Plus the lease and process identity it rests on.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Runs, remoteAnswerable, type Run } from './runs';
import { RunStore } from './history';
import { Flow } from './flow';
import { toSignOff } from './decide';
import { Jobs } from './jobs';
import { registry } from './legacy';
import { Leases } from './lease';
import { alive, isSelf, self, startOf } from './proc';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-answers-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
// asks what FAKE_ASK says (a Bash permission, or an AskUserQuestion), then reports the answer it got and ends
const fake = standIn(dir, 'fake-claude', `const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const q = process.env.FAKE_ASK === 'question';
rl.on('line', (l) => {
  const v = JSON.parse(l);
  if (v.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 's1' });
    out({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: q ? 'AskUserQuestion' : 'Bash',
      input: q ? { questions: [{ question: 'Which?', header: process.env.FAKE_HEADER || 'visible', multiSelect: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }] } : { command: 'rm -rf /tmp/x' } } });
  }
  if (v.type === 'control_response') {
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'got ' + v.response.response.behavior + ' ' + JSON.stringify(v.response.response.updatedInput && v.response.response.updatedInput.answers || null) }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
  }
});
rl.on('close', () => process.exit(0));
`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(30); } return false; };

function runs(store: string): Runs { return new Runs({ bin: fake, store: new RunStore(store), quietMs: 50 }); }
function start(r: Runs, ask: 'question' | 'permission'): Run {
  process.env.FAKE_ASK = ask;
  return r.start({ projectId: 'p1', cwd: dir, command: '/cohorte-build f1' });
}
const texts = (run: Run) => run.events.filter((e) => e.kind === 'text').map((e) => (e as { text: string }).text).join('\n');

describe('answers across processes', () => {
  it('a permission ask is never approved by a file in answers/', async () => {
    const store = path.join(dir, 'runs-perm');
    const mine = runs(store);
    const run = start(mine, 'permission');
    expect(await until(() => run.pending.size === 1)).toBe(true);
    // what any process of the user could do: drop an "allow" for the ask it can read in the run file
    const answers = path.join(store, 'p1', 'answers');
    fs.mkdirSync(answers, { recursive: true });
    fs.writeFileSync(path.join(answers, `${run.id}.r1.json`), JSON.stringify({ requestId: 'r1', behavior: 'allow', answers: {} }));
    await sleep(800); // several collection rounds
    expect(run.pending.has('r1')).toBe(true);
    // and another process's Runs (a host) refuses to answer it at all
    const other = runs(store);
    await sleep(500);
    const seen = other.get(run.id) as Run;
    expect(seen.pending.get('r1')?.kind).toBe('permission');
    expect(other.respond(seen, 'r1', 'allow')).toBe(false);
    // only the driving process answers it
    expect(mine.respond(run, 'r1', 'deny')).toBe(true);
    expect(await until(() => run.status !== 'running')).toBe(true);
    expect(texts(run)).toContain('got deny');
  });

  it("a question's answer from another process reaches the run, marked remote", async () => {
    const store = path.join(dir, 'runs-q');
    const mine = runs(store);
    const by: string[] = [];
    mine.hooks = { onAnswered: (_r, _p, _b, _a, who) => { by.push(who); } };
    const run = start(mine, 'question');
    expect(await until(() => run.pending.size === 1)).toBe(true);
    // the decider read it (and handed it over): only a question it classified may come from elsewhere
    mine.annotate(run, 'r1', { advice: { choice: 'A', rationale: '', agreement: 0.5, category: 'visible', escalated: 'split vote' } });
    await sleep(100);
    const other = runs(store);
    const seen = other.get(run.id) as Run;
    expect(seen.pending.get('r1')?.kind).toBe('question');
    expect(other.respond(seen, 'r1', 'allow', { 'Which?': 'B' })).toBe(true);
    expect(await until(() => run.status !== 'running')).toBe(true);
    expect(texts(run)).toContain('"Which?":"B"');
    expect(by).toEqual(['remote']);
  });

  it('what a person types in the TUI or in --follow teaches the decider; the same file with nothing on the decision log does not', async () => {
    const globalDir = path.join(dir, 'cfg-learn'); const proj = path.join(dir, 'proj-learn'); const dataDir = path.join(dir, 'data-learn');
    fs.mkdirSync(globalDir, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
    spawnSync('git', ['init', '-q', proj]);
    const { project } = registry.add(globalDir, proj);
    const store = path.join(dataDir, 'runs');
    new Flow({ globalDir, runs: runs(store), jobs: new Jobs(), dataDir, by: 'cli' }).features.create(project.id, 'f1', 'F1');
    const side = () => { const r = runs(store); return { r, flow: new Flow({ globalDir, runs: r, jobs: new Jobs(), dataDir, by: 'cli' }) }; };
    const learned = async (typed: boolean) => {
      const drive = side();
      drive.r.hooks.onQuestion = () => false;
      process.env.FAKE_ASK = 'question';
      const run = drive.r.start({ projectId: project.id, cwd: dir, command: '/cohorte-build f1', meta: { role: 'stage', stage: 'build', featureId: 'f1' } });
      expect(await until(() => run.pending.size === 1)).toBe(true);
      drive.r.annotate(run, 'r1', { advice: { choice: 'A', rationale: '', agreement: 0.5, category: 'visible', escalated: 'split vote' } });
      await sleep(100);
      const screen = side(); // the TUI: another process of the person's
      const seen = screen.r.get(run.id) as Run;
      const before = drive.flow.prefs.list(project.id).length;
      expect(typed ? screen.flow.answerRun(seen, 'r1', 'allow', { 'Which?': 'B' }) : screen.r.respond(seen, 'r1', 'allow', { 'Which?': 'B' })).toBe(true);
      expect(await until(() => run.status !== 'running')).toBe(true);
      expect(texts(run)).toContain('"Which?":"B"');
      return drive.flow.prefs.list(project.id).slice(before);
    };
    expect(await learned(false)).toEqual([]);
    expect(await learned(true)).toMatchObject([{ feature: 'f1', question: 'Which?', answer: 'B', kind: 'answer' }]);
    // the typed one is theirs: not among what a ship signs off, and on their log under its own id
    const seen = side().flow; const f = seen.features.get(project.id, 'f1');
    expect(f?.decisions.map((d) => [d.by, d.typed])).toEqual([['remote', undefined], ['remote', true]]);
    expect(toSignOff(f?.decisions).map((d) => d.id)).toEqual([f?.decisions[0].id]);
    expect(seen.human.has(project.id, 'f1', 'answer', { ref: f?.decisions[1].id })).toBe(true); expect(f?.integrity ?? null).toBeNull();
  });

  it('a question the decider holds is out of reach of another process', async () => {
    const store = path.join(dir, 'runs-held');
    const mine = runs(store);
    mine.hooks = { onQuestion: () => true }; // the decider takes it
    const run = start(mine, 'question');
    expect(await until(() => run.pending.size === 1)).toBe(true);
    await sleep(100);
    const other = runs(store);
    const seen = other.get(run.id) as Run;
    expect(seen.pending.get('r1')?.deciding).toBe(true);
    expect(other.respond(seen, 'r1', 'allow', { 'Which?': 'A' })).toBe(false);
    mine.stop(run);
  });

  it('a security, irreversible or cost question — or one of the reconcile stage — is answered only where its run runs', async () => {
    const q = (header: string, category?: string) => ({ kind: 'question' as const, questions: [{ question: 'x', header, multiSelect: false, options: [] }],
      advice: category ? { choice: null, rationale: '', agreement: 0, category, escalated: '' } : undefined });
    expect(remoteAnswerable({ meta: { role: 'stage', stage: 'build' } }, q('visible', 'visible'))).toBe(true);
    expect(remoteAnswerable({ meta: { role: 'stage', stage: 'build' } }, q('visible'))).toBe(false); // the agent's own label, not classified by the decider
    for (const h of ['security', 'Irreversible', 'cost']) expect(remoteAnswerable({ meta: { role: 'stage', stage: 'fix' } }, q(h))).toBe(false);
    expect(remoteAnswerable({ meta: { role: 'stage', stage: 'fix' } }, q('visible', 'security'))).toBe(false);
    // COH-41: a ship question (asked after CP3, no decider) is answered from --follow — but never a security one
    expect(remoteAnswerable({ meta: { role: 'stage', stage: 'ship' } }, q('DoD'))).toBe(true);
    expect(remoteAnswerable({ meta: { role: 'stage', stage: 'ship' } }, q('security'))).toBe(false);
    expect(remoteAnswerable({ meta: { role: 'stage', stage: 'reconcile' } }, q('visible', 'visible'))).toBe(false);
    // end to end: the store's answer file for a security question is not applied, and another process cannot write one
    const store = path.join(dir, 'runs-sec');
    const mine = runs(store);
    process.env.FAKE_HEADER = 'security';
    const run = start(mine, 'question');
    delete process.env.FAKE_HEADER;
    expect(await until(() => run.pending.size === 1)).toBe(true);
    await sleep(100);
    const other = runs(store);
    expect(other.respond(other.get(run.id) as Run, 'r1', 'allow', { 'Which?': 'A' })).toBe(false);
    fs.mkdirSync(path.join(store, 'p1', 'answers'), { recursive: true });
    fs.writeFileSync(path.join(store, 'p1', 'answers', `${run.id}.r1.json`), JSON.stringify({ requestId: 'r1', behavior: 'allow', answers: { 'Which?': 'A' } }));
    await sleep(700);
    expect(run.pending.has('r1')).toBe(true);
    mine.stop(run);
  });

  it('agents of a run carry COHORTE_RUN_ID (the CLI refuses them every transition)', async () => {
    const envDump = standIn(dir, 'env-dump', `require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'env.json'))}, JSON.stringify({ id: process.env.COHORTE_RUN_ID, p: process.env.COHORTE_RUN_PROJECT }));\nprocess.stdin.resume(); process.stdin.on('end', () => process.exit(0));\n`);
    const r = new Runs({ bin: envDump });
    const run = r.start({ projectId: 'p9', cwd: dir, command: '/cohorte-build f1' });
    expect(await until(() => fs.existsSync(path.join(dir, 'env.json')))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'env.json'), 'utf8'))).toEqual({ id: run.id, p: 'p9' });
    r.stop(run);
  });

  it('a run gets the rules that name this machine\'s core on its command line: no committed file holds them', async () => {
    const out = path.join(dir, 'args.json');
    const dump = standIn(dir, 'args-dump', `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdin.resume(); process.stdin.on('end', () => process.exit(0));\n`);
    const globalDir = path.join(dir, 'cfg');
    fs.mkdirSync(path.join(globalDir, 'cohorte', 'pipeline', 'scripts'), { recursive: true });
    for (const n of ['ship-check.sh', 'ship-check.cjs']) fs.writeFileSync(path.join(globalDir, 'cohorte', 'pipeline', 'scripts', n), '');
    const r = new Runs({ bin: dump });
    new Flow({ globalDir, runs: r, jobs: new Jobs(), dataDir: path.join(dir, 'data-args'), by: 'cli' });
    const run = r.start({ projectId: 'p9', cwd: dir, command: '/cohorte-build f1' });
    expect(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').endsWith(']'))).toBe(true);
    const args = JSON.parse(fs.readFileSync(out, 'utf8')) as string[];
    const allow = JSON.parse(args[args.indexOf('--settings') + 1]).permissions.allow as string[];
    expect(allow.some((x) => x.includes(`${globalDir.replaceAll('\\', '/')}/cohorte/pipeline/scripts/ship-check.`))).toBe(true);
    expect(allow.filter((x) => /^Read\(\/\/.*\/schemas\/\*\*\)$/.test(x)).length).toBe(1); // how its --json answers are written
    expect(allow).not.toContain('Bash(git status:*)'); // a portable rule is the project's, in its committed settings
    r.stop(run);
    // a worktree whose gate is older than the Node scripts: allowed by the names that gate reads, never by the others
    const old = path.join(dir, 'old-gate'); fs.rmSync(out);
    fs.mkdirSync(path.join(old, '.claude', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(old, '.claude', 'hooks', 'cohorte-gate.py'), '# a gate from before\n');
    const run2 = r.start({ projectId: 'p9', cwd: old, command: '/cohorte-build f1' });
    expect(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').endsWith(']'))).toBe(true);
    const args2 = JSON.parse(fs.readFileSync(out, 'utf8')) as string[];
    const allow2 = JSON.parse(args2[args2.indexOf('--settings') + 1]).permissions.allow as string[];
    const at = `${globalDir}/cohorte/pipeline/scripts/ship-check`;
    if (process.platform === 'win32') expect(allow2).toEqual(allow); // no .sh there
    else {
      for (const x of [`Bash(${at}.sh:*)`, `Bash(bash ${at}.sh:*)`, `Bash("${at}.sh":*)`]) expect(allow2).toContain(x);
      expect(allow2.filter((x) => x.includes('.cjs'))).toEqual([]);
    }
    r.stop(run2);
  });
});

describe('process identity and the lease', () => {
  it('a pid is alive only with its start time', async () => {
    expect(alive(self.pid, self.start)).toBe(true);
    expect(alive(self.pid, 1000)).toBe(false); // our pid, someone else's start: a reused pid
    expect(isSelf({ pid: self.pid, start: 1000 })).toBe(false);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    await sleep(200);
    const st = startOf(child.pid as number);
    expect(typeof st).toBe('number');
    expect(alive(child.pid, st)).toBe(true);
    expect(alive(child.pid, (st as number) - 3600)).toBe(false);
    child.kill();
    expect(await until(() => !alive(child.pid, st))).toBe(true);
  });

  it('the lease is taken by one process at a time, and a stale one is replaced', async () => {
    const L = new Leases(path.join(dir, 'leases'));
    expect(L.acquire('p1', 'f1', 'ui')).toBeNull();
    expect(L.acquire('p1', 'f1', 'ui')).toBeNull(); // re-entrant
    expect(L.mine('p1', 'f1')).toBe(true);
    const file = path.join(dir, 'leases', 'p1', 'f1.lock');
    // a live other holder
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    await sleep(200);
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, start: startOf(child.pid as number), by: 'cli', at: '', token: 'a' }));
    expect(L.acquire('p1', 'f1', 'ui')?.pid).toBe(child.pid);
    L.release('p1', 'f1'); // not ours: kept
    expect(fs.existsSync(file)).toBe(true);
    // the same pid recorded with another start (a reboot reused it): stale, replaced
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, start: 1000, by: 'cli', at: '', token: 'b' }));
    expect(L.holder('p1', 'f1')).toBeNull();
    expect(L.acquire('p1', 'f1', 'ui')).toBeNull();
    expect(L.mine('p1', 'f1')).toBe(true);
    L.release('p1', 'f1');
    expect(fs.existsSync(file)).toBe(false);
    child.kill();
  });

  it('a filesystem that cannot link (FAT, a network share) still gets exclusive, whole locks', () => {
    const L = new Leases(path.join(dir, 'leases3'));
    const spy = vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); });
    try {
      expect(L.acquire('p1', 'f3', 'ui')).toBeNull();
      expect(spy).toHaveBeenCalled(); // the link really failed: the fallback took it
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'leases3', 'p1', 'f3.lock'), 'utf8')).pid).toBe(process.pid);
      expect(L.acquire('p1', 'f3', 'ui')).toBeNull(); // re-entrant
      L.release('p1', 'f3');
      expect(fs.existsSync(path.join(dir, 'leases3', 'p1', 'f3.lock'))).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it('a lock being written (unreadable, young) is live; an old unreadable one is stale', () => {
    const L = new Leases(path.join(dir, 'leases2'));
    const file = path.join(dir, 'leases2', 'p1', 'f2.lock');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    expect(L.holder('p1', 'f2')).not.toBeNull();
    expect(L.acquire('p1', 'f2', 'ui')).not.toBeNull(); // not taken from under its writer
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(file, old, old);
    expect(L.holder('p1', 'f2')).toBeNull();
    expect(L.acquire('p1', 'f2', 'ui')).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).pid).toBe(process.pid); // whole, never empty
  });
});
