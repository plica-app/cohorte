#!/usr/bin/env node
'use strict';
// secret-scan.cjs — scan what THIS FEATURE adds for secrets, with the scanner the project has (gitleaks or
// trufflehog). One plain command for `commands.security`, the same on macOS, Linux and Windows.
//
//   node secret-scan.cjs <gitleaks|trufflehog> (--default <branch> | --base <sha>)
//
// In a profile:
//   commands:
//     security:
//       - node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default main
//
// It replaces the one-line shell recipe profile/schema/preflight.md documented, which needed `;`, `>`, `||` and
// `<` — a shell, which Windows does not have (preflight.cjs runs this script for that line, word for word):
//
//   P=specs/reports/security-scan.patch; feature-diff.sh --default <branch> --patch > "$P" || exit 2;
//   grep '^+' "$P" > "$P.added"; gitleaks stdin --redact --no-banner < "$P.added" && rm -f "$P" "$P.added"
//
// The same steps, in the same order:
//   1. the feature's patch — feature-diff.cjs --patch, asked in this process: untracked files included, the base
//      is the merge-base with the default branch, `.claude/` and `specs/` left out — is written to
//      <checkout>/specs/reports/security-scan.patch (gitignored; outside the stamp digest and the feature diff).
//      No patch (no such branch, no common history, not a git checkout) ⇒ exit 2, the scanner is NOT run: an empty
//      input would pass.
//   2. its added lines (those starting with `+`, as bytes) go to security-scan.patch.added: a feature that REMOVES
//      a secret does not fail.
//   3. the scanner reads that file on its stdin and prints to this script's stdout and stderr (the preflight report):
//        gitleaks    stdin --redact --no-banner
//        trufflehog  stdin --fail --no-update --results=verified,unknown      (--fail: exit 183 on a result)
//      Exactly those: the scanner's other options are refused (exit 2). This script runs unprompted, and they write
//      files (`--report-path`) or turn a leak green (`--exit-code 0`). Rules of your own go in the scanner's config
//      file at the top of the checkout (`.gitleaks.toml`), which gitleaks reads by itself.
//      Never the scanner's history modes (`gitleaks git`, `trufflehog git`): feature work is uncommitted until
//      /cohorte-ship, and a whole-history scan reports every old leak on every review.
//      What the feature itself changes about the scan — `.gitleaks.toml`, `.gitleaksignore`, the file GITLEAKS_CONFIG
//      names, a line that sets GITLEAKS_CONFIG, an inline `gitleaks:allow` / `trufflehog:ignore` — is said in the
//      report, one line each: it may well be right, but a scan that was told to look away should not pass in silence.
//      A note, never a failure.
//   4. exit 0 ⇒ both files are removed. Anything else ⇒ they are KEPT: the scanner's line numbers point into
//      `.added`; the patch tells which file a line comes from.
//
// Exit codes: 0 no secret in what the feature adds · 2 nothing was scanned (usage, an unknown scanner, the scanner
// is not installed or could not be started, no patch could be computed) · any other code is the scanner's own
// (gitleaks 1, trufflehog 183): a secret, or the scanner failing. A scanner that itself exits 2 reads as "nothing
// was scanned", which is the safe side: the preflight is red either way.
//
// Differences from the shell recipe, on purpose:
//   - the scanner missing from PATH is exit 2 with one line that says so (the recipe: 127 and the shell's message).
//   - the added lines are selected as bytes. `grep '^+'` on a patch holding a NUL or bytes that are no text in the
//     locale printed "Binary file matches" instead of the lines, or skipped them: the scanner then read nothing.
//   - the two files are written at the top of the checkout, whatever subfolder the command runs from.
//   - a stale security-scan.patch(.added) from an earlier hit is replaced, and removed on a pass.
//   - when no patch can be computed nothing is left behind (the recipe left an empty security-scan.patch).
//   - it is ONE command of the shell-less subset the profile's commands are run in on every OS; the recipe needed `;`,
//     `>`, `<` and `||`.

const fs = require('fs');
const path = require('path');
const { run, resolveCommand, repoTop, runMain, helpAsked } = require('./lib/index.cjs');

const USAGE = 'usage: secret-scan.cjs <gitleaks|trufflehog> (--default <branch> | --base <sha>)\n';
const PATCH = 'specs/reports/security-scan.patch';
/** The arguments each supported scanner takes to read text on stdin and to fail on a finding. */
const SCANNERS = {
  gitleaks: ['stdin', '--redact', '--no-banner'],
  trufflehog: ['stdin', '--fail', '--no-update', '--results=verified,unknown'],
};

/** The lines of `buf` that start with `+`, as bytes (what `grep '^+'` keeps of a text). */
function addedLines(buf) {
  const parts = [];
  for (let at = 0; at < buf.length;) {
    let end = buf.indexOf(0x0a, at);
    end = end === -1 ? buf.length : end + 1;
    if (buf[at] === 0x2b) parts.push(buf.subarray(at, end));
    at = end;
  }
  const out = Buffer.concat(parts);
  // a last line without its newline gets one, as grep prints it
  return out.length && out[out.length - 1] !== 0x0a ? Buffer.concat([out, Buffer.from('\n')]) : out;
}

/** What the patch changes about the scan itself. `config`: the file GITLEAKS_CONFIG names, relative to the checkout. → one line each */
function loosened(scanner, patch, config) {
  const files = scanner === 'gitleaks' ? new Set(['.gitleaks.toml', '.gitleaksignore', ...(config ? [config] : [])]) : new Set();
  const inline = scanner === 'gitleaks' ? 'gitleaks:allow' : 'trufflehog:ignore';
  const notes = new Map(); // what → how many lines
  const add = (what) => notes.set(what, (notes.get(what) || 0) + 1);
  let file = ''; let inHunk = false;
  const unquote = (p) => { const t = p.replace(/\t$/, ''); return (t.startsWith('"') ? t.slice(1, -1) : t).replace(/^[ab]\//, ''); };
  for (const line of patch.toString('utf8').split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; file = ''; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) { // a deleted file has only its old name
      if (/^(?:---|\+\+\+) /.test(line) && !line.endsWith('/dev/null')) {
        const name = unquote(line.slice(4).replace(/\r$/, ''));
        if (name !== file) { file = name; if (files.has(file)) notes.set(`${file} is changed by this feature`, 1); }
      } else if (/^rename from /.test(line) && files.has(unquote(line.slice(12)))) notes.set(`${unquote(line.slice(12))} is renamed by this feature`, 1);
      continue;
    }
    if (!line.startsWith('+')) continue;
    if (line.includes(inline)) add(`\`${inline}\` is added in ${file}`);
    if (scanner === 'gitleaks' && line.includes('GITLEAKS_CONFIG')) add(`GITLEAKS_CONFIG is named in ${file}`);
  }
  return [...notes].map(([what, n]) => `secret-scan: note — ${what}${n > 1 ? ` (${n} lines)` : ''}: it changes what this scan can find — check that it is meant\n`);
}

/** Runs the command; returns the exit code. `io`: { cwd, env, out(text), err(text) } — injectable for tests. */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const env = io.env || process.env;
  const err = io.err || ((s) => process.stderr.write(s));
  const usage = (msg) => { if (msg) err(`secret-scan: ${msg}\n`); err(USAGE); return 2; };

  // Arguments, left to right: the first problem wins.
  const [scanner = '', ...rest] = argv;
  if (!scanner || helpAsked(argv)) return usage('');
  if (!Object.hasOwn(SCANNERS, scanner)) return usage(`unknown scanner ${scanner} — gitleaks and trufflehog are supported`);
  let base = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') return usage(`${scanner} takes no other option here — its rules go in its own config file at the top of the checkout`);
    if (a !== '--default' && a !== '--base') return usage(`unknown argument ${a}`);
    if (i + 1 >= rest.length) return usage(`${a} needs a value`);
    if (base) return usage('give --default <branch> or --base <sha>, once');
    base = [a, rest[++i]];
  }
  if (!base) return usage('give --default <branch> or --base <sha>');

  const top = repoTop(cwd);
  if (!top) { err('secret-scan: not inside a git work tree — nothing was scanned\n'); return 2; }
  const patch = path.join(top, ...PATCH.split('/'));
  const added = `${patch}.added`;

  // Before anything is written: a scan that cannot run must not leave a patch behind as if it had.
  const exe = resolveCommand(scanner, { env, cwd: top });
  if (!exe) {
    err(`secret-scan: ${scanner} is not on PATH — install it, or take this scan out of commands.security. Nothing was scanned\n`);
    return 2;
  }

  // 1. the patch, through feature-diff's own --out (it refuses a specs/reports that leads out of the checkout)
  for (const f of [patch, added]) { try { fs.rmSync(f, { force: true }); } catch { /* replaced below, or the write says why */ } }
  const fd = require('./feature-diff.cjs').main([...base, '--patch', '--out', PATCH], { cwd: top, out: () => {}, err });
  if (fd !== 0) {
    try { fs.rmSync(patch, { force: true }); } catch { /* an empty file at most */ }
    err(`secret-scan: the feature's patch could not be computed (feature-diff exit ${fd}) — nothing was scanned\n`);
    return 2;
  }

  // 2. its added lines
  let stdin;
  try {
    const text = fs.readFileSync(patch);
    const config = env.GITLEAKS_CONFIG ? path.relative(top, path.resolve(top, env.GITLEAKS_CONFIG)).split(path.sep).join('/') : '';
    for (const note of loosened(scanner, text, config)) err(note);
    fs.writeFileSync(added, addedLines(text));
    stdin = fs.openSync(added, 'r');
  } catch (e) {
    err(`secret-scan: cannot prepare ${PATCH}.added: ${e.code || e.message} — nothing was scanned\n`);
    return 2;
  }

  // 3. the scanner, reading them on stdin, writing where we write
  let r;
  try { r = run(exe, SCANNERS[scanner], { cwd: top, fullEnv: env, stdin, stdout: 1, stderr: 2 }); } finally { fs.closeSync(stdin); }
  if (r.error && (r.status === 127 || r.status === 126)) {
    err(`secret-scan: ${scanner} could not be started (${r.error.code || r.error.message}) — nothing was scanned\n`);
    return 2;
  }

  // 4. a pass leaves nothing behind; anything else keeps what the scanner read
  if (r.status === 0) {
    for (const f of [patch, added]) { try { fs.rmSync(f, { force: true }); } catch { /* gitignored: harmless */ } }
    return 0;
  }
  err(`secret-scan: ${scanner} exited ${r.status} — what it read is kept: ${PATCH}.added (its line numbers point there), and ${PATCH} to find the file\n`);
  return r.status;
}

module.exports = { main, addedLines, loosened, SCANNERS };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line. A crash is exit 2: nothing was scanned.
if (require.main === module) runMain(main, { name: 'secret-scan', crashCode: 2 });
