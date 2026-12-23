#!/usr/bin/env node
'use strict';
// ship-check.cjs — the conditions of /cohorte-ship, checked from files instead of prose.
// The Node port of ship-check.sh: the same on macOS, Linux and Windows.
//
//   node ship-check.cjs <feature_id> [--json] [--confirmed verify,dod] [--no-stamp]
//
// Run from the feature's checkout (any subfolder). Every condition is read from disk:
//
//   spec         specs/<id>.md exists, its status is not merged/abandoned
//   branch       HEAD is on <prefix><id> (vcs.patch_branch_prefix for `kind: patch`, else
//                vcs.feature_branch_prefix), never the default branch
//   conflicts    no merge in progress, no unmerged file, no `<<<<<<<`/`>>>>>>>` line in a changed file (COH-53)
//   verdict      specs/reports/<id>.verdict.json: verdict SHIP, no `aborted`, `unreviewed` = [],
//                severity.HIGH = severity.MEDIUM = 0
//   stamp        the spec front-matter carries reviewed_base and reviewed_digest
//   freshness    feature-diff --base <reviewed_base> --digest = reviewed_digest (the release note
//                file of release_notes, written after the review, is left out of the recomputation)
//   readiness    specs/reports/<id>.readiness.json: READY or RESERVATIONS
//   preflight    .claude/preflight.ok carries the content digest of this tree (the preflight ran green
//                on exactly this code) — skipped when gate-config.json turns the preflight off
//   rollback     verify-run rollback-check: `migrations: true` needs a filled ## Rollback
//   verify       when the runtime gate is configured: specs/reports/<id>.verify.json is not FAIL; a PASS
//                whose digest is not reviewed_digest, SKIPPED or absent needs `--confirmed verify`
//   dod          every Acceptance criteria / DoD item ticked, or `--confirmed dod`
//
// `--confirmed` records that the HUMAN answered /cohorte-ship's question ("not verified at runtime —
// ship anyway?", "ship with open DoD items?"). It is the lead's to pass, on a yes it heard — never a
// way around a refusal.
//
// On success it writes <checkout>/.claude/ship.ok — `<epoch> <id> <branch> <tree digest>`, the digest
// the preflight computes (`.claude` and `specs` left out) — which the gate (.claude/hooks/cohorte-gate.py)
// checks before a `git push` / `gh pr create` of a branch with a spec: the pushed commit's tree must be
// the tree that passed. Local, gitignored, like preflight.ok. `--no-stamp` checks without writing it.
//
// Exit: 0 every condition holds · 1 a condition fails · 3 only human confirmations are missing (re-run
// with --confirmed after asking) · 2 usage or not a git checkout. `--json` prints
// {"schema":"cohorte.ship-check/1", id, ok, exit, branch, checks:[{name, status, detail}], missing:[…],
// stamp} — status is pass | fail | confirm | skip.
//
// The two scripts it leans on. ship-check.sh ran `sh feature-diff.sh --base … --digest` and
// `sh verify-run.sh rollback-check <spec>`. The port runs their ports, `node feature-diff.cjs …` and
// `node verify-run.cjs rollback-check …`, when they sit beside this file. Where one is not there, the same answer
// is computed here (featureDigest, rollbackCheck below — line for line what the two .sh do), never through a shell.
// Once the three ports ship together those two functions are a fallback nothing reaches; the switch-over may
// delete them.
//
// Differences from the .sh, on purpose:
//   - conflicts: the files to scan are listed with `-z`. The .sh read `git diff --name-only`, where git writes a
//     name holding a non-ASCII character as "caf\303\251.js" in quotes: that path does not exist, so the file was
//     never scanned and its conflict markers shipped. An unmerged file with such a name is now named as it is.
//     The same goes for a name with a quote, a tab, a newline, or a space at either end (the .sh trimmed each line).
//   - a conflict marker on the first line of a file saved with a BOM is seen. (A marker on a CRLF line already was:
//     `$` in a JavaScript /m regex stops before `\r` too.)
//   - a spec saved with a BOM (Windows editors) keeps its front-matter; the .sh read it as a spec with none.
//   - the freshness failure says `feature-diff could not recompute…`, not `feature-diff.sh …`.
//   - a reviewed_base that is no commit is NAMED in the freshness failure; feature-diff.sh had already emptied the
//     variable it printed ("feature-diff: base  is not a commit in this repo").
//   - .claude/ship.ok that cannot be written is a failed check (`stamp-write`, exit 1), not a stack trace.
//   - the built-in digest fails (freshness: fail) when `git diff` itself fails; the .sh pipeline hashed whatever
//     the failed diff had printed and compared that.
//   - ship.ok is written to a temp file and renamed: the gate never reads half a stamp.
//   - the usage line names ship-check.cjs.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { run, git, repoTop, gitCommonDir, treeDigest, readText, readJson, writeText, toLF, tempDir, pick, usable, frontMatter, runMain } = require('./lib/index.cjs');

const SCHEMA = 'cohorte.ship-check/1';
const USAGE = 'usage: ship-check.cjs <feature_id> [--json] [--confirmed verify,dod] [--no-stamp]\n';
const HERE = __dirname;
const DIGEST_EXCLUDES = [':(exclude).claude', ':(exclude)specs'];

/** The arguments, read left to right as the .sh did: the first problem wins. → { id, json, stamp, confirmed } or { error } (a message, or '' for the bare usage). */
function parse(argv) {
  let id = null; let json = false; let stamp = true;
  const confirmed = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--no-stamp') stamp = false;
    else if (a === '--confirmed' || a.startsWith('--confirmed=')) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      if (!v) return { error: '--confirmed needs a list (verify,dod)' };
      for (const c of v.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!['verify', 'dod'].includes(c)) return { error: `--confirmed takes verify and/or dod, not ${c}` };
        confirmed.add(c);
      }
    } else if (a === '-h' || a === '--help') return { error: '' };
    else if (a.startsWith('-')) return { error: `unknown flag ${a}` };
    else if (id === null) id = a;
    else return { error: `unexpected argument ${a}` };
  }
  if (!id) return { error: '' };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return { error: `not a feature id: ${id}` };
  return { id, json, stamp, confirmed };
}

const lastLine = (s) => String(s || '').trim().split('\n').pop();
const sibling = (name) => { const p = path.join(HERE, name); return fs.existsSync(p) ? p : null; };
/** Names from a `-z` listing: exactly as they are on disk, whatever characters they hold. */
const zNames = (cwd, args) => run('git', args, { cwd, env: { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } }).stdout.split('\0').filter(Boolean);

/**
 * What `feature-diff.sh --base <base> --digest -- <pathspec…>` prints: 16 hex chars of sha256 over the binary patch
 * of the whole working tree (untracked files included, through a throwaway index) against `base`, `.claude` and
 * `specs` left out. → { status, stdout, stderr } with feature-diff's exit codes and messages.
 */
function featureDigest(top, base, pathspec = ['.']) {
  const no = (stderr) => ({ status: 3, stdout: '', stderr });
  const rev = git(['rev-parse', '--verify', '-q', `${base}^{commit}`], { cwd: top });
  if (rev.status !== 0 || !rev.stdout) return no(`feature-diff: base ${base} is not a commit in this repo`);
  const dir = tempDir('cohorte-fd-');
  const idx = path.join(dir, 'index'); // a path INSIDE a fresh folder: a 0-byte file is a corrupt index to git
  const env = { GIT_INDEX_FILE: idx };
  try {
    const real = git(['rev-parse', '--git-path', 'index'], { cwd: top });
    const realIdx = real.status === 0 && real.stdout ? path.resolve(top, real.stdout) : null;
    let st = null;
    try { st = realIdx ? fs.statSync(realIdx) : null; } catch { st = null; }
    if (st && st.isFile()) {
      // `cp -p`: the stat cache comes along, and so does the index file's own mtime, which git's racy-entry check
      // compares with. Rounded DOWN to the second: an older index only makes git re-hash more, never trust more.
      try { fs.copyFileSync(realIdx, idx); const t = Math.floor(st.mtimeMs / 1000); fs.utimesSync(idx, t, t); } catch { return no('feature-diff: cannot copy the index'); }
    } else if (git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: top }).status === 0) {
      if (git(['read-tree', 'HEAD'], { cwd: top, env }).status !== 0) return no('');
    } else if (git(['read-tree', '--empty'], { cwd: top, env }).status !== 0) return no('');
    // The WHOLE tree goes into the copy; the pathspec only narrows the diff below.
    if (git(['add', '-A', '--', '.', ...DIGEST_EXCLUDES], { cwd: top, env }).status !== 0) return no('feature-diff: git add into the temporary index failed');
    // The patch is hashed as BYTES (a file in another encoding is not valid UTF-8): git writes it to a file.
    const patch = path.join(dir, 'patch');
    const fd = fs.openSync(patch, 'w');
    let d;
    try {
      d = run('git', ['-c', 'core.quotepath=off', 'diff', '--cached', '--no-color', '--no-ext-diff', '--binary', '--no-renames', rev.stdout, '--', ...pathspec, ...DIGEST_EXCLUDES],
        { cwd: top, env, stdout: fd });
    } finally { fs.closeSync(fd); }
    if (d.status !== 0) return { status: d.status || 3, stdout: '', stderr: d.stderr.trim() };
    const hash = crypto.createHash('sha256');
    const rfd = fs.openSync(patch, 'r');
    try { const buf = Buffer.alloc(1 << 20); for (let n; (n = fs.readSync(rfd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n)); } finally { fs.closeSync(rfd); }
    return { status: 0, stdout: `${hash.digest('hex').slice(0, 16)}\n`, stderr: '' };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* cleared at exit */ }
  }
}

/**
 * What `verify-run.sh rollback-check <spec>` answers: exit 1 when the front-matter says `migrations: true` and
 * `## Rollback` holds nothing to follow. → { status, stdout, stderr } with its messages.
 */
function rollbackCheck(specPath) {
  const text = readText(specPath);
  if (text === null) return { status: 2, stdout: '', stderr: `verify-run: no such spec: ${specPath}\n` };
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines[lines.length - 1] === '') lines.pop();
  // A missing `migrations:` key means false — legacy specs predate the field.
  let migrations = false;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length && lines[i] !== '---'; i++) if (/^migrations:[ \t]*true([ \t]|#|$)/.test(lines[i])) { migrations = true; break; }
  }
  if (!migrations) return { status: 0, stdout: 'rollback: spec declares no migrations — nothing to check\n', stderr: '' };
  // Filled = at least one line in ## Rollback that is not blank, not a `>` note, not a comment, and not a template
  // stub (`- **Label:** …` with nothing but an ellipsis / <placeholder>).
  let inside = false; let filled = 0;
  for (const line of lines) {
    if (/^## /.test(line)) { inside = /^## Rollback[ \t]*$/.test(line); continue; }
    if (!inside || /^[ \t]*$/.test(line) || /^[ \t]*>/.test(line) || /^[ \t]*<!--/.test(line)) continue;
    const l = line.replace(/<!--.*-->/g, '').replace(/^[ \t]*[-*][ \t]*/, '').replace(/^\*\*[^*]*\*\*[ \t]*:?[ \t]*/, '').replace(/[ \t]/g, '');
    if (l === '' || l === '…' || l === '...' || /^<[^>]*>$/.test(l) || l === '`none`' || l === 'none') continue;
    filled += 1;
  }
  if (filled > 0) return { status: 0, stdout: `rollback: filled (${filled} line(s))\n`, stderr: '' };
  return { status: 1, stdout: '', stderr: 'rollback: EMPTY — the spec says `migrations: true` but ## Rollback has nothing to follow\n' };
}

/** Runs the command; returns the exit code. `io`: { cwd, out(text), err(text), now() } — injectable for tests. */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));

  const args = parse(argv);
  if (args.error !== undefined) {
    if (args.error) err(`ship-check: ${args.error}\n`);
    err(USAGE);
    return 2;
  }
  const { id, json, stamp, confirmed } = args;

  const top = repoTop(cwd);
  if (!top) { err('ship-check: not inside a git work tree\n'); return 2; }
  const g = (a, opts = {}) => git(a, { cwd: top, ...opts });
  // The main checkout, as the .sh found it: the folder holding the shared `.git` — else this checkout.
  const common = gitCommonDir(top);
  const mainCo = common && path.basename(common) === '.git' ? path.dirname(common) : top;

  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  // ── the spec and its front-matter ──────────────────────────────────────────
  const specPath = path.join(top, 'specs', `${id}.md`);
  const specText = readText(specPath);
  const fm = frontMatter(specText);
  if (specText === null) add('spec', 'fail', `specs/${id}.md not found in ${top}`);
  else if (['merged', 'abandoned'].includes(fm.status)) add('spec', 'fail', `the spec is ${fm.status} — nothing to ship`);
  else add('spec', 'pass', `specs/${id}.md (status: ${fm.status || 'none'})`);

  // .claude/profile.json only (never the PIPELINE.md block): what the .sh read, in the same order.
  const profile = readJson(path.join(mainCo, '.claude', 'profile.json')) ?? readJson(path.join(top, '.claude', 'profile.json')) ?? null;
  const P = (p, dflt) => pick(profile, p, dflt);

  // ── the branch ─────────────────────────────────────────────────────────────
  const branch = g(['symbolic-ref', '-q', '--short', 'HEAD']).stdout || null;
  const defaultBranch = usable(P('vcs.default_branch')) || 'main';
  const prefix = fm.kind === 'patch' ? (usable(P('vcs.patch_branch_prefix')) || 'fix/') : usable(P('vcs.feature_branch_prefix'));
  if (!branch) add('branch', 'fail', 'HEAD is detached — check out the feature branch');
  else if (branch === defaultBranch || ['main', 'master'].includes(branch)) add('branch', 'fail', `on the default branch \`${branch}\` — a feature ships from its own branch`);
  else if (prefix && branch !== `${prefix}${id}`) add('branch', 'fail', `on \`${branch}\`, expected \`${prefix}${id}\``);
  else if (!prefix && branch.split('/').pop() !== id) add('branch', 'fail', `on \`${branch}\`, which does not name \`${id}\``);
  else add('branch', 'pass', branch);

  // ── conflicts (COH-53) ─────────────────────────────────────────────────────
  // A merge of the default branch that left conflict markers (an autostash pop, a merge still in progress) never
  // ships: git would commit the markers as code. Unmerged index entries, MERGE_HEAD, and any `<<<<<<<`/`>>>>>>>`
  // line in a file the feature changed (committed since the default branch, or not yet) are refused.
  {
    const merging = g(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0;
    const unmerged = zNames(top, ['diff', '--name-only', '-z', '--diff-filter=U']);
    let mb = '';
    for (const ref of [`origin/${defaultBranch}`, defaultBranch]) { const r = g(['merge-base', ref, 'HEAD']); if (r.status === 0 && r.stdout) { mb = r.stdout; break; } }
    const files = new Set([...(mb ? zNames(top, ['diff', '--name-only', '-z', '--diff-filter=AMR', mb]) : zNames(top, ['diff', '--name-only', '-z', 'HEAD'])),
      ...zNames(top, ['ls-files', '-z', '--others', '--exclude-standard']), ...unmerged]);
    const markers = [];
    for (const f of files) {
      if (f.startsWith('specs/reports/')) continue;
      try {
        const p = path.join(top, f); const st = fs.statSync(p);
        if (!st.isFile() || st.size > 5e6) continue;
        const text = fs.readFileSync(p, 'utf8');
        if (!text.includes('\u0000') && /^(<{7}|>{7})( |$)/m.test(toLF(text))) markers.push(f);
      } catch { /* gone */ }
    }
    const bad = [...new Set([...unmerged, ...markers])];
    if (merging || bad.length) add('conflicts', 'fail', `${merging ? 'a merge is still in progress' : 'conflicts are left'}${bad.length ? ` — conflict markers or unmerged files in ${bad.slice(0, 8).join(', ')}${bad.length > 8 ? ' …' : ''}` : ''}: resolve them (/cohorte-fix ${id}), then review again`);
    else add('conflicts', 'pass', 'no merge in progress, no conflict marker');
  }

  // ── the review verdict ─────────────────────────────────────────────────────
  const verdictRel = `specs/reports/${id}.verdict.json`;
  const verdict = readJson(path.join(top, 'specs', 'reports', `${id}.verdict.json`));
  if (verdict === undefined) add('verdict', 'fail', `${verdictRel} is absent — no review ran on this checkout (/cohorte-review ${id})`);
  else if (verdict === null || typeof verdict !== 'object') add('verdict', 'fail', `${verdictRel} is not valid JSON`);
  else {
    const sev = verdict.severity && typeof verdict.severity === 'object' ? verdict.severity : null;
    const why = [];
    if (verdict.id !== undefined && verdict.id !== id) why.push(`it is the verdict of \`${verdict.id}\``);
    if (verdict.aborted) why.push(`the review aborted (${verdict.aborted})`);
    if (verdict.verdict !== 'SHIP') why.push(`verdict is ${JSON.stringify(verdict.verdict)}, not SHIP`);
    if (!Array.isArray(verdict.unreviewed)) why.push('`unreviewed` is missing');
    else if (verdict.unreviewed.length) why.push(`surfaces left unreviewed: ${verdict.unreviewed.join(', ')}`);
    if (!sev) why.push('`severity` is missing');
    else {
      if (Number(sev.HIGH || 0) !== 0) why.push(`${sev.HIGH} HIGH finding(s)`);
      if (Number(sev.MEDIUM || 0) !== 0) why.push(`${sev.MEDIUM} MEDIUM finding(s)`);
    }
    if (why.length) add('verdict', 'fail', `${why.join('; ')} — /cohorte-fix ${id}, then /cohorte-review ${id}`);
    else add('verdict', 'pass', 'SHIP, nothing unreviewed, no HIGH/MEDIUM');
  }

  // The release note /cohorte-ship §2b writes AFTER the review and the preflight: left out of what they certified.
  const noteExcludes = [];
  if (P('release_notes.enabled') === true && usable(P('release_notes.dir'))) {
    const fn = (usable(P('release_notes.filename')) || '<feature_id>.md').replace(/<feature_id>/g, id);
    noteExcludes.push(path.posix.join(P('release_notes.dir').replace(/\\/g, '/'), fn));
  }

  // ── the review stamp and its freshness ─────────────────────────────────────
  const rBase = fm.reviewed_base; const rDigest = fm.reviewed_digest;
  if (!rBase || !rDigest) {
    add('stamp', 'fail', 'the spec carries no reviewed_base/reviewed_digest — the review did not certify this code');
    add('freshness', 'skip', 'no review stamp to compare with');
  } else {
    add('stamp', 'pass', `reviewed_base ${rBase.slice(0, 12)}, reviewed_digest ${rDigest}`);
    const spec = ['.', ...noteExcludes.map((n) => `:(exclude)${n}`)];
    const fd = sibling('feature-diff.cjs');
    const r = fd ? run(process.execPath, [fd, '--base', rBase, '--digest', '--', ...spec], { cwd: top }) : featureDigest(top, rBase, spec);
    const now = (r.stdout || '').trim();
    if (r.status !== 0 || !now) add('freshness', 'fail', `feature-diff could not recompute the digest (exit ${r.status}): ${lastLine(r.stderr)}`);
    else if (now !== rDigest) add('freshness', 'fail', `the code changed since the review (digest ${now}, reviewed ${rDigest}) — the verdict is stale: /cohorte-review ${id}`);
    else add('freshness', 'pass', `digest ${now} = reviewed_digest`);
  }

  // ── readiness ──────────────────────────────────────────────────────────────
  {
    const rd = readJson(path.join(top, 'specs', 'reports', `${id}.readiness.json`));
    if (rd === undefined) add('readiness', 'fail', `specs/reports/${id}.readiness.json is absent — the build's readiness gate never ran (/cohorte-build ${id})`);
    else if (!rd || !['READY', 'RESERVATIONS'].includes(rd.verdict)) add('readiness', 'fail', `readiness verdict ${JSON.stringify(rd && rd.verdict)} — /cohorte-spec ${id}`);
    else add('readiness', 'pass', rd.verdict + (Array.isArray(rd.gaps) && rd.gaps.length ? ` (${rd.gaps.length} reservation(s))` : ''));
  }

  // ── the preflight stamp ────────────────────────────────────────────────────
  // The digest the preflight stamps (and the gate checks): a git tree id, `.claude` and `specs` left out.
  const digestNow = treeDigest(top);
  const gateCfg = readJson(path.join(mainCo, '.claude', 'gate-config.json')) || readJson(path.join(top, '.claude', 'gate-config.json')) || {};
  if (gateCfg.preflight && gateCfg.preflight.enabled === false) add('preflight', 'skip', 'the preflight phase gate is off (gate-config.json)');
  else {
    const stamps = [path.join(top, '.claude', 'preflight.ok'), path.join(mainCo, '.claude', 'preflight.ok')].filter((p, i, a) => a.indexOf(p) === i && fs.existsSync(p));
    const digests = stamps.map((p) => (readText(p) || '').trim().split(/\s+/)[2]).filter(Boolean);
    const preflightNow = noteExcludes.length ? treeDigest(top, { extra: noteExcludes }) : digestNow;
    if (!stamps.length) add('preflight', 'fail', `no .claude/preflight.ok — the preflight never ran green here (/cohorte-review ${id} runs it)`);
    else if (!preflightNow) add('preflight', 'fail', 'the content digest of this tree could not be computed');
    else if (!digests.includes(preflightNow)) add('preflight', 'fail', 'the preflight stamp was made for other code (its digest is not this tree\'s) — re-run /cohorte-review');
    else add('preflight', 'pass', `stamp digest ${preflightNow.slice(0, 12)} = this tree${noteExcludes.length ? ' (release note aside)' : ''}`);
  }

  // ── migrations need a way back ─────────────────────────────────────────────
  if (specText !== null) {
    const vr = sibling('verify-run.cjs');
    const r = vr ? run(process.execPath, [vr, 'rollback-check', specPath], { cwd: top }) : rollbackCheck(specPath);
    if (r.status === 0) add('rollback', 'pass', lastLine(r.stdout) || 'ok');
    else add('rollback', 'fail', `\`migrations: true\` with no filled ## Rollback — /cohorte-spec ${id} (${lastLine(`${r.stdout}${r.stderr}`)})`);
  }

  // ── the runtime gate ───────────────────────────────────────────────────────
  const cmd = (k) => usable(P(`commands.${k}`));
  const verifyOn = P('verify.enabled') !== false && profile !== null
    && (cmd('smoke') || cmd('e2e') || (cmd('dev') && cmd('dev_ready')) || (usable(P('verify.dev_server.command')) && usable(P('verify.dev_server.ready')))
      || (fm.migrations === 'true' && cmd('migrate')));
  if (!verifyOn) add('verify', 'skip', profile === null ? 'no .claude/profile.json — runtime gate not configured' : 'runtime gate not configured');
  else {
    const v = readJson(path.join(top, 'specs', 'reports', `${id}.verify.json`));
    const ask = (why) => add('verify', confirmed.has('verify') ? 'pass' : 'confirm',
      `${why} — not verified at runtime${confirmed.has('verify') ? '; shipping confirmed by the human' : `: ask the human, or /cohorte-verify ${id}`}`);
    if (v && v.verdict === 'FAIL') add('verify', 'fail', `verify.json is FAIL (${(v.checks || []).filter((c) => c.status === 'FAIL').map((c) => c.name).join(', ') || v.reason || 'failed'}) — /cohorte-fix, then /cohorte-review and /cohorte-verify`);
    else if (v === undefined) ask(`specs/reports/${id}.verify.json is absent`);
    else if (!v) ask('verify.json is unreadable');
    else if (v.verdict === 'SKIPPED') ask('verify.json is SKIPPED');
    else if (v.verdict === 'PASS' && v.digest && v.digest === rDigest) add('verify', 'pass', 'PASS on the reviewed code');
    else ask(`verify.json is ${v.verdict} on other code (digest ${v.digest || 'none'})`);
  }

  // ── the DoD ────────────────────────────────────────────────────────────────
  if (specText !== null) {
    const lines = specText.replace(/\r/g, '').split('\n');
    let inside = false; const open = []; let na = 0;
    // COH-43: a forward-only database (no commands.migrate_down / commands.rollback, e.g. D1) has no rollback to
    // prove — its `· runtime: rollback` item is N/A, not an open item the human is asked about
    const forwardOnly = profile !== null && !P('commands.migrate_down', '') && !P('commands.rollback', '');
    for (const l of lines) {
      if (/^#{1,3} /.test(l)) { inside = /acceptance criteria|definition of done|\bdod\b/i.test(l); continue; }
      if (!(inside && /^\s*[-*] \[ \]/.test(l))) continue;
      if (forwardOnly && /·\s*runtime:\s*rollback\b/.test(l)) { na += 1; continue; }
      open.push(l.replace(/^\s*[-*] \[ \]\s*/, '').slice(0, 80));
    }
    if (na) add('rollback-dod', 'skip', 'N/A — the profile has no commands.migrate_down (forward-only database): no rollback to prove');
    if (!open.length) add('dod', 'pass', 'every DoD item is ticked');
    else add('dod', confirmed.has('dod') ? 'pass' : 'confirm', `${open.length} open DoD item(s): ${open.slice(0, 3).join(' · ')}${open.length > 3 ? ' …' : ''}${confirmed.has('dod') ? ' — shipping confirmed by the human' : ' — ask the human'}`);
  }

  // ── verdict, stamp, output ─────────────────────────────────────────────────
  const failed = checks.filter((c) => c.status === 'fail');
  const toConfirm = checks.filter((c) => c.status === 'confirm');
  const ok = !failed.length && !toConfirm.length;
  const exit = failed.length ? 1 : toConfirm.length ? 3 : 0;
  let stampInfo = null;
  const stampPath = path.join(top, '.claude', 'ship.ok');
  if (ok && stamp) {
    if (!digestNow) add('stamp-write', 'fail', 'the tree digest could not be computed — no ship stamp written');
    else {
      const epoch = Math.floor((io.now ? io.now() : Date.now()) / 1000);
      try {
        writeText(stampPath, `${epoch} ${id} ${branch} ${digestNow}\n`);
        stampInfo = { path: stampPath, digest: digestNow };
      } catch (e) {
        add('stamp-write', 'fail', `.claude/ship.ok could not be written (${e.code || e.message}) — no ship stamp written`);
        try { fs.rmSync(stampPath, { force: true }); } catch { /* an older stamp must not stand in for the one that failed */ }
      }
    }
  } else if (!ok) {
    try { fs.rmSync(stampPath, { force: true }); } catch { /* a stale stamp must not survive a failed check */ }
  }
  const finalFailed = checks.filter((c) => c.status === 'fail');
  const finalExit = finalFailed.length ? 1 : exit;
  const missing = checks.filter((c) => c.status === 'fail' || c.status === 'confirm').map((c) => `${c.name}: ${c.detail}`);
  if (json) {
    out(`${JSON.stringify({ schema: SCHEMA, id, ok: finalExit === 0, exit: finalExit, branch, checks, missing, stamp: stampInfo }, null, 2)}\n`);
  } else {
    let text = '';
    for (const c of checks) text += `${{ pass: '✓', fail: '✗', confirm: '?', skip: '·' }[c.status]} ${c.name.padEnd(10)} ${c.detail}\n`;
    text += finalExit === 0 ? `ship-check: OK — ${id} may ship (stamp ${stampInfo ? '.claude/ship.ok' : 'not written'})\n`
      : finalExit === 3 ? `ship-check: CONFIRM — ask the human about: ${toConfirm.map((c) => c.name).join(', ')}; on a yes, re-run with --confirmed ${toConfirm.map((c) => c.name).join(',')}\n`
        : `ship-check: FAIL — ${finalFailed.map((c) => c.name).join(', ')}\n`;
    out(text);
  }
  return finalExit;
}

module.exports = { main, featureDigest, rollbackCheck };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line.
if (require.main === module) runMain(main, { name: 'ship-check' });
