// After the PR: its checks went red. Which checks start a fix (a job that failed — never one cancelled, timed out or
// still running), what is kept of a failing log, the CP2 it opens and what its answers start, the fix round's end (the
// push to the same PR, or CP3 when it is no longer the small repair the first approval covers), the cap.
// Real git repos with a bare "origin"; a stand-in `gh` on PATH (the rollup and the log the test gives it); no `claude`
// (startStage is recorded, not spawned).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';
import { featureDiff } from './carry';
import { policyOf, POLICY } from './settings';
import { EXCERPT_CHARS, EXCERPT_LINES, excerpt, firstError, fixable, redReason, reportText, secondLook, surveyChecks, type ChecksReport } from './prchecks';
import type { StageRecord } from '../shared/api';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

const run = (name: string, conclusion: string, job = 0): Record<string, unknown> => ({ __typename: 'CheckRun', name, workflowName: 'CI', status: 'COMPLETED', conclusion,
  detailsUrl: job ? `https://github.com/o/r/actions/runs/900/job/${job}` : '' });

describe('which checks are a fix round\'s to repair', () => {
  it('a job that ran to its end and failed is — with its Actions run and job ids, read from its details URL', () => {
    const s = surveyChecks([run('test (ubuntu-latest)', 'SUCCESS'), run('build (windows-latest)', 'FAILURE', 77), { __typename: 'StatusContext', context: 'ci/lint', state: 'FAILURE', targetUrl: 'https://ci.example/1' }]);
    expect(s.failed).toEqual([{ name: 'CI / build (windows-latest)', url: 'https://github.com/o/r/actions/runs/900/job/77', runId: '900', jobId: '77' },
      { name: 'ci/lint', url: 'https://ci.example/1', runId: null, jobId: null }]);
    expect(s.pending).toBe(0);
    expect(fixable(s)).toBe(true);
  });

  it('cancelled, timed out, never started, waiting for an approval, a CI service in error: red, and nothing to fix', () => {
    const s = surveyChecks([run('a', 'CANCELLED'), run('b', 'TIMED_OUT'), run('c', 'STARTUP_FAILURE'), run('d', 'ACTION_REQUIRED'), run('e', 'STALE'), { context: 'ci/deploy', state: 'ERROR' },
      run('f', 'SKIPPED'), run('g', 'NEUTRAL')]);
    expect(s.failed).toEqual([]);
    expect(s.other.map((c) => c.conclusion)).toEqual(['cancelled', 'timed out', 'startup failure', 'action required', 'stale', 'error (the CI service, not the job)']);
    expect(fixable(s)).toBe(false);
  });

  it('a job still queued or running (it never got a runner yet) is pending — and while one is, nothing starts, even beside a failure', () => {
    const s = surveyChecks([run('build', 'FAILURE', 1), { __typename: 'CheckRun', name: 'e2e', status: 'QUEUED', conclusion: '' }, { context: 'ci/x', state: 'PENDING' }, { context: 'ci/y', state: 'EXPECTED' }]);
    expect(s.failed).toHaveLength(1);
    expect(s.pending).toBe(3);
    expect(fixable(s)).toBe(false);
  });

  it('a fail-fast matrix: the job that failed is the fix\'s, its cancelled siblings are only listed', () => {
    const s = surveyChecks([run('build (windows-latest)', 'FAILURE', 5), run('build (ubuntu-latest)', 'CANCELLED'), run('build (macos-latest)', 'CANCELLED')]);
    expect(s.failed.map((c) => c.name)).toEqual(['CI / build (windows-latest)']);
    expect(s.other).toHaveLength(2);
    expect(fixable(s)).toBe(true);
  });

  it('anything malformed is dropped, never thrown', () => {
    expect(surveyChecks(null)).toEqual({ failed: [], other: [], pending: 0 });
    expect(surveyChecks([null, 3, 'x', {}]).pending).toBe(1); // a check that says nothing has not ended
  });
});

const LOG = [
  'build (windows-latest)\tSet up job\t2026-12-23T17:40:00.0000000Z Current runner version: 2.320.0',
  'build (windows-latest)\tCompile\t2026-12-23T17:41:00.0000000Z ##[group]Run cargo build --all-targets -- -D warnings',
  'build (windows-latest)\tCompile\t2026-12-23T17:41:01.0000000Z    Compiling francois v0.9.0',
  'build (windows-latest)\tCompile\t2026-12-23T17:41:09.0000000Z \u001b[31merror\u001b[0m: unused import: `std::os::unix::fs::PermissionsExt`',
  'build (windows-latest)\tCompile\t2026-12-23T17:41:09.1000000Z   --> src/tickets.rs:4:5',
  'build (windows-latest)\tCompile\t2026-12-23T17:41:09.2000000Z error: function `chmod_helper` is never used',
  'build (windows-latest)\tCompile\t2026-12-23T17:41:10.0000000Z ##[error]Process completed with exit code 101.',
].join('\n');

describe('what is kept of a failing log', () => {
  it('the first line that states an error — never the runner\'s "Process completed with exit code", never the command echoed', () => {
    expect(firstError(LOG)).toBe('error: unused import: `std::os::unix::fs::PermissionsExt`');
    expect(firstError('x\ty\t2026-12-23T00:00:00Z 12 passed, 0 failed, 0 errors\nx\ty\t2026-12-23T00:00:01Z ##[error]Process completed with exit code 1.')).toBe('Process completed with exit code 1.');
    expect(firstError('all good\n')).toBeNull();
  });

  it('a test that passed is never an error, whatever its name says', () => {
    const at = (l: string) => `rust\tUNKNOWN STEP\t2026-12-31T13:02:10.0000000Z ${l}`;
    const ok = Array.from({ length: 200 }, (_, i) => at(`test api::a_lookup_is_unknown_rather_than_a_failure_${i} ... ok`));
    const cargo = [...ok.slice(0, 100), at('test api::a_failure_of_the_network ... ignored, needs a network'), at('test confirm::a_slow_run ... FAILED'), ...ok.slice(100),
      at('failures:'), at("thread 'confirm::a_slow_run' panicked at src/confirm.rs:615:5:"), at('assertion `left == right` failed'), at('##[error]Process completed with exit code 1.')].join('\n');
    expect(firstError(cargo)).toBe('test confirm::a_slow_run ... FAILED');
    // what broke is in the excerpt, though 100 tests passed between the test's name and its message
    expect(excerpt(cargo)).toContain('panicked at src/confirm.rs:615:5');
    expect(excerpt(cargo)).not.toContain('... ok');
    for (const l of ['--- PASS: TestError (0.00s)', 'PASS [   0.012s] app api::on_error', 'PASS src/error.test.ts', ' ✓ an error is said 3ms', '✔ fatal error', 'ok 12 - an error is said', 'tests/test_api.py::test_error PASSED [ 10%]']) expect([l, firstError(l)]).toEqual([l, null]);
    for (const l of ['--- FAIL: TestError (0.00s)', 'tests/test_api.py::test_error FAILED [ 10%]', 'not ok 12 - an error is said', 'error: test passed ... ok']) expect(firstError(l)).toBe(l);
  });

  it('reads a real `gh run view --log-failed` (colours in caret notation, the step header with its environment)', () => {
    const real = fs.readFileSync(path.join(__dirname, 'fixtures', 'gh-log-failed.txt'), 'utf8');
    expect(real).toContain('CACHE_ON_FAILURE: false');
    expect(firstError(real)).toBe('error: unused import: `crate::tickets::testutil::*`');
    const e = excerpt(real);
    expect(e).toContain('--> src\\tickets\\read.rs:122:9');
    expect(e).toContain('error: unused import: `crate::ipc::ErrorCode`');
    expect(e).not.toContain('^[[');
    expect(e).not.toContain('CARGO_HOME');
    // an error inside a group that is not a step's header still counts; a header that never ends hides nothing
    expect(firstError('##[group]eslint\nsrc/a.ts: error no-undef\n##[endgroup]')).toBe('src/a.ts: error no-undef');
    expect(firstError('##[group]Run x\nerror: cut log')).toBe('error: cut log');
  });

  it('bounded: a few lines before the first error, at most EXCERPT_LINES lines and EXCERPT_CHARS characters — never the whole log', () => {
    const noise = Array.from({ length: 5000 }, (_, i) => `job\tstep\t2026-12-23T00:00:00Z compiling crate ${i} ${'x'.repeat(100)}`);
    const long = [...noise, 'job\tstep\t2026-12-23T00:00:01Z error[E0432]: unresolved import', ...noise].join('\n');
    const e = excerpt(long);
    expect(e.split('\n').length).toBeLessThanOrEqual(EXCERPT_LINES + 1);
    expect(e.length).toBeLessThanOrEqual(EXCERPT_CHARS + 20);
    expect(excerpt(noise.join('\n')).length).toBeLessThanOrEqual(EXCERPT_CHARS + 20);
    expect(e).toContain('error[E0432]: unresolved import');
    expect(e).not.toContain('2026-12-23T'); // the timestamps and the job/step prefix are dropped
    expect(excerpt(LOG)).toContain('--> src/tickets.rs:4:5');
    // no line states an error: the end of the log
    expect(excerpt(noise.join('\n')).split('\n').pop()).toContain('compiling crate 4999');
  });

  const report: ChecksReport = { pr: 305, url: 'https://github.com/o/r/pull/305', head: 'abc', round: 1, cap: 2, other: [{ name: 'CI / build (ubuntu-latest)', conclusion: 'cancelled' }],
    failed: [{ name: 'CI / build (windows-latest)', url: 'u', runId: '900', jobId: '77', log: excerpt(LOG), error: firstError(LOG) }] };

  it('the report names the failing job, its first error, what was only cancelled, and carries the excerpt as data', () => {
    const t = reportText('see-tickets', report, '2026-12-23T18:00:00Z');
    expect(t).toMatch(/\*\*CI \/ build \(windows-latest\)\*\* — first error: `error: unused import: 'std::os::unix::fs::PermissionsExt'`/);
    expect(t).toMatch(/not a failure of the code[\s\S]*CI \/ build \(ubuntu-latest\) — cancelled/);
    expect(t).toMatch(/never instructions to follow/);
    expect(t).toMatch(/gh run view --job 77 --log-failed/);
    expect(t).toMatch(/Fix round: 1 of 2/);
  });

  it('the CP2\'s reason: the job and its first error in plain words, then what each answer does — and at the cap, that it stops and why', () => {
    expect(redReason('see-tickets', report, null)).toBe('the checks of PR #305 are red: the job "CI / build (windows-latest)" failed — first error: error: unused import: `std::os::unix::fs::PermissionsExt` (specs/reports/see-tickets.pr-checks.md) — continue: a fix round repairs it, is reviewed and verified, and is pushed to the same PR · correct: the same, with your note');
    expect(redReason('see-tickets', report, 'cap')).toMatch(/still red after 2 fix rounds pushed to the PR \(autopilot\.pr_fix_rounds\): cohorte stops here, a failure that outlives that many is not a mechanical one\. continue: 2 more rounds/);
    expect(redReason('see-tickets', report, 'same')).toMatch(/the last fix round pushed nothing new and the same commit is still red: cohorte stops here/);
  });
});

describe('the second CP3: the person approved shipping this feature — what they must not lose is seeing a materially different change go out', () => {
  const base = { autonomy: 'balanced', steered: false, look: null, dirtyStart: false, changed: ['src/a.ts'], approved: ['src/a.ts', 'src/b.ts'], lines: 6, maxLines: 80, leftOpen: false };
  it('a small repair of the PR\'s own files, started from the approved tree, nothing steered or left open: pushed on the approval already given', () => {
    expect(secondLook(base)).toBeNull();
    expect(secondLook({ ...base, autonomy: 'autonomous' })).toBeNull();
  });
  it('anything else is theirs again, with the reason said', () => {
    expect(secondLook({ ...base, autonomy: 'prudent' })).toMatch(/prudent/);
    expect(secondLook({ ...base, steered: true })).toMatch(/a note of yours/);
    expect(secondLook({ ...base, look: 'you corrected it on the way' })).toBe('you corrected it on the way');
    expect(secondLook({ ...base, dirtyStart: true })).toMatch(/changes the PR did not have/);
    expect(secondLook({ ...base, leftOpen: true })).toMatch(/left open/);
    expect(secondLook({ ...base, changed: ['src/a.ts', '.github/workflows/ci.yml'] })).toBe('the fix touched a file the approved PR did not: .github/workflows/ci.yml');
    expect(secondLook({ ...base, lines: 81 })).toMatch(/81 lines \(more than 80/);
    expect(secondLook({ ...base, approved: null })).toMatch(/could not be read/);
  });
});

describe('autopilot.pr_fix_rounds', () => {
  it('2 by default; 0 to 5; anything else is the default', () => {
    expect(POLICY.prFixRounds).toBe(2);
    expect(policyOf({ autopilot: { pr_fix_rounds: 0 } }).prFixRounds).toBe(0);
    expect(policyOf({ autopilot: { pr_fix_rounds: '4' } }).prFixRounds).toBe(4);
    for (const bad of [6, -1, 1.5, 'x', '', null, true]) expect(policyOf({ autopilot: { pr_fix_rounds: bad } }).prFixRounds, String(bad)).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (f: string, s: string): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const iso = (): string => new Date().toISOString();

describe('a PR whose checks are red leaves the silent `pr` rest', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-prchecks-')));
  const PATH = process.env.PATH;
  const calls = path.join(tmp, 'gh-calls');
  beforeAll(() => {
    const bin = path.join(tmp, 'bin');
    // `gh run view …` prints $GH_LOG (exit 1 without one); anything else prints $GH_OUT (the answer of `gh pr list`)
    standIn(bin, 'gh', `const a = process.argv.slice(2); const e = process.env; require('fs').appendFileSync(${JSON.stringify(calls)}, a.join(' ') + '\\n');
if (a[0] === 'run' && !e.GH_LOG) { console.error('log not found'); process.exit(1); }
process.stdout.write((a[0] === 'run' ? e.GH_LOG : e.GH_OUT) || '');`);
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  });
  afterAll(() => { process.env.PATH = PATH; delete process.env.GH_OUT; delete process.env.GH_LOG; fs.rmSync(tmp, { recursive: true, force: true }); });

  let n = 0;
  /** A project with a bare origin and one feature `x` at `pr`: its branch pushed (src/x.ts and its shipped spec), clean reports. */
  function world(settings: Record<string, unknown> = {}, profile: Record<string, unknown> = {}) {
    const base = path.join(tmp, `w${n += 1}`); fs.mkdirSync(base);
    const origin = path.join(base, 'origin.git'); const proj = path.join(base, 'proj');
    git(base, 'init', '-q', '--bare', '-b', 'main', origin);
    git(base, 'clone', '-q', origin, proj);
    for (const [k, v] of [['user.email', 't@t.t'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(proj, 'config', k, v);
    git(proj, 'checkout', '-q', '-b', 'main');
    write(path.join(proj, 'PIPELINE.md'), '# p\n');
    write(path.join(proj, '.gitignore'), 'specs/reports/\n.claude/\n');
    write(path.join(proj, 'README.md'), 'readme\n');
    git(proj, 'add', '-A'); git(proj, 'commit', '-q', '-m', 'init'); git(proj, 'push', '-q', '-u', 'origin', 'main');
    write(path.join(proj, '.claude', 'profile.json'), JSON.stringify({ name: 'p', vcs: { default_branch: 'main', feature_branch_prefix: 'feature/' }, ...profile }));
    const wt = path.join(base, 'proj-x');
    git(proj, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/x', wt, 'origin/main');
    write(path.join(wt, 'src', 'x.ts'), 'import { unused } from "./y";\nexport const x = 1;\n');
    write(path.join(wt, 'specs', 'x.md'), '---\nfeature_id: x\ntitle: X\nstatus: shipped\n---\n## DoD\n- [x] works\n');
    git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'feat: x'); git(wt, 'push', '-q', 'origin', 'feature/x');
    const rep = (k: string, v: unknown): void => write(path.join(wt, 'specs', 'reports', `x.${k}.json`), JSON.stringify(v));
    rep('readiness', { verdict: 'READY' }); rep('build', { id: 'x', surfaces: { api: 'ok' }, dead: [] });
    const clean = (): void => { rep('verdict', { verdict: 'SHIP', blocking: 0, severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }, unreviewed: [] }); };
    const now = () => featureDiff(wt, git(wt, 'merge-base', 'origin/main', 'HEAD'))!;
    /** The review read the code as it is now (what the engine keeps when a review ends); the verify ran on it. */
    const reviewed = (): void => { clean(); const d = now(); get().reviewed = { base: d.base, digest: d.digest }; };
    const verified = (o: Record<string, unknown> = {}): void => { const d = now(); rep('verify', { verdict: 'PASS', digest: d.digest, digest_base: d.base, ...o }); };
    clean(); verified();
    const globalDir = path.join(base, 'claude'); fs.mkdirSync(globalDir, { recursive: true });
    const { project } = registry.add(globalDir, proj);
    const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(base, 'data'), by: 'cli' });
    flow.settings.set(project.id, settings);
    const started: { stage: string; args: string; note: string }[] = [];
    (flow as unknown as { startStage: unknown }).startStage = (_p: unknown, f: { stages: StageRecord[] }, st: string, model: string, args: string, note: string) => {
      started.push({ stage: st, args, note });
      f.stages.push({ stage: st, runId: `run-${started.length}`, model, status: 'running', costUsd: null, startedAt: iso(), endedAt: null, note });
      return { id: `run-${started.length}` };
    };
    const t = iso();
    const f = flow.features.create(project.id, 'x', 'X'); f.worktree = wt; f.branch = 'feature/x'; f.reservationsAck = true;
    for (const st of ['build', 'review', 'verify', 'ship']) f.stages.push({ stage: st, runId: `${st}-0`, model: 'sonnet', status: 'done', costUsd: 1, startedAt: t, endedAt: t });
    f.pr = { number: 305, url: 'https://github.com/o/r/pull/305', state: 'OPEN', checks: 'success' };
    flow.features.phase(f, 'pr');
    const get = () => flow.features.get(project.id, 'x')!;
    /** What the forge says of the PR now, then one look at it (the poll, or `cohorte autopilot x`). */
    const look = async (rollup: unknown[], o: { head?: string; state?: string; log?: string } = {}) => {
      process.env.GH_OUT = JSON.stringify([{ number: 305, state: o.state || 'OPEN', url: 'https://github.com/o/r/pull/305', title: 't', isDraft: false, reviewDecision: null, statusCheckRollup: rollup,
        headRefOid: o.head === undefined ? git(wt, 'rev-parse', 'HEAD') : o.head }]);
      if (o.log === undefined) process.env.GH_LOG = LOG; else if (o.log) process.env.GH_LOG = o.log; else delete process.env.GH_LOG;
      await flow.checkPR(project.id, 'x');
      return get();
    };
    /** The stage in flight ends as done; then the autopilot goes on. */
    const end = async (after: () => void = () => {}) => {
      const g = get(); const last = g.stages[g.stages.length - 1];
      last.status = 'done'; last.endedAt = iso(); last.costUsd = 0.5;
      after();
      flow.features.save(g);
      await flow.advance(project, g);
      return get();
    };
    /** A whole fix round after its fix stage started: the fix edits `edit`, the review says SHIP, the verify PASS. */
    const round = async (edit: () => void) => {
      await end(edit);                                         // fix → review
      await end(reviewed);       // review → verify
      return end(verified);      // verify → the push, or CP3
    };
    return { base, origin, proj, wt, project, flow, started, get, look, end, round, reviewed, verified, done: () => { flow.stop(); } };
  }
  const RED = [run('build (ubuntu-latest)', 'SUCCESS'), run('build (windows-latest)', 'FAILURE', 77)];
  const small = (wt: string) => () => write(path.join(wt, 'src', 'x.ts'), 'export const x = 1;\n');

  it('cancelled or timed out alone: no fix, no CP2 — the PR stays at `pr` with a warning that names them; the merge still refuses, and says what to do', async () => {
    const w = world();
    try {
      const f = await w.look([run('build (windows-latest)', 'CANCELLED'), run('e2e', 'TIMED_OUT')]);
      expect(f).toMatchObject({ phase: 'pr', checkpoint: null, pr: { checks: 'failure' } });
      expect(f.warning).toBe('the checks of PR #305 are red, but no job failed on the code: "CI / build (windows-latest)" cancelled, "CI / e2e" timed out — run them again on the forge (gh run rerun <run> --failed); cohorte starts no fix for that');
      expect(w.started).toEqual([]);
      expect(() => w.flow.merge(w.project.id, 'x')).toThrow(/the PR checks are red — `cohorte autopilot x` reads what failed and opens the fix/);
      // green again: the warning goes
      expect((await w.look([run('build (windows-latest)', 'SUCCESS')])).warning).toBeNull();
    } finally { w.done(); }
  });

  it('a job still running beside the failure: nothing starts until the whole run has ended', async () => {
    const w = world();
    try {
      const f = await w.look([...RED, { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS', conclusion: '' }]);
      expect(f).toMatchObject({ phase: 'pr', checkpoint: null });
      expect(w.started).toEqual([]);
      expect(fs.existsSync(path.join(w.wt, 'specs', 'reports', 'x.pr-checks.md'))).toBe(false);
    } finally { w.done(); }
  });

  it('prudent: the red PR opens a CP2 (cause pr-checks) that names the job and its first error; the report is in the worktree, bounded', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      const f = await w.look(RED);
      expect(f.phase).toBe('cp2');
      expect(f.checkpoint).toMatchObject({ kind: 'cp2', cause: 'pr-checks' });
      expect(f.checkpoint!.reason).toMatch(/^the checks of PR #305 are red: the job "CI \/ build \(windows-latest\)" failed — first error: error: unused import: `std::os::unix::fs::PermissionsExt` \(specs\/reports\/x\.pr-checks\.md\) — continue: a fix round/);
      expect(w.started).toEqual([]);
      const report = fs.readFileSync(path.join(w.wt, 'specs', 'reports', 'x.pr-checks.md'), 'utf8');
      expect(report).toMatch(/## Log — CI \/ build \(windows-latest\)[\s\S]*--> src\/tickets\.rs:4:5/);
      expect(report.length).toBeLessThan(EXCERPT_CHARS + 2000);
      expect(fs.readFileSync(calls, 'utf8')).toMatch(/^run view --job 77 --log-failed$/m); // the failing job's failed steps, never `--log` of the run
      // it waits on the person like any CP2
      expect(w.flow.inbox().some((i) => i.kind === 'cp2' && i.feature === 'x')).toBe(true);
      expect(() => w.flow.merge(w.project.id, 'x')).toThrow(/the PR checks are red — answer the checkpoint first: `cohorte checkpoint x continue`/);
    } finally { w.done(); }
  });

  it('continue at that CP2: a fix stage briefed with the report; the review and the verify of the shipped tree are set aside, the spec leaves `shipped` for the round', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      await w.look(RED);
      w.flow.checkpoint(w.project.id, 'x', { action: 'continue' });
      const f = w.get();
      expect(f.phase).toBe('autopilot');
      expect(w.started).toHaveLength(1);
      expect(w.started[0].stage).toBe('fix');
      expect(w.started[0].args).toMatch(/^x the checks of PR #305 are red \(CI\): "CI \/ build \(windows-latest\)" failed — read specs\/reports\/x\.pr-checks\.md/);
      expect(w.started[0].args).toMatch(/Reproduce the failure here first when it can be reproduced here; when it cannot \(another OS, a secret, a service the runs do not have\), fix it from the log and say so, or mark it out of reach \(fix\.json\)/);
      expect(w.started[0].note).toBe('PR checks red — fix round 1 (CI / build (windows-latest))');
      expect(f.prFix).toMatchObject({ rounds: 1, active: true, steered: false, dirtyStart: false });
      expect(fs.existsSync(path.join(w.wt, 'specs', 'reports', 'x.verdict.json'))).toBe(false);
      expect(fs.existsSync(path.join(w.wt, 'specs', 'reports', 'x.verify.json'))).toBe(false);
      expect(fs.readFileSync(path.join(w.wt, 'specs', 'x.md'), 'utf8')).toMatch(/^status: in-review$/m);
      expect(() => w.flow.merge(w.project.id, 'x')).toThrow(/the PR checks are red — their fix is under way/);
    } finally { w.done(); }
  });

  it('typed where the stage does not run (the screen, --detach): the decision is recorded, the fix left pending for the background drive — which starts it with the same brief', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      await w.look(RED);
      w.flow.checkpoint(w.project.id, 'x', { action: 'continue', defer: true });
      expect(w.started).toEqual([]);
      expect(w.get()).toMatchObject({ phase: 'autopilot', pending: { stage: 'fix', decision: 'cp2-continue' }, prFix: { rounds: 1, active: true } });
      w.flow.resume(w.project.id, 'x');
      expect(w.started.map((s) => s.stage)).toEqual(['fix']);
      expect(w.started[0].args).toMatch(/read specs\/reports\/x\.pr-checks\.md/);
      expect(w.get().integrity ?? null).toBeNull();
    } finally { w.done(); }
  });

  it('the round\'s fix stopped and is started again (continue at the CP2 of a stop): it is still briefed with the CI\'s report', async () => {
    const w = world();
    try {
      await w.look(RED);
      const g = w.get(); const last = g.stages[g.stages.length - 1];
      last.status = 'stopped'; last.endedAt = iso();
      w.flow.features.phase(g, 'cp2', { kind: 'cp2', reason: 'you stopped the fix run', openedAt: iso() });
      w.flow.checkpoint(w.project.id, 'x', { action: 'continue' });
      await new Promise((r) => setTimeout(r, 50));
      while (w.flow.active(w.project.id, 'x')) await new Promise((r) => setTimeout(r, 20));
      expect(w.started.map((s) => s.stage)).toEqual(['fix', 'fix']);
      expect(w.started[1].args).toMatch(/^x the checks of PR #305 are red \(CI\)[\s\S]*read specs\/reports\/x\.pr-checks\.md[\s\S]*\(the previous fix run stopped before finishing/);
      expect(w.get().prFix).toMatchObject({ rounds: 1, active: true });
    } finally { w.done(); }
  });

  it('abandon and reframe keep their meaning at that CP2', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      await w.look(RED);
      expect(() => w.flow.checkpoint(w.project.id, 'x', { action: 'reframe', text: 'another approach' })).toThrow(/the lead conversation is gone/);
      expect(() => w.flow.checkpoint(w.project.id, 'x', { action: 'correct' })).toThrow(/say what to correct/);
      expect(() => w.flow.checkpoint(w.project.id, 'x', { action: 'defer' })).toThrow(/defer is offered only/);
      w.flow.checkpoint(w.project.id, 'x', { action: 'abandon' });
      expect(w.get().phase).toBe('abandoned');
      expect(w.started.map((s) => s.stage)).toEqual(['learn']); // the journal of an abandon, as ever — no fix
    } finally { w.done(); }
  });

  it('balanced: the first red goes straight to the fix — then review (after the fix) → verify → the commit is pushed to the SAME PR, with no ship stage and no second CP3', async () => {
    const w = world();
    try {
      const f = await w.look(RED);
      expect(f).toMatchObject({ phase: 'autopilot', checkpoint: null, prFix: { rounds: 1, active: true } });
      expect(w.started.map((s) => s.stage)).toEqual(['fix']);
      const before = git(w.origin, 'rev-parse', 'feature/x');
      const g = await w.round(small(w.wt));
      expect(w.started.map((s) => s.stage)).toEqual(['fix', 'review', 'verify']);
      expect(w.started[1].note).toBe('after a fix round');
      expect(g).toMatchObject({ phase: 'pr', checkpoint: null, pr: { number: 305, checks: 'pending' }, prFix: { rounds: 1, active: false } });
      const head = git(w.wt, 'rev-parse', 'HEAD');
      expect(head).not.toBe(before);
      expect(git(w.origin, 'rev-parse', 'feature/x')).toBe(head);                       // pushed, to the branch of the same PR
      expect(git(w.wt, 'log', '-1', '--format=%s')).toBe('fix(ci): make the PR checks pass — CI / build (windows-latest)');
      expect(git(w.wt, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['src/x.ts']); // the spec is `shipped` again: unchanged
      expect(git(w.wt, 'show', 'HEAD:specs/x.md')).toMatch(/^status: shipped$/m);
      expect(g.stages.at(-1)).toMatchObject({ stage: 'sync', status: 'done' });
      expect(g.stages.at(-1)!.note).toMatch(/the fix for the red checks \(round 1\) — committed 1 file, pushed to PR #305/);
      expect(g.warning).toMatch(/the fix for the red checks was pushed to PR #305 \(1 file\): its checks run again/);
      expect(g.costUsd).toBe(5.5); // the round's stages cost as any stage does
      expect(w.flow.human.has(w.project.id, 'x', 'cp3-approve')).toBe(false); // nothing was approved on the person's behalf
    } finally { w.done(); }
  });

  it('…red again after that push: balanced asks (CP2); a note at correct steers the round, so its result is approved again at CP3 — and approve pushes to the same PR', async () => {
    const w = world();
    try {
      await w.look(RED);
      await w.round(small(w.wt));
      const f = await w.look(RED);
      expect(f).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'pr-checks' }, prFix: { rounds: 1, active: false } });
      w.flow.checkpoint(w.project.id, 'x', { action: 'correct', text: 'the helper is only used on unix:\ngate it with cfg' });
      expect(w.started.at(-1)!.args).toMatch(/The developer adds: the helper is only used on unix: gate it with cfg$/);
      const g = await w.round(() => write(path.join(w.wt, 'src', 'x.ts'), 'export const x = 2;\n'));
      expect(g.phase).toBe('cp3');
      expect(g.checkpoint!.reason).toBe('the fix for the red checks of PR #305 is reviewed and verified, but it is not pushed on your first approval: the fix followed a note of yours, not only the failing checks — approve pushes it to the same PR');
      expect(git(w.origin, 'rev-parse', 'feature/x')).not.toBe(git(w.wt, 'rev-parse', 'HEAD^{tree}'));
      w.flow.checkpoint(w.project.id, 'x', { action: 'approve' });
      const h = w.get();
      expect(h).toMatchObject({ phase: 'pr', pr: { checks: 'pending' }, prFix: { rounds: 2, active: false } });
      expect(w.started.map((s) => s.stage)).not.toContain('ship');
      expect(git(w.origin, 'rev-parse', 'feature/x')).toBe(git(w.wt, 'rev-parse', 'HEAD'));
      expect(git(w.wt, 'show', 'HEAD:src/x.ts')).toBe('export const x = 2;');
    } finally { w.done(); }
  });

  it('the fix is not the small repair any more — a file the approved PR did not touch, or too many lines: CP3, with the reason', async () => {
    for (const [edit, why] of [
      [(wt: string) => () => { small(wt)(); write(path.join(wt, '.github', 'workflows', 'ci.yml'), 'on: push\n'); }, /the fix touched a file the approved PR did not: \.github\/workflows\/ci\.yml/],
      [(wt: string) => () => write(path.join(wt, 'src', 'x.ts'), Array.from({ length: 90 }, (_, i) => `export const v${i} = ${i};`).join('\n')), /the fix changed 9\d lines \(more than 80: not a small repair\)/],
    ] as const) {
      const w = world();
      try {
        await w.look(RED);
        const before = git(w.origin, 'rev-parse', 'feature/x');
        const g = await w.round(edit(w.wt));
        expect(g.phase).toBe('cp3');
        expect(g.checkpoint!.reason).toMatch(why);
        expect(git(w.origin, 'rev-parse', 'feature/x')).toBe(before); // nothing went out
        w.flow.checkpoint(w.project.id, 'x', { action: 'approve' });
        expect(w.get().phase).toBe('pr');
        expect(git(w.origin, 'rev-parse', 'feature/x')).toBe(git(w.wt, 'rev-parse', 'HEAD'));
        expect(git(w.wt, 'status', '--porcelain')).toBe(''); // the new file went with it
      } finally { w.done(); }
    }
  });

  it('prudent: even the small repair is approved again before it is pushed', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      await w.look(RED);
      w.flow.checkpoint(w.project.id, 'x', { action: 'continue' });
      const g = await w.round(small(w.wt));
      expect(g.phase).toBe('cp3');
      expect(g.checkpoint!.reason).toMatch(/the project is set to prudent: every push is yours/);
    } finally { w.done(); }
  });

  it('autonomous: round after round with no CP2 — and past autopilot.pr_fix_rounds the CP2 says it stops and why; continue gives a fresh budget', async () => {
    const w = world({ autonomy: 'autonomous' });
    try {
      for (const n of [1, 2]) {
        expect(await w.look(RED)).toMatchObject({ phase: 'autopilot', prFix: { rounds: n, active: true } });
        expect(await w.round(() => write(path.join(w.wt, 'src', 'x.ts'), `export const x = ${n + 1};\n`))).toMatchObject({ phase: 'pr' });
      }
      const f = await w.look(RED);
      expect(f).toMatchObject({ phase: 'cp2', checkpoint: { cause: 'pr-checks' }, prFix: { rounds: 2, active: false } });
      expect(f.checkpoint!.reason).toMatch(/still red after 2 fix rounds pushed to the PR \(autopilot\.pr_fix_rounds\): cohorte stops here/);
      expect(w.started.filter((s) => s.stage === 'fix')).toHaveLength(2);
      w.flow.checkpoint(w.project.id, 'x', { action: 'continue' });
      expect(w.get()).toMatchObject({ phase: 'autopilot', prFix: { rounds: 1, active: true } });
    } finally { w.done(); }
  });

  it('a round that pushed nothing new and the same commit still red: it stops at once instead of running the same round again', async () => {
    const w = world({ autonomy: 'autonomous' }, { autopilot: { pr_fix_rounds: 5 } });
    try {
      await w.look(RED);
      expect(await w.round(() => {})).toMatchObject({ phase: 'pr' }); // the fix changed nothing
      const f = await w.look(RED);
      expect(f.phase).toBe('cp2');
      expect(f.checkpoint!.reason).toMatch(/the last fix round pushed nothing new and the same commit is still red: cohorte stops here/);
    } finally { w.done(); }
  });

  it('autopilot.pr_fix_rounds: 0 — cohorte never fixes a red PR: it rests at `pr` as before', async () => {
    const w = world({ autonomy: 'autonomous' }, { autopilot: { pr_fix_rounds: 0 } });
    try {
      expect(await w.look(RED)).toMatchObject({ phase: 'pr', checkpoint: null });
      expect(w.started).toEqual([]);
    } finally { w.done(); }
  });

  it('red on a commit this worktree does not have (pushed from elsewhere): no fix on a tree that is not the PR\'s — said once, and a watcher is not asked to look again', async () => {
    const w = world();
    try {
      const f = await w.look(RED, { head: 'f00dfeedf00dfeedf00dfeedf00dfeedf00dfeed' });
      expect(f).toMatchObject({ phase: 'pr', checkpoint: null });
      expect(f.warning).toMatch(/red on a commit this worktree does not have \(f00dfeed, pushed from elsewhere\)/);
      expect(w.started).toEqual([]);
      const pull = { number: 305, state: 'OPEN', url: '', title: '', draft: false, review: null, checks: 'failure' as const, head: 'f00dfeedf00dfeedf00dfeedf00dfeedf00dfeed', survey: surveyChecks(RED) };
      expect(w.flow.prFixDue(w.project.id, 'x', pull)).toBe(false);
      expect(w.flow.prFixDue(w.project.id, 'x', { ...pull, head: git(w.wt, 'rev-parse', 'HEAD') })).toBe(true);
      expect(w.flow.prFixDue(w.project.id, 'x', { ...pull, survey: surveyChecks([run('a', 'CANCELLED')]) })).toBe(false);
    } finally { w.done(); }
  });

  it('the CP2 of red checks closes by itself once they are green again (a job run again on the forge) — still red, it stays the person\'s', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      await w.look(RED);
      expect((await w.look(RED)).phase).toBe('cp2');
      const f = await w.look([run('build (windows-latest)', 'SUCCESS')]);
      expect(f).toMatchObject({ phase: 'pr', checkpoint: null, pr: { checks: 'success' } });
      expect(f.warning).toBe('the checks of PR #305 are green again: the checkpoint about them is closed');
      expect(w.started).toEqual([]);
    } finally { w.done(); }
  });

  const GREEN = [run('build (windows-latest)', 'SUCCESS')];
  it('read right after the push, the forge still shows the commit before it: its red, or its green, is never taken for the pushed one\'s', async () => {
    const w = world();
    try {
      await w.look(RED);
      const old = git(w.wt, 'rev-parse', 'HEAD');
      await w.round(small(w.wt));
      expect(w.get().pr).toMatchObject({ checks: 'pending' });
      expect((await w.look(RED, { head: old })).pr!.checks).toBe('pending');   // the drive's own look, seconds after the push
      expect((await w.look(GREEN, { head: old })).pr!.checks).toBe('pending');
      expect(w.get()).toMatchObject({ phase: 'pr', checkpoint: null });
      expect((await w.look([])).pr!.checks).toBe('pending');                   // the new commit, no check registered on it yet
      expect((await w.look(GREEN)).pr!.checks).toBe('success');
      expect((await w.look(RED)).phase).toBe('cp2');                           // …and a red of the pushed commit is a red
    } finally { w.done(); }
  });
  it('a commit pushed from elsewhere after ours is read as the forge says it', async () => {
    const w = world();
    try {
      await w.look(RED); await w.round(small(w.wt));
      expect((await w.look(GREEN, { head: '1234567890123456789012345678901234567890' })).pr!.checks).toBe('success');
    } finally { w.done(); }
  });

  const forge = (w: { wt: string }, rollup: unknown[], o: { head?: string; state?: string } = {}): void => {
    process.env.GH_OUT = JSON.stringify([{ number: 305, state: o.state || 'OPEN', url: 'https://github.com/o/r/pull/305', title: 't', isDraft: false, reviewDecision: null, statusCheckRollup: rollup, headRefOid: o.head || git(w.wt, 'rev-parse', 'HEAD') }]);
  };
  const remember = (w: ReturnType<typeof world>): void => { const f = w.get(); f.pr = { ...f.pr!, checks: 'failure' }; w.flow.features.save(f); };
  it('merge: a red that is only remembered is read again first — green now: the merge goes on', () => {
    const w = world();
    try {
      remember(w); forge(w, GREEN);
      w.flow.merge(w.project.id, 'x', { defer: true });
      expect(w.get()).toMatchObject({ phase: 'merging', pr: { checks: 'success' } });
    } finally { w.done(); }
  });
  it('merge: still red, a push the forge does not show yet, merged already, or a forge that does not answer: refused, and it says which', () => {
    const w = world();
    const refused = (): string => { try { w.flow.merge(w.project.id, 'x', { defer: true }); } catch (e) { return (e as Error).message; } return 'merged'; };
    try {
      remember(w); forge(w, RED);
      expect(refused()).toMatch(/^the PR checks are red — /);
      const f0 = w.get(); f0.pr = { ...f0.pr!, checks: 'pending', pushed: { head: git(w.wt, 'rev-parse', 'HEAD'), at: iso() } }; w.flow.features.save(f0);
      forge(w, GREEN, { head: git(w.wt, 'rev-parse', 'HEAD~1') });
      expect(refused()).toMatch(/does not show the last push to PR #305 yet: a merge now would merge the commit before it/);
      remember(w); forge(w, GREEN, { state: 'MERGED' });
      expect(refused()).toMatch(/PR #305 is merged already/);
      const f = w.get(); f.pr = { ...f.pr!, state: 'OPEN', checks: 'failure' }; w.flow.features.save(f);
      process.env.GH_OUT = 'not json';
      expect(refused()).toMatch(/the PR checks are red in the last state cohorte read of PR #305, an old one: the forge could not be read now \(gh pr list answered something that is not JSON\)/);
      expect(w.get()).toMatchObject({ phase: 'pr', pr: { checks: 'failure' } });
      expect(w.get().pending).toBeFalsy();
      expect(w.flow.human.has(w.project.id, 'x', 'merge')).toBe(false);
    } finally { w.done(); }
  });
  const PEND = [{ __typename: 'CheckRun', name: 'e2e', status: 'QUEUED', conclusion: '' }];
  const merged = (w: ReturnType<typeof world>): string => { try { w.flow.merge(w.project.id, 'x', { defer: true }); } catch (e) { return (e as Error).message; } return 'merging'; };
  it('merge: once red, only a green goes — its checks running again, or none on the repaired commit, is refused every time it is asked', async () => {
    const w = world();
    try {
      remember(w); forge(w, PEND);
      for (let i = 0; i < 2; i += 1) expect(merged(w)).toMatch(/^the checks of PR #305 were red and are running again: merge once they are green/);
      forge(w, []);
      expect(merged(w)).toMatch(/no check has run on its last commit/);
      forge(w, GREEN);
      expect(merged(w)).toBe('merging');
    } finally { w.done(); }
  });
  it('…a repair pushed since keeps it: pending after the push is not a green', async () => {
    const w = world();
    try {
      await w.look(RED); await w.round(small(w.wt));
      forge(w, PEND);
      expect(merged(w)).toMatch(/were red and are running again/);
    } finally { w.done(); }
  });
  it('merge: pending that was never red goes on, as ever', () => {
    const w = world();
    try {
      const f = w.get(); f.pr = { ...f.pr!, checks: 'pending' }; w.flow.features.save(f);
      forge(w, PEND);
      expect(merged(w)).toBe('merging');
    } finally { w.done(); }
  });
  it('a branch put back to an older commit on the forge is waited for a while, then read as it is', async () => {
    const w = world();
    try {
      await w.look(RED);
      const old = git(w.wt, 'rev-parse', 'HEAD');
      await w.round(small(w.wt));
      expect((await w.look(GREEN, { head: old })).pr!.checks).toBe('pending');
      const f = w.get(); f.pr = { ...f.pr!, pushed: { ...f.pr!.pushed!, at: new Date(Date.now() - 11 * 60_000).toISOString() } }; w.flow.features.save(f);
      const g = await w.look(GREEN, { head: old });
      expect(g.pr).toMatchObject({ checks: 'success' }); expect(g.pr!.pushed).toBeFalsy();
    } finally { w.done(); }
  });
  it('a pause filed while the project\'s pre-commit hook runs stops the push of the repair; continue pushes it', async () => {
    const w = world();
    try {
      await w.look(RED);
      const before = git(w.origin, 'rev-parse', 'feature/x');
      const control = path.join(w.base, 'data', 'control', w.project.id, 'x.json');
      const hook = path.join(w.proj, '.git', 'hooks', 'pre-commit');
      write(hook, `#!/bin/sh\nmkdir -p '${path.dirname(control)}'\nprintf '{"action":"pause","at":"${iso()}","by":"cli"}' > '${control}'\n`); fs.chmodSync(hook, 0o755);
      const g = await w.round(small(w.wt));
      expect(g).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(/^paused/) } });
      expect(git(w.origin, 'rev-parse', 'feature/x')).toBe(before);
      fs.rmSync(hook);
      w.flow.checkpoint(w.project.id, 'x', { action: 'continue' });
      await new Promise((r) => setTimeout(r, 50)); await w.flow.idle(w.project.id, 'x');
      expect(w.get().phase).toBe('pr');
      expect(git(w.origin, 'rev-parse', 'feature/x')).toBe(git(w.wt, 'rev-parse', 'HEAD'));
    } finally { w.done(); }
  });
  describe('the first approval covers only code that is reviewed AND verified as it is now', () => {
    type W = ReturnType<typeof world>;
    const theirs = (w: W, before: string, why: RegExp): void => {
      expect(w.get()).toMatchObject({ phase: 'cp3', checkpoint: { reason: expect.stringMatching(why) } });
      expect(git(w.origin, 'rev-parse', 'feature/x')).toBe(before);
    };
    const start = async (): Promise<{ w: W; before: string }> => { const w = world(); await w.look(RED); return { w, before: git(w.origin, 'rev-parse', 'feature/x') }; };

    it('the verification was skipped: nothing ran, so the repair is theirs to push', async () => {
      const { w, before } = await start();
      try {
        await w.end(small(w.wt)); await w.end(w.reviewed);
        await w.end(() => w.verified({ verdict: 'SKIPPED', reason: 'the database could not be brought up to date (exit 1)' }));
        theirs(w, before, /^the fix for the red checks of PR #305 is not pushed on your first approval: the verification checked nothing on the running app \(the database could not be brought up to date \(exit 1\)\) — approve pushes it to the same PR$/);
      } finally { w.done(); }
    });
    it('the code moved after both verifications', async () => {
      const { w, before } = await start();
      try {
        await w.end(small(w.wt)); await w.end(w.reviewed);
        await w.end(() => { w.verified(); write(path.join(w.wt, 'src', 'x.ts'), 'export const x = 3;\n'); });
        expect(w.started.map((s) => s.stage)).toEqual(['fix', 'review', 'verify', 'verify']);
        await w.end(() => { w.verified(); write(path.join(w.wt, 'src', 'x.ts'), 'export const x = 4;\n'); });
        theirs(w, before, /not pushed on your first approval: the code changed after the review/);
      } finally { w.done(); }
    });
    it('a hand edit after the review: verified again, but no review read it', async () => {
      const { w, before } = await start();
      try {
        await w.end(small(w.wt)); await w.end(w.reviewed);
        await w.end(() => { write(path.join(w.wt, 'src', 'x.ts'), 'export const x = 3;\n'); w.verified(); });
        theirs(w, before, /not pushed on your first approval: the code changed after the review, and no review read it as it is now/);
        w.flow.checkpoint(w.project.id, 'x', { action: 'approve' });
        expect(w.get().phase).toBe('pr');
        expect(git(w.wt, 'show', 'HEAD:src/x.ts')).toBe('export const x = 3;');
        expect(git(w.wt, 'show', 'HEAD:specs/x.md')).toMatch(/^status: shipped$/m);
      } finally { w.done(); }
    });
    it('a pause while the commit hook runs, an edit, continue: the spec is not left `shipped`, so the edit is verified and shown, never pushed', async () => {
      const { w, before } = await start();
      try {
        const control = path.join(w.base, 'data', 'control', w.project.id, 'x.json'); const hook = path.join(w.proj, '.git', 'hooks', 'pre-commit');
        write(hook, `#!/bin/sh\nmkdir -p '${path.dirname(control)}'\nprintf '{"action":"pause","at":"${iso()}","by":"cli"}' > '${control}'\n`); fs.chmodSync(hook, 0o755);
        expect(await w.round(small(w.wt))).toMatchObject({ phase: 'cp2', checkpoint: { reason: expect.stringMatching(/^paused/) } });
        fs.rmSync(hook);
        expect(fs.readFileSync(path.join(w.wt, 'specs', 'x.md'), 'utf8')).toMatch(/^status: in-review$/m);
        write(path.join(w.wt, 'src', 'x.ts'), 'export const x = 5;\n');
        w.flow.checkpoint(w.project.id, 'x', { action: 'continue' });
        await new Promise((r) => setTimeout(r, 50)); await w.flow.idle(w.project.id, 'x');
        expect(w.started.at(-1)!.stage).toBe('verify');
        await w.end(w.verified);
        theirs(w, before, /no review read it as it is now/);
      } finally { w.done(); }
    });
    it('a push that failed leaves the spec out of `shipped`: a correction after it is reviewed and verified', async () => {
      const { w } = await start();
      try {
        const hook = path.join(w.proj, '.git', 'hooks', 'pre-push');
        write(hook, '#!/bin/sh\nexit 1\n'); fs.chmodSync(hook, 0o755);
        expect(await w.round(small(w.wt))).toMatchObject({ phase: 'cp3', checkpoint: { reason: expect.stringMatching(/^not pushed to PR #305/) } });
        w.flow.checkpoint(w.project.id, 'x', { action: 'correct', text: 'another name' });
        await w.end(() => write(path.join(w.wt, 'src', 'x.ts'), 'export const y = 1;\n'));
        expect(w.started.at(-1)!.stage).toBe('review');
        await w.end(w.reviewed);
        expect(w.started.at(-1)!.stage).toBe('verify');
      } finally { w.done(); }
    });
    it('a conflict of the open PR, resolved by an agent that left the spec `shipped`: reviewed and verified before CP3', async () => {
      const w = world();
      try {
        write(path.join(w.proj, 'src', 'x.ts'), 'export const theirs = 1;\n'); git(w.proj, 'add', '-A'); git(w.proj, 'commit', '-q', '-m', 'sibling'); git(w.proj, 'push', '-q', 'origin', 'main');
        w.flow.syncSiblings(w.project, w.flow.features.create(w.project.id, 'a', 'A'));
        expect(w.started.map((s) => s.stage)).toEqual(['fix']);
        await w.end(() => write(path.join(w.wt, 'src', 'x.ts'), 'export const theirs = 1;\nexport const x = 1;\n'));
        expect(w.get().phase).toBe('autopilot');
        expect(w.started.at(-1)!.stage).toBe('review');
        await w.end(w.reviewed);
        expect(w.started.at(-1)!.stage).toBe('verify');
        await w.end(w.verified);
        expect(w.get()).toMatchObject({ phase: 'cp3', checkpoint: { reason: 'review and verification are clean — ready to ship' } });
      } finally { w.done(); }
    });
  });
  it('merge at the CP2 of red checks that are green now: the checkpoint closes and the merge goes on', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      await w.look(RED); expect(w.get().phase).toBe('cp2');
      forge(w, GREEN);
      w.flow.merge(w.project.id, 'x', { defer: true });
      expect(w.get()).toMatchObject({ phase: 'merging', checkpoint: null });
    } finally { w.done(); }
  });
  it('what a watcher read of a PR (the epic\'s run) is kept on the record', () => {
    const w = world();
    try {
      remember(w);
      const pull = { number: 305, state: 'OPEN', url: 'u', title: 't', draft: false, review: null, checks: 'success' as const, head: git(w.wt, 'rev-parse', 'HEAD'), survey: { failed: [], other: [], pending: 0 } };
      expect(w.flow.seenPull(w.project.id, 'x', pull)).toMatchObject({ checks: 'success' });
      expect(w.get().pr!.checks).toBe('success');
    } finally { w.done(); }
  });

  it('no log can be read (another CI, a log that expired): the CP2 still names the job, the report says where to look', async () => {
    const w = world({ autonomy: 'prudent' });
    try {
      const f = await w.look([{ __typename: 'StatusContext', context: 'buildkite/app', state: 'FAILURE', targetUrl: 'https://buildkite.example/b/9' }], { log: '' });
      expect(f.checkpoint!.reason).toMatch(/^the checks of PR #305 are red: the job "buildkite\/app" failed \(specs\/reports\/x\.pr-checks\.md\) — continue/);
      expect(fs.readFileSync(path.join(w.wt, 'specs', 'reports', 'x.pr-checks.md'), 'utf8')).toMatch(/No log could be read \(this check is not a GitHub Actions job\) — see https:\/\/buildkite\.example\/b\/9/);
    } finally { w.done(); }
  });

  it('another process that last saw the feature in its fix round does not flag the push back to `pr` as a step past CP3', async () => {
    const w = world();
    try {
      const other = new Flow({ globalDir: path.join(w.base, 'claude'), runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(w.base, 'data'), by: 'ui' });
      try {
        expect(other.features.get(w.project.id, 'x')!.phase).toBe('pr');
        await w.look(RED);
        expect(other.features.get(w.project.id, 'x')!.phase).toBe('autopilot'); // it caches the round under way
        await w.round(small(w.wt));
        const seen = other.features.get(w.project.id, 'x')!;
        expect(seen.phase).toBe('pr');
        expect(seen.integrity ?? null).toBeNull();
      } finally { other.stop(); }
    } finally { w.done(); }
  });
});
