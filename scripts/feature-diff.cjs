#!/usr/bin/env node
'use strict';
// feature-diff.cjs — the ONE way the pipeline computes "what this feature changed".
// The Node port of feature-diff.sh: the same on macOS, Linux and Windows.
//
//   node feature-diff.cjs --default <branch> <mode> [-- <pathspec>...]
//   node feature-diff.cjs --base <sha>       <mode> [-- <pathspec>...]
//
//   --out <path>    write the answer to <path>, under the repo's specs/reports/ only, and print
//                   `<path> · <n> lines` — one plain command, no redirection
//
//   modes:  --base-only   print the resolved base sha and nothing else
//           --numstat     `<added>\t<deleted>\t<path>` per changed file (full paths, no
//                         abbreviation — group by surface prefix on this, never on --stat)
//           --name-only   one changed path per line
//           --patch       the full patch (send it to a file with --out; never into a context)
//           --digest      16 hex chars of sha256 over the patch — the freshness stamp. A changed file git was told
//                         not to look at (assume-unchanged, skip-worktree) is in it too: no commit would hold that
//                         edit, so the other modes leave it out and name it on stderr
//
// Two facts make a plain `git diff <default_branch>` wrong for a pipeline review, and this
// script exists to get both right in one place instead of in six prompts:
//
// 1. Feature work stays UNCOMMITTED until /cohorte-ship, and `git diff <ref>` ignores
//    untracked files. Every new module a feature adds escaped review; a feature that only
//    added files produced an EMPTY diff, which scored SHIP with nothing reviewed. So the
//    diff is taken from a THROWAWAY index: seeded from the real one, `git add -A` run on
//    the copy, `git diff --cached <base>` read from it. The human's real index — and
//    whatever they staged in it — is never touched.
// 2. The base is the MERGE-BASE with the default branch, not its tip: the moment the
//    default branch advances, a tip diff shows every file it gained as "deleted by the
//    feature". Both the local `<branch>` and `origin/<branch>` are considered (worktrees
//    from new-feature.cjs branch off the remote ref, and the local one can lag it); the
//    newer of the two merge-bases wins.
//
// `.claude` (pipeline state, rendered agents) and `specs` (the spec, its DoD ticks, the
// report buffer) are ALWAYS excluded — the pipeline writes those itself between a review
// and a ship, and they are not feature code. Gitignored files never enter (`git add -A`
// honours .gitignore). Pathspecs are repo-root relative; git runs from the top level.
//
// Exit codes: 0 ok (an empty diff is a legitimate, empty answer) · 2 usage · 3 the base
// cannot be resolved (no such branch, no common history). A non-zero exit means NO diff
// was computed — a caller must stop, never fall back to a plain `git diff`, which is the
// exact bug this script replaces. (A `git diff` that itself fails passes its own exit code on, as the .sh did.)
//
// The diff is never read into this process: git writes it straight to the terminal, to the --out file or to a
// scratch file that is hashed. So its bytes are git's, whatever the encoding of the files, and its size is free.
//
// Differences from the .sh, on purpose:
//   - --digest when `git diff` fails (a pathspec git refuses) exits 3 with git's message. The .sh hashed whatever
//     the failed diff had printed — usually nothing — and exited 0 with the digest of an empty patch.
//   - `--base <x>` that is not a commit names <x> in the message. The .sh had already emptied the variable and
//     printed "base  is not a commit".
//   - --out accepts an absolute path spelled another way than git spells the top folder (through a symlink, in
//     another case on a disk that ignores case, with `\` on Windows), as long as it IS under specs/reports/ of
//     this checkout. The .sh compared the two strings. The path is printed with `/` on every OS.
//   - git runs with LC_ALL=C and GIT_OPTIONAL_LOCKS=0 (the shared helper): the answer no longer depends on the
//     caller's locale.
//   - --out into a folder of specs/reports that leads outside the checkout is refused BEFORE any folder is made.
//     The .sh ran `mkdir -p` first, then refused: the missing folders had been created where the link led.
//   - a temporary folder that cannot be created, or any other unforeseen failure, is exit 3 with one line.
//   - an interrupt (INT 130, TERM 143, HUP 129) removes the scratch folder on the way out; the .sh's trap did so
//     for its temp file on EXIT only when the shell ran it.
//   - `-h` / `--help` print the usage alone (the .sh: "unknown argument --help", then the usage). Exit 2 either way.
//   - on Windows `--out` naming a device (`specs/reports/nul.patch`) is refused: the patch would be written nowhere.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { git, addAll, copyIndex, unhide, pinSubmodules, hiddenEdits, DIGEST_EXCLUDES, repoTop, tempDir, listNames, caseInsensitive, canonical, deviceInPath, helpAsked, runMain } = require('./lib/index.cjs');

const USAGE = 'usage: feature-diff.cjs (--default <branch> | --base <sha>) (--base-only|--numstat|--name-only|--patch|--digest) [--out <specs/reports/file>] [-- <pathspec>...]\n';
const MODES = ['--base-only', '--numstat', '--name-only', '--patch', '--digest'];
const DIFF_FLAGS = {
  '--numstat': ['--no-renames', '--numstat'],
  '--name-only': ['--no-renames', '--name-only'],
  '--patch': ['--binary'],
  '--digest': ['--binary', '--no-renames'],
};

/** The arguments, read left to right as the .sh loop did: the first problem wins. → the options, or { unknown? } for a usage error. */
function parse(argv) {
  const a = { def: '', base: '', mode: '', out: '', paths: [] };
  const key = { '--default': 'def', '--base': 'base', '--out': 'out' };
  for (let i = 0; i < argv.length;) {
    const x = argv[i];
    if (Object.hasOwn(key, x)) {
      if (i + 1 >= argv.length) return { bad: true };
      a[key[x]] = argv[i + 1]; i += 2;
    } else if (MODES.includes(x)) {
      if (a.mode) return { bad: true };
      a.mode = x; i += 1;
    } else if (x === '--') { a.paths = argv.slice(i + 1); break; } else return { bad: true, unknown: x };
  }
  if (!a.mode || !!a.def === !!a.base) return { bad: true };
  return a;
}

/**
 * --out as a path relative to the top folder, with `/`. → { rel } · { refuse: message }
 * It must be a file under specs/reports/ of this checkout, by its name here; where it really leads is checked
 * after the folder exists (outFolderInside).
 */
function outRelative(top, given) {
  const refuse = { refuse: 'feature-diff: --out takes a file under specs/reports/ of this checkout\n' };
  const slashed = process.platform === 'win32' ? given.replace(/\\/g, '/') : given;
  if (slashed.split('/').includes('..')) return refuse;
  const device = deviceInPath(given); // Windows: specs/reports/nul.patch is the null device — the patch would be gone
  if (device) return { refuse: `feature-diff: --out ${given} — ${device}\n` };
  let rel = slashed;
  if (path.isAbsolute(given)) {
    const fold = caseInsensitive(top) ? (s) => s.toLowerCase() : (s) => s;
    const under = (root, p) => {
      const r = `${root.split(path.sep).join('/').replace(/\/+$/, '')}/`;
      return fold(p.slice(0, r.length)) === fold(r) ? p.slice(r.length) : null;
    };
    // as written, then through symlinks and short names (C:\Users\JANEDO~1, /tmp → /private/tmp)
    rel = under(top, slashed) ?? under(canonical(top), slashed);
    if (rel == null) {
      const phys = path.join(canonical(path.dirname(given)), path.basename(given));
      rel = under(canonical(top), phys.split(path.sep).join('/'));
    }
    if (rel == null) return refuse;
  }
  return /^specs\/reports\/./.test(rel) ? { rel } : refuse;
}

/**
 * The folder of the --out file really is under <top>/specs/reports: the report buffer may not lead out of the checkout.
 * With `before` (the folder is not created yet): the deepest part of `dir` that exists is where the missing folders
 * would be made — it must be under <top>/specs/reports too, or be <top> or <top>/specs themselves.
 */
function outFolderInside(top, dir, before = false) {
  let physTop; let physDir;
  try {
    physTop = fs.realpathSync.native(top);
    let at = dir;
    if (before) while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
    physDir = fs.realpathSync.native(at);
  } catch { return false; }
  const fold = caseInsensitive(physTop) ? (s) => s.normalize('NFC').toLowerCase() : (s) => s;
  const reports = fold(path.join(physTop, 'specs', 'reports'));
  const d = fold(physDir);
  if (d === reports || d.startsWith(reports + path.sep)) return true;
  return before && (d === fold(physTop) || d === fold(path.join(physTop, 'specs')));
}

/** The merge-base with <branch> and origin/<branch>, the newer of the two · '' when there is none. */
function mergeBase(top, branch) {
  const one = (ref) => {
    if (git(['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: top }).status !== 0) return '';
    const mb = git(['merge-base', ref, 'HEAD'], { cwd: top });
    return mb.status === 0 ? mb.stdout : '';
  };
  const local = one(branch); const remote = one(`origin/${branch}`);
  if (local && remote) {
    // The newer merge-base is the one the other is an ancestor of.
    return git(['merge-base', '--is-ancestor', local, remote], { cwd: top }).status === 0 ? remote : local;
  }
  return local || remote;
}

/**
 * The throwaway index at `idx`: the real one copied, then the WHOLE working tree added to the copy. The caller's
 * pathspec only narrows the diff afterwards (adding just the pathspec fails outright on a surface path that does
 * not exist yet). `hidden`: with the edits git was told not to look at, and what submodules hold.
 * → null · the message and exit code on failure
 */
function seedIndex(top, idx, { hidden, excludes }) {
  const env = { GIT_INDEX_FILE: idx };
  let copied;
  try { copied = copyIndex(top, idx); } catch { return { code: 3, message: 'feature-diff: cannot copy the index\n' }; }
  if (copied) {
    if (hidden && !unhide(top, env, path.dirname(idx))) return { code: 3, message: 'feature-diff: cannot read the entries of the index\n' };
  } else {
    const seed = git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: top }).status === 0 ? 'HEAD' : '--empty';
    const r = git(['read-tree', seed], { cwd: top, env });
    if (r.status !== 0) return { code: 3, message: r.stderr ? `${r.stderr}\n` : '' };
  }
  if (!addAll(top, env, excludes)) {
    return { code: 3, message: 'feature-diff: git add into the temporary index failed\n' };
  }
  if (hidden && !pinSubmodules(top, env, path.dirname(idx), excludes)) return { code: 3, message: 'feature-diff: cannot read what a submodule holds\n' };
  return null;
}

const sha16 = (file) => {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex').slice(0, 16);
};
const lineCount = (file) => {
  let lines = 0;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) for (let i = 0; i < n; i++) if (buf[i] === 10) lines++;
  } finally { fs.closeSync(fd); }
  return lines;
};

/**
 * Runs the command; returns the exit code. `io`: { cwd, out(text or Buffer), err(text) } — injectable for tests and
 * for a port that calls this one in process. Without io.out the diff goes from git straight to this process's
 * stdout; with it, out() receives the diff as one Buffer (git's bytes, not decoded). `io.diffFlags`: more options for
 * `git diff`; `io.all`: `.claude` and `specs` too, but the reports; `io.quiet`: no note about hidden edits — for a caller in process
 * (secret-scan.cjs); no command line sets them.
 */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));

  const a = helpAsked(argv) ? { bad: true } : parse(argv);
  if (a.bad) {
    if (a.unknown !== undefined) err(`feature-diff: unknown argument ${a.unknown}\n`);
    err(USAGE);
    return 2;
  }

  const top = repoTop(cwd);
  if (!top) { err('feature-diff: not inside a git work tree\n'); return 3; }

  let scratch;
  try { scratch = tempDir('cohorte-fdiff-'); } catch (e) { err(`feature-diff: cannot create a temporary folder: ${e.code || e.message}\n`); return 3; }
  const st = { outFd: null };
  const done = (code) => {
    if (st.outFd !== null) { try { fs.closeSync(st.outFd); } catch { /* already closed */ } st.outFd = null; }
    try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* cleared at exit */ }
    return code;
  };
  // Anything unforeseen (a full disk, a scratch file that cannot be read back) is exit 3 with its reason — "no diff
  // was computed" — never a stack trace and exit 1, and never an exception thrown at a port that calls main().
  try { return compute(a, top, scratch, st, { out, err, piped: !!io.out, done, more: io.diffFlags || [], excludes: io.all ? ['specs/reports'] : DIGEST_EXCLUDES, quiet: !!io.quiet }); } catch (e) {
    err(`feature-diff: ${e && e.message ? e.message : e}\n`);
    return done(3);
  }
}

function compute(a, top, scratch, st, { out, err, piped, done, more, excludes, quiet }) {
  let outRel = '';
  /** The answer, to the --out file when there is one, else to stdout. */
  const answer = (text) => { if (st.outFd !== null) fs.writeSync(st.outFd, text); else out(text); };

  if (a.out) {
    const o = outRelative(top, a.out);
    if (o.refuse) { err(o.refuse); return done(2); }
    outRel = o.rel;
    const file = path.join(top, ...outRel.split('/'));
    let link = false;
    try { link = fs.lstatSync(file).isSymbolicLink(); } catch { /* not there yet */ }
    if (link) { err('feature-diff: --out is a symlink\n'); return done(2); }
    // Checked before the folders are made (the .sh made them first, so a link in specs/reports got folders created
    // wherever it led) and again after, on the folder that will hold the file.
    const outside = () => { err('feature-diff: specs/reports leads outside this checkout\n'); return done(2); };
    if (!outFolderInside(top, path.dirname(file), true)) return outside();
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) { err(`feature-diff: cannot create ${path.posix.dirname(outRel)}: ${e.code || e.message}\n`); return done(3); }
    if (!outFolderInside(top, path.dirname(file))) return outside();
    // Opened now, as the .sh redirected now: a run that fails further down leaves an empty file, never an old answer.
    try {
      const c = fs.constants;
      st.outFd = fs.openSync(file, c.O_WRONLY | c.O_CREAT | c.O_TRUNC | (c.O_NOFOLLOW || 0), 0o666);
    } catch (e) { err(`feature-diff: cannot write ${outRel}: ${e.code || e.message}\n`); return done(3); }
  }

  let base;
  if (a.def) {
    base = mergeBase(top, a.def);
    if (!base) { err(`feature-diff: no merge-base between HEAD and ${a.def} (nor origin/${a.def})\n`); return done(3); }
  } else {
    const r = git(['rev-parse', '--verify', '-q', `${a.base}^{commit}`], { cwd: top });
    if (r.status !== 0 || !r.stdout) { err(`feature-diff: base ${a.base} is not a commit in this repo\n`); return done(3); }
    base = r.stdout;
  }

  if (a.mode === '--base-only') {
    answer(`${base}\n`);
    if (outRel) out(`${outRel}\n`);
    return done(0);
  }

  // A path INSIDE a fresh temp folder: a 0-byte file is a corrupt index to git.
  const idx = path.join(scratch, 'index');
  const failed = seedIndex(top, idx, { hidden: a.mode === '--digest', excludes });
  if (failed) { if (failed.message) err(failed.message); return done(failed.code); }
  if (a.mode !== '--digest' && !quiet) {
    const names = hiddenEdits(top) || [];
    if (names.length) err(`feature-diff: note — changed, but git was told not to look at it (assume-unchanged, skip-worktree), so not in this diff: ${listNames(names)}\n`);
  }

  const pathspecs = [...(a.paths.length ? a.paths : ['.']), ...excludes.map((e) => `:(exclude)${e}`)];
  const args = ['-c', 'core.quotepath=off', 'diff', '--cached', '--no-color', '--no-ext-diff', ...DIFF_FLAGS[a.mode], ...more, base, '--', ...pathspecs];
  // Where git writes: the --out file, this process's own stdout, or a scratch file (to hash, or to hand to io.out).
  const direct = a.mode !== '--digest' && (st.outFd !== null || !piped);
  const patchFile = path.join(scratch, 'patch');
  let target = st.outFd !== null ? st.outFd : 1;
  if (!direct) target = fs.openSync(patchFile, 'w');
  const r = git(args, { cwd: top, env: { GIT_INDEX_FILE: idx }, stdout: target, raw: true });
  if (!direct) fs.closeSync(target);
  if (r.stderr) err(r.stderr);

  if (a.mode === '--digest') {
    if (r.status !== 0) return done(3);
    answer(`${sha16(patchFile)}\n`);
  } else if (!direct) {
    out(fs.readFileSync(patchFile));
  }
  if (r.status === 0 && outRel) {
    const file = path.join(top, ...outRel.split('/'));
    fs.closeSync(st.outFd); st.outFd = null;
    out(`${outRel} · ${lineCount(file)} lines\n`);
  }
  return done(r.status);
}

module.exports = { main };
// runMain (lib/entry.cjs): no process.exit() after writing (on Windows it can cut what was just written to a pipe),
// a closed stdout/stderr is not a crash, an uncaught exception is one line (exit 3: nothing was computed), and an
// interrupt removes the scratch folder on the way out.
if (require.main === module) runMain(main, { name: 'feature-diff', crashCode: 3 });
