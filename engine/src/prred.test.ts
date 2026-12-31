// An open PR whose checks went red, as the screen shows it: the first errors, how long, what `o` would do — and its
// logs read once, however long the screen stays open.
import { describe, expect, it } from 'vitest';
import { checkTimes, errorLines, jobName, redNext, redOfReport } from './prred';
import { PrWatch, RED_LOGS } from './prwatch';
import { reportText, surveyChecks } from './prchecks';
import type { PullInfo } from '../shared/api';

const line = (s: string) => `test\tCompile\t2026-12-23T17:41:09.0000000Z ${s}`;
const LOG = [line('   Compiling app'), line('error: unused import: `A`'), line('  --> src/a.rs:4:5'), line('error: unused import: `A`'), line('error: could not compile'), line('##[error]Process completed with exit code 101.')].join('\n');

describe('a red PR', () => {
  it('its first errors, each once, never the runner\'s last word', () => {
    expect(errorLines(LOG)).toEqual(['error: unused import: `A`', 'error: could not compile']);
    expect(errorLines(line('##[error]Process completed with exit code 1.'))).toEqual([]);
    expect(errorLines([1, 2, 3, 4, 5].map((n) => line(`error ${n}`)).join('\n'))).toEqual(['error 1', 'error 2', 'error 3']);
    expect(errorLines('')).toEqual([]);
    // neither the environment the runner prints before a step, nor a test that passed
    expect(errorLines([line('##[group]Run cargo test'), line('  CACHE_ON_FAILURE: false'), line('##[endgroup]'), line('test a::not_a_failure ... ok'), line('test a::slow ... FAILED'), line('assertion failed: x')].join('\n')))
      .toEqual(['test a::slow ... FAILED', 'assertion failed: x']);
  });

  it('what passed and how long each took, when the forge says it', () => {
    expect(checkTimes([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }, { conclusion: 'SKIPPED' }, null, { conclusion: 'FAILURE', detailsUrl: 'u', startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:03:26Z' }, { detailsUrl: 'v', startedAt: 'x' }]))
      .toEqual({ passed: 2, took: { u: 206_000 } });
    expect(checkTimes(null)).toEqual({ passed: 0, took: {} });
    expect([jobName('CI / rust (windows)'), jobName('CI / call / rust'), jobName('ci/lint'), jobName(' / ')]).toEqual(['rust (windows)', 'call / rust', 'ci/lint', ' / ']);
  });

  it('what `o` does follows the project\'s autonomy, its rounds and what failed', () => {
    const o = { survey: surveyChecks([{ name: 'a', conclusion: 'FAILURE' }]), cap: 2, rounds: 0, autonomy: 'balanced', autopilot: true, worktree: true, unpushed: false, head: 'h1', pullHead: 'h1', fixHead: null as string | null };
    expect(redNext(o)).toBe('start');
    expect([{ rounds: 1 }, { autonomy: 'prudent' }, { autopilot: false }, { autonomy: 'autonomous', rounds: 2 }].map((x) => redNext({ ...o, ...x }))).toEqual(['ask', 'ask', 'ask', 'ask']);
    expect(redNext({ ...o, autonomy: 'autonomous', rounds: 1 })).toBe('start');
    expect([redNext({ ...o, cap: 0 }), redNext({ ...o, pullHead: 'h2' }), redNext({ ...o, survey: surveyChecks([{ name: 'a', conclusion: 'CANCELLED' }]) })]).toEqual(['off', 'elsewhere', 'other']);
  });

  it('never promises a fix round the flow would not start', () => {
    const o = { survey: surveyChecks([{ name: 'a', conclusion: 'FAILURE' }]), cap: 3, rounds: 1, autonomy: 'autonomous', autopilot: true, worktree: true, unpushed: false, head: 'h2', pullHead: 'h2', fixHead: 'h1' as string | null };
    expect(redNext(o)).toBe('start');
    expect([{ worktree: false }, { unpushed: true }, { pullHead: 'h1' }, { pullHead: 'h3' }, { fixHead: 'h2' }].map((x) => redNext({ ...o, ...x }))).toEqual(['gone', 'unpushed', 'late', 'elsewhere', 'ask']);
    expect(redNext({ ...o, head: null })).toBe('start'); // git could not say: as the flow does, by the forge's commit
  });

  it('at the CP2 it opened, the report the flow wrote is read — no log again', () => {
    const md = reportText('x', { pr: 7, url: 'https://e/7', head: 'abc', round: 1, cap: 2, other: [], failed: [
      { name: 'CI / rust (windows)', url: 'https://e/job/1', runId: '1', jobId: '1', log: 'error: one\nerror: two', error: 'error: one' }, { name: 'ext', url: '', runId: null, jobId: null, log: null, error: null, why: 'it expired' }, { name: 'mute', url: '', runId: null, jobId: '3', log: 'one\ntwo', error: null }] }, 'now');
    expect(redOfReport(md)).toEqual([{ name: 'rust (windows)', tookMs: null, errors: ['error: one', 'error: two'], why: '' }, { name: 'ext', tookMs: null, errors: [], why: 'it expired' }, { name: 'mute', tookMs: null, errors: [], why: 'its log states no error' }]);
    expect(redOfReport('nothing')).toEqual([]);
  });
});

describe('the open PRs watched while the screen is open', () => {
  const pull = (rollup: unknown[], o: Partial<PullInfo> = {}): PullInfo => ({ number: 7, state: 'OPEN', url: '', title: '', draft: false, review: null, checks: 'failure', head: 'h1', survey: surveyChecks(rollup), ...checkTimes(rollup), ...o });
  const job = (name: string, id: number, conclusion = 'FAILURE') => ({ name, workflowName: 'CI', conclusion, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', detailsUrl: `https://g/actions/runs/1/job/${id}`, startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:00:05Z' });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const make = (first: PullInfo | null) => {
    const w = { now: 0, pull: first, reads: 0, logs: [] as string[], fail: false };
    const watch = new PrWatch({ pullRead: async () => { w.reads += 1; return w.fail ? { ok: false, error: 'HTTP 502' } : { ok: true, pull: w.pull }; }, failedLog: async (_r, id) => { w.logs.push(id); return id === '9' ? { log: null, why: 'it expired' } : { log: LOG, why: '' }; } }, 1000, () => w.now);
    return { w, look: async () => { watch.look('/p', 'feature/x'); await settle(); return watch.look('/p', 'feature/x'); } };
  };

  it('red: each log is read once, though the PR is looked at again; a job run again is read again', async () => {
    const { w, look } = make(pull([job('a', 1), job('b', 9), job('ok', 3, 'SUCCESS')]));
    const s = await look();
    expect(s).toMatchObject({ reading: false, failed: [{ name: 'a', tookMs: 5000, errors: ['error: unused import: `A`', 'error: could not compile'], why: '' }, { name: 'b', errors: [], why: 'it expired' }] });
    expect([w.reads, w.logs.length]).toEqual([1, 2]);
    for (const t of [1000, 2000, 3000]) { w.now = t; await look(); }
    expect([w.reads, w.logs.length]).toEqual([4, 2]);
    w.fail = true; w.now = 4000; expect((await look())?.failed).toHaveLength(2); // gh does not answer: what is known stays
    w.fail = false; w.pull = pull([job('a', 11)]); w.now = 5000; await look();
    expect(w.logs).toEqual(['1', '9', '11']);
  });

  it('while a job still runs, or when all is green, no log is read; a PR no longer open is forgotten', async () => {
    const { w, look } = make(pull([job('a', 1), job('b', 2, '')]));
    expect((await look())?.failed).toEqual([]);
    w.pull = pull([job('a', 1, 'SUCCESS')], { checks: 'success' }); w.now = 1000; await look();
    expect(w.logs).toEqual([]);
    w.pull = pull([], { state: 'MERGED' }); w.now = 2000; expect(await look()).toBeNull();
  });

  it(`reads ${RED_LOGS} logs at most`, async () => {
    const { w, look } = make(pull(Array.from({ length: 7 }, (_, i) => job(`j${i}`, 20 + i))));
    const s = await look();
    expect(w.logs).toHaveLength(RED_LOGS); expect(s?.failed).toHaveLength(7); expect(s?.failed[6].why).toMatch(/only the first 5/);
  });
});
