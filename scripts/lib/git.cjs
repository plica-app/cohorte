'use strict';
// git, asked the same way by every script.
//
//   git(args, opts)          → { status, stdout, stderr } trimmed · opts: cwd, env, timeout, raw (as git wrote it:
//                            a `-z` listing, a patch), stdout (a file descriptor git writes to instead)
//   repoTop(cwd)             the checkout's top folder · null outside a work tree
//   gitCommonDir(cwd)        the shared .git (the MAIN checkout's, from any worktree), absolute · null
//   mainCheckout(cwd, opts)  the main checkout: where .claude state that must outlive a worktree goes
//   addAll(cwd, env, out)    `git add -A` of everything but `out`, into the index `env` names → done or not
//   treeDigest(cwd, opts)    the content digest preflight stamps and the gate and ship-check compare

const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./proc.cjs');
const { tempDir, isInside, canonical } = require('./files.cjs');

/**
 * Run git. Its messages are kept in English (LC_ALL=C) and it takes no optional lock (a status never blocks a commit).
 * opts: cwd · env (added) · timeout · raw (stdout and stderr as written, not trimmed: a `-z` listing) · stdout (a
 * file descriptor: git writes there itself — a patch is bytes, never decoded here).
 */
function git(args, opts = {}) {
  return run('git', args, { cwd: opts.cwd, env: { ...(opts.env || {}), GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, trim: !opts.raw, timeout: opts.timeout, stdout: opts.stdout });
}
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
 */
function addAll(cwd, env, excludes) {
  const add = (xs) => git(['add', '-A', '--', '.', ...xs.map((e) => `:(exclude)${e}`)], { cwd, env }).status === 0;
  if (add(excludes)) return true;
  const named = excludes.filter((e) => git(['check-ignore', '-q', '--no-index', '--', e], { cwd, env }).status !== 0);
  return named.length < excludes.length && add(named);
}

const DIGEST_EXCLUDES = ['.claude', 'specs'];
/**
 * The git tree id of the working tree at `cwd`, built in a throwaway index (the real one is never touched), with
 * `.claude` and `specs` left out. opts: rev (that commit's tree instead of the working tree) · extra (more
 * repo-relative paths to leave out). → the id · null when it cannot be computed.
 * Must stay identical to gate.py's tree_digest (core/hooks/gate/preflight.py): the gate recomputes it.
 */
function treeDigest(cwd = process.cwd(), opts = {}) {
  const extra = opts.extra || [];
  const dir = tempDir('cohorte-idx-');
  const idx = path.join(dir, 'index'); // a path INSIDE a fresh folder: a 0-byte file is a corrupt index to git
  const env = { GIT_INDEX_FILE: idx };
  try {
    if (opts.rev) {
      if (git(['read-tree', opts.rev], { cwd, env }).status !== 0) return null;
    } else {
      const real = git(['rev-parse', '--absolute-git-dir'], { cwd });
      const realIdx = real.status === 0 && real.stdout ? path.join(native(real.stdout), 'index') : null;
      if (realIdx && fs.existsSync(realIdx)) {
        fs.copyFileSync(realIdx, idx);
        // Backdated: git trusts an entry's cached stat only when it predates the index file, so a copy stamped
        // "now" would make a file edited this very second look clean. The gate ages its copy by the same 5 s.
        const old = Date.now() / 1000 - 5;
        fs.utimesSync(idx, old, old);
      }
    }
    git(['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...DIGEST_EXCLUDES, ...extra], { cwd, env });
    if (!opts.rev && !addAll(cwd, env, [...DIGEST_EXCLUDES, ...extra])) return null;
    const w = git(['write-tree'], { cwd, env });
    return w.status === 0 && w.stdout ? w.stdout : null;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* cleared at exit */ }
  }
}

module.exports = { git, repoTop, gitCommonDir, mainCheckout, outsideCheckout, addAll, treeDigest, DIGEST_EXCLUDES };
