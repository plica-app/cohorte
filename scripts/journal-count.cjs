#!/usr/bin/env node
'use strict';
// journal-count.cjs — count the learning journal's motifs, for /cohorte-learn.
// The Node port of journal-count.sh: the same on macOS, Linux and Windows.
//
//   node journal-count.cjs <file-or-dir>...
//
// Reads every journal entry (`## <feature>-<R1|CI1|H1|D1…>` heading, then `- motif:`, `- severity:`,
// `- existing rule:` lines — format in <core>/pipeline/schema/learning.md) in the files given, and in the `*.md`
// files directly inside each directory given (the local journal `specs/journal/` — `.claude/journal/` before
// 1.5.2, still read — and the committed history `specs/_journal/`). A path that does not exist is skipped: an empty
// journal is a normal state.
//
// Prints, one line per motif, sorted by distinct features then entries (both descending), then by motif:
//   motif <TAB> <motif> <TAB> features=<n> <TAB> entries=<n> <TAB> blocking=<n> <TAB> candidate=yes|no <TAB> violated=<ids|->
// then one line per convention cited as violated despite existing (an ineffective rule), sorted by distinct
// features (descending) then by id:
//   rule <TAB> <id> <TAB> features=<n> <TAB> entries=<n>
// A motif is a candidate when it spans >= 2 features, or when one of its entries is blocking.
// The feature of an entry is its heading id minus the last `-<letters><digits>` segment.
// Exit 0 always (2 on a usage error); the judgment (synonyms, rejected rules) stays with /cohorte-learn.
//
// There is no option: every argument is a path, whatever it looks like — except `-h` / `--help` as the first one,
// which print the usage and exit 2, as in every port.
//
// Differences from the .sh, on purpose:
//   - a journal saved with CRLF line ends is read as the same journal. The .sh kept the `\r` at the end of every
//     value: `blocking\r` was not blocking, `none\r` was counted as a violated rule called "none", an id kept its
//     `-R1\r` so every entry was its own feature, and the `\r` was printed in the middle of the report's lines.
//   - `violated=` never starts with a comma. Under mawk (the awk of Debian and Ubuntu) the .sh printed
//     `violated=,BACKEND-002`: mawk creates the array cell before it tests `(motif in violated)`.
//   - a BOM at the top of a file no longer hides a heading on its first line.
//   - ties are ordered by the bytes of the motif / rule id, and the `*.md` of a directory are read in the byte
//     order of their names, on every machine. The .sh left both to `sort` and to the shell's glob, which follow
//     the locale (LC_COLLATE): the same journal could print in two orders on two machines.
//   - the motif is case-folded by Unicode rules everywhere (`Évènement` = `évènement`). awk's tolower() is
//     ASCII-only or locale-aware depending on which awk the machine has.
//   - a file whose name holds a line break is read; the .sh cut its list of files on line breaks.
//   - counts beyond 999999 keep their order (the .sh's `%06d` sort key did not).
//   - a journal saved as UTF-16 with its byte-order mark (Windows PowerShell's `>`, old Notepad) is read as the same
//     journal; the .sh, and a UTF-8 reading, found no entry in it.
//   - `-h` / `--help` as the first argument: the usage, exit 2 (the .sh read it as a path that does not exist: exit 0).
//   - on Windows an argument that is a device name (`nul`, `con.md`) is skipped with a line on stderr.
// One limit, as before: a journal is read as UTF-8. Bytes that are not UTF-8 (a file saved in Latin-1, or in UTF-16
// without a byte-order mark) come out as U+FFFD where the .sh passed them through untouched.

const fs = require('fs');
const path = require('path');
const { readText, deviceInPath, helpAsked, byteOrder: bytes, runMain } = require('./lib/index.cjs');

const USAGE = 'usage: journal-count.cjs <file-or-dir>...\n';

const stat = (p) => { try { return fs.statSync(p); } catch { return null; } }; // follows symlinks, as `[ -f ]` / `[ -d ]`
const rtrim = (s) => s.replace(/[ \t]+$/, '');

/** The files to read, in order: each file given, and the `*.md` regular files directly inside each directory. */
function journalFiles(args, cwd) {
  const files = [];
  for (const arg of args) {
    if (arg === '') continue;
    const p = path.resolve(cwd, arg);
    const st = stat(p);
    if (!st) continue;
    if (st.isDirectory()) {
      let names;
      try { names = fs.readdirSync(p); } catch { continue; }
      // `*.md` as the shell globs it: not a dot-file, the extension as written.
      for (const name of names.filter((n) => !n.startsWith('.') && n.endsWith('.md')).sort(bytes)) {
        const f = path.join(p, name);
        if (stat(f)?.isFile()) files.push(f);
      }
    } else if (st.isFile()) files.push(p);
  }
  return files;
}

/** Counts the entries of the given journal texts. Returns { motifs: Map, rules: Map }, in first-seen order. */
function count(texts) {
  const motifs = new Map(); // motif → { features: Set, entries, blocking, violated: [] }
  const rules = new Map();  // rule id → { features: Set, entries }
  const value = (line) => rtrim(line.replace(/^- [a-z ]+:[ \t]*/, ''));

  for (const text of texts) {
    let id = ''; let motif = ''; let sev = ''; let rule = '';
    const flush = () => {
      if (id === '' || motif === '') return;
      const key = motif.toLowerCase();
      const feat = id.replace(/-[A-Za-z]+[0-9]+$/, '');
      let m = motifs.get(key);
      if (!m) motifs.set(key, m = { features: new Set(), entries: 0, blocking: 0, violated: [] });
      m.entries++;
      m.features.add(feat);
      if (sev.toLowerCase() === 'blocking') m.blocking++;
      if (rule !== '' && rule.toLowerCase() !== 'none') {
        for (const part of rule.split(/[ ,]+/)) {
          if (part === '') continue;
          let r = rules.get(part);
          if (!r) rules.set(part, r = { features: new Set(), entries: 0 });
          r.entries++;
          r.features.add(feat);
          if (!m.violated.includes(part)) m.violated.push(part);
        }
      }
      motif = '';
    };
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop(); // the text after the last line break is not a line
    for (const line of lines) {
      if (line.startsWith('## ')) { flush(); id = rtrim(line.slice(3)); motif = ''; sev = ''; rule = ''; continue; }
      if (id === '') continue;
      if (line.startsWith('- motif:')) motif = value(line);
      else if (line.startsWith('- severity:')) sev = value(line);
      else if (line.startsWith('- existing rule:')) rule = value(line);
    }
    flush();
  }
  return { motifs, rules };
}

/** The report, as the text the .sh prints. */
function report({ motifs, rules }) {
  const out = [];
  const ms = [...motifs].map(([name, m]) => ({ name, nf: m.features.size, ...m }));
  ms.sort((a, b) => b.nf - a.nf || b.entries - a.entries || bytes(`${a.name}\t`, `${b.name}\t`));
  for (const m of ms) {
    const cand = m.nf >= 2 || m.blocking > 0 ? 'yes' : 'no';
    out.push(`motif\t${m.name}\tfeatures=${m.nf}\tentries=${m.entries}\tblocking=${m.blocking}\tcandidate=${cand}\tviolated=${m.violated.length ? m.violated.join(',') : '-'}\n`);
  }
  const rs = [...rules].map(([id, r]) => ({ id, nf: r.features.size, entries: r.entries }));
  rs.sort((a, b) => b.nf - a.nf || bytes(`${a.id}\t`, `${b.id}\t`));
  for (const r of rs) out.push(`rule\t${r.id}\tfeatures=${r.nf}\tentries=${r.entries}\n`);
  return out.join('');
}

/** Runs the command; returns the exit code. `io`: { cwd, out(text), err(text) } — injectable for tests. */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));

  if (argv.length === 0 || helpAsked(argv)) { err(USAGE); return 2; }

  // On Windows `nul`, `con.md`… are devices, not journals: reading the console would wait for the keyboard.
  const named = argv.filter((a) => {
    const device = deviceInPath(a);
    if (device) err(`journal-count: skipped ${a} — ${device}\n`);
    return !device;
  });
  const texts = [];
  for (const f of journalFiles(named, cwd)) {
    const text = readText(f); // a BOM dropped, CRLF read as LF, UTF-16 with its BOM decoded; a file that cannot be read counts for nothing
    if (text !== null) texts.push(text);
  }
  const text = report(count(texts));
  if (text) out(text);
  return 0;
}

module.exports = { main, count, report, journalFiles };
// runMain (lib/entry.cjs): no process.exit() after writing; a reader that leaves early (`… | head -1`, a closed pipe)
// is not an error — the .sh ended 0 there too, awk and sort dying quietly behind its `exit 0`.
if (require.main === module) runMain(main, { name: 'journal-count' });
