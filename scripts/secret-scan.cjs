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
//      a secret does not fail. A file git shows as binary has no such lines in a patch: when it is text all the
//      same (`*.py -diff` or `binary` in .gitattributes, UTF-16, a stray NUL) its new lines are read from the file
//      and added; one that is not text (an image) is named in a note, never passed over in silence.
//   3. the scanner reads that file on its stdin; what it says goes to this script's stdout and stderr (the preflight
//      report), without the secret itself:
//        gitleaks    stdin --redact --no-banner
//        trufflehog  stdin --fail --no-update --results=verified,unknown --json     (--fail: exit 183 on a result;
//                    it has no --redact, so its results are read here and said without the value: which detector,
//                    which line)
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
//   - a file git takes for binary is scanned when it is text (the recipe never saw it), else named.
//   - trufflehog's results are said without the secret (the recipe printed it into the report).
//   - the two files are written at the top of the checkout, whatever subfolder the command runs from.
//   - a stale security-scan.patch(.added) from an earlier hit is replaced, and removed on a pass.
//   - when no patch can be computed nothing is left behind (the recipe left an empty security-scan.patch).
//   - it is ONE command of the shell-less subset the profile's commands are run in on every OS; the recipe needed `;`,
//     `>`, `<` and `||`.

const fs = require('fs');
const path = require('path');
const { run, git, tempDir, resolveCommand, repoTop, runMain, helpAsked } = require('./lib/index.cjs');

const USAGE = 'usage: secret-scan.cjs <gitleaks|trufflehog> (--default <branch> | --base <sha>)\n';
const PATCH = 'specs/reports/security-scan.patch';
/** The arguments each supported scanner takes to read text on stdin and to fail on a finding. */
const SCANNERS = {
  gitleaks: ['stdin', '--redact', '--no-banner'],
  trufflehog: ['stdin', '--fail', '--no-update', '--results=verified,unknown', '--json'],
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

// ── files git shows as binary ───────────────────────────────────────────────────────────────────────────────────
const MAX_READ = 64 * 1024 * 1024;
const MEDIA = /\.(png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|psd|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|webm|wav|ogg|flac|pdf)$/i;

/** The text of `buf` as UTF-8 (or its own 8-bit encoding), NULs taken out · null when it is no text. */
function asText(buf) {
  const swap = (b) => { const c = Buffer.from(b.subarray(0, b.length & ~1)); return c.swap16(); };
  const bom = buf.length < 2 ? 0 : buf.readUInt16BE(0);
  const wide = bom === 0xfffe ? !(buf[2] === 0 && buf[3] === 0) : bom === 0xfeff; // (FF FE 00 00 is UTF-32)
  let nul = [0, 0];
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0) nul[i & 1]++;
  const half = buf.length / 2;
  // UTF-16: by its mark, or by a NUL in most of the odd (LE) or of the even (BE) places and nearly none in the others
  let text = buf;
  if (wide) text = Buffer.from((bom === 0xfffe ? buf : swap(buf)).toString('utf16le'));
  else if (nul[1] > half * 0.7 && nul[0] < half * 0.05) text = Buffer.from(buf.toString('utf16le'));
  else if (nul[0] > half * 0.7 && nul[1] < half * 0.05) text = Buffer.from(swap(buf).toString('utf16le'));
  else if (buf.length >= 4 && (buf.readUInt32BE(0) === 0xfffe0000 || buf.readUInt32BE(0) === 0xfeff)) nul = null; // UTF-32: ASCII is what is left
  let odd = 0; let kept = 0;
  const out = Buffer.allocUnsafe(text.length);
  for (const c of text) {
    if (c === 0) { if (nul) odd++; continue; }
    if ((c < 0x20 && !(c >= 7 && c <= 13) && c !== 0x1b) || c === 0x7f) odd++;
    out[kept++] = c;
  }
  // (compressed or compiled bytes hold more than a tenth of control characters, a text next to none)
  return odd > 1 && odd > text.length * 0.02 ? null : out.subarray(0, kept);
}

/** The lines of `now` that `before` does not hold, as `+` lines. */
function newLines(now, before) {
  const lines = (b) => b.toString('latin1').split(/\r?\n|\r/);
  const had = new Map();
  for (const l of before ? lines(before) : []) had.set(l, (had.get(l) || 0) + 1);
  const out = [];
  for (const l of lines(now)) {
    const n = had.get(l) || 0;
    if (n) had.set(l, n - 1); else if (l) out.push(`+${l}\n`);
  }
  return Buffer.from(out.join(''), 'latin1');
}

/**
 * The files of the feature that git shows as binary. → { patch: a text patch of those that are text, unread: the
 * names of the others } · null when they cannot be listed
 */
function binaryFiles(top, fdiff) {
  const list = fdiff(['--numstat'], ['-z', '-M']);
  const sha = list && fdiff(['--base-only'], []);
  if (!sha) return null;
  const commit = sha.toString('utf8').trim();
  const parts = []; const unread = [];
  const scratch = tempDir('cohorte-scan-');
  /** The file as the base had it, or null. */
  const before = (name) => {
    const to = path.join(scratch, 'blob');
    const fd = fs.openSync(to, 'w');
    let ok; try { ok = git(['cat-file', 'blob', `${commit}:${name}`], { cwd: top, stdout: fd }).status === 0; } finally { fs.closeSync(fd); }
    return ok && fs.statSync(to).size <= MAX_READ ? fs.readFileSync(to) : null;
  };
  try {
    const rows = list.toString('utf8').split('\0');
    for (let i = 0; i < rows.length; i++) {
      const m = /^([-\d]+)\t[-\d]+\t([\s\S]*)$/.exec(rows[i]);
      if (!m) continue;
      const was = m[2] || rows[++i]; const name = m[2] || rows[++i]; // (a rename: its two names follow)
      if (m[1] !== '-') continue;
      const file = path.join(top, ...name.split('/'));
      let text = null; let gone = false;
      try {
        const st = fs.lstatSync(file);
        if (st.isFile() && st.size <= MAX_READ) text = asText(fs.readFileSync(file));
      } catch (e) { gone = e.code === 'ENOENT' && !name.includes('\ufffd'); }
      // (the header alone for a file that is gone: loosened() must know a scanner's config was in it)
      parts.push(Buffer.from(`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@\n`));
      if (text) { const old = before(was); parts.push(newLines(text, old && asText(old))); } else if (!gone) unread.push(name);
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  return { patch: Buffer.concat(parts), unread };
}

/** One line that names what was not read: images and the like counted by kind, the others by name. */
function unreadNote(names) {
  const kinds = new Map(); const said = [];
  for (const n of names) {
    const m = MEDIA.exec(n);
    if (m && names.length > 5) { const k = m[0].toLowerCase(); kinds.set(k, (kinds.get(k) || 0) + 1); } else said.push(n);
  }
  const all = [...said.slice(0, 20), ...(said.length > 20 ? [`${said.length - 20} more`] : []), ...[...kinds].map(([k, n]) => `${n} ${k}`)];
  return `secret-scan: note — could not be read as text, so not scanned: ${all.join(', ')}\n`;
}

// ── trufflehog's results ────────────────────────────────────────────────────────────────────────────────────────
/** What trufflehog printed (`--json`), without a secret. `scanned`: what it read. → { out, err } */
function withoutSecrets(stdout, stderr, scanned) {
  const secrets = new Set(); const out = []; let other = 0;
  const keep = (v) => { if (typeof v === 'string' && v) secrets.add(v); else if (v && typeof v === 'object') Object.values(v).forEach(keep); };
  const lines = (s) => s.split(/\r?\n/).filter((l) => l.trim());
  const json = (l) => { try { const j = JSON.parse(l); return j && typeof j === 'object' ? j : null; } catch { return null; } };
  for (const l of lines(stdout)) {
    const j = json(l);
    if (!j || typeof j.Raw !== 'string') { other++; continue; }
    keep(j.Raw); keep(j.RawV2); keep(j.SecretParts);
    const at = j.Raw ? scanned.indexOf(j.Raw.split(/\r?\n/)[0]) : -1;
    let line = 0;
    if (at >= 0) { line = 1; for (let i = 0; i < at; i++) if (scanned[i] === 10) line++; }
    out.push(`trufflehog: ${String(j.DetectorName || 'a secret')} — ${j.Verified === true ? 'verified: it works' : j.VerificationError ? 'could not be verified' : 'not verified'} — ${j.Raw.length} characters${line ? `, line ${line} of ${PATCH}.added` : ''}\n`);
  }
  if (other) out.push(`trufflehog: ${other} line${other > 1 ? 's' : ''} of its output not shown (not a result this script can read, so it may hold a secret)\n`);
  // its log: the message of a line; the rest of one may quote a request, token included
  const said = lines(stderr).map((l) => { const j = json(l); return !j ? l : /^info/.test(String(j.level)) ? '' : `${j.level}: ${j.msg}`; }).filter(Boolean);
  const mask = (l) => [...secrets].sort((a, b) => b.length - a.length).reduce((s, v) => (v.length > 3 ? s.split(v).join('***') : s), l);
  return { out: out.join(''), err: said.map((l) => `trufflehog: ${mask(l)}\n`).join('') };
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

/** Runs the command; returns the exit code. `io`: { cwd, env, out(text), err(text) } — injectable for tests (gitleaks writes to
 *  this process's own stdout and stderr). */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const env = io.env || process.env;
  const err = io.err || ((s) => process.stderr.write(s));
  const out = io.out || ((s) => process.stdout.write(s));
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
  // (a textconv of the machine's git config would show another text than the file's)
  const fd = require('./feature-diff.cjs').main([...base, '--patch', '--out', PATCH], { cwd: top, out: () => {}, err, diffFlags: ['--no-textconv'] });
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
    let more = { patch: Buffer.alloc(0), unread: [] };
    if (text.includes('\nGIT binary patch\n')) {
      const answer = (args, diffFlags) => { const got = []; return require('./feature-diff.cjs').main([...base, ...args], { cwd: top, out: (b) => got.push(Buffer.from(b)), err, diffFlags }) === 0 ? Buffer.concat(got) : null; };
      more = binaryFiles(top, answer);
      if (!more) { err(`secret-scan: the binary files of the feature cannot be listed — nothing was scanned\n`); return 2; }
    }
    for (const note of loosened(scanner, Buffer.concat([text, more.patch]), config)) err(note);
    if (more.unread.length) err(unreadNote(more.unread));
    fs.writeFileSync(added, Buffer.concat([addedLines(text), addedLines(more.patch)]));
    stdin = fs.openSync(added, 'r');
  } catch (e) {
    err(`secret-scan: cannot prepare ${PATCH}.added: ${e.code || e.message} — nothing was scanned\n`);
    return 2;
  }

  // 3. the scanner, reading them on stdin; gitleaks (--redact) writes where we write, trufflehog's words are ours to say
  let r;
  const masked = scanner === 'trufflehog';
  try { r = run(exe, SCANNERS[scanner], { cwd: top, fullEnv: env, stdin, ...(masked ? {} : { stdout: 1, stderr: 2 }) }); } finally { fs.closeSync(stdin); }
  if (masked && !r.error) {
    const said = withoutSecrets(r.stdout, r.stderr, fs.readFileSync(added));
    if (said.err) err(said.err);
    out(said.out || (r.status === 0 ? 'trufflehog: no secret found\n' : ''));
  }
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

module.exports = { main, addedLines, asText, newLines, withoutSecrets, unreadNote, loosened, SCANNERS };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line. A crash is exit 2: nothing was scanned.
if (require.main === module) runMain(main, { name: 'secret-scan', crashCode: 2 });
