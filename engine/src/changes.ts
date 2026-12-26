// What a ticket changed, for the person who decides on it: the files of its worktree against the default branch, by
// part of the project, and one file's diff. The same tree /cohorte-review reads (scripts/feature-diff.sh: from the newer
// merge-base, what is not committed and what is untracked included, `.claude` and `specs` left out).
//
// Read only and bounded: git runs without a shell, takes no lock, runs no external diff, text filter for display or
// file-system monitor the repository configures; every call has a timeout and a size limit; a path goes after `--`,
// taken literally, and only one git itself listed; an untracked file is opened only when it is a plain file (a link is
// named, never followed). Nothing here throws: what could not be read is said.

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import type { ChangedFile, ChangeGroup, ChangesView, DiffLine, FileDiff } from '../shared/decide';

export const MAX_FILES = 2000;
export const MAX_LINES = 4000;
const MAX_DIFF = 1_000_000;
const MAX_LIST = 4_000_000;
const MAX_LINE = 2000;
/** Untracked files are counted by reading them: up to this size, this many, this much in all — the rest is named, not counted. */
const MAX_READ = 1_000_000;
const MAX_COUNTED = 400;
export const MAX_TOTAL = 16_000_000;
/** A path that is both out of the index and still on disk is compared by itself: this many. */
const MAX_TWICE = 50;

interface Out { ok: boolean; out: Buffer; cut: boolean; err: string }
const SAFE = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false'];
/** Text conversions and external diffs are commands the repository names: never run to draw a screen. Colours and prefixes are ours to choose. */
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=dirty'];
function git(cwd: string, args: string[], max: number, ms = 15_000): Promise<Out> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS']) delete env[k];
    const parts: Buffer[] = []; let size = 0; let err = ''; let done = false; let cut = false;
    let child: ReturnType<typeof spawn>;
    const end = (ok: boolean): void => { if (done) return; done = true; clearTimeout(timer); resolve({ ok, out: Buffer.concat(parts).subarray(0, max), cut, err: err.trim().split('\n')[0].slice(0, 200) }); };
    try { child = spawn('git', [...SAFE, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true }); } catch (e) { resolve({ ok: false, out: Buffer.alloc(0), cut: false, err: String((e as Error).message) }); return; }
    const kill = (): void => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => { err = 'git did not answer in time'; kill(); end(false); }, ms);
    child.stdout?.on('data', (d: Buffer) => { if (cut) return; parts.push(d); size += d.length; if (size > max) { cut = true; kill(); end(true); } });
    child.stderr?.on('data', (d: Buffer) => { if (err.length < 4000) err += d; });
    child.on('error', (e) => { err = e.message; end(false); });
    child.on('close', (code) => end(code === 0));
  });
}

const failed = (error: string): ChangesView => ({ base: '', groups: [], files: 0, more: 0, error });

/** The newer of the merge-bases with `origin/<default>` and `<default>`, as feature-diff.sh picks it. */
async function mergeBase(wt: string, branch: string): Promise<string> {
  const of = async (ref: string): Promise<string> => { const r = await git(wt, ['merge-base', ref, 'HEAD'], 200); return r.ok ? r.out.toString().trim() : ''; };
  const [remote, local] = [await of(`refs/remotes/origin/${branch}`), await of(`refs/heads/${branch}`)];
  if (!remote || !local || remote === local) return remote || local;
  return (await git(wt, ['merge-base', '--is-ancestor', local, remote], 10)).ok ? remote : local;
}

const ours = (f: string): boolean => /^(?:\.claude|specs)(?:\/|$)/.test(f);
const tidy = (p: unknown): string => (typeof p === 'string' ? p.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '') : '');

interface Peek { text: Buffer; size: number; note: string }
/** The first bytes of a plain file, or why there are none. Never follows a link. */
async function peek(wt: string, rel: string, max: number): Promise<Peek> {
  const none = (note: string): Peek => ({ text: Buffer.alloc(0), size: 0, note });
  const file = path.join(wt, rel);
  let fd: fs.promises.FileHandle | null = null;
  try {
    const st = await fs.promises.lstat(file);
    if (st.isSymbolicLink()) return none(`a link to ${await fs.promises.readlink(file)}`);
    if (st.isDirectory()) return none('a folder with a git repository of its own');
    if (!st.isFile()) return none('not a plain file');
    fd = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const buf = Buffer.alloc(Math.min(st.size, max)); const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    return { text: buf.subarray(0, bytesRead), size: st.size, note: '' };
  } catch { return none('it could not be read'); } finally { await fd?.close().catch(() => { /* closed */ }); }
}
const isBinary = (b: Buffer): boolean => b.subarray(0, 8000).includes(0);
const linesIn = (b: Buffer): number => { let n = 0; for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) n += 1; return n + (b.length && b[b.length - 1] !== 10 ? 1 : 0); };

/** The parts of the project, in the profile's order: the contract, each surface, then the top folders. */
function grouper(profile: Record<string, any>): { order: string[]; of: (f: string) => string } {
  const roots: { name: string; at: string }[] = [];
  if (profile?.contract?.enabled !== false && tidy(profile?.contract?.path)) roots.push({ name: 'contract', at: tidy(profile.contract.path) });
  for (const s of Array.isArray(profile?.surfaces) ? profile.surfaces : []) {
    if (typeof s?.key !== 'string' || !s.key.trim()) continue;
    for (const p of [s.path, ...(Array.isArray(s.owns_also) ? s.owns_also : [])]) if (typeof p === 'string' && !p.includes('*')) roots.push({ name: s.key.trim(), at: tidy(p) === '.' ? '' : tidy(p) });
  }
  return { order: [...new Set(roots.map((r) => r.name))],
    of: (f) => roots.filter((r) => !r.at || f === r.at || f.startsWith(`${r.at}/`)).sort((a, b) => b.at.length - a.at.length)[0]?.name || (f.includes('/') ? f.slice(0, f.indexOf('/')) : 'project root') };
}

interface Counted { stamp: string; plus: number; binary: boolean; uncounted: boolean }
/** What was counted of a worktree's untracked files at its last look: a file that did not move is not read again. */
const COUNTED = new Map<string, Map<string, Counted>>();
/** Counts the untracked files, without holding the screen: read one after the other, each once as long as it does not change. */
async function count(wt: string, files: ChangedFile[]): Promise<void> {
  const was = COUNTED.get(wt); const now = new Map<string, Counted>();
  let total = 0; let n = 0;
  for (const x of files) {
    const st = n < MAX_COUNTED && total < MAX_TOTAL ? await fs.promises.lstat(path.join(wt, x.path)).catch(() => null) : null;
    // by what each weighs, read again or not: the same files are counted at every look
    const weight = st && st.isFile() ? (st.size > MAX_READ ? 8000 : st.size) : 0;
    if (!st || total + weight > MAX_TOTAL) { x.uncounted = true; continue; }
    n += 1; total += weight;
    const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`; let c = was?.get(x.path);
    if (c?.stamp !== stamp) {
      const r = await peek(wt, x.path, st.size > MAX_READ ? 8000 : MAX_READ); const binary = isBinary(r.text);
      c = { stamp, binary, plus: binary || r.size > MAX_READ ? 0 : linesIn(r.text), uncounted: !binary && r.size > MAX_READ };
    }
    now.set(x.path, c);
    x.binary = c.binary; x.plus = c.plus; if (c.uncounted) x.uncounted = true;
  }
  COUNTED.delete(wt); COUNTED.set(wt, now);
  if (COUNTED.size > 20) COUNTED.delete(COUNTED.keys().next().value as string);
}

/** `base:path` against the file on disk, for a path git no longer follows: `git diff <base>` alone calls it deleted. */
const against = (base: string, f: string): string[] => [`${base}:${f}`, '--', f];

/** Every file the ticket changed, grouped. `profile`: the project's (its surfaces, its default branch). */
export async function changesOf(wt: string, profile: Record<string, any>): Promise<ChangesView> {
  const branch = typeof profile?.vcs?.default_branch === 'string' && profile.vcs.default_branch ? profile.vcs.default_branch : 'main';
  if (!fs.existsSync(wt)) return failed('its worktree is gone');
  const base = await mergeBase(wt, branch);
  if (!base) return failed(`git finds no common history with ${branch}`);
  const [num, names, news] = await Promise.all([git(wt, [...DIFF, '--numstat', '-z', base, '--'], MAX_LIST), git(wt, [...DIFF, '--name-status', '-z', base, '--'], MAX_LIST),
    git(wt, ['ls-files', '--others', '--exclude-standard', '-z'], MAX_LIST)]);
  const bad = [num, names, news].find((r) => !r.ok);
  if (bad) return failed(bad.err || 'git could not compare it');
  const cells = (b: Out): string[] => { const x = b.out.toString('utf8').split('\0'); x.pop(); return x; }; // the last one is empty, or cut
  const status = new Map<string, string>();
  const ns = cells(names); for (let i = 0; i + 1 < ns.length; i += 2) status.set(ns[i + 1], ns[i][0]);
  const found = new Map<string, ChangedFile>(); // one row a path, whatever git says twice
  const added = cells(news).filter((f) => !ours(f)); const loose = new Set(added);
  let twice = 0; const same = new Set<string>();
  for (const c of cells(num)) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(c);
    if (!m || ours(m[3])) continue;
    const s = status.get(m[3]);
    const x: ChangedFile = { path: m[3], status: s === 'A' ? 'A' : s === 'D' ? 'D' : 'M', plus: Number(m[1]) || 0, minus: Number(m[2]) || 0, binary: m[1] === '-', untracked: false };
    if (loose.has(x.path)) { // out of the index, still on disk: what changed is between the two
      x.status = 'M'; x.loose = true;
      const r = (twice += 1) <= MAX_TWICE ? await git(wt, [...DIFF, '--numstat', '-z', ...against(base, x.path)], 10_000) : null;
      const n = r?.ok ? /^(-|\d+)\t(-|\d+)\t/.exec(r.out.toString('utf8')) : null;
      if (r?.ok && !n) { same.add(x.path); continue; } // the same as before: not a change
      if (n) { x.plus = Number(n[1]) || 0; x.minus = Number(n[2]) || 0; x.binary = n[1] === '-'; } else { x.plus = 0; x.minus = 0; x.uncounted = true; }
    }
    const was = found.get(x.path);
    if (was) { was.plus += x.plus; was.minus += x.minus; was.status = 'M'; was.binary ||= x.binary; } else found.set(x.path, x);
  }
  const fresh = added.filter((f) => !found.has(f) && !same.has(f)).map((f): ChangedFile => ({ path: f, status: 'A', plus: 0, minus: 0, binary: false, untracked: true }));
  await count(wt, fresh);
  const files: ChangedFile[] = [...found.values(), ...fresh];
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const shown = files.slice(0, MAX_FILES);
  const { order, of } = grouper(profile);
  const by = new Map<string, ChangeGroup>();
  for (const f of shown) {
    const name = of(f.path); const g = by.get(name) || { name, files: [], plus: 0, minus: 0 };
    g.files.push(f); g.plus += f.plus; g.minus += f.minus; by.set(name, g);
  }
  const rank = (n: string): number => (order.includes(n) ? order.indexOf(n) : order.length);
  return { base, groups: [...by.values()].sort((a, b) => rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : 1)), files: files.length, more: files.length - shown.length + (num.cut || news.cut ? 1 : 0), error: '' };
}

const short = (t: string): string => (t.length > MAX_LINE ? `${t.slice(0, MAX_LINE)}… (${t.length - MAX_LINE} more characters on this line)` : t);

/** The hunks of `git diff` for one file. Its headers are dropped: the screen names the file itself. */
export function parsePatch(text: string, max = MAX_LINES): { lines: DiffLine[]; cut: boolean } {
  const lines: DiffLine[] = []; let o = 0; let n = 0; let left = [0, 0]; let cut = false;
  const all = text.split('\n'); if (all[all.length - 1] === '') all.pop();
  for (const l of all) {
    if (lines.length >= max) { cut = true; break; }
    const inside = left[0] > 0 || left[1] > 0;
    if (!inside) {
      const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(l);
      if (h) {
        o = Number(h[1]); n = Number(h[3]); left = [Number(h[2] ?? 1), Number(h[4] ?? 1)];
        const [from, len] = left[1] ? [n, left[1]] : [o, left[0]];
        lines.push({ hunk: `lines ${from}${len > 1 ? `–${from + len - 1}` : ''}${h[5] ? `  ${short(h[5].trim())}` : ''}` });
      } else if (l.startsWith('\\') && lines.length) lines.push({ note: 'no line break at the end of the file' });
      continue;
    }
    if (l.startsWith('\\')) { lines.push({ note: 'no line break at the end of the file' }); continue; }
    const s = l[0] === '+' || l[0] === '-' ? l[0] : ' '; const t = short(l.slice(1).replace(/\r$/, ''));
    if (s !== '+') left[0] -= 1; if (s !== '-') left[1] -= 1;
    lines.push({ s, o: s === '+' ? null : o++, n: s === '-' ? null : n++, t });
  }
  return { lines, cut };
}

const CUT = 'The rest of this file is not shown: open it in your editor.';
/** One file's diff. `view`: the list it was chosen from — a path that is not on it is never given to git. */
export async function fileDiff(wt: string, view: ChangesView, file: string): Promise<FileDiff> {
  const f = view.groups.flatMap((g) => g.files).find((x) => x.path === file);
  const say = (note: string, state = ''): FileDiff => ({ path: file, state, lines: [], note });
  if (!f) return say('This file is not one the ticket changed.');
  const state = f.status === 'A' ? 'new file' : f.status === 'D' ? 'deleted' : 'changed';
  if (f.untracked) {
    const r = await peek(wt, f.path, MAX_DIFF);
    if (r.note) return say(`Nothing to read here: ${r.note}.`, state);
    if (isBinary(r.text)) return say('A binary file: it has no lines to read.', state);
    if (!r.text.length) return say('An empty file.', state);
    const all = r.text.toString('utf8').split('\n'); if (all[all.length - 1] === '') all.pop();
    const lines = all.slice(0, MAX_LINES).map((t, i): DiffLine => ({ s: '+', o: null, n: i + 1, t: short(t.replace(/\r$/, '')) }));
    return { path: file, state, lines: [{ hunk: `lines 1–${all.length}` }, ...lines], note: r.size > r.text.length || all.length > MAX_LINES ? CUT : '' };
  }
  if (f.binary) return say('A binary file: it has no lines to read.', state);
  if (f.path.includes('\uFFFD')) return say('The name of this file is not readable text: open it from your terminal.', state);
  const r = await git(wt, [...DIFF, '-U3', '--patch', '--src-prefix=a/', '--dst-prefix=b/', ...(f.loose ? against(view.base, f.path) : [view.base, '--', f.path])], MAX_DIFF);
  if (!r.ok) return say(`git could not read it: ${r.err || 'no reason given'}.`, state);
  const text = r.out.toString('utf8');
  const { lines, cut } = parsePatch(text);
  if (!lines.length) return say(/^(?:old|new) mode /m.test(text) ? 'Only its permissions changed.' : f.status === 'A' ? 'An empty file.' : f.status === 'D' ? 'It was empty.' : 'Nothing changed in it any more.', state);
  return { path: file, state, lines, note: cut || r.cut ? CUT : '' };
}
