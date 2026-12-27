#!/usr/bin/env node
'use strict';
// phase-clock.cjs — a phase's wall-clock start and its metrics line, as ONE plain command each.
// The Node port of phase-clock.sh: the same on macOS, Linux and Windows.
//
//   node phase-clock.cjs start   <feature-id> <phase>
//   node phase-clock.cjs metrics <feature-id> <phase> '<surfaces-json>'
//   node phase-clock.cjs fingerprint ['<blocking item>' ...]
//
// `start` writes the current epoch to specs/reports/<feature-id>.<phase>.start (creating
// specs/reports/) and prints it. `metrics` appends ONE line to the MAIN checkout's
// .claude/pipeline-metrics.jsonl —
//   {"ts":"<ISO>","feature":"<id>","phase":"<phase>","seconds":<now - start>,"surfaces":<json>}
// — and prints it. No start file ⇒ `seconds` is null (an unknown duration, never a made-up 0).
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
// word, surfaces not a JSON object).
//
// Differences from the .sh, on purpose:
//   - surfaces must PARSE as a JSON object. The .sh only looked for `{…}` and appended whatever was between the
//     braces: `{backend:ok}` (what a Windows shell leaves of '{"backend":"ok"}') became a line no reader can parse.
//   - surfaces given on several lines is written on one: the sink is one JSON value per line.
//   - a feature id Windows cannot hold as a file name (`nul`, `con.x`, `aux`, `com1`, a final dot) is refused on
//     every OS, exit 2: it names specs/<id>.md and specs/reports/<id>.<phase>.start in a checkout that is shared.
//   - an interrupt ends with 130 / 143 / 129 (lib/entry.cjs), as every port.

const path = require('path');
const crypto = require('crypto');
const { appendLine, writeText, readText, mainCheckout, badFileName, byteOrder, runMain } = require('./lib/index.cjs');

const USAGE = "usage: phase-clock.cjs start <feature-id> <phase>\n       phase-clock.cjs metrics <feature-id> <phase> '<surfaces-json>'\n       phase-clock.cjs fingerprint ['<blocking item>' ...]\n";

/** The first 16 hex chars of sha256 over the items, sorted bytewise, one per line · '' for none. */
function fingerprint(items) {
  if (!items.length) return '';
  // an item holding a line break is several lines, as `printf '%s\n' … | sort` made of it
  const lines = items.join('\n').split('\n').sort(byteOrder);
  return crypto.createHash('sha256').update(`${lines.join('\n')}\n`).digest('hex').slice(0, 16);
}

/** Runs the command; returns the exit code. `io`: { cwd, out(text), err(text), now() } — injectable for tests. */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));
  const now = Math.floor((io.now ? io.now() : Date.now()) / 1000);

  const [mode = '', feature = '', phase = '', surfaces = ''] = argv;
  if (mode === 'fingerprint') { out(`${fingerprint(argv.slice(1))}\n`); return 0; }
  if (mode !== 'start' && mode !== 'metrics') { err(USAGE); return 2; }
  if (!/^[A-Za-z0-9._-]+$/.test(feature)) { err(`phase-clock: feature id must be a slug: '${feature}'\n`); return 2; }
  if (!/^[a-z0-9-]+$/.test(phase)) { err(`phase-clock: phase must be a lowercase word: '${phase}'\n`); return 2; }
  // The id names files that are shared across machines (specs/<id>.md, specs/reports/<id>.<phase>.start): one
  // Windows cannot hold is refused on every OS, before the first file is written.
  const unusable = badFileName(feature);
  if (unusable) { err(`phase-clock: feature id cannot name a file: '${feature}' — ${unusable}\n`); return 2; }

  const startFile = path.join(cwd, 'specs', 'reports', `${feature}.${phase}.start`);

  if (mode === 'start') {
    writeText(startFile, `${now}\n`);
    out(`${now}\n`);
    return 0;
  }

  let parsed;
  try { parsed = JSON.parse(surfaces); } catch { parsed = undefined; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    err("phase-clock: surfaces must be a JSON object, e.g. '{\"backend\":\"ok\"}'\n");
    return 2;
  }
  const surfacesText = /[\r\n]/.test(surfaces) ? JSON.stringify(parsed) : surfaces.trim();

  let seconds = null;
  const begin = (readText(startFile) || '').replace(/[^0-9]/g, '');
  if (begin) seconds = now - Number(begin);
  const ts = new Date(now * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  // The MAIN checkout's state dir: metrics must accumulate across features, and a feature worktree's .claude dies
  // at teardown. git-common-dir resolves to the main .git from anywhere; outside a repository, the current folder.
  const line = `{"ts":"${ts}","feature":"${feature}","phase":"${phase}","seconds":${seconds},"surfaces":${surfacesText}}`;
  appendLine(path.join(mainCheckout(cwd), '.claude', 'pipeline-metrics.jsonl'), line);
  out(`${line}\n`);
  return 0;
}

module.exports = { main, fingerprint };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line.
if (require.main === module) runMain(main, { name: 'phase-clock' });
