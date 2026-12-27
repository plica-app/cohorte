// Audit T01-gh-checks-mapping: what `gh pr list` says of a PR's checks is the only gate before a merge (Flow.merge
// refuses on 'failure'). A stand-in `gh` on PATH prints the rollup the test gives it; no network, no real gh.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pullFor, pullRead } from './gitinfo';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

describe('audit T01-gh-checks-mapping — the checks of a PR, as gh reports them', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-gh-'));
  const PATH = process.env.PATH;
  const argsFile = path.join(base, 'args');
  beforeAll(() => {
    const bin = path.join(base, 'bin');
    // prints $GH_OUT (the whole answer of `gh pr list`) and exits $GH_EXIT; its arguments are kept for the test
    standIn(bin, 'gh', `require('fs').writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join('\\n') + '\\n');
const e = process.env; if (e.GH_ERR) console.error(e.GH_ERR); process.stdout.write(e.GH_OUT || ''); process.exitCode = Number(e.GH_EXIT || 0);`);
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  });
  afterAll(() => {
    process.env.PATH = PATH;
    for (const k of ['GH_OUT', 'GH_EXIT', 'GH_ERR']) delete process.env[k];
    fs.rmSync(base, { recursive: true, force: true });
  });
  const checks = async (rollup: unknown): Promise<string | null | undefined> => {
    process.env.GH_OUT = JSON.stringify([{ number: 12, state: 'OPEN', url: 'https://example.test/pr/12', title: 't', isDraft: false, reviewDecision: null, statusCheckRollup: rollup }]);
    delete process.env.GH_EXIT; delete process.env.GH_ERR;
    return (await pullFor(base, 'feature/x'))?.checks;
  };

  it('a check run that failed, timed out, was cancelled or needs an action is red', async () => {
    for (const conclusion of ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])
      expect(await checks([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion }]), conclusion).toBe('failure');
    // one red check among green ones is red, and red wins over a check still running
    expect(await checks([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'TIMED_OUT' }])).toBe('failure');
    expect(await checks([{ status: 'IN_PROGRESS', conclusion: '' }, { status: 'COMPLETED', conclusion: 'FAILURE' }])).toBe('failure');
  });

  it('a commit status FAILURE or ERROR is red (a status has a state, and no conclusion)', async () => {
    expect(await checks([{ __typename: 'StatusContext', context: 'ci/deploy', state: 'FAILURE' }])).toBe('failure');
    expect(await checks([{ __typename: 'StatusContext', context: 'ci/deploy', state: 'ERROR' }])).toBe('failure');
    expect(await checks([{ state: 'SUCCESS' }, { state: 'error' }])).toBe('failure');
  });

  it('a check still queued or running, a status PENDING or EXPECTED: pending', async () => {
    expect(await checks([{ status: 'IN_PROGRESS', conclusion: '' }])).toBe('pending');
    expect(await checks([{ status: 'QUEUED', conclusion: null }])).toBe('pending');
    expect(await checks([{ state: 'PENDING' }])).toBe('pending');
    expect(await checks([{ state: 'EXPECTED' }])).toBe('pending');
    expect(await checks([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }])).toBe('pending');
  });

  it('all green (success, neutral, skipped): success — and no check at all is null, not green', async () => {
    expect(await checks([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'SKIPPED' }, { status: 'COMPLETED', conclusion: 'NEUTRAL' }, { state: 'SUCCESS' }])).toBe('success');
    expect(await checks([])).toBeNull();
    expect(await checks(null)).toBeNull();
  });

  it('the PR is asked for the branch given, in every state; no PR and "gh could not say" are two answers', async () => {
    process.env.GH_OUT = '[]';
    expect(await pullRead(base, 'feature/y')).toEqual({ ok: true, pull: null });
    const args = fs.readFileSync(argsFile, 'utf8').split('\n');
    expect(args.slice(0, 2)).toEqual(['pr', 'list']);
    expect(args[args.indexOf('--head') + 1]).toBe('feature/y');
    expect(args[args.indexOf('--state') + 1]).toBe('all');
    process.env.GH_OUT = ''; process.env.GH_EXIT = '1'; process.env.GH_ERR = 'HTTP 502';
    expect(await pullFor(base, 'feature/y')).toBeNull();
    expect(await pullRead(base, 'feature/y')).toEqual({ ok: false, error: 'HTTP 502' });
  });
});
