#!/usr/bin/env node
'use strict';
// kanban-move.cjs — move a feature card on an Obsidian Kanban board without loading the board into an agent's
// context (schema/kanban.md "Move a card"). The Node port of kanban-move.sh: the same on macOS, Linux and Windows.
//
//   node kanban-move.cjs <board.md|auto> <feature-id> <column|stage> [options]
//   node kanban-move.cjs --check              resolve only: print the board this project maps to, or why it does not
//
//     --pr <num>        ensure the card line ends with ` — PR #<num>`
//     --title <title>   text to use when the card has to be created
//     --project <name>  profile name to look up in kanban.boards (default: read `name:` from ./PIPELINE.md)
//     --profile <path>  where to read that name from (default: ./PIPELINE.md)
//
// `auto` as the board resolves the board FROM THE CONFIG — vault path, this project's board file, and the
// stage→heading mapping — instead of making the caller do it. This exists because the callers are agents: told only
// "no-op silently if no board", a fresh session (every phase runs after a /clear) concluded "no board is configured"
// without ever opening the config, and the card silently stopped moving mid-pipeline. Resolution is not a judgment
// call, so it is not left to one. When nothing resolves the script says which link is missing on stdout and exits
// 0 — a no-op you can read, never one you infer.
//
// Behavior of the move itself (mirrors the documented manual op):
//   - finds the list item tagged #<feature-id> (plus its indented sub-notes), removes it from its current column,
//     appends it under `## <target-column>`
//   - no card yet ⇒ creates `- [ ] <title|id>  #<id>` in the target column
//   - duplicates ⇒ keeps the first, drops the rest
//   - never touches the front-matter or the trailing `%% kanban:settings %%` block
//
// Exit codes: 0 ok (incl. "kanban not configured" — and, under `auto`, a configured board file that is gone:
// `kanban: board file not found`) · 2 usage, a board that is not Markdown, a board inside the cohorte install ·
// 3 unknown column, or an EXPLICIT <board.md> path that does not exist · 4 the board stayed locked by another move
// for ~30 s (moves are serialized) · 1 the board could not be read or written. A board that resolved but cannot be
// moved is loud; an unconfigured one is quiet — the pipeline never blocks on the board.
//
// Differences from the .sh, on purpose:
//   - the config is read by lib/yaml.js, the parser the engine uses (engine/src/tracker.ts), not by an awk walk. A
//     board key with a space or quotes (`"My App":`) now resolves — the .sh skipped it and said "no board
//     configured" while the engine had found the board. A config that is not readable YAML says so
//     (`kanban: cannot read <config> — board mirror off`, exit 0) where the .sh guessed line by line.
//   - the board path under `auto` is path.join(vault, board), as the engine builds it (native separators; a
//     trailing slash on vault_path no longer shows as `//`).
//   - ONE lock on every OS: an atomic mkdir in the OS temp folder keyed by the board's physical path, whose owner
//     is a pid AND its start time (a recycled pid does not keep a dead lock alive). flock(1), the python3 fcntl
//     fallback and the `<board>.lock` folder are gone; COHORTE_KANBAN_LOCK / COHORTE_KANBAN_NO_FLOCK are ignored.
//     A .sh move and a .cjs move on one board do not exclude each other: do not mix them.
//   - a board that is a symlink is written THROUGH the link (the .sh's `mv` replaced the link by a plain file), and
//     the rewritten board keeps its mode.
//   - the install-folder refusal compares paths the way the disk does (case-insensitive on macOS and Windows), and
//     looks at `.claude` under HOME, USERPROFILE and the OS's home folder, not the home folder alone (the shared
//     lib/files.cjs cohorteInstallOf, the rule verify-run applies to --out).
//   - headings are compared with Unicode case folding (`## PRÊT` is the column `Prêt`); awk folded ASCII only
//     in most locales.
//   - a board with the target heading twice gets the card once (under the first); the .sh wrote it under each.
//   - a BOM at the top of the board no longer hides a heading on line 1, and is kept.
//   - a board that is not valid UTF-8 is moved byte for byte, as awk moved it (its headings then compare with
//     ASCII case folding only).
//   - a board saved as UTF-16 (a byte-order mark FF FE / FE FF: Windows PowerShell's `>`, old Notepad) is refused,
//     exit 2, "save it as UTF-8", not one byte changed. The .sh found no heading in it and answered "column not
//     found" (exit 3). A PIPELINE.md or a config saved that way is read.
//   - on Windows a board named like a device (`nul.md`, `con.md`) is refused, exit 2.
//   - an interrupt while waiting for the lock or moving the card: the move is finished (or not started), the lock
//     released, then the script ends — a synchronous script is never cut half-way (lib/entry.cjs).

const fs = require('fs');
const path = require('path');
const {
  parseArgs, readYamlFile, configPath, yaml, profileBlockText, writeAtomic, isFile, cohorteInstallOf,
  decodeText, textEncoding, deviceInPath, readText, outsideCheckout, sameFile,
  acquireLock, lockPathFor, runMain,
} = require('./lib/index.cjs');

const USAGE = 'usage: kanban-move.cjs <board.md|auto> <feature-id> <column|stage> [--pr <num>] [--title <title>] [--project <name>] [--profile <path>]\n'
  + '       kanban-move.cjs --check [--project <name>] [--profile <path>]\n';

// The pipeline stages and their default headings. A stage key given as the target column is mapped through the
// config (per-board `columns` first, then the global `kanban.columns`) and falls back to these — so a stage key
// works even with an explicit board path and no config at all. Anything not in this list is taken as a literal
// heading, which keeps hand-written columns working.
//
// Two board layouts exist (schema/kanban.md "Layouts"): the `pipeline` one (one column per command: Spec, Ready to
// build, Building…) and the `company` one of the company flow (Discussion, To validate · business, Backlog,
// Framing, In progress…). Every stage key has a candidate per layout, and the move takes the FIRST candidate the
// board actually has — so `/cohorte-build` moves a card to "Building" on a pipeline board and to "In progress" on
// a company board, and neither layout ever exits 3 on a known stage.
const DEFAULT_HEADINGS = {
  ideas: 'Ideas',
  brainstorm: 'Brainstorm|Discussion',
  discussion: 'Discussion|Brainstorm',
  validate: 'To validate · business|Brainstorm',
  backlog: 'Backlog|Ideas',
  spec: 'Spec|Framing',
  ready: 'Ready to build|Framing',
  framing: 'Framing|Spec',
  building: 'Building|In progress',
  review: 'Review|In progress',
  fix: 'Fix|In progress',
  checkpoint: 'To validate · dev|Ship',
  ship: 'Ship|To validate · dev',
  shipped: 'Shipped|PR open',
  pr: 'PR open|Shipped',
  acceptance: 'Acceptance|Shipped',
  done: 'Done|Shipped',
};
const defaultHeading = (stage) => (Object.prototype.hasOwnProperty.call(DEFAULT_HEADINGS, stage) ? DEFAULT_HEADINGS[stage] : '');

const own = (o, k) => (o && typeof o === 'object' && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
/** A config value as the text the .sh worked with: a filled-in scalar, else ''. */
const text = (v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

/**
 * `name:` of the profile's `yaml pipeline-profile` block. Only the block — a `name:` under some other key (a
 * surface, a persona) is not the project name. The fence is found as the .sh found it (spaces around `yaml`
 * tolerated), then the block goes through lib/yaml.js.
 */
function readProjectName(file) {
  let md;
  try { md = decodeText(fs.readFileSync(file)); } catch { return ''; } // UTF-8, or UTF-16 with its byte-order mark
  const text = profileBlockText(md);
  if (text === null) return '';
  try {
    // A string only: `name: 1.0` or `name: 007` is the text on the line (the board key `1.0:` is one too), not
    // the number the parser makes of it.
    const name = own(yaml().parse(text), 'name');
    if (typeof name === 'string' && name.trim()) return name.trim();
  } catch { /* a block the parser cannot read: the line itself, below */ }
  for (const line of text.split('\n')) {
    const m = /^name:[ \t]+(.*)$/.exec(line);
    if (m) return m[1].replace(/[ \t]+#.*$/, '').trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const foldUnicode = (s) => s.toLowerCase();
/** ASCII only — for a board read byte for byte (see `bytes` in main), where a "character" is a byte. */
const foldAscii = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
/** A `## heading` line as it is compared: case folded, the marker and trailing spaces dropped. */
const headingKey = (line, fold = foldUnicode) => fold(line).replace(/^## +/, '').replace(/ +$/, '');

/**
 * The move, on the board's lines. → { lines, found } · null when the board has no such column.
 * A line-for-line port of the awk program of kanban-move.sh.
 */
function moveCard(lines, { id, col, pr, title, fold = foldUnicode, dash = ' — ' }) {
  const n = lines.length;
  const target = fold(col);
  const tag = `#${id}`;
  const del = new Array(n).fill(false);
  const notes = [];
  let card = '';
  let found = false;

  // pass 1: extract the FIRST card block tagged #id; mark every block for removal
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    if (!/^- \[.\] /u.test(l)) continue;
    const p = l.indexOf(tag);
    if (p === -1) continue;
    // word-boundary check: the char after the tag must not extend the id
    const next = l.charAt(p + tag.length);
    if (next !== '' && /[A-Za-z0-9_-]/.test(next)) continue;
    // Capture the sub-notes of the FIRST match only.
    const first = !found;
    if (first) { found = true; card = l; }
    del[i] = true;
    let j = i + 1;
    for (; j < n && /^[ \t]/.test(lines[j]); j++) {
      del[j] = true;
      if (first) notes.push(lines[j]);
    }
    i = j - 1;
  }
  if (!found) card = `- [ ] ${title}  ${tag}`;
  if (pr !== '' && !card.includes('PR #')) card = `${card}${dash}PR #${pr}`;

  // pass 2: emit, skipping removed blocks; append the card at the end of the target column (before the next ##
  // heading / settings block / EOF). Runs of blank lines collapse to one: without this every move netted +1 blank
  // line in the target column.
  const out = [];
  let lastBlank = false;
  const emit = (s) => {
    if (s === '') { if (lastBlank) return; lastBlank = true; } else lastBlank = false;
    out.push(s);
  };
  const putCard = () => { emit(card); for (const s of notes) emit(s); };
  let inTarget = false; let placed = false; let colSeen = false;
  for (let i = 0; i < n; i++) {
    if (del[i]) continue;
    const l = lines[i];
    const atHeading = l.startsWith('## ');
    const atSettings = l.startsWith('%% kanban:settings');
    if (inTarget && (atHeading || atSettings)) {
      putCard();
      emit('');
      inTarget = false; placed = true;
    }
    if (atHeading && headingKey(l, fold) === target) {
      colSeen = true;
      if (!placed) inTarget = true; // a second heading of the same name does not get a second card
    }
    emit(l);
  }
  if (inTarget && !placed) putCard();
  return colSeen ? { lines: out, found } : null;
}

/**
 * Runs the command; returns the exit code.
 * `io`: { cwd, env, out(text), err(text), lockTimeoutMs, temp (the temp folders) } — injectable for tests.
 */
function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const env = io.env || process.env;
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));
  const at = (p) => path.resolve(cwd, p);

  let checkOnly = false;
  let board; let id = ''; let col = ''; let rest;
  if (argv[0] === '--check') { checkOnly = true; board = 'auto'; rest = argv.slice(1); } else {
    if (argv.length < 3) { err(USAGE); return 2; }
    [board, id, col] = argv;
    rest = argv.slice(3);
  }
  const a = parseArgs(rest, { value: ['--pr', '--title', '--project', '--profile'], positionals: false });
  if (!a.ok) {
    // A flag with no value is a usage error (2) like every other one.
    err(a.error.kind === 'missing-value' ? `error: ${a.error.flag} needs a value\n` : `error: unknown flag ${a.error.flag}\n`);
    err(USAGE);
    return 2;
  }
  const pr = a.opts['--pr'] || '';
  const title = a.opts['--title'] || id;
  let project = a.opts['--project'] || '';
  const profile = a.opts['--profile'] === undefined ? 'PIPELINE.md' : a.opts['--profile'];

  // One config per human: `<CLAUDE_CONFIG_DIR or ~/.claude>/cohorte.config.yaml`. COHORTE_CONFIG overrides it.
  const CONFIG = configPath(env);
  const off = (why) => { out(`kanban: ${why}\n`); return 0; };

  const auto = board === 'auto';
  const stage = defaultHeading(col) !== '';
  // A board named by its path and outside this checkout: a file that says it is a Kanban board, or the one the human's
  // config gives this project. Any other note with a `## heading` (a CLAUDE.md, a shell-notes.md) would get a line of the caller's.
  const foreign = !auto && isFile(at(board)) && outsideCheckout(at(board), cwd, io.temp) !== null && !/^---\n(?:(?!---).*\n)*?kanban-plugin:/.test(readText(at(board)) || '');
  let cfg; // undefined: no file · null: not readable YAML · an object
  if (auto || stage || foreign) {
    if (!project && profile) project = readProjectName(at(profile));
    cfg = isFile(at(CONFIG)) ? readYamlFile(at(CONFIG)) || null : undefined; // null: not a YAML mapping (a list is not a config)
  }
  const kanban = own(cfg, 'kanban');
  const mine = project ? own(own(kanban, 'boards'), project) : undefined;
  const rel = text(own(mine, 'board'));
  const vault = text(own(own(cfg, 'obsidian'), 'vault_path'));

  // ── resolve the board ────────────────────────────────────────────────────────────────────────────────────────
  if (auto) {
    if (cfg === undefined) return off(`no config at ${CONFIG} — board mirror off`);
    if (cfg === null) return off(`cannot read ${CONFIG} (not valid YAML) — board mirror off`);
    if (text(own(cfg, 'enabled')) === 'false') return off(`cohorte capabilities disabled (enabled: false in ${CONFIG})`);
    if (text(own(kanban, 'enabled')) === 'false') return off(`disabled in ${CONFIG} (kanban.enabled: false)`);
    if (!project) return off(`no project name in ${profile} — cannot resolve a board`);
    if (!rel) return off(`no board configured for project "${project}" in ${CONFIG}`);
    if (!vault) return off(`obsidian.vault_path not set in ${CONFIG}`);
    board = path.join(vault, rel);
    if (!isFile(at(board))) return off(`board file not found: ${board}`);
    if (checkOnly) { out(`kanban: project "${project}" -> ${board}\n`); return 0; }
  }

  // ── resolve the column ───────────────────────────────────────────────────────────────────────────────────────
  // A stage key becomes a heading; a literal heading passes through untouched. Candidates, best first: the
  // configured heading (per-board, then global), then the layout defaults.
  if (stage) {
    const heading = text(own(own(mine, 'columns'), col)) || text(own(own(kanban, 'columns'), col));
    col = (heading ? `${heading}|` : '') + defaultHeading(col);
  }

  // On Windows `nul.md`, `con.md`… are devices in every folder: the card would be written into nothing.
  const device = deviceInPath(board);
  if (device) { err(`error: the board cannot be ${board} — ${device}\n`); return 2; }
  const file = at(board);
  if (!isFile(file)) { err(`error: board not found: ${board}\n`); return 3; }

  // This script runs unprompted (the allowlisted <core>/pipeline/scripts/) and rewrites its board in place, so the
  // board is never a file of the machine-wide install — the core every project runs, the flow's state, the global
  // cohorte-* commands/agents/workflows — whatever path or config named it, through a symlink too. A board is a
  // Markdown note.
  if (!/\.(md|MD|markdown)$/.test(board)) { err(`error: the board must be a Markdown file (.md): ${board}\n`); return 2; }
  const install = cohorteInstallOf(file, env);
  if (install) {
    err(install.core
      ? `error: refusing to move a card in ${board} — it is inside the cohorte install (${install.dir})\n`
      : `error: refusing to move a card in ${board} — it is a cohorte install file\n`);
    return 2;
  }

  if (foreign && !(rel && vault && sameFile(file, at(path.join(vault, rel))))) {
    err(`error: ${board} is outside this checkout and is no Kanban board (no \`kanban-plugin:\` in its front matter), nor the one ${CONFIG} gives ${project ? `project "${project}"` : 'this project'} — nothing was changed\n`);
    return 2;
  }

  // Serialize the read-modify-write: parallel worktrees (/cohorte-fleet, the loop workflow) move cards on ONE
  // board, and two concurrent rewrites used to lose one of the moves. The lock folder lives in the OS temp folder,
  // keyed by the board's physical path (`./Tasks.md`, an absolute path and a symlinked vault serialize together),
  // never next to the board in the human's vault. A holder that died is recognised by its pid and start time.
  const lockDir = lockPathFor('kanban', file);
  let lock;
  try { lock = acquireLock(lockDir, { timeoutMs: io.lockTimeoutMs === undefined ? 30000 : io.lockTimeoutMs }); } catch (e) {
    // the temp folder is missing or not writable: said in one line, not as a stack trace
    err(`error: cannot lock the board ${board} (${lockDir}): ${e.message}\n`);
    return 1;
  }
  if (!lock) { err(`error: board is locked by another move (${lockDir}) — retry\n`); return 4; }
  try {
    let buf;
    try { buf = fs.readFileSync(file); } catch (e) { err(`error: cannot read the board ${board}: ${e.message}\n`); return 1; }
    // A board saved as UTF-16 (Windows PowerShell's `>`, old Notepad's "Unicode") is not moved: read as bytes it has
    // no heading at all, and written back as UTF-8 Obsidian would no longer be the one that chose its encoding.
    if (textEncoding(buf) !== 'utf8') {
      err(`error: the board ${board} is saved as UTF-16 — save it as UTF-8 (the encoding Obsidian writes) and retry; nothing was changed\n`);
      return 2;
    }
    // A board is UTF-8. One that is not (saved as Latin-1 or Windows-1252 by an old editor) is moved BYTE FOR BYTE,
    // as awk moved it: decoding it as UTF-8 would turn every accent of every card into U+FFFD on the way back.
    let raw = buf.toString('utf8');
    const bytes = !Buffer.from(raw, 'utf8').equals(buf);
    if (bytes) raw = buf.toString('latin1');
    const asRead = bytes ? (s) => Buffer.from(s, 'utf8').toString('latin1') : (s) => s;
    const fold = bytes ? foldAscii : foldUnicode;
    const bom = raw.charCodeAt(0) === 0xFEFF ? '\uFEFF' : '';
    // CR dropped at capture: a CRLF board (a Windows-synced vault) otherwise fails the heading compare. LF is
    // written back (Obsidian reads both). One CR per line, as the .sh dropped: `\r\r\n` keeps one.
    const read = raw.slice(bom.length).split('\n');
    if (read[read.length - 1] === '') read.pop(); // what a final newline leaves — before the CR goes: a last line `\r` is a line
    const lines = read.map((l) => l.replace(/\r$/, ''));

    // A stage key resolved to `a|b|c`: keep the first heading this board has (the same comparison the move
    // makes). None ⇒ the first candidate, which the move then reports as the unknown column (exit 3).
    if (col.includes('|')) {
      const have = new Set(lines.filter((l) => l.startsWith('## ')).map((l) => headingKey(l, fold)));
      const cands = col.split('|');
      col = cands.find((c) => have.has(fold(asRead(c)))) ?? cands[0];
    }

    const moved = moveCard(lines, { id: asRead(id), col: asRead(col), pr: asRead(pr), title: asRead(title), fold, dash: asRead(' — ') });
    if (!moved) { err(`error: column "${col}" not found in ${board}\n`); return 3; }
    const body = bom + moved.lines.map((l) => `${l}\n`).join('');
    try { writeAtomic(file, bytes ? Buffer.from(body, 'latin1') : body, { followSymlink: true }); } catch (e) {
      err(`error: cannot write the board ${board}: ${e.message}\n`);
      return 1;
    }
    out(`moved #${id} -> ${col}${pr ? ` (PR #${pr})` : ''}\n`);
    return 0;
  } finally { lock.release(); }
}

module.exports = { main, moveCard, readProjectName, DEFAULT_HEADINGS };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line.
if (require.main === module) runMain(main, { name: 'kanban-move' });
