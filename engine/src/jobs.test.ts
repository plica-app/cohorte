// Stopping a job stops all it started: the checks of preflight.cjs are process groups of their own, which a signal to the
// job's group does not reach.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { afterAll, expect, it } from 'vitest';
import { ended, Jobs, type Job } from './jobs';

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
