// Child processes the flow starts besides agent runs: the worktree script or `git worktree add`, the merge (gh).
//
// A job is one command in one folder, in its own process group so that stopping it stops the whole tree. Output is
// kept in a bounded ring buffer. Nothing here accepts a command from a caller: callers pass the project's own
// isolation script or fixed git/gh invocations, after the project's gate had its say.
// Windows has no process group and no signal to ask with: there a stop ends the whole tree at once, no grace period.

import crypto from 'crypto';
import type { ChildProcess } from 'child_process';
import type { JobStatus } from '../shared/api';
import { listed, startedBy, stillThere, type Listed } from './proc';
import { WIN, endProgram, spawn, winEndTree } from './system';

const MAX_LINES = 2000;
const MAX_LINE = 4000;
const KILL_GRACE_MS = 4000;

const send = (pid: number, signal: NodeJS.Signals): void => { try { process.kill(pid, signal); } catch { /* already gone */ } };

const isUp = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Not reaped yet: its pid is still its own. */
const running = (child: ChildProcess | null): child is ChildProcess & { pid: number } => !!child && !!child.pid && child.exitCode === null && !child.signalCode;

/** Windows: the job's tree — or, the job itself ended (its output still held open), what it left behind. */
function winStop(job: Job): void {
  if (running(job.child)) endProgram(job.child);
  else if (job.child?.pid) winEndTree(job.child.pid, Math.round(Date.parse(job.startedAt) / 1000));
}
/**
 * A SIGTERM goes to the job's group: a job that starts groups of its own (preflight's checks) stops them itself.
 * → what was under the job at that moment, each with its start time: once the job has ended, nothing else says what it left.
 */
function askTree(job: Job): Listed[] {
  if (WIN) { winStop(job); return []; }
  const child = job.child;
  if (!running(child)) return [];
  const tree = startedBy([child.pid], listed());
  send(-child.pid, 'SIGTERM');
  return tree;
}
/**
 * A SIGKILL leaves the job no chance to stop its own groups, so it goes to those and to every descendant too: what is
 * under the job at this moment, and what is left of `job.left` (askTree) — the same processes, never only the same pids.
 */
function killTree(job: Job): void {
  if (WIN) { winStop(job); return; }
  const child = job.child; const before = job.left;
  const up = running(child) ? child.pid : null;
  if (up !== null) send(-up, 'SIGSTOP'); // it starts nothing more while its tree is read
  const now = listed();
  const left = stillThere(before, now);
  // its group outlives it, and keeps its number while a member lives
  const orphans = up === null && child?.pid && !now.some((p) => p.pid === child.pid) ? now.filter((p) => p.group === child.pid) : [];
  const tree = [...left, ...orphans, ...startedBy([...(up === null ? [] : [up]), ...[...left, ...orphans].map((p) => p.pid)], now)];
  if (up !== null) send(-up, 'SIGKILL');
  for (const p of tree) send(p.group === p.pid ? -p.pid : p.pid, 'SIGKILL'); // the group of one that leads it
}

export interface JobStartOpts {
  projectId: string; kind: string; label: string; cwd: string; tag?: string | null;
  file: string; args?: string[]; display?: string; env?: NodeJS.ProcessEnv;
}
export interface Job {
  id: string; projectId: string; kind: string; label: string; cwd: string; tag: string | null; command: string;
  status: JobStatus; pid: number | null; startedAt: string; endedAt: string | null; exitCode: number | null;
  lines: string[]; dropped: number; stopping: boolean; child: ChildProcess | null;
  /** Being stopped: what it started, and the end of that. */
  left: Listed[]; gone: Promise<void> | null;
}

/** Resolves once the job is over, whatever its end — and, when it was stopped, once nothing it started is left. */
export const ended = (job: Job): Promise<void> => new Promise<void>((res) => {
  if (!job.child || job.endedAt) return res();
  job.child.once('close', () => res()); job.child.once('error', () => res());
}).then(() => job.gone || undefined);

export class Jobs {
  jobs = new Map<string, Job>();
  onChange: (job: Job) => void = () => {};

  // opts: { projectId, kind, label, cwd, file+args (+ display: what to show), tag, env }
  start(opts: JobStartOpts): Job {
    const id = crypto.randomBytes(4).toString('hex');
    const job: Job = {
      id, projectId: opts.projectId, kind: opts.kind, label: opts.label, cwd: opts.cwd, tag: opts.tag || null,
      command: opts.display || [opts.file, ...(opts.args || [])].join(' '),
      status: 'starting', pid: null, startedAt: new Date().toISOString(), endedAt: null, exitCode: null,
      lines: [], dropped: 0, stopping: false, child: null, left: [], gone: null,
    };
    const changed = (): void => this.onChange(job);
    const push = (chunk: unknown): void => {
      for (const raw of String(chunk).split(/\r?\n/)) {
        if (raw === '') continue;
        job.lines.push(raw.length > MAX_LINE ? `${raw.slice(0, MAX_LINE)}…` : raw);
      }
      if (job.lines.length > MAX_LINES) { const cut = job.lines.length - MAX_LINES; job.lines.splice(0, cut); job.dropped += cut; }
      changed();
    };
    const failed = (e: Error): void => { push(`[cohorte] could not start: ${e.message}`); job.status = 'failed'; job.endedAt = new Date().toISOString(); changed(); };
    this.jobs.set(id, job);
    let child: ChildProcess;
    try { child = spawn(opts.file, opts.args || [], { cwd: opts.cwd, detached: !WIN, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(opts.env || {}) } }); }
    catch (e) { setImmediate(() => failed(e as Error)); return job; } // (Windows: an argument it cannot pass) said once the caller has the job
    job.child = child;
    job.pid = child.pid || null;
    job.status = 'running';
    child.stdout?.on('data', push);
    child.stderr?.on('data', push);
    child.on('error', failed);
    child.on('close', (code, signal) => {
      job.exitCode = code;
      job.endedAt = new Date().toISOString();
      job.status = job.stopping ? 'stopped' : code === 0 ? 'done' : 'failed';
      if (signal && !job.stopping) push(`[cohorte] killed by ${signal}`);
      changed();
    });
    return job;
  }

  isLive(job: Job): boolean { return job.status === 'running' || job.status === 'starting'; }

  find(projectId: string, kind: string, tag: string | null): Job | null {
    return [...this.jobs.values()].reverse().find((j) => j.projectId === projectId && j.kind === kind && j.tag === tag && this.isLive(j)) || null;
  }

  stop(job: Job): boolean {
    if (!this.isLive(job)) return false;
    if (job.gone) return true; // asked already
    job.stopping = true;
    job.left = askTree(job);
    job.gone = this.finish(job);
    return true;
  }

  /** Waits for a job that was asked to stop, and for all it had started; kills what is left after the grace period. */
  private async finish(job: Job): Promise<void> {
    const end = Date.now() + KILL_GRACE_MS;
    while (running(job.child) || job.left.some((p) => isUp(p.pid)) || (job.child?.pid && isUp(-job.child.pid))) {
      if (Date.now() >= end) { killTree(job); break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    job.left = [];
  }

  /** `now`: the process is about to exit — no grace period it could wait out: killed outright, with what a job stopped before has left. */
  stopAll(now = false): void {
    for (const j of this.jobs.values()) {
      if (!now) this.stop(j);
      else if (this.isLive(j) || j.left.length) { j.stopping = true; killTree(j); }
    }
  }
}

