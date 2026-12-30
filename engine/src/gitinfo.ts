// What git (and, when it is installed, `gh`) says about a worktree: ahead/behind, dirty files, the last commit,
// the PR for its branch and that PR's checks, and the diff against the default branch.
// Read-only and bounded: every call is async, has a timeout and never goes through a shell. A file to diff must be
// one that `git` itself lists for the worktree — the client never names a path git did not report.

import type { GitInfo, PullInfo } from '../shared/api';
import { surveyChecks } from './prchecks';
import { checkTimes } from './prred';
import { tickProved } from './prproof';
import { endProgram, spawn, spawnSync } from './system';

interface Out { code: number | null; out: string; err: string }
/** `tail`: past `max`, the END of the output is what is kept (a log's failure is at its end) — never more than `max` in memory. */
function run(file: string, args: string[], cwd: string, timeout = 8000, max = 400_000, tail = false): Promise<Out> {
  return new Promise((resolve) => {
    let out = ''; let err = ''; let done = false;
    let child: ReturnType<typeof spawn>;
    const finish = (code: number | null): void => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out, err }); } };
    try { child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } }); } catch { return resolve({ code: -1, out, err: 'spawn failed' }); }
    const timer = setTimeout(() => { endProgram(child, 'SIGKILL'); finish(-1); }, timeout);
    child.stdout?.on('data', (d: Buffer) => { if (tail) { out += d; if (out.length > max * 2) out = out.slice(-max); } else if (out.length < max) out += d; });
    child.stderr?.on('data', (d: Buffer) => { if (err.length < 20_000) err += d; });
    child.on('error', () => finish(-1));
    child.on('close', (c: number | null) => finish(c));
  });
}
/** Every check ended, passed, and at least one ran: a job left out by its own conditions says nothing, for or against. */
export const allGreen = (roll: any[]): boolean => {
  const said = roll.map((c) => String(c?.conclusion || c?.state || '').toUpperCase());
  return said.includes('SUCCESS') && said.every((x) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(x));
};
/** The PR's description, its proven criteria ticked (prproof.ts). */
export const tickPull = (root: string, n: number, dod: { done: boolean; text: string }[]): Promise<boolean> => tickProved((a) => run('gh', a, root, PULL_MS), n, dod, allGreen);
const git = (cwd: string, ...a: string[]): Promise<Out> => run('git', a, cwd);

export async function baseRef(cwd: string, defaultBranch: string): Promise<string | null> {
  for (const ref of [`origin/${defaultBranch}`, defaultBranch]) {
    if ((await git(cwd, 'rev-parse', '--verify', '-q', ref)).code === 0) return ref;
  }
  return null;
}

export function parseStatus(out: string): { branch: string | null; ahead: number; behind: number; upstream: string | null; modified: number; staged: number; untracked: number; conflicted: number } {
  const r = { branch: null as string | null, ahead: 0, behind: 0, upstream: null as string | null, modified: 0, staged: 0, untracked: 0, conflicted: 0 };
  for (const l of out.split('\n')) {
    if (l.startsWith('# branch.head ')) { const b = l.slice(14).trim(); r.branch = b === '(detached)' ? null : b; }
    else if (l.startsWith('# branch.upstream ')) r.upstream = l.slice(18).trim();
    else if (l.startsWith('# branch.ab ')) { const m = /\+(\d+) -(\d+)/.exec(l); if (m) { r.ahead = Number(m[1]); r.behind = Number(m[2]); } }
    else if (l.startsWith('1 ') || l.startsWith('2 ')) { const xy = l.split(' ')[1] || '..'; if (xy[0] !== '.') r.staged++; if (xy[1] !== '.') r.modified++; }
    else if (l.startsWith('u ')) r.conflicted++;
    else if (l.startsWith('? ')) r.untracked++;
  }
  return r;
}

export function parseShortstat(out: string): { files: number; insertions: number; deletions: number } {
  const n = (re: RegExp): number => { const m = re.exec(out); return m ? Number(m[1]) : 0; };
  return { files: n(/(\d+) files? changed/), insertions: n(/(\d+) insertions?\(\+\)/), deletions: n(/(\d+) deletions?\(-\)/) };
}

export async function worktreeGit(wtPath: string, defaultBranch: string): Promise<GitInfo> {
  const [st, last, base] = await Promise.all([
    git(wtPath, 'status', '--porcelain=v2', '--branch'),
    git(wtPath, 'log', '-1', '--format=%h%x09%s%x09%cr'),
    baseRef(wtPath, defaultBranch),
  ]);
  if (st.code !== 0) return { error: (st.err || 'git status failed').trim().split('\n')[0] } as GitInfo;
  const s = parseStatus(st.out);
  const [sha, subject, when] = last.out.trim().split('\t');
  let diff = { files: 0, insertions: 0, deletions: 0 };
  if (base) {
    const mb = await git(wtPath, 'merge-base', base, 'HEAD');
    if (mb.code === 0 && mb.out.trim()) diff = parseShortstat((await git(wtPath, 'diff', '--shortstat', mb.out.trim())).out);
  }
  return { ...s, base, lastCommit: sha ? { sha, subject: subject || '', when: when || '' } : null, diff, clean: !s.modified && !s.staged && !s.untracked && !s.conflicted };
}

// ---- pull request for a branch, via gh (optional, cached by the caller) ----
/** The branch's PR, or null — also null when `gh` could not say (pullRead tells the two apart). */
export async function pullFor(root: string, branch: string): Promise<PullInfo | null> {
  const r = await pullRead(root, branch);
  return r.ok ? r.pull : null;
}
/**
 * Audit ship-gh-failure-read-as-no-pr: "gh found no PR" and "gh could not be asked" (the network, a rate limit, an
 * expired token, its timeout) are two answers — only the first says that no PR exists.
 */
export type PullRead = { ok: true; pull: PullInfo | null } | { ok: false; error: string };
const PULL_MS = 12000;
const pullArgs = (branch: string): string[] => ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json', 'number,state,url,title,isDraft,reviewDecision,statusCheckRollup,headRefOid'];
export async function pullRead(root: string, branch: string): Promise<PullRead> { return parsePull(await run('gh', pullArgs(branch), root, PULL_MS)); }
/** The same, at once: for a decision taken in one step under the feature's lease (a merge that would refuse on an old red). */
export function pullReadSync(root: string, branch: string): PullRead {
  const r = spawnSync('gh', pullArgs(branch), { cwd: root, encoding: 'utf8', timeout: PULL_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } });
  return parsePull({ code: r.status === null ? -1 : r.status, out: r.stdout || '', err: r.stderr || '' });
}
function parsePull(r: Out): PullRead {
  if (r.code !== 0) return { ok: false, error: r.code === -1 && !r.err.trim() ? 'gh pr list did not answer in time' : (r.err.trim().split('\n').pop() || `gh pr list exited ${r.code}`).slice(0, 200) };
  let rows: any[];
  try { rows = JSON.parse(r.out); } catch { return { ok: false, error: 'gh pr list answered something that is not JSON' }; }
  if (!Array.isArray(rows)) return { ok: false, error: 'gh pr list answered something that is not a list' };
  const p = rows[0];
  if (!p) return { ok: true, pull: null };
  const roll: any[] = Array.isArray(p.statusCheckRollup) ? p.statusCheckRollup : [];
  // audit T01-gh-checks-mapping: a commit status (no conclusion, a `state`) that says ERROR is red too — it read as green
  const bad = roll.some((c) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(String(c.conclusion || c.state || '').toUpperCase()));
  const pending = roll.some((c) => !c.conclusion && !['SUCCESS', 'FAILURE', 'ERROR'].includes(String(c.state || '').toUpperCase()) && String(c.status || c.state || '').toUpperCase() !== 'COMPLETED');
  return { ok: true, pull: { number: p.number, state: String(p.state), url: String(p.url), title: String(p.title), draft: p.isDraft === true, review: p.reviewDecision ? String(p.reviewDecision) : null,
    checks: !roll.length ? null : bad ? 'failure' : pending ? 'pending' : 'success',
    // what is red, and why (prchecks.ts): only a job that ran to its end and failed is a fix's to repair
    head: typeof p.headRefOid === 'string' && p.headRefOid ? p.headRefOid : null, survey: surveyChecks(roll), ...checkTimes(roll) } };
}
/**
 * The log of the failed steps of one GitHub Actions job (`gh run view --job <id> --log-failed`), bounded: the last
 * `max` characters at most are kept while it is read — the caller cuts its excerpt from that (prchecks.ts). Null when
 * gh could not give it (another CI, a log that expired, no access), with why.
 */
export async function failedLog(root: string, jobId: string, max = 200_000): Promise<{ log: string | null; why: string }> {
  if (!/^\d+$/.test(jobId)) return { log: null, why: 'not a GitHub Actions job' };
  const r = await run('gh', ['run', 'view', '--job', jobId, '--log-failed'], root, 45000, max, true);
  if (r.code !== 0 || !r.out.trim()) return { log: null, why: r.code === -1 && !r.err.trim() ? 'gh run view did not answer in time' : (r.err.trim().split('\n').pop() || 'gh run view printed no log').slice(0, 160) };
  return { log: r.out.slice(-max), why: '' };
}
export async function ghAvailable(): Promise<boolean> { return (await run('gh', ['--version'], process.cwd(), 4000)).code === 0; }
