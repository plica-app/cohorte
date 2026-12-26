'use strict';
// git, asked the same way by every script.
//
//   git(args, opts)          → { status, stdout, stderr } trimmed · opts: cwd, env, timeout, raw (as git wrote it:
//                            a `-z` listing, a patch), stdout (a file descriptor git writes to instead), stdin (one it reads),
//                            input (a text it reads)
//   repoTop(cwd)             the checkout's top folder · null outside a work tree
//   gitCommonDir(cwd)        the shared .git (the MAIN checkout's, from any worktree), absolute · null
//   mainCheckout(cwd, opts)  the main checkout: where .claude state that must outlive a worktree goes
//   addAll(cwd, env, out)    `git add -A` of everything but `out`, into the index `env` names → done or not
//   copyIndex(top, idx)      the real index copied to `idx`, as far trusted as the real one → false: there is none
//   unhide(top, env, dir)    the bits that make git skip a file, taken off the index `env` names → done or not
//   hiddenEdits(top)         the changed files git was told not to look at (assume-unchanged, skip-worktree)
//   treeDigest(cwd, opts)    the content digest preflight stamps and the gate and ship-check compare
//   treeChanges(cwd, a, b)   the files that differ between two of those digests

const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./proc.cjs');
const { tempDir, isInside, canonical } = require('./files.cjs');

/**
 * Run git. Its messages are kept in English (LC_ALL=C) and it takes no optional lock (a status never blocks a commit).
 * opts: cwd · env (added) · timeout · raw (stdout and stderr as written, not trimmed: a `-z` listing) · stdout (a
 * file descriptor: git writes there itself — a patch is bytes, never decoded here) · stdin / input (what it reads).
 */
function git(args, opts = {}) {
  return run('git', args, { cwd: opts.cwd, env: { ...(opts.env || {}), GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, trim: !opts.raw, timeout: opts.timeout, stdout: opts.stdout, stdin: opts.stdin, input: opts.input });
}
const NO_SPARSE = ['-c', 'core.sparseCheckout=false'];
const native = (p) => (p ? path.resolve(p) : p); // git prints forward slashes on Windows

function repoTop(cwd = process.cwd()) {
  const r = git(['rev-parse', '--show-toplevel'], { cwd });
  return r.status === 0 && r.stdout ? native(r.stdout) : null;
}
function gitCommonDir(cwd = process.cwd()) {
  const r = git(['rev-parse', '--git-common-dir'], { cwd });
  return r.status === 0 && r.stdout ? path.resolve(cwd, r.stdout) : null; // relative to cwd on older gits
}
/**
 * `dirname(git-common-dir)`, as every .sh computed it; `cwd` itself outside a repository.
 * opts.strict: only when the shared git folder is named `.git` — else this checkout's top (a submodule, a worktree
 * of a bare repository: the folder above their git dir is not a checkout). What ship-check.sh did.
 */
function mainCheckout(cwd = process.cwd(), opts = {}) {
  const common = gitCommonDir(cwd);
  if (opts.strict) return common && path.basename(common) === '.git' ? path.dirname(common) : repoTop(cwd) || path.resolve(cwd);
  return common ? path.dirname(common) : path.resolve(cwd);
}

/**
 * The scripts run unprompted and write where they are told (a report, a report folder): only in a place an agent
 * works in — this checkout, its main checkout, the temp folder — and never in a git folder (its hooks are run).
 * Through symlinks: where the path really leads. → null when `file` may be written · why not
 */
function outsideCheckout(file, cwd = process.cwd(), temp = [os.tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])]) {
  const real = canonical(file);
  if (real.split(path.sep).some((x) => x.toLowerCase() === '.git')) return 'is inside a git folder — refusing to write there';
  const roots = [repoTop(cwd) || cwd, mainCheckout(cwd), ...temp];
  return roots.some((r) => isInside(real, r)) ? null : 'is outside this checkout — refusing to write there';
}

/**
 * `git add -A` of all that is under `cwd` but the paths `excludes`. git ends with 1 when it is told to leave out a path
 * that .gitignore already ignores as a whole (a project with `.claude/` there): such a path needs no telling, so the
 * add is made again without it. Any other failure stays one. → true when all was added
 * (core.sparseCheckout off for the call: with it, git leaves out what changed outside the sparse folders, or fails.)
 */
function addAll(cwd, env, excludes) {
  const add = (xs) => git([...NO_SPARSE, 'add', '-A', '--', '.', ...xs.map((e) => `:(exclude)${e}`)], { cwd, env }).status === 0;
  if (add(excludes)) return true;
  const named = excludes.filter((e) => git(['check-ignore', '-q', '--no-index', '--', e], { cwd, env }).status !== 0);
  return named.length < excludes.length && add(named);
}

const DIGEST_EXCLUDES = ['.claude', 'specs'];

/**
 * The copy keeps the stat cache (only changed files are hashed again) AND the index file's mtime, which git's check of
 * an entry written in the same second compares against: the copy trusts exactly the entries the real index would, no
 * more. Rounded DOWN to the millisecond: an older index only makes git hash more. → false: there is no index yet
 */
function copyIndex(top, idx) {
  const at = git(['rev-parse', '--git-path', 'index'], { cwd: top });
  const real = at.status === 0 && at.stdout ? path.resolve(top, at.stdout) : '';
  let st = null;
  try { st = real ? fs.statSync(real) : null; } catch { st = null; }
  if (!st || !st.isFile()) return false;
  fs.copyFileSync(real, idx);
  fs.utimesSync(idx, st.atime, new Date(Math.floor(st.mtimeMs)));
  return true;
}

/** The entries of an index that git was told not to look at (as written there: with core.sparseCheckout on, git hides the
 *  flag of a file that is on disk, and trusts it all the same in the next command). → { assumed: [name], skipped: [name] } (bytes) · null */
function flagged(top, env, dir) {
  const file = path.join(dir, 'entries');
  const fd = fs.openSync(file, 'w');
  let ok; try { ok = git([...NO_SPARSE, 'ls-files', '-v', '-z'], { cwd: top, env, stdout: fd }).status === 0; } finally { fs.closeSync(fd); }
  if (!ok) return null;
  const buf = fs.readFileSync(file);
  const assumed = []; const skipped = [];
  for (let i = 0, end; i < buf.length; i = end + 1) { // `<tag> <name>\0`: a small letter is assume-unchanged, S skip-worktree
    end = buf.indexOf(0, i); if (end === -1) end = buf.length;
    const tag = buf[i];
    if (tag >= 0x61) assumed.push(buf.subarray(i + 2, end));
    if (tag === 0x53 || tag === 0x73) skipped.push(buf.subarray(i + 2, end));
  }
  return { assumed, skipped };
}

/** Which of these names are on disk. A folder that is not there is asked for once. */
function onDisk(top, names) {
  const at = (name) => { try { fs.lstatSync(Buffer.concat([Buffer.from(`${top}/`), name])); return true; } catch { return false; } };
  const dirs = new Map();
  return names.filter((n) => {
    const cut = n.lastIndexOf(0x2f);
    if (cut === -1) return at(n);
    const dir = n.toString('latin1', 0, cut);
    if (!dirs.has(dir)) dirs.set(dir, at(n.subarray(0, cut)));
    return dirs.get(dir) && at(n);
  });
}

/**
 * Take assume-unchanged and skip-worktree off the entries of the (throwaway) index `env` names, so that git looks at
 * those files again. In a sparse checkout skip-worktree also says "left out": a file that is not on disk keeps it, it
 * is no deletion. `dir`: a scratch folder. → false when git fails · else the names, as bytes
 */
function unhide(top, env, dir) {
  const found = flagged(top, env, dir);
  if (!found) return false;
  const sparse = found.skipped.length > 0 && git(['config', '--bool', 'core.sparseCheckout'], { cwd: top }).stdout === 'true';
  const skipped = sparse ? onDisk(top, found.skipped) : found.skipped;
  for (const [flag, names] of [['--no-assume-unchanged', found.assumed], ['--no-skip-worktree', skipped]]) { // (one per call: git takes only the first)
    if (!names.length) continue;
    const file = path.join(dir, 'names');
    fs.writeFileSync(file, Buffer.concat(names.flatMap((n) => [n, Buffer.from([0])])));
    const fd = fs.openSync(file, 'r');
    try { if (git([...NO_SPARSE, 'update-index', '-z', flag, '--stdin'], { cwd: top, env, stdin: fd }).status !== 0) return false; } finally { fs.closeSync(fd); }
  }
  return [...found.assumed, ...skipped];
}

const scratch = (fn) => {
  const dir = tempDir('cohorte-idx-');
  // the index is a path INSIDE a fresh folder: a 0-byte file is a corrupt index to git
  try { return fn(dir, { GIT_INDEX_FILE: path.join(dir, 'index') }); } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* cleared at exit */ }
  }
};

/** The files that changed and that git was told not to look at: no `git add -A`, so no feature diff, holds them. → [name] · null */
function hiddenEdits(top) {
  return scratch((dir, env) => {
    if (!copyIndex(top, env.GIT_INDEX_FILE)) return [];
    const names = unhide(top, env, dir);
    if (!names) return null;
    if (!names.length) return [];
    const hidden = new Set(names.map((n) => n.toString('utf8')));
    const r = git([...NO_SPARSE, 'diff', '--name-only', '--no-ext-diff', '-z'], { cwd: top, env, raw: true });
    return r.status === 0 ? r.stdout.split('\0').filter((n) => hidden.has(n)) : null;
  });
}

/**
 * The git tree id of the working tree of the WHOLE checkout `cwd` is in, built in a throwaway index (the real one is
 * never touched), with `.claude` and `specs` left out. opts: rev (that commit's tree instead of the working tree) ·
 * extra (more repo-relative paths to leave out) · hidden: false (as a commit of everything would record it: without
 * the edits git was told not to look at). → the id · null when it cannot be computed.
 * Must stay identical to gate.py's tree_digest (core/hooks/gate/preflight.py), which recomputes it, and to the
 * engine's contentTree (engine/src/carry.ts).
 */
function treeDigest(cwd = process.cwd(), opts = {}) {
  const extra = opts.extra || [];
  const top = repoTop(cwd) || cwd;
  return scratch((dir, env) => {
    if (opts.rev) {
      if (git(['read-tree', opts.rev], { cwd: top, env }).status !== 0) return null;
    } else if (copyIndex(top, env.GIT_INDEX_FILE) && opts.hidden !== false && !unhide(top, env, dir)) return null;
    git(['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...DIGEST_EXCLUDES, ...extra], { cwd: top, env });
    if (!opts.rev && !addAll(top, env, [...DIGEST_EXCLUDES, ...extra])) return null;
    const w = git(['write-tree'], { cwd: top, env });
    return w.status === 0 && w.stdout ? w.stdout : null;
  });
}

/** The files that differ between two digests of treeDigest. → [name] */
function treeChanges(cwd, a, b) {
  return git(['diff-tree', '-r', '-z', '--name-only', a, b], { cwd: repoTop(cwd) || cwd, raw: true }).stdout.split('\0').filter(Boolean);
}

module.exports = { git, repoTop, gitCommonDir, mainCheckout, outsideCheckout, addAll, copyIndex, unhide, hiddenEdits, treeDigest, treeChanges, DIGEST_EXCLUDES };
