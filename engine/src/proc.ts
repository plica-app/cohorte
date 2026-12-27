// Which process holds something — a run, a feature's lease — and whether it is still the SAME process.
//
// A pid alone is not an identity: after a reboot (or enough churn) it names someone else, and `kill -0` on another
// user's process answers EPERM — "alive" — forever. So every holder records its pid AND its start time, and a
// holder is alive only while a process with that pid exists and started then. The start time is read from the OS
// (`/proc` on Linux, `ps` on macOS/BSD, PowerShell on Windows: scripts/lib/proc.cjs), to the second. When it cannot be read
// for a process that exists (`ps` failed, timed out), the holder is taken as alive: a stolen live lease is worse than
// a stuck one, which `cohorte take-over` clears.

import fs from 'fs';
import { spawnSync } from 'child_process';
import { WIN, processes, procStart } from './system';

export interface ProcId { pid: number; start: number | null }

/** This process: its pid and its start, in epoch seconds. */
export const self: ProcId = { pid: process.pid, start: Math.round(Date.now() / 1000 - process.uptime()) };

const SLACK_S = 3; // the OS reports seconds (ps) or clock ticks since boot (/proc): a little rounding either way
const cache = new Map<number, { at: number; start: number | null }>();

let bootS: number | null | undefined;
function linuxStart(pid: number): number | null {
  try {
    if (bootS === undefined) bootS = Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)/m) || [])[1]) || null;
    if (!bootS) return null;
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // the command name may hold spaces
    const ticks = Number(fields[19]); // field 22 of the whole line
    return Number.isFinite(ticks) ? Math.round(bootS + ticks / 100) : null; // USER_HZ is 100 on every Linux we run on
  } catch { return null; }
}
function psStart(pid: number): number | null {
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 3000 });
  const t = Date.parse((r.stdout || '').trim());
  return r.status === 0 && Number.isFinite(t) ? Math.round(t / 1000) : null;
}

/**
 * When `pid` started (epoch seconds), or null when it is gone or the OS will not say. Cached a few seconds — and on
 * Windows, where each answer starts a PowerShell (a second, blocking), for as long as it goes on being asked: what gives a
 * number to another process is its end, and `alive` drops the answer as soon as it sees one.
 */
export function startOf(pid: number): number | null {
  if (pid === process.pid) return self.start;
  const hit = cache.get(pid);
  if (hit && Date.now() - hit.at < 5000) { if (WIN && hit.start !== null) hit.at = Date.now(); return hit.start; }
  const start = process.platform === 'linux' ? linuxStart(pid) : WIN ? procStart(pid) : psStart(pid);
  cache.set(pid, { at: Date.now(), start });
  return start;
}

/** The process that recorded (pid, start) is still running. A record without a start (older files) is judged by its pid. */
export function alive(pid: unknown, start?: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return typeof start !== 'number' || Math.abs(start - (self.start as number)) <= SLACK_S;
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') { cache.delete(pid); return false; } }
  if (typeof start !== 'number') return true;
  const now = startOf(pid);
  return now === null ? true : Math.abs(now - start) <= SLACK_S; // it exists, its start unknown: alive
}

function parentOf(pid: number): number | null {
  if (process.platform === 'linux') {
    try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]) || null; } catch { return null; }
  }
  const r = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
  return r.status === 0 ? Number((r.stdout || '').trim()) || null : null;
}

/**
 * This process's ancestors, nearest first, each with its start time — to tell whether a cohorte run is one of them.
 * On Windows the line stops at an ancestor that has ended: nobody adopts its children there (elsewhere, init does).
 */
export function ancestors(max = 40): ProcId[] {
  const out: ProcId[] = [];
  if (WIN) { // one listing: a PowerShell per ancestor would take seconds
    const at = new Map(processes().map((p) => [p.pid, p]));
    for (let p = at.get(at.get(process.pid)?.ppid || 0); p && out.length < max; p = at.get(p.ppid)) out.push({ pid: p.pid, start: p.start });
    return out;
  }
  for (let pid = parentOf(process.pid); pid && pid > 1 && out.length < max; pid = parentOf(pid)) out.push({ pid, start: startOf(pid) });
  return out;
}

/** A process as the OS lists it. `start`: epoch seconds, null when not said. */
export interface Listed { pid: number; parent: number; group: number; start: number | null }

/** Every live process, as it is now (empty when unknown; no groups on Windows). Never cached: a pid may be another process a moment later. */
export function listed(): Listed[] {
  if (WIN) return processes().map((p) => ({ pid: p.pid, parent: p.ppid, group: 0, start: p.start }));
  const out: Listed[] = [];
  if (process.platform === 'linux') {
    let names: string[] = [];
    try { names = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { /* no /proc */ }
    for (const n of names) {
      try { const st = fs.readFileSync(`/proc/${n}/stat`, 'utf8'); const f = st.slice(st.lastIndexOf(')') + 2).split(' '); if (f[0] !== 'Z') out.push({ pid: Number(n), parent: Number(f[1]), group: Number(f[2]), start: linuxStart(Number(n)) }); } catch { /* ended */ }
    }
  } else {
    const r = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 3000, maxBuffer: 16 * 1024 * 1024 });
    for (const l of (r.stdout || '').split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
      if (m && !m[4].startsWith('Z')) out.push({ pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), start: Math.round(Date.parse(m[5]) / 1000) || null });
    }
  }
  return out;
}

/**
 * What the processes `roots` started, themselves left out: their descendants, and who is left in a group that one of them
 * leads (its parent may have ended).
 */
export function startedBy(roots: number[], all: Listed[]): Listed[] {
  const under = new Set(roots); const out: Listed[] = [];
  for (let before = -1; before !== out.length;) {
    before = out.length;
    for (const p of all) if (!under.has(p.pid) && (under.has(p.parent) || under.has(p.group))) { under.add(p.pid); out.push(p); }
  }
  return out;
}

/** Those of `then` that are still the process they were: a pid that ended may be somebody else's by now. */
export function stillThere(then: Listed[], now: Listed[]): Listed[] {
  const at = new Map(now.map((p) => [p.pid, p]));
  return then.flatMap((p) => { const n = at.get(p.pid); return n && n.start !== null && p.start !== null && Math.abs(n.start - p.start) <= 1 ? [n] : []; });
}

/** Whether a record names this very process. */
export const isSelf = (h: { pid?: unknown; start?: unknown } | null | undefined): boolean =>
  !!h && h.pid === process.pid && (typeof h.start !== 'number' || Math.abs(h.start - (self.start as number)) <= SLACK_S);
