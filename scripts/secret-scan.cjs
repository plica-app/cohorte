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
//      is the merge-base with the default branch, `.claude/` and `specs/` too (they are committed; not specs/reports/) — is written to
//      <checkout>/specs/reports/security-scan.patch (gitignored; outside the stamp digest and the feature diff).
//      No patch (no such branch, no common history, not a git checkout) ⇒ exit 2, the scanner is NOT run: an empty
//      input would pass.
//   2. its added lines (those starting with `+`, as bytes) go to security-scan.patch.added: a feature that REMOVES
//      a secret does not fail. A file git shows as binary has no such lines in a patch: when it is text all the
//      same (`*.py -diff` or `binary` in .gitattributes, UTF-16, a stray NUL) its new lines are read from the file
//      and added; so are those of a file git shows as text although it holds NULs (UTF-16 under `* text diff`, a NUL
//      after its first 8000 bytes). What the patch does not hold is named in a note, never passed over in silence:
//      a file that is not text (an image), a git repository inside this one, a file whose filter stores another text,
//      a changed file git was told not to look at.
//   3. the scanner reads that file on its stdin; what it says goes to this script's stdout and stderr (the preflight
//      report), without the secret itself:
//        gitleaks    stdin --redact --no-banner
//        trufflehog  stdin --fail --no-update --results=verified,unknown,unverified --json     (--fail: exit 183 on a
//                    result; it has no --redact, so its results are read here and said without the value: which
//                    detector, which line. Those it does not hold for live are counted in a note, and are no hit. An
//                    error in its log is no pass: exit 2. It reads the lines without their `+`, which hid a private key)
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
// Exit codes: 0 no secret in what the feature adds · 2 nothing was scanned, or not all (usage, an unknown scanner, the
// scanner is not installed or could not be started, no patch could be computed, trufflehog logged an error) · any other code is the scanner's own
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
const { run, git, tempDir, resolveCommand, repoTop, gitCommonDir, hiddenEdits, sameFile, listNames, runMain, helpAsked } = require('./lib/index.cjs');

const USAGE = 'usage: secret-scan.cjs <gitleaks|trufflehog> (--default <branch> | --base <sha>)\n';
const PATCH = 'specs/reports/security-scan.patch';
/** The arguments each supported scanner takes to read text on stdin and to fail on a finding. */
const SCANNERS = {
  gitleaks: ['stdin', '--redact', '--no-banner'],
  trufflehog: ['stdin', '--fail', '--no-update', '--results=verified,unknown,unverified', '--json'],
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

/** Lines of a patch without their `+`. */
function withoutSign(buf) {
  const parts = [];
  for (let at = 0; at < buf.length;) { const end = buf.indexOf(0x0a, at) + 1 || buf.length; parts.push(buf.subarray(at + 1, end)); at = end; }
  return Buffer.concat(parts);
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

/** Bytes that are text but for their NULs (a part in UTF-16, a stray one), without them · null: more than a few control characters are left. */
function withoutNuls(buf) {
  const out = buf.filter((c) => c !== 0);
  let odd = 0;
  for (const c of out) if ((c < 0x20 && !(c >= 7 && c <= 13) && c !== 0x1b) || c === 0x7f) odd++;
  return odd > 1 && odd > out.length * 0.02 ? null : out;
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

/** A name as a patch writes it (`"b/a\303\251\t.txt"` when it holds a quote, a tab…), without its a/ or b/. */
function patchName(p) {
  let t = p.replace(/\r$/, '').replace(/\t$/, '');
  if (t.startsWith('"')) {
    const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
    const bytes = [];
    for (const m of t.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
      if (m[1]) bytes.push(Buffer.from([parseInt(m[1], 8)]));
      else bytes.push(m[2] ? Buffer.from(m[2] in esc ? [esc[m[2]]] : m[2]) : Buffer.from(m[3]));
    }
    t = Buffer.concat(bytes).toString('utf8');
  }
  return t.replace(/^[ab]\//, '');
}

/** The files of a patch: { part: its bytes, name (null: deleted), was, repo: a git repository, blob: what git stores } */
function patchFiles(patch) {
  const out = []; const mark = Buffer.from('\ndiff --git ');
  for (let at = 0; at < patch.length;) { // (a line of content starts with a sign: never mistaken for a header)
    const next = patch.indexOf(mark, at);
    const part = patch.subarray(at, next === -1 ? patch.length : next + 1);
    at += part.length;
    const cut = part.indexOf('\n@@ ');
    const head = (cut === -1 ? part.subarray(0, 65536) : part.subarray(0, cut + 1)).toString('utf8');
    const side = (re) => { const m = re.exec(head); return m && m[1] !== '/dev/null' ? patchName(m[1]) : null; };
    out.push({ part, name: side(/^\+\+\+ (.*)$/m), was: side(/^--- (.*)$/m),
      repo: /^(?:new file mode 160000|new mode 160000|index \S+ 160000)$/m.test(head), blob: (/^index [0-9a-f]+\.\.([0-9a-f]+)/m.exec(head) || [])[1] || '' });
  }
  return out;
}

/** Reads the files of the feature. → { now(name), before(name): bytes or null, gone(name), close() } */
function reader(top, commit) {
  const scratch = tempDir('cohorte-scan-');
  const at = (name) => path.join(top, ...name.split('/'));
  return {
    now(name) { try { const st = fs.lstatSync(at(name)); return st.isFile() && st.size <= MAX_READ ? fs.readFileSync(at(name)) : null; } catch { return null; } },
    gone(name) { try { fs.lstatSync(at(name)); return false; } catch (e) { return e.code === 'ENOENT' && !name.includes('\ufffd'); } },
    /** The file as the base had it. */
    before(name) {
      const to = path.join(scratch, 'blob');
      const fd = fs.openSync(to, 'w');
      let ok; try { ok = git(['cat-file', 'blob', `${commit}:${name}`], { cwd: top, stdout: fd }).status === 0; } finally { fs.closeSync(fd); }
      return ok && fs.statSync(to).size <= MAX_READ ? fs.readFileSync(to) : null;
    },
    close() { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); },
  };
}
/** The new lines of a file read as text, as a part of a patch · null when it is no text. */
function newText(read, name, was) {
  const now = read.now(name); const text = now && asText(now);
  if (!text) return null;
  const old = was ? read.before(was) : null;
  return Buffer.concat([header(name), newLines(text, old && asText(old))]);
}
const header = (name) => Buffer.from(`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@\n`);

/** The files of the feature that git shows as binary (`list`: --numstat -z -M). → { parts of a text patch of those that are text, unread: the names of the others } */
function binaryFiles(read, list) {
  const parts = []; const unread = [];
  const rows = list.toString('utf8').split('\0');
  for (let i = 0; i < rows.length; i++) {
    const m = /^([-\d]+)\t[-\d]+\t([\s\S]*)$/.exec(rows[i]);
    if (!m) continue;
    const was = m[2] || rows[++i]; const name = m[2] || rows[++i]; // (a rename: its two names follow)
    if (m[1] !== '-') continue;
    const text = newText(read, name, was);
    // (the header alone for a file that is gone: loosened() must know a scanner's config was in it)
    parts.push(text || header(name));
    if (!text && !read.gone(name)) unread.push(name);
  }
  return { parts, unread };
}

/** A part of the patch whose added lines hold a NUL, as text: a scanner finds nothing in `S\0E\0C\0…`. → { part, unread } */
function nulPart(read, { part, name, was }) {
  const text = name && newText(read, name, was);
  if (text) return { part: text };
  const lines = withoutNuls(addedLines(part));
  if (lines) return { part: Buffer.concat([header(name || was), lines]) };
  return MEDIA.test(name) ? { part: header(name), unread: true } : { part, unread: true };
}

/** Names, in one line: with more than five, images and the like are counted by kind. */
function shortList(names) {
  const kinds = new Map(); const said = [];
  for (const n of names) {
    const m = MEDIA.exec(n);
    if (m && names.length > 5) { const k = m[0].toLowerCase(); kinds.set(k, (kinds.get(k) || 0) + 1); } else said.push(n);
  }
  return [...(said.length ? [listNames(said)] : []), ...[...kinds].map(([k, n]) => `${n} ${k}`)].join(', ');
}
const note = (what, names) => (names.length ? `secret-scan: note — ${what}: ${shortList(names)}\n` : '');

/** The files whose filter (`filter=lfs`, git-crypt…) makes git store another text than theirs. → { filter: [name] } */
function filtered(top, files) {
  const named = files.filter((f) => f.name && !f.repo && f.blob);
  if (!named.length) return {};
  const attr = git(['check-attr', '-z', '--stdin', 'filter'], { cwd: top, raw: true, input: named.map((f) => `${f.name}\0`).join('') }).stdout.split('\0');
  const by = new Map();
  for (let i = 0; i + 2 < attr.length; i += 3) if (!['unspecified', 'unset', 'set', ''].includes(attr[i + 2])) by.set(attr[i], attr[i + 2]);
  const some = named.filter((f) => by.has(f.name) && !/[\r\n]/.test(f.name));
  if (!some.length) return {};
  const raw = git(['hash-object', '--no-filters', '--stdin-paths'], { cwd: top, input: some.map((f) => `${f.name}\n`).join('') }).stdout.split('\n');
  const out = {};
  some.forEach((f, k) => { if (!raw[k] || !raw[k].startsWith(f.blob)) (out[by.get(f.name)] ??= []).push(f.name); });
  return out;
}

/** What may be committed and is in no added line. → one note each */
function unseen(top, files) {
  const common = gitCommonDir(top);
  const repos = files.filter((f) => f.repo && f.name).map((f) => f.name)
    .filter((n) => { const c = gitCommonDir(path.join(top, ...n.split('/'))); return !(c && common && sameFile(c, common)); }); // (a worktree of this very repository: scanned on its own branch)
  const kept = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'specs/reports'], { cwd: top, raw: true }).stdout
    .split('\0').filter((n) => n && !n.startsWith(PATCH) && !/(?:^|\/)\.git(?:keep|ignore)$/.test(n));
  return [
    note('a git repository of its own, so its files were not scanned', repos),
    ...Object.entries(filtered(top, files)).map(([k, names]) => note(`git stores another text than the file's (filter=${k}); that one was scanned, not the file's`, names)),
    note('changed, but git was told not to look at it (assume-unchanged, skip-worktree), so not scanned', hiddenEdits(top) || []),
    note('not ignored by git, and not scanned (specs/reports/ belongs in .gitignore)', kept.length ? ['specs/reports'] : []),
  ].join('');
}

// ── trufflehog's results ────────────────────────────────────────────────────────────────────────────────────────
/** `%40` read as `@`, line breaks left as they are: trufflehog gives a URL's password decoded. */
const decoded = (s) => s.replace(/%(?!0[ad])([2-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

/**
 * Hides, in a line of the scanner's log, what comes from a secret: the value, its lines, its parts, its URL-encoded or
 * decoded form, any 8 characters of one in a row — and a long word with a digit in it that was in what it read.
 */
function masker(secrets, scanned) {
  const whole = new Set(); const grams = new Set(); const N = 8;
  for (const v of secrets) {
    let enc = v; try { enc = encodeURIComponent(v); } catch { /* a lone surrogate */ }
    for (const form of [v, decoded(v), enc]) {
      for (const line of form.split(/[\r\n]+/)) {
        for (const w of [line.trim(), ...line.split(/[\s:/@?&=,;"'\\]+/)]) if (w.length > 3) whole.add(w);
        for (let i = 0; i + N <= line.length; i++) grams.add(line.slice(i, i + N));
      }
    }
  }
  return (text) => {
    const l = text.slice(0, 2000); const hide = new Uint8Array(l.length);
    const cover = (from, n) => hide.fill(1, from, from + n);
    for (const w of whole) for (let i = l.indexOf(w); i !== -1; i = l.indexOf(w, i + 1)) cover(i, w.length);
    for (let i = 0; i + N <= l.length; i++) if (grams.has(l.slice(i, i + N))) cover(i, N);
    for (const m of l.matchAll(/[^\s"'`,;()<>]{12,}/g)) if (/\d/.test(m[0]) && scanned.includes(m[0])) cover(m.index, m[0].length);
    let out = '';
    for (let i = 0; i < l.length; i++) if (!hide[i]) out += l[i]; else if (!i || !hide[i - 1]) out += '***';
    return out;
  };
}

/** What trufflehog printed (`--json`), without a secret. `scanned`: what it read. → { out, err, live: the results that count, other: lines that are no result, failed: its log holds an error } */
function withoutSecrets(stdout, stderr, scanned) {
  const secrets = new Set(); const out = []; let other = 0; let live = 0; const quiet = new Map();
  const keep = (v) => { if (typeof v === 'string' && v) secrets.add(v); else if (v && typeof v === 'object') Object.values(v).forEach(keep); };
  const lines = (s) => s.split(/\r?\n/).filter((l) => l.trim());
  const json = (l) => { try { const j = JSON.parse(l); return j && typeof j === 'object' ? j : null; } catch { return null; } };
  const text = scanned.toString('utf8'); let plain = null;
  /** Where a result is in what was scanned. → { line, file } */
  const find = (raw) => {
    const first = raw.split(/\r?\n/)[0]; let from = text; let at = first ? text.indexOf(first) : -1;
    if (first && at < 0) { plain ??= decoded(text); from = plain; at = plain.indexOf(decoded(first)); }
    if (at < 0) return { line: 0, file: '' };
    const above = from.slice(0, at).split('\n');
    const head = above.findLast((l) => /^\+?\+\+ b\//.test(l));
    return { line: above.length, file: head ? patchName(head.replace(/^\+*\s/, '')) : '' };
  };
  for (const l of lines(stdout)) {
    const j = json(l);
    if (!j || typeof j.Raw !== 'string') { other++; continue; }
    keep(j.Raw); keep(j.RawV2); keep(j.SecretParts);
    const { line, file } = find(j.Raw); const name = String(j.DetectorName || 'a secret');
    if (j.Verified !== true && !j.VerificationError) { const k = `${name}${file ? ` in ${file}` : ''}`; quiet.set(k, (quiet.get(k) || 0) + 1); continue; }
    live++;
    out.push(`trufflehog: ${name} — ${j.Verified === true ? 'verified: it works' : 'could not be verified'} — ${j.Raw.length} characters${line ? `, line ${line} of ${PATCH}.added` : ''}\n`);
  }
  if (quiet.size) out.push(`trufflehog: note — not counted, look at them: it tried these and they do not work, or it has no way to try them: ${listNames([...quiet].map(([k, n]) => (n > 1 ? `${k} (${n})` : k)))}\n`);
  if (other) out.push(`trufflehog: ${other} line${other > 1 ? 's' : ''} of its output not shown (not a result this script can read, so it may hold a secret)\n`);
  // its log: the message of a line; the rest of one may quote a request, token included
  let failed = false;
  const said = lines(stderr).map((l) => {
    const j = json(l); if (!j) return l;
    if (/^(?:error|d?panic|fatal)/.test(String(j.level))) failed = true;
    return /^(?:info|debug)/.test(String(j.level)) ? '' : `${j.level}: ${j.msg}`;
  }).filter(Boolean);
  const mask = masker(secrets, text);
  return { out: out.join(''), err: said.map((l) => `trufflehog: ${mask(l)}\n`).join(''), live, other, failed };
}

/** What the patch changes about the scan itself. `config`: the file GITLEAKS_CONFIG names, relative to the checkout. → one line each */
function loosened(scanner, patch, config) {
  const files = scanner === 'gitleaks' ? new Set(['.gitleaks.toml', '.gitleaksignore', ...(config ? [config] : [])]) : new Set();
  const inline = scanner === 'gitleaks' ? 'gitleaks:allow' : 'trufflehog:ignore';
  const notes = new Map(); // what → how many lines
  const add = (what) => notes.set(what, (notes.get(what) || 0) + 1);
  let file = ''; let inHunk = false;
  for (const line of patch.toString('utf8').split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; file = ''; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) { // a deleted file has only its old name
      if (/^(?:---|\+\+\+) /.test(line) && !line.endsWith('/dev/null')) {
        const name = patchName(line.slice(4));
        if (name !== file) { file = name; if (files.has(file)) notes.set(`${file} is changed by this feature`, 1); }
      } else if (/^rename from /.test(line) && files.has(patchName(line.slice(12)))) notes.set(`${patchName(line.slice(12))} is renamed by this feature`, 1);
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
  const fdiff = (args, o) => require('./feature-diff.cjs').main([...base, ...args], { cwd: top, err, quiet: true, ...o });
  const write = (o) => fdiff(['--patch', '--out', PATCH], { out: () => {}, diffFlags: ['--no-textconv'], ...o });
  let said = ''; let all = true;
  let fd = write({ all, err: (t) => { said += t; } });
  if (fd !== 0) { // something under specs/ or .claude/ git cannot add (a repository with no commit): the code is scanned all the same
    all = false; fd = write({ all });
    if (fd === 0) err('secret-scan: note — git cannot read all of specs/ and .claude/, so neither was scanned\n');
  } else if (said) err(said);
  if (fd !== 0) {
    try { fs.rmSync(patch, { force: true }); } catch { /* an empty file at most */ }
    err(`secret-scan: the feature's patch could not be computed (feature-diff exit ${fd}) — nothing was scanned\n`);
    return 2;
  }

  // 2. its added lines
  let stdin; const masked = scanner === 'trufflehog';
  try {
    const text = fs.readFileSync(patch);
    const config = env.GITLEAKS_CONFIG ? path.relative(top, path.resolve(top, env.GITLEAKS_CONFIG)).split(path.sep).join('/') : '';
    const files = patchFiles(text);
    let parts = [text]; const unread = [];
    const binary = text.includes('\nGIT binary patch\n');
    if (binary || text.includes(0)) {
      const answer = (args, diffFlags) => { const got = []; return fdiff(args, { all, out: (b) => got.push(Buffer.from(b)), diffFlags }) === 0 ? Buffer.concat(got) : null; };
      const sha = answer(['--base-only'], []); const list = binary && sha ? answer(['--numstat'], ['-z', '-M']) : Buffer.alloc(0);
      if (!sha || !list) { err('secret-scan: the binary files of the feature cannot be listed — nothing was scanned\n'); return 2; }
      const read = reader(top, sha.toString('utf8').trim());
      try {
        const more = binaryFiles(read, list);
        unread.push(...more.unread);
        parts = files.map((f) => {
          if (!f.part.includes(0) || !addedLines(f.part).includes(0)) return f.part;
          const t = nulPart(read, f);
          if (t.unread) unread.push(f.name || f.was);
          return t.part;
        }).concat(more.parts);
      } finally { read.close(); }
    }
    for (const n of loosened(scanner, Buffer.concat(parts), config)) err(n);
    err(note('could not be read as text, so not scanned', unread) + unseen(top, files));
    const lines = Buffer.concat(parts.map(addedLines));
    fs.writeFileSync(added, masked ? withoutSign(lines) : lines);
    stdin = fs.openSync(added, 'r');
  } catch (e) {
    err(`secret-scan: cannot prepare ${PATCH}.added: ${e.code || e.message} — nothing was scanned\n`);
    return 2;
  }

  // 3. the scanner, reading them on stdin; gitleaks (--redact) writes where we write, trufflehog's words are ours to say
  let r;
  try { r = run(exe, SCANNERS[scanner], { cwd: top, fullEnv: env, stdin, ...(masked ? {} : { stdout: 1, stderr: 2 }) }); } finally { fs.closeSync(stdin); }
  let status = r.status;
  if (masked && !r.error) {
    const t = withoutSecrets(r.stdout, r.stderr, fs.readFileSync(added));
    if (t.err) err(t.err);
    // 183 is "results": those it does not hold for live are no hit; one it does is, whatever the status
    if (status === 183 && !t.live && !t.other) status = 0; else if (status === 0 && t.live) status = 183;
    if (status === 0 && t.failed) {
      err('secret-scan: trufflehog logged an error, so its scan may not be complete: not a pass. Run it again; if the error stays, it is trufflehog\'s own to fix\n');
      status = 2;
    }
    out(t.out || (status === 0 ? 'trufflehog: no secret found\n' : ''));
  }
  if (r.error && (r.status === 127 || r.status === 126)) {
    err(`secret-scan: ${scanner} could not be started (${r.error.code || r.error.message}) — nothing was scanned\n`);
    return 2;
  }

  // 4. a pass leaves nothing behind; anything else keeps what the scanner read
  if (status === 0) {
    for (const f of [patch, added]) { try { fs.rmSync(f, { force: true }); } catch { /* gitignored: harmless */ } }
    return 0;
  }
  err(`secret-scan: ${scanner} ${status === r.status ? `exited ${r.status}` : 'did not pass'} — what it read is kept: ${PATCH}.added (its line numbers point there), and ${PATCH} to find the file\n`);
  return status;
}

module.exports = { main, addedLines, asText, newLines, patchFiles, withoutSecrets, loosened, SCANNERS };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line. A crash is exit 2: nothing was scanned.
if (require.main === module) runMain(main, { name: 'secret-scan', crashCode: 2 });
