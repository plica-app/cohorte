// What a review certified, and whether a merge of the default branch left it standing.
//
// A merge brings other people's work: reviewed on their own ticket, tested on the default branch. It asks for a new
// review of THIS ticket only when it changed this ticket's own diff. So:
//   - what a review certified is a base and the digest of the feature's diff against it (the engine's own record,
//     `Feature.reviewed`, or the stamp /cohorte-review writes in the spec: `reviewed_base` / `reviewed_digest`);
//   - after the merge, the review and the verify stand when every file still in the diff has the very patch that was
//     reviewed. A file may have LEFT the diff: the default branch now holds the same content (a sibling carried it too);
//   - a file both sides changed has another patch (another blob, moved lines) and is reviewed again: that is where two
//     changes can contradict each other;
//   - what the merge brought elsewhere can still break this ticket (a renamed function it calls): the profile's own
//     checks — typecheck, lint, tests — answer that, without a model. Green: the certificate is renewed for the new
//     base. Red: it falls, and the review starts over.
//
// The digest is the one scripts/feature-diff prints (`--base <sha> --digest`), computed here without a shell. The index
// it is read from is made as scripts/lib/git.cjs makes it: the two must stay the same.

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

export interface Certificate { base: string; digest: string }
export interface FeatureDiff extends Certificate { /** `diff --git` header → sha256 of that file's patch */ files: Map<string, string> }

const EXCLUDE = [':(exclude).claude', ':(exclude)specs'];
const SHA = /^[0-9a-f]{40,64}$/;

type Git = (args: string[], input?: Buffer) => Buffer | null;
const NUL = Buffer.from([0]);
/** With it on, git leaves out what changed outside the sparse folders, or fails. */
const NO_SPARSE = ['-c', 'core.sparseCheckout=false'];

/** Which of these names are on disk. A folder that is not there is asked for once. */
function onDisk(top: string, names: Buffer[]): Buffer[] {
  const at = (name: Buffer): boolean => { try { fs.lstatSync(Buffer.concat([Buffer.from(`${top}/`), name])); return true; } catch { return false; } };
  const dirs = new Map<string, boolean>();
  return names.filter((n) => {
    const cut = n.lastIndexOf(0x2f);
    if (cut === -1) return at(n);
    const dir = n.toString('latin1', 0, cut);
    if (!dirs.has(dir)) dirs.set(dir, at(n.subarray(0, cut)));
    return !!dirs.get(dir) && at(n);
  });
}

/**
 * Takes assume-unchanged and skip-worktree off the entries of the throwaway index: git looks at those files again. In a
 * sparse checkout a file that is not on disk keeps skip-worktree: it was left out, not deleted. False: git failed.
 */
function unhide(git: Git, top: string): boolean {
  const listed = git([...NO_SPARSE, 'ls-files', '-v', '-z']);
  if (!listed) return false;
  const assumed: Buffer[] = []; let skipped: Buffer[] = [];
  for (let i = 0, end = 0; i < listed.length; i = end + 1) { // `<tag> <name>`: a small letter is assume-unchanged, S skip-worktree
    end = listed.indexOf(0, i); if (end === -1) end = listed.length;
    const tag = listed[i];
    if (tag >= 0x61) assumed.push(listed.subarray(i + 2, end));
    if (tag === 0x53 || tag === 0x73) skipped.push(listed.subarray(i + 2, end));
  }
  if (skipped.length && git(['config', '--bool', 'core.sparseCheckout'])?.toString().trim() === 'true') skipped = onDisk(top, skipped);
  for (const [flag, names] of [['--no-assume-unchanged', assumed], ['--no-skip-worktree', skipped]] as const)
    if (names.length && git([...NO_SPARSE, 'update-index', '-z', flag, '--stdin'], Buffer.concat(names.flatMap((n) => [n, NUL]))) === null) return false;
  return true;
}

/** Submodules in submodules: past this, no digest. */
const SUBMODULE_DEPTH = 10;
/** What a git hook sets for its own repository: left out to ask another one. */
const NO_REPO = Object.fromEntries(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_CEILING_DIRECTORIES'].map((k) => [k, undefined]));

/**
 * git records a submodule as the commit it is on, whatever its files hold. In the throwaway index, the entry of each one
 * whose content is not that commit's gets the tree id of its content (git does not look an entry of that kind up). A clean
 * one, or one that is not checked out, keeps its commit (scripts/lib/git.cjs pinSubmodules). False: git failed, in one too.
 */
function pinSubmodules(git: Git, top: string, depth: number): boolean {
  const listed = git([...NO_SPARSE, 'ls-files', '-s', '-z']);
  if (!listed) return false;
  const rows: Buffer[] = [];
  for (let i = 0, end = 0; i < listed.length; i = end + 1) { // `<mode> <id> <stage>\t<name>`
    end = listed.indexOf(0, i); if (end === -1) end = listed.length;
    if (listed.toString('latin1', i, i + 7) !== '160000 ') continue;
    const name = listed.subarray(listed.indexOf(9, i) + 1, end); const rel = name.toString('utf8');
    if ((!depth && /^(?:\.claude|specs)(?:\/|$)/.test(rel)) || !onDisk(top, [Buffer.concat([name, Buffer.from('/.git')])]).length) continue;
    // (a folder whose name is not UTF-8 cannot be handed to a program from here)
    const sub = depth < SUBMODULE_DEPTH && Buffer.from(rel).equals(name) ? withIndex(path.join(top, rel), (g) => {
      const tree = g(['write-tree'])?.toString('utf8').trim();
      return tree ? { tree, was: g(['rev-parse', '-q', '--verify', `${listed.toString('latin1', i + 7, listed.indexOf(0x20, i + 7))}^{tree}`])?.toString('utf8').trim() } : null;
    }, depth + 1) : null;
    if (!sub) return false;
    if (sub.was !== sub.tree) rows.push(Buffer.from(`160000 ${sub.tree}\t`), name, NUL);
  }
  return !rows.length || git([...NO_SPARSE, 'update-index', '-z', '--index-info'], Buffer.concat(rows)) !== null;
}

/**
 * Runs `fn` with a throwaway index holding the whole working tree (untracked files too, ignored ones never), submodules by
 * what they hold. `depth`: how many submodules `wt` is in.
 */
function withIndex<T>(wt: string, fn: (git: Git) => T | null, depth = 0): T | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-diff-'));
  const idx = path.join(dir, 'index');
  const base: NodeJS.ProcessEnv = { ...process.env, ...(depth ? NO_REPO : {}), GIT_OPTIONAL_LOCKS: '0' }; // (no lock: a look never refreshes a real index)
  const run = (args: string[], env = base, input?: Buffer): Buffer | null => {
    const r = spawnSync('git', args, { cwd: wt, env, input, timeout: 120000, maxBuffer: 512 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  };
  const env = { ...base, GIT_INDEX_FILE: idx };
  try {
    if (depth && run(['rev-parse', '--show-prefix'])?.toString('utf8').trim() !== '') return null; // git found no repository there, and took the one around it
    const top = run(['rev-parse', '--show-toplevel'])?.toString('utf8').trim();
    const real = run(['rev-parse', '--path-format=absolute', '--git-path', 'index'])?.toString('utf8').trim();
    if (!top) return null;
    const at: Git = (args, input) => run(['-C', top, ...args], env, input);
    if (real && fs.existsSync(real)) {
      // with the index's own mtime: git checks an entry written in the same second against it (rounded down: it hashes more)
      const st = fs.statSync(real);
      fs.copyFileSync(real, idx);
      fs.utimesSync(idx, st.atime, new Date(Math.floor(st.mtimeMs)));
      if (!unhide(at, top)) return null;
    } else if (!depth && at(['read-tree', 'HEAD']) === null) return null;
    // no `:(exclude)` here: naming a folder .gitignore ignores whole makes `git add` fail. The reads below leave both out
    if (at([...NO_SPARSE, 'add', '-A', '--', '.']) === null || !pinSubmodules(at, top, depth)) return null;
    return fn(at);
  } catch { return null; } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
}

/** The feature's diff against `base`, uncommitted work included, specs/ and .claude/ aside. Null: git could not say. */
export function featureDiff(wt: string, base: string): FeatureDiff | null {
  if (!SHA.test(base)) return null;
  return withIndex(wt, (git) => {
    const out = git(['-c', 'core.quotepath=off', 'diff', '--cached', '--no-color', '--no-ext-diff', '--binary', '--no-renames', base, '--', '.', ...EXCLUDE]);
    if (!out) return null;
    const files = new Map<string, string>();
    // latin1: one character per byte, so any encoding of the sources survives the split
    for (const part of out.toString('latin1').split(/^(?=diff --git )/m)) {
      if (part) files.set(part.slice(0, part.indexOf('\n')), crypto.createHash('sha256').update(part, 'latin1').digest('hex'));
    }
    return { base, digest: crypto.createHash('sha256').update(out).digest('hex').slice(0, 16), files };
  });
}

/** The tree id scripts/preflight stamps in `.claude/preflight.ok`: the working tree without .claude and specs (a submodule's own count). */
export function contentTree(wt: string): string | null {
  return withIndex(wt, (git) => {
    if (git(['rm', '--cached', '-f', '-r', '-q', '--ignore-unmatch', '--', '.claude', 'specs']) === null) return null;
    const t = git(['write-tree'])?.toString('utf8').trim() || '';
    return SHA.test(t) ? t : null;
  });
}

/**
 * The preflight ran green on exactly the code the worktree holds now. `dropped`: the stamp a merge removed — put back
 * when the merge left the tree as it was.
 */
export function preflightHolds(wt: string, dropped = ''): boolean {
  const file = path.join(wt, '.claude', 'preflight.ok');
  let stamp = dropped;
  try { stamp = fs.readFileSync(file, 'utf8'); } catch { /* removed, or never there */ }
  const tree = stamp.trim().split(/\s+/)[2];
  if (!tree || tree !== contentTree(wt)) return false;
  if (dropped && !fs.existsSync(file)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, dropped); }
  return true;
}

/**
 * Whether what was reviewed is still what this ticket changes: every file left in the diff has the patch that was
 * reviewed, and something is left (a ticket whose whole work reached the default branch has nothing to ship: looked at).
 */
export function stillReviewed(before: FeatureDiff, after: FeatureDiff): boolean {
  if (!after.files.size) return false;
  for (const [file, patch] of after.files) if (before.files.get(file) !== patch) return false;
  return true;
}

const field = (k: string): RegExp => new RegExp(`^(${k}:[ \\t]*)["']?([0-9a-f]+)["']?`, 'm');
const frontMatter = (text: string): string => /^---\r?\n[\s\S]*?\r?\n---/.exec(text)?.[0] || '';

/** The stamp /cohorte-review left in the spec's front matter. */
export function stampOf(specFile: string): Certificate | null {
  let head = '';
  try { head = frontMatter(fs.readFileSync(specFile, 'utf8')); } catch { return null; }
  const base = field('reviewed_base').exec(head)?.[2]; const digest = field('reviewed_digest').exec(head)?.[2];
  return base && digest ? { base, digest } : null;
}

/** Renews that stamp for the same work on a new base. */
export function restamp(specFile: string, to: Certificate): void {
  const text = fs.readFileSync(specFile, 'utf8');
  const head = frontMatter(text);
  const next = head.replace(field('reviewed_base'), `$1${to.base}`).replace(field('reviewed_digest'), `$1${to.digest}`);
  if (next !== head) fs.writeFileSync(specFile, next + text.slice(head.length));
}

/** Renews a verify.json that proved the reviewed code. False: it proved other code. */
export function restampVerify(file: string, from: Certificate, to: Certificate): boolean {
  let v: Record<string, unknown>;
  try { v = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
  if (!v || v.digest !== from.digest) return false;
  fs.writeFileSync(file, `${JSON.stringify({ ...v, digest: to.digest, digest_base: to.base, carried_from: { digest: from.digest, digest_base: from.base } })}\n`);
  return true;
}

/**
 * Whether the verification on file ran on the code the worktree holds now: its digest says so. A report without one (a
 * spec with no review stamp yet), or whose base git no longer has: no build or fix changed the code after it.
 */
export function verifyCovers(wt: string, id: string, stages: { stage: string; status: string; startedAt: string; unchanged?: boolean }[]): boolean {
  const file = path.join(wt, 'specs', 'reports', `${id}.verify.json`);
  let v: { digest?: unknown; digest_base?: unknown } | null; let at = 0;
  try { v = JSON.parse(fs.readFileSync(file, 'utf8')); at = fs.statSync(file).mtimeMs; } catch { return true; } // none: nothing to set aside
  if (typeof v?.digest === 'string' && typeof v.digest_base === 'string' && SHA.test(v.digest_base)) {
    const d = featureDiff(wt, v.digest_base);
    if (d) return d.digest === v.digest;
  }
  const i = stages.map((x) => x.stage === 'verify' && x.status === 'done').lastIndexOf(true);
  return !stages.some((x, k) => (x.stage === 'build' || x.stage === 'fix') && !x.unchanged && (i >= 0 ? k > i : Date.parse(x.startedAt) > at));
}

const str = (v: unknown): string => (typeof v === 'string' && v.trim() && !v.trim().startsWith('<') ? v.trim() : '');
/** The checks /cohorte-review §0 runs before any reviewer, in its order: the profile's own commands. */
export function checkCommands(profile: { commands?: Record<string, unknown> } | null | undefined): string[] {
  const c = profile?.commands || {};
  const scans = (Array.isArray(c.security) ? c.security : [c.security]).map(str).filter(Boolean);
  return [str(c.typecheck), str(c.lint_quiet) || str(c.lint), str(c.test_quiet) || str(c.test)].filter(Boolean)
    .concat(scans.length ? [': cohorte-security-scans', ...scans] : []);
}

type Checks = { commands?: Record<string, unknown>; verify?: unknown } | null | undefined;
/** Whether the profile has tests: without them, its checks do not answer for code merged under this ticket's. */
export const hasTests = (profile: Checks): boolean => !!(str(profile?.commands?.test_quiet) || str(profile?.commands?.test));
/** Whether verify runs something against the app: an e2e, a smoke, a surface's own smoke. */
export function runsApp(profile: Checks): boolean {
  const surfaces = (profile?.verify as { surfaces?: Record<string, { smoke?: unknown } | null> } | undefined)?.surfaces;
  return !!(str(profile?.commands?.e2e) || str(profile?.commands?.smoke)) || (!!surfaces && typeof surfaces === 'object' && Object.values(surfaces).some((s) => !!str(s?.smoke)));
}

/** How to run the installed core's preflight script (a Node script, or the shell one of an earlier core). */
export function preflightScript(globalDir: string): { file: string; args: string[] } | null {
  const dir = path.join(globalDir, 'cohorte', 'pipeline', 'scripts');
  for (const n of ['preflight.cjs', 'preflight.js', 'preflight.mjs']) if (fs.existsSync(path.join(dir, n))) return { file: process.execPath, args: [path.join(dir, n)] };
  return fs.existsSync(path.join(dir, 'preflight.sh')) ? { file: 'sh', args: [path.join(dir, 'preflight.sh')] } : null;
}

/**
 * What a spec ASKS, as a digest: its text without what the stages write in it — the front matter, the boxes they tick,
 * the ## Remediation log. Null: no spec to read.
 */
export function specDigest(file: string): string | null {
  let t: string;
  try { t = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch { return null; }
  t = t.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^## Remediation\b[^\n]*\n[\s\S]*?(?=^## |$(?![\s\S]))/m, '').replace(/^(\s*[-*] )\[[xX]\]/gm, '$1[ ]');
  return crypto.createHash('sha256').update(t.trim()).digest('hex').slice(0, 16);
}
