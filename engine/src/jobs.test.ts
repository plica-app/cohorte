// Stopping a job stops all it started: the checks of preflight.cjs are process groups of their own, which a signal to the
// job's group does not reach.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { afterAll, expect, it } from 'vitest';
import { ended, Jobs, type Job } from './jobs';
import { listed, startedBy, stillThere } from './proc';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-jobs-')));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const PREFLIGHT = path.join(__dirname, '..', '..', 'scripts', 'preflight.cjs');
const isUp = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (fn: () => boolean, ms = 15000): Promise<boolean> => { for (const end = Date.now() + ms; Date.now() < end && !fn();) await new Promise((r) => setTimeout(r, 50)); return fn(); };

/** A preflight whose check (deaf to SIGTERM) and the check's own child are running → the job and their pids. */
async function checking(jobs: Jobs, name: string): Promise<{ job: Job; pids: number[] }> {
  const at = path.join(dir, name); fs.mkdirSync(at);
  fs.writeFileSync(path.join(at, 'check.js'), `process.on('SIGTERM', () => {});
if (process.argv[2] !== 'child') require('child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore' });
require('fs').writeFileSync((process.argv[2] || 'check') + '.pid', String(process.pid)); setInterval(() => {}, 1000);`);
  const job = jobs.start({ projectId: 'p', kind: 'checks', label: 'checks', cwd: at, file: process.execPath, args: [PREFLIGHT, 'report.txt', 'node check.js'] });
  const files = ['check.pid', 'child.pid'].map((f) => path.join(at, f));
  expect(await until(() => files.every((f) => fs.existsSync(f) && Number(fs.readFileSync(f, 'utf8')) > 0))).toBe(true);
  return { job, pids: files.map((f) => Number(fs.readFileSync(f, 'utf8'))) };
}

it('stopAll(true), a second Ctrl-C: the check of a preflight is killed with it, another job and a process that is not ours are not', async () => {
  const jobs = new Jobs(); const others = new Jobs();
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); // in this process's own group
  const a = await checking(jobs, 'now'); const b = await checking(others, 'other');
  try {
    jobs.stopAll(true);
    await ended(a.job);
    expect(await until(() => !a.pids.some(isUp), 5000)).toBe(true);
    expect([...b.pids, b.job.pid as number, bystander.pid as number].map(isUp)).toEqual([true, true, true, true]);
  } finally { others.stopAll(true); bystander.kill('SIGKILL'); }
  expect(await until(() => !b.pids.some(isUp), 5000)).toBe(true);
}, 60000);

it('stop(): the job is asked first, and stops its check itself', async () => {
  const jobs = new Jobs();
  const { job, pids } = await checking(jobs, 'stop');
  jobs.stop(job);
  await ended(job);
  expect(job.status).toBe('stopped');
  expect(await until(() => !pids.some(isUp), 5000)).toBe(true);
}, 60000);

// The job itself dies on SIGTERM; what it had started — one in its group, one leading a group of its own — is deaf to it.
const leaves = async (jobs: Jobs, name: string): Promise<{ job: Job; pids: number[] }> => {
  const at = path.join(dir, name); fs.mkdirSync(at);
  fs.writeFileSync(path.join(at, 'deaf.js'), `process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);`);
  fs.writeFileSync(path.join(at, 'job.js'), `for (const [f, detached] of [['in.pid', false], ['own.pid', true]]) require('child_process').spawn(process.execPath, ['deaf.js', f], { stdio: 'ignore', detached });
setInterval(() => {}, 1000);`);
  const job = jobs.start({ projectId: 'p', kind: 'checks', label: 'checks', cwd: at, file: process.execPath, args: ['job.js'] });
  const files = ['in.pid', 'own.pid'].map((f) => path.join(at, f));
  expect(await until(() => files.every((f) => fs.existsSync(f) && Number(fs.readFileSync(f, 'utf8')) > 0))).toBe(true);
  return { job, pids: files.map((f) => Number(fs.readFileSync(f, 'utf8'))) };
};

// Windows has no signal to ask with: a stop there ends the job and all it started at once, and leaves nothing behind.
const WIN = process.platform === 'win32';
it.runIf(WIN)('stop() on Windows: the job and what it started, detached or not, end at once', async () => {
  const jobs = new Jobs(); const { job, pids } = await leaves(jobs, 'tree');
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    jobs.stop(job);
    await ended(job);
    expect(job.status).toBe('stopped');
    expect(await until(() => !pids.some(isUp), 5000)).toBe(true);
    expect(isUp(bystander.pid as number)).toBe(true);
  } finally { bystander.kill('SIGKILL'); }
}, 60000);

it.skipIf(WIN)('stop(): what the job leaves behind when it ends first is killed after the grace period, and ended() waits for it (a grace period: POSIX)', async () => {
  const jobs = new Jobs(); const { job, pids } = await leaves(jobs, 'orphans');
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    jobs.stop(job);
    expect(await until(() => job.status === 'stopped', 3000)).toBe(true);
    expect(pids.map(isUp)).toEqual([true, true]); // they have the grace period
    await ended(job);
    expect(await until(() => !pids.some(isUp), 8000)).toBe(true);
    expect(isUp(bystander.pid as number)).toBe(true);
  } finally { bystander.kill('SIGKILL'); for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
}, 60000);

it.skipIf(WIN)('stopAll(true) after a stop(): what the first one left is killed at once (a stop leaves nothing on Windows)', async () => {
  const jobs = new Jobs(); const { job, pids } = await leaves(jobs, 'twice');
  try {
    jobs.stop(job);
    expect(await until(() => job.status === 'stopped', 3000)).toBe(true);
    jobs.stopAll(true);
    expect(await until(() => !pids.some(isUp), 2000)).toBe(true);
  } finally { for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
}, 60000);

it('a pid is killed only while it is the process that was noted', () => {
  const me = listed().find((p) => p.pid === process.pid);
  expect(me?.start).toBeGreaterThan(0);
  const p = (pid: number, parent: number, group: number, start: number | null = 100) => ({ pid, parent, group, start });
  expect(stillThere([p(10, 1, 10), p(11, 1, 11), p(12, 1, 12), p(13, 1, 13, null)], [p(10, 1, 10, 101), p(11, 1, 11, 160), p(13, 1, 13)]).map((x) => x.pid)).toEqual([10]);
  // a descendant, one left in the group of a descendant whose parent ended, nobody else
  expect(startedBy([10], [p(10, 1, 10), p(11, 10, 11), p(12, 1, 11), p(13, 12, 13), p(20, 1, 20)]).map((x) => x.pid).sort()).toEqual([11, 12, 13]);
});
