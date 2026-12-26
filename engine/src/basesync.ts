// COH-48: a feature branch follows its default branch. When a sibling ticket of the run merges, every other open
// feature of the project gets the new default branch MERGED in (never a rebase, never a force-push) — so its review,
// verify and ship run against what main is now, and its PR does not arrive CONFLICTING.
//
//   nothing of its own → a fast-forward (COH-53: a ticket unblocked by its dependency's merge starts on today's main)
//   clean merge        → the merge commit stays (pushed normally when the PR is open); the preflight stamp is dropped
//   conflicts          → COH-53: the merge is LEFT IN PROGRESS with its conflict markers — a background agent can resolve
//                          markers with Edit but may not run git — and `finishMerge` commits it once no marker is left.
//                          Uncommitted work is stashed around the merge by the engine itself (never `--autostash`, whose
//                          failed pop exited 0 and left UU files behind a "clean" merge); a pop that conflicts leaves its
//                          markers in the tree and no stash behind.
//   numbered migrations → two branches that each added e.g. 0004_*.sql: the feature's OWN new migrations are renamed
//                          (git mv) to the next free numbers, and the references to their old names fixed — checked
//                          too when the branch already contains the default branch (COH-50: CP3 before the push)
//
// Synchronous and bounded (spawnSync with timeouts, no shell); never throws — the result says what happened.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fenceTracker } from './mdfence';

export type SyncStatus = 'current' | 'merged' | 'conflict' | 'error';
export interface SyncResult {
  status: SyncStatus;
  /** COH-53: a conflict whose merge is still in progress (MERGE_HEAD): the markers are in the tree, `finishMerge` ends it. */
  inProgress?: boolean;
  /** COH-53: the branch had no commit of its own: fast-forwarded, no merge commit. */
  fastForward?: boolean;
  /** COH-53: untracked files of the worktree (its spec) that the merge would have overwritten: kept over main's copy. */
  kept?: string[];
  /** origin/<default> (or <default> without a remote): what was merged. */
  base: string | null;
  detail: string;
  conflicts: string[];
  renumbered: { from: string; to: string }[];
  pushed: boolean;
  /** The fetch of origin/<default> failed (why): `base` is what the last fetch left — what merged since is not in it. */
  unfetched?: string;
}
export interface SyncOpts {
  /** Push the merge commit to origin/<branch> (the PR is open). Never forced. */
  push?: string | null;
  /** The profile's migrations directory (relative to the worktree), when it numbers them. */
  migrationsDir?: string | null;
  /** COH-50: the profile's `migrations.pattern` (`NNNN_*.sql`): which files are migrations, where their number is. */
  migrationsPattern?: string | null;
  /** The ticket's own spec (`specs/<id>.md`): two entries of its `## Remediation` never conflict (mergeRemediation). */
  spec?: string;
  /** Fetch origin first (default true). */
  fetch?: boolean;
  /** COH-53: abort a conflicting merge instead of leaving it in progress (before the lead: nobody would resolve it). */
  abortOnConflict?: boolean;
}

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_MERGE_AUTOEDIT: 'no' };
/**
 * How long git may take. A commit, a push and a merge run the PROJECT's own hooks — a linter before the commit, a whole
 * type check before the push: 48 s measured on a loaded machine — so they get a bound of their own; every other call
 * answers at once or not at all. Nothing takes a process blocked here for dead: a lease, a drive and a run are held by
 * a pid and its start time (proc.ts), never by a sign of life.
 */
export const GIT_BOUNDS = { short: 60_000, hooks: 10 * 60_000 };
interface GitResult { code: number; out: string; err: string; /** Stopped at its bound. */ late?: boolean }
function git(cwd: string, args: string[], timeout = GIT_BOUNDS.short): GitResult {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout, env: ENV, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status === null ? -1 : r.status, out: r.stdout || '', err: (r.stderr || '') + (r.error ? String(r.error.message) : ''), ...((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? { late: true } : {}) };
}
/**
 * A git command that runs the project's hooks. Past its bound the error names the likely cause: the first of `hooks` the
 * project has. A commit already made when a hook that runs AFTER it was stopped (post-commit, post-merge) is made.
 */
function hooked(wt: string, args: string[], hooks: string[]): GitResult {
  const before = headSha(wt);
  const r = git(wt, args, GIT_BOUNDS.hooks);
  if (!r.late) return r;
  if (before && headSha(wt) !== before) return { ...r, code: 0, late: false };
  const has = hooks.find((h) => { const f = git(wt, ['rev-parse', '--git-path', `hooks/${h}`]).out.trim(); return !!f && fs.existsSync(path.resolve(wt, f)); });
  const n = GIT_BOUNDS.hooks >= 60_000 ? `${Math.round(GIT_BOUNDS.hooks / 60_000)} min` : `${GIT_BOUNDS.hooks / 1000} s`;
  return { ...r, err: has ? `the project's ${has} hook ran more than ${n}` : `git ${hooks[0] === 'pre-push' ? 'push' : 'commit'} did not end in ${n}` };
}
const COMMIT_HOOKS = ['pre-commit', 'commit-msg', 'prepare-commit-msg', 'post-commit'];
const MERGE_HOOKS = ['pre-merge-commit', 'commit-msg', 'prepare-commit-msg', 'post-merge'];
const lines = (s: string): string[] => s.split('\n').map((x) => x.trim()).filter(Boolean);

/** The ref the branch must contain: origin/<default> after a fetch, else the local <default>. */
export function defaultRef(wt: string, def: string, fetch = true): string | null { return baseOf(wt, def, fetch).ref; }

/**
 * The same, and whether the fetch it asked for failed (offline, its 30 s timeout, credentials a background process
 * cannot ask for): origin/<default> is then only what the last fetch left, and says nothing of what merged since.
 */
function baseOf(wt: string, def: string, fetch: boolean): { ref: string | null; unfetched: string | null } {
  let unfetched: string | null = null;
  if (fetch && git(wt, ['remote', 'get-url', 'origin']).code === 0) {
    const f = git(wt, ['fetch', '--quiet', 'origin', def], 30000);
    if (f.code !== 0) unfetched = f.code === -1 && !f.err.trim() ? 'git fetch did not answer in time' : (f.err.trim().split('\n').pop() || `git fetch exited ${f.code}`).slice(0, 200);
  }
  for (const ref of [`origin/${def}`, def]) if (git(wt, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).code === 0) return { ref, unfetched };
  return { ref: null, unfetched };
}

/** HEAD already contains the default branch's head. */
export function containsDefault(wt: string, def: string, fetch = true): boolean | null {
  const ref = defaultRef(wt, def, fetch);
  if (!ref) return null;
  return git(wt, ['merge-base', '--is-ancestor', ref, 'HEAD']).code === 0;
}

/** Where the branch left the default one (its merge base with origin/<default>, else <default>), or null. */
export function mergeBase(wt: string, def: string): string | null {
  const ref = defaultRef(wt, def, false);
  const r = ref ? git(wt, ['merge-base', ref, 'HEAD']) : null;
  return r && r.code === 0 && r.out.trim() ? r.out.trim() : null;
}

/** A commit identity for the merge when the worktree has none configured (a fresh CI runner, a test repo). */
function identity(wt: string): string[] {
  if (git(wt, ['config', 'user.email']).out.trim()) return [];
  return ['-c', 'user.name=cohorte', '-c', 'user.email=cohorte@localhost'];
}

export function syncWithDefault(wt: string, def: string, o: SyncOpts = {}): SyncResult {
  const res: SyncResult = { status: 'error', base: null, detail: '', conflicts: [], renumbered: [], pushed: false };
  if (!fs.existsSync(wt)) { res.detail = `${wt} does not exist`; return res; }
  const { ref: base, unfetched } = baseOf(wt, def, o.fetch !== false);
  res.base = base;
  if (!base) { res.detail = unfetched ? `origin/${def} could not be fetched (${unfetched})` : `no ${def} branch to merge from`; return res; }
  // audit fetch-failure-reads-as-current: a fetch that failed leaves origin/<default> where it was — what merged since
  // is not in it. Only the remote-tracking ref can be behind that way (a local <default>, with no origin/<default>, is
  // what it is); what it does hold is still merged in below, as before, and the result says the fetch failed
  const stale = unfetched && base === `origin/${def}` ? unfetched : null;
  if (stale) res.unfetched = stale;
  const wasClean = !git(wt, ['status', '--porcelain', '--untracked-files=no']).out.trim();
  if (git(wt, ['merge-base', '--is-ancestor', base, 'HEAD']).code === 0) {
    // the branch read "already contains" it right after a sibling merged, and the feature was reviewed and approved
    // against the old one. An error instead: the caller keeps the feature marked and tries again before its next stage
    if (stale) { res.detail = `origin/${def} could not be fetched (${stale})`; return res; }
    res.status = 'current'; res.detail = `already contains ${base}`;
    // COH-50: current, yet a migration of this branch may still share its number with one of the default branch's
    // (both created from the same "next number"; a conflict fix that kept both) — renamed before anything ships
    if (o.migrationsDir && renumbered(wt, base, o, wasClean, res)) {
      dropPreflight(wt);
      pushTo(wt, o, res);
    }
    return res;
  }
  // COH-53: nothing of its own (a ticket framed before its dependency merged): fast-forward onto the default branch
  if (wasClean && git(wt, ['merge-base', '--is-ancestor', 'HEAD', base]).code === 0
    && asideOf(wt, () => hooked(wt, ['merge', '--ff-only', '-q', base], MERGE_HOOKS), res).code === 0) {
    res.status = 'merged'; res.fastForward = true; res.detail = `fast-forwarded to ${base}${keptNote(res)}`;
    if (o.migrationsDir) renumbered(wt, base, o, true, res);
    dropPreflight(wt);
    pushTo(wt, o, res);
    return res;
  }
  if (o.abortOnConflict && !wasClean) { res.detail = 'the worktree has uncommitted changes — not merged now'; return res; }
  // the autopilot's work stays uncommitted until ship: put aside by the engine (never --autostash) and put back after
  const stashed = !wasClean && stash(wt, base);
  if (!wasClean && !stashed) { res.detail = 'the uncommitted work could not be put aside before merging'; return res; }
  let m = asideOf(wt, () => hooked(wt, [...identity(wt), 'merge', '--no-edit', '--no-ff', '-m', `Merge ${base} into ${branchOf(wt) || 'HEAD'}`, base], MERGE_HOOKS), res);
  if (m.code !== 0 && !m.late) {
    // two tickets that each added their line to a journal: both lines stand. Nothing else in conflict: the merge is made
    const kept = unmergedFiles(wt).filter((f) => JOURNALS.includes(f) && keepBothEntries(wt, f, (t) => mergeJournal(t, 'theirs')));
    if (kept.length) git(wt, ['add', '--', ...kept]);
    if (kept.length && !unmergedFiles(wt).length) m = hooked(wt, [...identity(wt), 'commit', '-q', '--no-edit'], COMMIT_HOOKS);
  }
  if (m.code !== 0) {
    const conflicts = unmergedFiles(wt);
    const merging = git(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).code === 0;
    res.conflicts = conflicts;
    res.status = (merging && !m.late) || conflicts.length ? 'conflict' : 'error'; // stopped in a hook: no conflict to resolve
    if (merging && conflicts.length && !o.abortOnConflict) {
      // left in progress: the markers are in the tree for the fix stage; the stash (if any) waits for finishMerge
      noteConflicts(wt, conflicts);
      res.inProgress = true;
      res.detail = `merging ${base} conflicts on ${conflicts.length} file${conflicts.length === 1 ? '' : 's'}: ${conflicts.slice(0, 12).join(', ')} — the merge is in progress, its conflict markers are in the tree`;
      return res;
    }
    if (merging) git(wt, ['merge', '--abort']);
    if (stashed) unstash(wt, o.spec);
    res.detail = res.status === 'conflict'
      ? `merging ${base} conflicts on ${conflicts.length} file${conflicts.length === 1 ? '' : 's'}${conflicts.length ? `: ${conflicts.slice(0, 12).join(', ')}` : ''} — the merge was aborted`
      : `git merge ${base} failed: ${(m.err || m.out).trim().split('\n').slice(-3).join(' ')}`;
    return res;
  }
  if (stashed) {
    const back = unstash(wt, o.spec);
    if (back.length) {
      res.status = 'conflict'; res.conflicts = back;
      res.detail = `merged ${base}, but the uncommitted work conflicts with it on ${back.length} file${back.length === 1 ? '' : 's'}: ${back.slice(0, 12).join(', ')} — the conflict markers are in the tree`;
      dropPreflight(wt);
      return res;
    }
  }
  res.status = 'merged';
  res.detail = `merged ${base}${keptNote(res)}`;
  if (o.migrationsDir) renumbered(wt, base, o, wasClean, res);
  dropPreflight(wt);
  pushTo(wt, o, res);
  return res;
}

/** The branch's migrations that clash with the default branch's are renamed (committed when the tree was clean). */
function renumbered(wt: string, base: string, o: SyncOpts, wasClean: boolean, res: SyncResult): boolean {
  res.renumbered = renumberMigrations(wt, base, o.migrationsDir as string, o.migrationsPattern);
  if (!res.renumbered.length) return false;
  res.detail += `; renumbered ${res.renumbered.map((r) => `${r.from} → ${r.to}`).join(', ')}`;
  // committed work stays committed: the renames join it in one commit (uncommitted work ships with them)
  if (wasClean) hooked(wt, [...identity(wt), 'commit', '-q', '-m', `chore: renumber migrations past ${base}'s`], COMMIT_HOOKS);
  return true;
}

/** Whether commit `a` is behind `b` (an ancestor of it, not `b` itself), as far as this worktree knows. */
export function isBehind(wt: string, a: string, b: string): boolean {
  return a !== b && git(wt, ['merge-base', '--is-ancestor', a, b]).code === 0;
}
/** The worktree's HEAD commit, or null. */
export function headSha(wt: string): string | null {
  const r = git(wt, ['rev-parse', 'HEAD']);
  return r.code === 0 && r.out.trim() ? r.out.trim() : null;
}
/** Whether the worktree holds a change git would commit or add (ignored files aside). Null: git could not say. */
export function isDirty(wt: string): boolean | null {
  const r = git(wt, ['status', '--porcelain']);
  return r.code === 0 ? r.out.trim() !== '' : null;
}
/**
 * The work a stage left in the worktree after the PR opened, in one commit, before it is pushed to that PR: every
 * change to a tracked file, plus `files` (what a fix round created — never the other untracked files of the
 * worktree: a local env file, a tool's cache). `committed: false` with `ok`: nothing to commit.
 */
export function commitWork(wt: string, message: string, files: string[] = []): { ok: boolean; committed: boolean; files: string[]; detail: string } {
  const add = git(wt, ['add', '-u']);
  if (add.code !== 0) return { ok: false, committed: false, files: [], detail: (add.err || 'git add failed').trim().split('\n').pop() || 'git add failed' };
  const fresh = files.filter((f) => f && !f.split('/').includes('..') && fs.existsSync(path.join(wt, f)));
  for (let i = 0; i < fresh.length; i += 100) git(wt, ['add', '--', ...fresh.slice(i, i + 100)]);
  const staged = lines(git(wt, ['diff', '--cached', '--name-only']).out);
  if (!staged.length) return { ok: true, committed: false, files: staged, detail: 'nothing to commit' };
  const c = hooked(wt, [...identity(wt), 'commit', '-q', '-m', message], COMMIT_HOOKS);
  if (c.code !== 0) return { ok: false, committed: false, files: staged, detail: ((c.err || c.out).trim().split('\n').slice(-2).join(' ') || 'git commit failed').slice(0, 300) };
  return { ok: true, committed: true, files: staged, detail: `committed ${staged.length} file${staged.length === 1 ? '' : 's'}` };
}
/** The files a PR changed: from where `head` left the default branch to `head` (specs/ and .claude/ aside). Null: git could not say. */
export function filesOfBranch(wt: string, def: string, head: string): string[] | null {
  const ref = defaultRef(wt, def, false);
  if (!ref) return null;
  const mb = git(wt, ['merge-base', ref, head]);
  if (mb.code !== 0 || !mb.out.trim()) return null;
  const d = git(wt, ['diff', '--name-only', mb.out.trim(), head, '--', '.', ':(exclude)specs', ':(exclude).claude']);
  return d.code === 0 ? lines(d.out) : null;
}

/** Never forced. Stopped at its bound, the remote says whether the branch arrived before it is called failed. */
function push(wt: string, branch: string): GitResult {
  const p = hooked(wt, ['push', 'origin', `HEAD:refs/heads/${branch}`], ['pre-push']);
  if (!p.late) return p;
  const there = git(wt, ['ls-remote', 'origin', `refs/heads/${branch}`], 30_000);
  const head = headSha(wt);
  return there.code === 0 && head && there.out.split(/\s/)[0] === head ? { code: 0, out: '', err: 'pushed (git was slow to end, the branch is on origin)' } : p;
}
/** COH-64: the feature's branch pushed to its open PR as it is now (never forced). */
export function pushBranch(wt: string, branch: string): { ok: boolean; detail: string } {
  const p = push(wt, branch);
  return { ok: p.code === 0, detail: p.code === 0 ? (p.err || p.out).trim().split('\n').slice(-1)[0] || 'pushed' : (p.err || '').trim().split('\n').slice(-2).join(' ') };
}

function pushTo(wt: string, o: SyncOpts, res: SyncResult): void {
  if (!o.push) return;
  const p = push(wt, o.push);
  res.pushed = p.code === 0;
  if (!res.pushed) res.detail += `; the push failed: ${(p.err || '').trim().split('\n').slice(-2).join(' ')}`;
}

function branchOf(wt: string): string | null {
  const r = git(wt, ['branch', '--show-current']);
  return r.code === 0 && r.out.trim() ? r.out.trim() : null;
}

/**
 * COH-53: git refuses a merge that would overwrite an untracked file — the ticket's own spec, written in the worktree
 * while the default branch got a copy of it. Those files are set aside, the merge runs, and they are put back over
 * what it brought: the worktree's copy stays the one that evolves (it shows as a change against the default branch).
 */
function asideOf(wt: string, run: () => GitResult, res: SyncResult): GitResult {
  const first = run();
  if (first.code === 0 || !/untracked working tree files would be (overwritten|removed)/.test(first.err + first.out)) return first;
  const files = (first.err + first.out).split('\n').filter((l) => /^\t/.test(l)).map((l) => l.trim()).filter((f) => f && !f.split('/').includes('..'));
  if (!files.length) return first;
  const dir = path.join(git(wt, ['rev-parse', '--absolute-git-dir']).out.trim() || path.join(wt, '.git'), 'cohorte-aside');
  const moved: string[] = [];
  try {
    for (const f of files) {
      const to = path.join(dir, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(path.join(wt, f), to);
      moved.push(f);
    }
  } catch { /* what moved goes back below */ }
  const again = moved.length === files.length ? run() : first;
  for (const f of moved) {
    try { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.renameSync(path.join(dir, f), path.join(wt, f)); } catch { /* left in .git/cohorte-aside */ }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* empty or not */ }
  if (moved.length) res.kept = moved;
  return again;
}

const keptNote = (res: SyncResult): string => (res.kept?.length ? `; kept this worktree's ${res.kept.join(', ')} over the default branch's copy` : '');

const STASH_MSG = 'cohorte: uncommitted work, put aside to follow the default branch';

/** Puts the uncommitted (tracked) work aside under cohorte's own message. */
function stash(wt: string, base: string): boolean {
  return git(wt, ['stash', 'push', '-q', '-m', `${STASH_MSG} (${base})`]).code === 0;
}

/** The index of cohorte's own stash entry (`stash@{n}`), or null. */
function ownStash(wt: string): string | null {
  const list = lines(git(wt, ['stash', 'list', '--format=%gd%x09%gs']).out);
  for (const l of list) { const [ref, msg] = l.split('\t'); if (msg && msg.includes(STASH_MSG)) return ref; }
  return null;
}

/**
 * Puts cohorte's stash back. A pop that conflicts leaves the stash listed and UU files: their markers stay in the tree
 * (both sides kept), the index is reset to HEAD (no unmerged entry blocks the next command) and the stash is dropped
 * — nothing is lost, nothing is left behind. Returns the files left with conflict markers.
 */
function unstash(wt: string, spec?: string): string[] {
  const ref = ownStash(wt);
  if (!ref) return [];
  const pop = git(wt, ['stash', 'pop', '-q', ref]);
  const unmerged = unmergedFiles(wt);
  if (pop.code === 0 && !unmerged.length) return [];
  // two entries written at the same place of the ticket's own `## Remediation` are not a conflict: both are kept
  const conflicts = unmerged.filter((f) => !((f === spec && keepBothEntries(wt, f, mergeRemediation)) || (JOURNALS.includes(f) && keepBothEntries(wt, f, (t) => mergeJournal(t, 'ours')))));
  if (!unmerged.length) return [`(the stash ${ref} could not be applied: ${(pop.err || pop.out).trim().split('\n').pop() || 'unknown error'})`];
  git(wt, ['reset', '-q']);
  const still = ownStash(wt);
  if (still) git(wt, ['stash', 'drop', '-q', still]);
  if (conflicts.length) noteConflicts(wt, conflicts); // the index no longer says so: these files hold the markers
  return conflicts;
}

/**
 * The spec's `## Remediation` is a log: the fix stages append to it, one entry a round. A fix whose entry is not
 * committed yet (put aside with the stash) and the fix of a merge, which commits its own at the same place, both wrote
 * at the end — git calls it a conflict, and a person was asked to choose between two entries that both stand.
 * `ours` (committed) and `theirs` (the stash, older) merged over `base` with both kept, in date order; null as soon as
 * one conflicting hunk is anything else: outside that section, or over a line the base had (the template's `>` note aside).
 */
export function mergeRemediation(merged: string): string | null {
  const out: string[] = [];
  let section = ''; const fence = fenceTracker();
  const text = merged.split('\n');
  const isNote = (l: string): boolean => !l.trim() || /^>/.test(l);
  const see = (l: string): void => { if (!fence(l) && /^#{1,2} /.test(l)) section = l.trim(); };
  for (let i = 0; i < text.length; i++) {
    if (!/^<{7}( |$)/.test(text[i])) { see(text[i]); out.push(text[i]); continue; }
    const side = { ours: [] as string[], base: [] as string[], theirs: [] as string[] };
    let at: keyof typeof side = 'ours'; let closed = false;
    for (i++; i < text.length; i++) {
      if (at === 'ours' && /^\|{7}( |$)/.test(text[i])) at = 'base';
      else if (at === 'base' && text[i] === '=======') at = 'theirs';
      else if (at === 'theirs' && /^>{7}( |$)/.test(text[i])) { closed = true; break; }
      else side[at].push(text[i]);
    }
    if (!closed || fence.open()) return null;
    // neither had the section yet: each side brings its heading
    const starts = (ls: string[]): number => { const k = ls.findIndex((l) => l.trim()); return k >= 0 && ls[k].trim() === '## Remediation' ? k : -1; };
    const own = starts(side.ours); const put = starts(side.theirs);
    if (own >= 0 && put >= 0) { side.ours.splice(0, own + 1); side.theirs.splice(0, put + 1); if (out.length && out[out.length - 1].trim()) out.push(''); out.push('## Remediation'); section = '## Remediation'; }
    if (section !== '## Remediation' || !side.base.every(isNote)) return null;
    const both = [...side.theirs, ...side.ours];
    if (both.some((l) => /^#{1,2} /.test(l) || /^\s*(```|~~~)/.test(l))) return null; // the hunk runs out of the section, or hides where it ends
    // the older first: the work put aside was written before the merge it waited for
    const entries = [...entriesOf(side.theirs), ...entriesOf(side.ours)].filter((e, k, all) => all.indexOf(e) === k);
    const day = (e: string): string => /\b\d{4}-\d{2}-\d{2}\b/.exec(e)?.[0] || '';
    if (entries.every(day)) entries.sort((a, b) => (day(a) < day(b) ? -1 : day(a) > day(b) ? 1 : 0));
    if (out.length && out[out.length - 1].trim()) out.push('');
    out.push(...entries.join('\n\n').split('\n'));
    if (text[i + 1]?.trim()) out.push('');
  }
  return out.join('\n');
}
/** The entries of a piece of the section: one per `###` heading, the lines before the first one being their own. */
function entriesOf(ls: string[]): string[] {
  const all: string[][] = [[]];
  for (const l of ls) { if (/^### /.test(l)) all.push([]); all[all.length - 1].push(l); }
  return all.map((e) => e.join('\n').trim()).filter(Boolean);
}
/** The files of the pipeline every ticket adds its own lines to (templates/decisions.template.md, /cohorte-review §3.5). */
const JOURNALS = ['specs/_decisions.md', 'specs/refactor-backlog.md'];
/**
 * Two sides that each only ADDED list lines at the same place of such a file: both kept, the default branch's first
 * (`main`: the side it is on), a line both added once. Null as soon as one hunk is anything else — a line changed, moved
 * or removed, a heading, a fence, prose: a person's or a fix stage's to resolve.
 */
export function mergeJournal(merged: string, main: 'ours' | 'theirs'): string | null {
  const out: string[] = [];
  const text = merged.split('\n');
  for (let i = 0; i < text.length; i++) {
    if (!/^<{7}( |$)/.test(text[i])) { out.push(text[i]); continue; }
    const side = { ours: [] as string[], base: [] as string[], theirs: [] as string[] };
    let at: keyof typeof side = 'ours'; let closed = false;
    for (i++; i < text.length; i++) {
      if (at === 'ours' && /^\|{7}( |$)/.test(text[i])) at = 'base';
      else if (at === 'base' && text[i] === '=======') at = 'theirs';
      else if (at === 'theirs' && /^>{7}( |$)/.test(text[i])) { closed = true; break; }
      else side[at].push(text[i]);
    }
    if (!closed || side.base.length || ![...side.ours, ...side.theirs].every((l) => /^- \S/.test(l))) return null;
    const [first, second] = main === 'ours' ? [side.ours, side.theirs] : [side.theirs, side.ours];
    out.push(...first, ...second.filter((l) => !first.includes(l)));
  }
  return out.join('\n');
}
/** Resolves a file git left unmerged when `resolve` can keep both sides of all its conflicts. False: nothing was touched. */
function keepBothEntries(wt: string, file: string, resolve: (merged: string) => string | null): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-spec-'));
  try {
    const at = (n: number, name: string): string | null => { const b = git(wt, ['show', `:${n}:${file}`]); if (b.code !== 0) return null; const p = path.join(dir, name); fs.writeFileSync(p, b.out); return p; };
    const [base, ours, theirs] = [at(1, 'base'), at(2, 'ours'), at(3, 'theirs')];
    if (!base || !ours || !theirs) return false;
    const m = git(wt, ['merge-file', '-p', '--diff3', ours, base, theirs]); // exits with the number of conflicts
    if (m.code < 1 || m.code > 127) return false;
    const text = resolve(m.out);
    if (text === null) return false;
    fs.writeFileSync(path.join(wt, file), text);
    return true;
  } catch { return false; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/**
 * Audit conflict-marker-false-positive-loop: the files cohorte itself left with conflict markers (a merge left in
 * progress, a stash put back over it), one per line in <git dir>/cohorte-conflicts. A marker is a conflict only in
 * one of them, or in a file git still lists unmerged: a spec, a doc or a fixture that QUOTES a conflict (a line that
 * starts with `<<<<<<< `) is not one — scanned in every changed file, it started a fix stage at each advance, then a
 * CP2 whose continue opened it again.
 */
const conflictsFile = (wt: string): string => path.join(git(wt, ['rev-parse', '--absolute-git-dir']).out.trim() || path.join(wt, '.git'), 'cohorte-conflicts');
function notedConflicts(wt: string): string[] {
  try { return lines(fs.readFileSync(conflictsFile(wt), 'utf8')); } catch { return []; }
}
function noteConflicts(wt: string, files: string[]): void {
  const all = [...new Set([...notedConflicts(wt), ...files.filter((f) => f && !f.startsWith('('))])];
  try { if (all.length) fs.writeFileSync(conflictsFile(wt), `${all.join('\n')}\n`); } catch { /* unwritable: the unmerged files still say it */ }
}
function forgetConflicts(wt: string): void { try { fs.rmSync(conflictsFile(wt), { force: true }); } catch { /* not there */ } }

const unmergedFiles = (wt: string): string[] => lines(git(wt, ['diff', '--name-only', '--diff-filter=U']).out);

/** A line git writes around a conflict: `<<<<<<< ours` / `>>>>>>> theirs` (the `=======` alone is a heading too often). */
const MARKER = /^(<{7}|>{7})( |$)/m;

/**
 * COH-53: where the tree stands on conflicts — the unmerged files, the files a conflict was left in (unmerged, or
 * noted by the sync that left its markers there) that still hold a conflict marker, and whether a merge is in
 * progress. Clean means none of the three.
 */
export function conflictState(wt: string): { merging: boolean; unmerged: string[]; markers: string[] } {
  const merging = git(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).code === 0;
  const unmerged = unmergedFiles(wt);
  const noted = notedConflicts(wt);
  const files = new Set<string>([...noted, ...unmerged]);
  const markers: string[] = [];
  for (const f of files) {
    if (f.startsWith('specs/reports/')) continue;
    try {
      const p = path.join(wt, f); const st = fs.statSync(p);
      if (!st.isFile() || st.size > 5_000_000) continue;
      const text = fs.readFileSync(p, 'utf8');
      if (!text.includes('\u0000') && MARKER.test(text)) markers.push(f);
    } catch { /* gone */ }
  }
  if (noted.length && !merging && !unmerged.length && !markers.length) forgetConflicts(wt); // all resolved: nothing to watch any more
  return { merging, unmerged, markers };
}

/**
 * COH-53: after the fix stage resolved a merge left in progress — no marker left: the merge is committed (the resolved
 * files staged), then cohorte's stash is put back (its own conflicts leave markers, never a stash). Markers left: the
 * merge stays in progress. `clean` = nothing conflicts any more.
 */
/** `failed`: nothing is left to resolve, the merge commit itself was refused (a hook of the project, or its time) — why. */
export function finishMerge(wt: string, spec?: string): { clean: boolean; committed: boolean; files: string[]; detail: string; failed?: string } {
  let st = conflictState(wt);
  let committed = false;
  if (st.merging) {
    if (st.markers.length) return { clean: false, committed, files: st.markers, detail: `conflict markers are left in ${st.markers.slice(0, 12).join(', ')}` };
    const pending = st.unmerged;
    if (pending.length) git(wt, ['add', '--', ...pending]);
    git(wt, ['add', '-u']);
    const c = hooked(wt, [...identity(wt), 'commit', '--no-edit', '-q'], COMMIT_HOOKS);
    if (c.code !== 0) {
      const failed = lines(c.err || c.out).slice(-3).join(' ').slice(0, 300) || `git commit exited ${c.code}`;
      const files = unmergedFiles(wt);
      return { clean: false, committed, files, detail: `the merge commit failed: ${failed}`, ...(files.length ? {} : { failed }) };
    }
    committed = true;
    dropPreflight(wt);
  }
  const back = unstash(wt, spec);
  st = conflictState(wt);
  const files = [...new Set([...back.filter((f) => !f.startsWith('(')), ...st.markers, ...st.unmerged])];
  if (files.length || back.length) return { clean: false, committed, files, detail: files.length ? `conflict markers are left in ${files.slice(0, 12).join(', ')}` : back[0] };
  return { clean: true, committed, files: [], detail: committed ? 'the merge is committed' : 'no conflict left' };
}

/** The preflight stamp certified the tree before the merge: the next review/ship runs its preflight again. */
export function dropPreflight(wt: string): void {
  for (const d of ['.claude', '.cohorte']) { try { fs.rmSync(path.join(wt, d, 'preflight.ok'), { force: true }); } catch { /* not there */ } }
}

const NUM = /^()(\d+)([_.-].*)$/;
const TS = /^\d{12,}/; // a timestamp (20261216120000_x.sql) never collides: left alone

/** A migration file name, split around its number: `V` + `12` + `__x.sql`, `` + `0004` + `_x.sql`. */
export interface MigrationName { pre: string; digits: string; rest: string; n: number }
export type MigrationParser = (name: string) => MigrationName | null;

/**
 * COH-50: the profile's `migrations.pattern` — `NNNN_*.sql`, `V*__*.sql`… — as a parser: the run of `N` is the
 * number (any width: the new one keeps the old one's), `*` any text, the rest literal. Without a pattern: a leading
 * number followed by `_`, `.` or `-` (never a 12+-digit timestamp).
 */
export function migrationParser(pattern?: string | null): MigrationParser {
  const p = typeof pattern === 'string' ? pattern.trim().replace(/\\/g, '/').split('/').pop() || '' : '';
  const m = /^([^N]*?)N+(.*)$/.exec(p);
  if (!m) {
    return (name) => { const x = NUM.exec(name); return x && !TS.test(name) ? { pre: '', digits: x[2], rest: x[3], n: Number(x[2]) } : null; };
  }
  const glob = (s: string): string => s.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*?');
  const re = new RegExp(`^(${glob(m[1])})(\\d+)(${glob(m[2])})$`);
  return (name) => { const x = re.exec(name); return x ? { pre: x[1], digits: x[2], rest: x[3], n: Number(x[2]) } : null; };
}

/**
 * After the merge (or at CP3 on a current branch): the migrations this branch added whose number the default branch
 * also uses (two branches each added 0004_*) are renamed to the next free numbers, in their original order, with the
 * same width; every text file the branch touched has the old names replaced. Returns what was renamed.
 */
export function renumberMigrations(wt: string, base: string, dir: string, pattern?: string | null): { from: string; to: string }[] {
  const rel = cleanDir(dir);
  const abs = path.join(wt, rel);
  if (!rel || !fs.existsSync(abs)) return [];
  const parse = migrationParser(pattern);
  const theirs = new Set(lines(git(wt, ['ls-tree', '--name-only', `${base}:${rel}`]).out));
  const mb = git(wt, ['merge-base', base, 'HEAD']).out.trim();
  // the branch's own new files: committed since the merge base, staged, or untracked
  const mine = new Set<string>();
  for (const f of lines(git(wt, ['diff', '--name-only', '--diff-filter=A', '--no-renames', mb, 'HEAD', '--', rel]).out)) mine.add(path.posix.basename(f));
  for (const f of lines(git(wt, ['diff', '--name-only', '--diff-filter=A', '--cached', '--no-renames', '--', rel]).out)) mine.add(path.posix.basename(f));
  for (const f of lines(git(wt, ['ls-files', '--others', '--exclude-standard', '--', rel]).out)) mine.add(path.posix.basename(f));
  const theirNums = new Set<number>();
  for (const n of theirs) { const m = parse(n); if (m && !mine.has(n)) theirNums.add(m.n); }
  let max = 0;
  for (const n of fs.readdirSync(abs)) { const m = parse(n); if (m) max = Math.max(max, m.n); }
  for (const n of theirs) { const m = parse(n); if (m) max = Math.max(max, m.n); }
  // a number shared by several files of one migration (0004_x.up.sql + 0004_x.down.sql) moves together
  const clash = [...mine].map((n) => ({ name: n, m: parse(n) })).filter((x) => x.m && theirNums.has(x.m.n))
    .sort((a, b) => a.m!.n - b.m!.n || a.name.localeCompare(b.name));
  const moved = new Map<string, number>(); // old number string → new number
  const out: { from: string; to: string }[] = [];
  for (const { name, m } of clash) {
    const { pre, digits, rest } = m!;
    if (!moved.has(digits)) moved.set(digits, ++max);
    const to = pre + String(moved.get(digits)).padStart(digits.length, '0') + rest;
    const tracked = git(wt, ['ls-files', '--error-unmatch', '--', `${rel}/${name}`]).code === 0;
    if (tracked) { if (git(wt, ['mv', '--', `${rel}/${name}`, `${rel}/${to}`]).code !== 0) continue; }
    else fs.renameSync(path.join(abs, name), path.join(abs, to));
    out.push({ from: `${rel}/${name}`, to: `${rel}/${to}` });
  }
  if (out.length) fixReferences(wt, mb, out);
  return out;
}

function cleanDir(dir: string): string {
  const rel = dir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return !rel || rel.split('/').includes('..') || path.isAbsolute(rel) ? '' : rel;
}

/** The migration numbers used in `dir` at `ref` (a commit), or in the worktree when `ref` is null. */
export function migrationNumbers(wt: string, ref: string | null, dir: string, pattern?: string | null): number[] {
  const rel = cleanDir(dir);
  if (!rel) return [];
  const parse = migrationParser(pattern);
  let names: string[] = [];
  if (ref) names = lines(git(wt, ['ls-tree', '--name-only', `${ref}:${rel}`]).out);
  else { try { names = fs.readdirSync(path.join(wt, rel)); } catch { names = []; } }
  return names.map((n) => parse(n)?.n).filter((n): n is number => typeof n === 'number');
}

/**
 * COH-50: the migration number a feature should use while sibling tickets are open — its own slot when it is still
 * free (past the default branch's highest, not a sibling's), else the next number past both the default branch's
 * highest and every sibling's slot.
 */
export function reserveMigration(mainMax: number, siblings: number[], own?: number | null): number {
  const taken = new Set(siblings);
  if (typeof own === 'number' && own > mainMax && !taken.has(own)) return own;
  let n = Math.max(mainMax, ...siblings, 0) + 1;
  while (taken.has(n)) n++;
  return n;
}

/** The old migration names (with and without extension) → the new ones, in the files this branch changed. */
function fixReferences(wt: string, mb: string, moves: { from: string; to: string }[]): void {
  const files = new Set<string>([
    ...lines(git(wt, ['diff', '--name-only', '--diff-filter=AMR', mb, '--']).out),
    ...lines(git(wt, ['ls-files', '--others', '--exclude-standard']).out),
  ]);
  const pairs: [string, string][] = [];
  for (const m of moves) {
    const a = path.posix.basename(m.from); const b = path.posix.basename(m.to);
    pairs.push([a, b]);
    const sa = a.replace(/\.[^.]+$/, ''); const sb = b.replace(/\.[^.]+$/, '');
    if (sa !== a) pairs.push([sa, sb]);
  }
  for (const f of files) {
    const p = path.join(wt, f);
    let text: string;
    try { const st = fs.statSync(p); if (!st.isFile() || st.size > 2_000_000) continue; text = fs.readFileSync(p, 'utf8'); } catch { continue; }
    if (text.includes('\u0000')) continue;
    let next = text;
    for (const [a, b] of pairs) next = next.split(a).join(b);
    if (next !== text) {
      fs.writeFileSync(p, next);
      if (git(wt, ['ls-files', '--error-unmatch', '--', f]).code === 0) git(wt, ['add', '--', f]);
    }
  }
}

/**
 * The fix stage's brief when the merge conflicts (data for the agent, not a command line). COH-53: cohorte already ran
 * the merge and left its conflict markers in the tree; the agent resolves them with Edit and never runs git — cohorte
 * commits the merge itself once no marker is left.
 */
export function conflictBrief(base: string, conflicts: string[], generate?: string | null): string {
  return `resolve conflicts — the default branch moved (a sibling ticket merged) and cohorte merged ${base} into this worktree: the conflict markers (<<<<<<< / ======= / >>>>>>>) are in the files below. ` +
    `Resolve every one with Edit, keeping BOTH sides' intent; ` +
    `generated files (an OpenAPI document, a generated client, a lockfile, snapshots) are never hand-merged: take either side, then regenerate them${generate ? ` with \`${generate}\`` : ' with the project\'s generate command'}; ` +
    `renumber this branch's own new migrations past ${base}'s if two share a number. Do not run git (no add, commit, merge, stash, rebase): cohorte commits the merge once no marker is left` +
    `${conflicts.length ? `. Files with conflicts: ${conflicts.slice(0, 30).join(', ')}` : ''}`;
}
