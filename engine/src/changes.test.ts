// The files a ticket changed and one file's diff, on real git repositories in throwaway folders: grouped by part of the
// project, bounded, never a command of the repository's own run, never a path git did not list.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { changesOf, fileDiff, parsePatch, MAX_LINES, MAX_TOTAL } from './changes';
import type { DiffLine } from '../shared/decide';

const made: string[] = [];
afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (d: string, rel: string, s: string | Buffer): void => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), s); };
/** A repository whose `main` holds `before`, on a branch `feature/x`. */
function repo(before: Record<string, string | Buffer>): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-changes-'))); made.push(d);
  git(d, 'init', '-q', '-b', 'main');
  for (const [k, v] of Object.entries(before)) put(d, k, v);
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'init', '--allow-empty'); git(d, 'checkout', '-qb', 'feature/x');
  return d;
}
const PROFILE = { vcs: { default_branch: 'main' }, contract: { enabled: true, path: 'packages/types/src' }, surfaces: [{ key: 'core', path: 'core/' }, { key: 'web', path: './web', owns_also: ['db/migrations'] }] };
const texts = (ls: DiffLine[]): string[] => ls.map((l) => ('hunk' in l ? `@ ${l.hunk}` : 'note' in l ? `! ${l.note}` : `${l.o ?? ''}|${l.n ?? ''}${l.s}${l.t}`));

describe('what a ticket changed', () => {
  it('committed, not committed and new files, by part of the project: the contract, the surfaces in their order, then the folders', async () => {
    const d = repo({ 'web/a.ts': 'one\ntwo\n', 'core/x.rs': 'x\n', 'docs/old.md': 'gone\n', 'packages/types/src/i.ts': 'i\n', 'README.md': 'r\n' });
    put(d, 'web/a.ts', 'one\nTWO\nthree\n'); put(d, 'db/migrations/1.sql', 'create\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'work');
    put(d, 'packages/types/src/i.ts', 'i\nj\n'); fs.rmSync(path.join(d, 'docs/old.md')); put(d, 'core/new.rs', 'a\nb'); put(d, 'README.md', 'r\nmore\n');
    put(d, 'specs/x.md', 'the spec\n'); put(d, '.claude/preflight.ok', 'x\n');
    const v = await changesOf(d, PROFILE);
    expect(v.error).toBe('');
    expect(v.groups.map((g) => [g.name, g.files.length, g.plus, g.minus])).toEqual([['contract', 1, 1, 0], ['core', 1, 2, 0], ['web', 2, 3, 1], ['docs', 1, 0, 1], ['project root', 1, 1, 0]]);
    expect(v.groups[2].files).toMatchObject([{ path: 'db/migrations/1.sql', status: 'A', plus: 1 }, { path: 'web/a.ts', status: 'M', plus: 2, minus: 1 }]);
    expect(v.groups[1].files[0]).toMatchObject({ path: 'core/new.rs', status: 'A', untracked: true, plus: 2 });
    expect(v.groups[3].files[0].status).toBe('D');
    expect(v).toMatchObject({ files: 6, more: 0 });
  });

  it('the newer merge-base counts: what was merged from the default branch is not the ticket\'s', async () => {
    const d = repo({ 'a.txt': 'a\n' });
    put(d, 'mine.txt', 'm\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'mine');
    git(d, 'checkout', '-q', 'main'); put(d, 'theirs.txt', 't\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'theirs');
    git(d, 'update-ref', 'refs/remotes/origin/main', 'main'); git(d, 'reset', '-q', '--hard', 'HEAD~1'); // the local main lags
    git(d, 'checkout', '-q', 'feature/x'); git(d, 'merge', '-q', '--no-edit', 'origin/main');
    expect((await changesOf(d, {})).groups.flatMap((g) => g.files.map((f) => f.path))).toEqual(['mine.txt']);
  });

  it('one row a path, whatever git says twice: taken out of the index and still there, a conflict', async () => {
    const d = repo({ 'src/k.ts': 'k\nl\n', 'src/same.ts': 's\n', 'src/a.ts': 'one\n' });
    git(d, 'rm', '-q', '--cached', 'src/k.ts', 'src/same.ts'); put(d, 'src/k.ts', 'k\nm\n');
    const v = await changesOf(d, {});
    expect(v.groups.flatMap((g) => g.files)).toMatchObject([{ path: 'src/k.ts', status: 'M', plus: 1, minus: 1 }]); // same.ts is what it was
    expect(texts((await fileDiff(d, v, 'src/k.ts')).lines)).toEqual(['@ lines 1–2', '1|1 k', '2|-l', '|2+m']);
    const c = repo({ 'src/a.ts': 'one\n' });
    put(c, 'src/a.ts', 'mine\n'); git(c, 'commit', '-qam', 'mine'); git(c, 'checkout', '-q', 'main'); put(c, 'src/a.ts', 'theirs\n'); git(c, 'commit', '-qam', 'theirs'); git(c, 'checkout', '-q', 'feature/x');
    try { git(c, 'merge', '-q', 'main'); } catch { /* the conflict */ }
    const w = await changesOf(c, {}); expect(w.groups.flatMap((g) => g.files.map((f) => f.path))).toEqual(['src/a.ts']); expect(w.files).toBe(1);
  });

  it('many large untracked files: bounded in all, read once, and nothing else waits for them', async () => {
    const d = repo({ a: 'a' }); const body = 'line of text\n'.repeat(70_000);
    for (let i = 0; i < 60; i += 1) put(d, `gen/f${String(i).padStart(2, '0')}.txt`, body);
    let longest = 0; let was = performance.now(); const beat = setInterval(() => { const t = performance.now(); longest = Math.max(longest, t - was); was = t; }, 2);
    const v = await changesOf(d, {}); await new Promise((r) => setTimeout(r, 10)); clearInterval(beat);
    const files = v.groups[0].files; const read = files.filter((f) => !f.uncounted);
    expect(files).toHaveLength(60); expect(read.length * body.length).toBeLessThanOrEqual(MAX_TOTAL); expect(read.length).toBeGreaterThan(5); expect(read[0].plus).toBe(70_000);
    expect(longest).toBeLessThan(250);
    const open = vi.spyOn(fs.promises, 'open');
    expect(await changesOf(d, {})).toEqual(v); expect(open).not.toHaveBeenCalled();
    put(d, 'gen/f00.txt', 'one\n'); expect((await changesOf(d, {})).groups[0].files[0].plus).toBe(1); expect(open.mock.calls.length).toBeLessThanOrEqual(3); // that one, and what its lighter weight lets in
    open.mockRestore();
  });

  it('says why when git cannot compare: the worktree gone, no common branch', async () => {
    expect((await changesOf(path.join(os.tmpdir(), 'cohorte-nowhere'), {})).error).toBe('its worktree is gone');
    expect((await changesOf(repo({ a: 'a' }), { vcs: { default_branch: 'trunk' } })).error).toBe('git finds no common history with trunk');
  });
});

describe('one file\'s diff', () => {
  it('its hunks with their place, each line with its number before and after', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `  line ${i + 1}`);
    const d = repo({ 'web/a.ts': `function top() {\n${lines.join('\n')}\n` });
    lines[14] = 'CHANGED'; lines.splice(20, 1);
    put(d, 'web/a.ts', `function top() {\n${lines.join('\n')}`);
    const r = await fileDiff(d, await changesOf(d, PROFILE), 'web/a.ts');
    expect(r).toMatchObject({ state: 'changed', note: '' });
    const t = texts(r.lines);
    expect(t[0]).toBe('@ lines 13–24  function top() {');
    expect(t).toContain('16|-  line 15'); expect(t).toContain('|16+CHANGED'); expect(t).toContain('22|-  line 21'); expect(t).toContain('23|22   line 22');
    expect(t).toContain('! no line break at the end of the file');
  });

  it('new, deleted, empty, binary, mode only, a link: each said in words, and a link is never followed', async () => {
    const d = repo({ 'gone.txt': 'a\nb\n', 'bin.dat': Buffer.from([1, 0, 2, 3]), 'run.sh': 'x\n', 'full.txt': 'was\n' });
    fs.rmSync(path.join(d, 'gone.txt')); put(d, 'bin.dat', Buffer.from([1, 0, 9, 9])); put(d, 'new.txt', 'n\r\nm'); put(d, 'empty.txt', ''); put(d, 'new.bin', Buffer.from([0, 1])); put(d, 'full.txt', '');
    if (process.platform !== 'win32') { fs.chmodSync(path.join(d, 'run.sh'), 0o755); fs.symlinkSync('/etc/hosts', path.join(d, 'link')); }
    const v = await changesOf(d, {});
    const of = (f: string) => fileDiff(d, v, f);
    expect(texts((await of('gone.txt')).lines)).toEqual(['@ lines 1–2', '1|-a', '2|-b']); expect((await of('gone.txt')).state).toBe('deleted');
    expect(texts((await of('new.txt')).lines)).toEqual(['@ lines 1–2', '|1+n', '|2+m']); expect((await of('new.txt')).state).toBe('new file');
    for (const f of ['bin.dat', 'new.bin']) expect(await of(f)).toMatchObject({ lines: [], note: 'A binary file: it has no lines to read.' });
    expect((await of('empty.txt')).note).toBe('An empty file.');
    expect(texts((await of('full.txt')).lines)).toEqual(['@ lines 1', '1|-was']);
    if (process.platform !== 'win32') {
      expect((await of('run.sh')).note).toBe('Only its permissions changed.');
      expect(await of('link')).toMatchObject({ lines: [], note: 'Nothing to read here: a link to /etc/hosts.' });
    }
  });

  it('a name that reads as an option or as a pattern is a name; one git did not list is never read', async () => {
    const odd = process.platform === 'win32' ? ['-U0', '--output=x', 'a[b].ts', "l'été.md"] : ['-U0', '--output=x', ':(glob)**', '*', 'a[b].ts', "l'été.md", 'two\nlines', '$(touch pwned)'];
    const d = repo(Object.fromEntries(odd.map((f) => [f, 'old\n'])));
    for (const f of odd) put(d, f, `new ${f.replace(/\n/g, ' ')}\n`);
    const v = await changesOf(d, {});
    expect(v.files).toBe(odd.length);
    for (const f of odd) expect(texts((await fileDiff(d, v, f)).lines), f).toEqual(['@ lines 1', '1|-old', `|1+new ${f.replace(/\n/g, ' ')}`]);
    expect(fs.readdirSync(d).sort()).toEqual(['.git', ...odd].sort());
    for (const f of ['../secret', '/etc/hosts', '.git/config']) expect(await fileDiff(d, v, f)).toMatchObject({ lines: [], note: 'This file is not one the ticket changed.' });
  });

  it('runs no command the repository configures, and writes nothing in it', async () => {
    const d = repo({ 'a.txt': 'a\n', '.gitattributes': '*.txt diff=evil\n' });
    const mark = path.join(d, '..', `${path.basename(d)}-ran`); made.push(mark);
    const sh = (p: string): string => p.replace(/\\/g, '/'); // git runs it with its own sh, on Windows too
    const cmd = sh(path.join(d, '.git', 'evil.sh')); fs.writeFileSync(cmd, `#!/bin/sh\ntouch "${sh(mark)}"\ncat "$1"\n`); fs.chmodSync(cmd, 0o755);
    git(d, 'config', 'diff.evil.textconv', cmd); git(d, 'config', 'diff.evil.command', cmd); git(d, 'config', 'diff.external', cmd); git(d, 'config', 'core.fsmonitor', cmd); git(d, 'config', 'color.ui', 'always');
    put(d, 'a.txt', 'b\n'); fs.rmSync(mark, { force: true });
    const index = fs.statSync(path.join(d, '.git', 'index')).mtimeMs;
    const v = await changesOf(d, {});
    expect(texts((await fileDiff(d, v, 'a.txt')).lines)).toEqual(['@ lines 1', '1|-a', '|1+b']);
    expect(fs.existsSync(mark)).toBe(false);
    expect(fs.statSync(path.join(d, '.git', 'index')).mtimeMs).toBe(index);
  });

  it('a very long file and a very long line are cut, and it is said', async () => {
    const d = repo({ 'a.txt': 'a\n' });
    put(d, 'a.txt', `${Array.from({ length: MAX_LINES + 50 }, (_, i) => `n${i}`).join('\n')}\n`); put(d, 'min.js', 'x'.repeat(50_000)); put(d, 'huge.txt', 'line\n'.repeat(400_000));
    const v = await changesOf(d, {});
    const long = await fileDiff(d, v, 'a.txt');
    expect(long.lines).toHaveLength(MAX_LINES); expect(long.note).toMatch(/^The rest of this file is not shown/);
    const one = (await fileDiff(d, v, 'min.js')).lines[1];
    expect('t' in one && one.t).toMatch(/^x{2000}… \(48000 more characters on this line\)$/);
    expect(v.groups[0].files.find((f) => f.path === 'huge.txt')).toMatchObject({ uncounted: true });
    expect((await fileDiff(d, v, 'huge.txt')).note).toMatch(/^The rest of this file is not shown/);
  });

  it('a line of the file that looks like a heading of the diff stays a line of the file', () => {
    expect(texts(parsePatch('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- old\n+++ new\n @@ -9 +9 @@\n').lines)).toEqual(['@ lines 1–2', '1|--- old', '|1+++ new', '2|2 @@ -9 +9 @@']);
  });
});
