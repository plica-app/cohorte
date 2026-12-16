// COH-48: a feature branch follows its default branch. When a sibling ticket of the run merges, every other open
// feature of the project gets the new default branch MERGED in (never a rebase, never a force-push) — so its review,
// verify and ship run against what main is now, and its PR does not arrive CONFLICTING.
//
//   clean merge        → the merge commit stays (pushed normally when the PR is open); the preflight stamp is dropped
//   conflicts          → `git merge --abort`: the tree is as before; the caller starts a targeted fix stage
//   numbered migrations → two branches that each added e.g. 0004_*.sql: the feature's OWN new migrations are renamed
//                          (git mv) to the next free numbers, and the references to their old names fixed — checked
//                          too when the branch already contains the default branch (COH-50: CP3 before the push)
//
// Synchronous and bounded (spawnSync with timeouts, no shell); never throws — the result says what happened.

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

export type SyncStatus = 'current' | 'merged' | 'conflict' | 'error';
export interface SyncResult {
  status: SyncStatus;
  /** origin/<default> (or <default> without a remote): what was merged. */
  base: string | null;
  detail: string;
  conflicts: string[];
  renumbered: { from: string; to: string }[];
  pushed: boolean;
}
export interface SyncOpts {
  /** Push the merge commit to origin/<branch> (the PR is open). Never forced. */
  push?: string | null;
  /** The profile's migrations directory (relative to the worktree), when it numbers them. */
  migrationsDir?: string | null;
  /** COH-50: the profile's `migrations.pattern` (`NNNN_*.sql`): which files are migrations, where their number is. */
  migrationsPattern?: string | null;
  /** Fetch origin first (default true). */
  fetch?: boolean;
}

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_MERGE_AUTOEDIT: 'no' };
function git(cwd: string, args: string[], timeout = 60000): { code: number; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout, env: ENV });
  return { code: r.status === null ? -1 : r.status, out: r.stdout || '', err: (r.stderr || '') + (r.error ? String(r.error.message) : '') };
}
const lines = (s: string): string[] => s.split('\n').map((x) => x.trim()).filter(Boolean);

/** The ref the branch must contain: origin/<default> after a fetch, else the local <default>. */
export function defaultRef(wt: string, def: string, fetch = true): string | null {
  if (fetch && git(wt, ['remote', 'get-url', 'origin']).code === 0) git(wt, ['fetch', '--quiet', 'origin', def], 30000);
  for (const ref of [`origin/${def}`, def]) if (git(wt, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).code === 0) return ref;
  return null;
}

/** HEAD already contains the default branch's head. */
export function containsDefault(wt: string, def: string, fetch = true): boolean | null {
  const ref = defaultRef(wt, def, fetch);
  if (!ref) return null;
  return git(wt, ['merge-base', '--is-ancestor', ref, 'HEAD']).code === 0;
}

/** A commit identity for the merge when the worktree has none configured (a fresh CI runner, a test repo). */
function identity(wt: string): string[] {
  if (git(wt, ['config', 'user.email']).out.trim()) return [];
  return ['-c', 'user.name=cohorte', '-c', 'user.email=cohorte@localhost'];
}

export function syncWithDefault(wt: string, def: string, o: SyncOpts = {}): SyncResult {
  const res: SyncResult = { status: 'error', base: null, detail: '', conflicts: [], renumbered: [], pushed: false };
  if (!fs.existsSync(wt)) { res.detail = `${wt} does not exist`; return res; }
  const base = defaultRef(wt, def, o.fetch !== false);
  res.base = base;
  if (!base) { res.detail = `no ${def} branch to merge from`; return res; }
  const wasClean = !git(wt, ['status', '--porcelain', '--untracked-files=no']).out.trim();
  if (git(wt, ['merge-base', '--is-ancestor', base, 'HEAD']).code === 0) {
    res.status = 'current'; res.detail = `already contains ${base}`;
    // COH-50: current, yet a migration of this branch may still share its number with one of the default branch's
    // (both created from the same "next number"; a conflict fix that kept both) — renamed before anything ships
    if (o.migrationsDir && renumbered(wt, base, o, wasClean, res)) {
      dropPreflight(wt);
      pushTo(wt, o, res);
    }
    return res;
  }
  // --autostash: the autopilot's work stays uncommitted until ship — it is put aside and back around the merge
  const m = git(wt, [...identity(wt), 'merge', '--no-edit', '--no-ff', '--autostash', '-m', `Merge ${base} into ${branchOf(wt) || 'HEAD'}`, base], 120000);
  if (m.code !== 0) {
    const conflicts = lines(git(wt, ['diff', '--name-only', '--diff-filter=U']).out);
    const merging = git(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).code === 0;
    if (merging) git(wt, ['merge', '--abort']);
    res.conflicts = conflicts;
    res.status = merging || conflicts.length ? 'conflict' : 'error';
    res.detail = res.status === 'conflict'
      ? `merging ${base} conflicts on ${conflicts.length} file${conflicts.length === 1 ? '' : 's'}${conflicts.length ? `: ${conflicts.slice(0, 12).join(', ')}` : ''} — the merge was aborted`
      : `git merge ${base} failed: ${(m.err || m.out).trim().split('\n').slice(-3).join(' ')}`;
    return res;
  }
  res.status = 'merged';
  res.detail = `merged ${base}`;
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
  if (wasClean) git(wt, [...identity(wt), 'commit', '-q', '-m', `chore: renumber migrations past ${base}'s`]);
  return true;
}

function pushTo(wt: string, o: SyncOpts, res: SyncResult): void {
  if (!o.push) return;
  const p = git(wt, ['push', 'origin', `HEAD:refs/heads/${o.push}`], 60000);
  res.pushed = p.code === 0;
  if (!res.pushed) res.detail += `; the push failed: ${(p.err || '').trim().split('\n').slice(-2).join(' ')}`;
}

function branchOf(wt: string): string | null {
  const r = git(wt, ['branch', '--show-current']);
  return r.code === 0 && r.out.trim() ? r.out.trim() : null;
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

/** The fix stage's brief when the merge conflicts (data for the agent, not a command line). */
export function conflictBrief(base: string, conflicts: string[]): string {
  return `the default branch moved (a sibling ticket merged) and merging it conflicts — run \`git merge --no-edit ${base}\` in this worktree and resolve the conflicts, keeping BOTH sides' intent; ` +
    `regenerate generated files (lockfiles, generated clients, snapshots) instead of hand-merging them; renumber this branch's own new migrations past ${base}'s if two share a number; ` +
    `then commit the merge (no rebase, no force-push)${conflicts.length ? `. Conflicting files: ${conflicts.slice(0, 30).join(', ')}` : ''}`;
}
