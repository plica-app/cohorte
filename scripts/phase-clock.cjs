#!/usr/bin/env node
'use strict';
// phase-clock.cjs — a phase's wall-clock start and its metrics line, as ONE plain command each.
// The Node port of phase-clock.sh: the same on macOS, Linux and Windows.
//
//   node phase-clock.cjs start   <feature-id> <phase>
//   node phase-clock.cjs metrics <feature-id> <phase> <surface>=<result> … [--tokens <n>] [--since <epoch>]
//   node phase-clock.cjs seal    <feature-id>
//   node phase-clock.cjs fingerprint ['<blocking item>' ...]
//   node phase-clock.cjs clear   <feature-id>
//   node phase-clock.cjs now
//
// `start` writes the current epoch to specs/reports/<feature-id>.<phase>.start (creating
// specs/reports/) and prints it. `metrics` appends ONE line to the MAIN checkout's
// .claude/pipeline-metrics.jsonl —
//   {"ts":"<ISO>","feature":"<id>","phase":"<phase>","seconds":<now - start>,"surfaces":<json>}
// — and prints it. No start file ⇒ `seconds` is null (an unknown duration, never a made-up 0). `--since` gives the
// start in place of the file (anything but a number: unknown); `--tokens` adds `"tokens":<n>`. The surfaces may also be
// one JSON object, as in the .sh — a form PowerShell 5.1 breaks: it takes the double quotes out of a program's argument.
//
// `seal` completes specs/reports/<feature-id>.verdict.json, just written: its `ts`, and its `fingerprint` when it has
// `blocking_items`. `now` prints the date `ts` holds. Both are for a caller with no clock and no sha256 of its own.
// `clear` empties the report buffer of a merged feature — specs/reports/<feature-id>.*, the files of its .verify/ folder
// and <feature-id>-brainstorm.md, nothing else — and prints how many files went: no glob and no `rm` two shells read alike.
//
// Why a script: the commands used to tell the lead to "note the epoch in the same Bash call" and to build the
// metrics line inline. Compound calls like those trigger a permission prompt every time, and the epoch lived in
// shared temp paths that two worktrees overwrote for each other. The start file lives under the feature's own
// specs/reports/, which is per checkout and gitignored.
//
// `fingerprint` prints verdict.json's `fingerprint`: the first 16 hex chars of sha256 over the items, sorted
// bytewise, one per line — and an empty line for an empty list. /cohorte-review used to spell it as
// `printf … | LC_ALL=C sort | sha256sum | cut -c1-16`: a compound call an unattended stage may not run, of
// programs Windows does not have.
//
// Exit codes: 0 ok · 2 usage (unknown mode, feature id not a slug or not a file name Windows can hold, phase not a
// word, surfaces neither pairs nor a JSON object, no verdict.json to seal).
//
// Differences from the .sh, on purpose:
//   - surfaces must PARSE as a JSON object. The .sh only looked for `{…}` and appended whatever was between the
//     braces: `{backend:ok}` (what a Windows shell leaves of '{"backend":"ok"}') became a line no reader can parse.
//   - surfaces given on several lines is written on one: the sink is one JSON value per line.
//   - a feature id Windows cannot hold as a file name (`nul`, `con.x`, `aux`, `com1`, a final dot) is refused on
//     every OS, exit 2: it names specs/<id>.md and specs/reports/<id>.<phase>.start in a checkout that is shared.
//   - an interrupt ends with 130 / 143 / 129 (lib/entry.cjs), as every port.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appendLine, writeText, readText, mainCheckout, badFileName, byteOrder, runMain } = require('./lib/index.cjs');

const USAGE = "usage: phase-clock.cjs start <feature-id> <phase>\n       phase-clock.cjs metrics <feature-id> <phase> <surface>=<result> … | '<surfaces-json>' [--tokens <n>] [--since <epoch>]\n"
  + "       phase-clock.cjs seal <feature-id> | clear <feature-id> | fingerprint ['<blocking item>' ...] | now\n";

/** The first 16 hex chars of sha256 over the items, sorted bytewise, one per line · '' for none. */
function fingerprint(items) {
  if (!items.length) return '';
  // an item holding a line break is several lines, as `printf '%s\n' … | sort` made of it
  const lines = items.join('\n').split('\n').sort(byteOrder);
  return crypto.createHash('sha256').update(`${lines.join('\n')}\n`).digest('hex').slice(0, 16);
}

/** `backend=ok "web app=SHIP:3"` → the surfaces object, null when a word is not `<surface>=<result>`. */
function pairs(words) {
  const at = words.map((w) => w.indexOf('='));
  return words.length && at.every((i, k) => i > 0 && words[k][0] !== '{') ? Object.fromEntries(words.map((w, k) => [w.slice(0, at[k]), w.slice(at[k] + 1)])) : null;
}

/** Runs the command; returns the exit code. `io`: { cwd, out(text), err(text), now() } — injectable for tests. */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));
  const now = Math.floor((io.now ? io.now() : Date.now()) / 1000);
  const ts = new Date(now * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  const [mode = '', feature = '', phase = ''] = argv;
  if (mode === 'now') { out(`${ts}\n`); return 0; }
  if (mode === 'fingerprint') { out(`${fingerprint(argv.slice(1))}\n`); return 0; }
  if (!['start', 'metrics', 'seal', 'clear'].includes(mode)) { err(USAGE); return 2; }
  if (!/^[A-Za-z0-9._-]+$/.test(feature)) { err(`phase-clock: feature id must be a slug: '${feature}'\n`); return 2; }
  if (['start', 'metrics'].includes(mode) && !/^[a-z0-9-]+$/.test(phase)) { err(`phase-clock: phase must be a lowercase word: '${phase}'\n`); return 2; }
  // The id names files that are shared across machines (specs/<id>.md, specs/reports/<id>.<phase>.start): one
  // Windows cannot hold is refused on every OS, before the first file is written.
  const unusable = badFileName(feature);
  if (unusable) { err(`phase-clock: feature id cannot name a file: '${feature}' — ${unusable}\n`); return 2; }

  if (mode === 'clear') {
    const reports = path.join(cwd, 'specs', 'reports');
    const verify = `${feature}.verify`;
    const files = (dir, keep) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory() && keep(e.name)).map((e) => path.join(dir, e.name)); } catch { return []; } };
    const all = [...files(path.join(reports, verify), () => true), ...files(reports, (n) => n.startsWith(`${feature}.`) || n === `${feature}-brainstorm.md`)];
    for (const f of all) fs.rmSync(f, { force: true });
    try { fs.rmdirSync(path.join(reports, verify)); } catch { /* absent, or it holds a folder nobody of cohorte's made */ }
    out(`cleared ${all.length} file(s) of ${feature} from specs/reports/\n`);
    return 0;
  }

  if (mode === 'seal') {
    const file = path.join(cwd, 'specs', 'reports', `${feature}.verdict.json`);
    const text = readText(file) || '';
    let verdict = null;
    try { verdict = JSON.parse(text); } catch { /* absent, or not JSON */ }
    if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
      err(`phase-clock: specs/reports/${feature}.verdict.json is not there or is not a JSON object: write it, then seal it\n`);
      return 2;
    }
    verdict.ts = ts;
    if (Array.isArray(verdict.blocking_items)) verdict.fingerprint = fingerprint(verdict.blocking_items.map(String));
    writeText(file, `${JSON.stringify(verdict, null, /\n\s/.test(text.trim()) ? 2 : 0)}\n`);
    out(`${JSON.stringify({ ts, ...(verdict.fingerprint === undefined ? {} : { fingerprint: verdict.fingerprint }) })}\n`);
    return 0;
  }

  const startFile = path.join(cwd, 'specs', 'reports', `${feature}.${phase}.start`);

  if (mode === 'start') {
    writeText(startFile, `${now}\n`);
    out(`${now}\n`);
    return 0;
  }

  const words = argv.slice(3);
  const flag = (name) => { const i = words.indexOf(name); return i < 0 ? undefined : words.splice(i, 2)[1] || ''; };
  const tokens = flag('--tokens');
  const since = flag('--since');
  if (tokens !== undefined && !/^\d+$/.test(tokens)) { err(`phase-clock: --tokens takes a number: '${tokens}'\n`); return 2; }
  const surfaces = words[0] || '';
  let parsed;
  try { parsed = JSON.parse(surfaces); } catch { parsed = undefined; }
  if (parsed === undefined) parsed = pairs(words);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    err("phase-clock: surfaces must be `<surface>=<result>` words, e.g. backend=ok (or a JSON object, e.g. '{\"backend\":\"ok\"}')\n");
    return 2;
  }
  const surfacesText = /^\s*\{/.test(surfaces) && !/[\r\n]/.test(surfaces) ? surfaces.trim() : JSON.stringify(parsed);

  let seconds = null;
  const begin = since === undefined ? (readText(startFile) || '').replace(/[^0-9]/g, '') : /^\d+$/.test(since) ? since : '';
  if (begin) seconds = now - Number(begin);

  // The MAIN checkout's state dir: metrics must accumulate across features, and a feature worktree's .claude dies
  // at teardown. git-common-dir resolves to the main .git from anywhere; outside a repository, the current folder.
  const line = `{"ts":"${ts}","feature":"${feature}","phase":"${phase}","seconds":${seconds},${tokens === undefined ? '' : `"tokens":${Number(tokens)},`}"surfaces":${surfacesText}}`;
  appendLine(path.join(mainCheckout(cwd), '.claude', 'pipeline-metrics.jsonl'), line);
  out(`${line}\n`);
  return 0;
}

module.exports = { main, fingerprint };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line.
if (require.main === module) runMain(main, { name: 'phase-clock' });
