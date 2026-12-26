#!/usr/bin/env node
'use strict';
// preflight.cjs — deterministic phase gate for /cohorte-review.
// The Node port of preflight.sh: the same on macOS, Linux and Windows.
//
// Runs the profile's mechanical checks (typecheck, lint, tests — whatever the caller
// passes) BEFORE any agent is spawned. A red gate means the caller aborts and relays
// the raw failure — dispatching reviewers onto code that doesn't even compile burns
// their whole run on noise a compiler already printed for free.
//
//   node preflight.cjs <report-file> "<cmd>" ["<cmd>"...]
//
// - Each command is ONE string, read with the POSIX rules a profile is written in and run without a shell
//   (lib/proc.cjs `readCommand`): words, quotes, `KEY=value` prefixes, `$NAME`, `a && b`, `a | b` with
//   pipefail, `2>&1`. A line with a pipe, or written for a shell (`;`, `||`, a glob…), is run by `bash -o pipefail -c`
//   on macOS and Linux, as preflight.sh did; on Windows, or without bash, the pipe is made here and a line that needs
//   a shell is refused (exit 2, the line to write). All output is appended to <report-file> — a `| tail` in a check cannot hide its failure;
//   the bulk never enters the calling agent's context.
// - First failure: prints its exit status (and the signal that killed it) and the last 40 lines of the report raw to
//   stderr, and exits 1.
//   The caller must stop there — no agents.
// - All green, but files of the checkout changed while the checks ran (an edit, or a check that writes: a formatter, a
//   snapshot): what was checked is not what is there now. Exit 2, the files named, no stamp. The caller runs it once
//   more: a formatter has nothing left to change then.
// - All green: writes `<project>/.claude/preflight.ok` ("<epoch> <HEAD sha> <tree digest>")
//   — the stamp `hooks/gate.py` checks (gate-config.json `preflight` block) before letting
//   review agents dispatch.
//
// It runs whatever it is handed, and Claude Code approves the call itself (`cohorte sync`
// allowlists <core>/pipeline/scripts/). So the project gate judges each command argument of a
// `preflight …` call: one that no gate rule denies or asks still needs to be a command of the
// project's .claude/profile.json (or covered by a permissions.allow rule), else the call is asked
// (denied when unattended). /cohorte-review passes exactly the profile's commands.
// A gate older than the Node scripts does not read this call: this script then asks it about each command, and one it
// does not allow is refused (exit 2, nothing run, `cohorte sync` named).
//
// The stamp is a LOCAL, GITIGNORED artifact. Versioning it breaks the gate outright: the
// stamp records the pre-commit sha, committing it moves HEAD, so the checked-out stamp can
// never match its own commit — every dispatch then reports "HEAD moved" on a clean tree.
// A tracked stamp also rides into every new worktree, handing it a green it never earned.
//
// Exit codes: 0 all green, stamped · 1 a check failed · 2 nothing was verified (no report file, no command, every
// command empty, a command that needs a shell where there is no bash, one an older project gate does not allow, a report
// that cannot be written, files that changed while the checks ran).
//
// Differences from the .sh, on purpose:
//   - A command is run without a shell when that gives exactly what bash gives (lib/proc.cjs readCommand: words, quotes,
//     KEY=value, $NAME, `&&`, `2>&1`; `|` where there is no bash). One that needs a shell (`;`, `||`, `>`, `<`, `$( )`, a glob, `export`, …) is
//     handed to `bash -o pipefail -c`, as by the .sh — but on Windows, or without bash, it is refused BEFORE anything
//     runs: exit 2, the reason and — when it is mechanical — the line to write instead (lib/commands.cjs), nothing
//     verified, no stamp. Exit 2 and not 1: 1 says "a check ran and is red, fix the code"; here no check ran and the
//     fix is in the profile. verify-run says it the same way.
//   - One line is not run as written: the gitleaks / trufflehog recipe cohorte documented, word for word —
//     secret-scan.cjs, which does the same steps, is run in its place, and a note says what to write.
//   - `:`, `true`, `false`, `cd` and `echo` — shell builtins a profile and the `: cohorte-security-scans` marker
//     rely on — are run by the shared runner (lib/proc.cjs runSteps), the same on every OS and as in verify-run.
//   - No report file argument ⇒ exit 2 with the usage (bash-as-sh exited 1, dash 2).
//   - A report that cannot be written ⇒ exit 2 with the reason, nothing run (the .sh died on the redirection, 1).
//   - A command that is only blanks counts as empty (the .sh ran `bash -c " "` and counted a green check).
//   - A repository with no commit stamps `none` as the sha (the .sh stamped "HEAD\nnone": four fields, two lines).
//   - The stamps go to the main checkout and to the top of this one, where the gate looks. From a subfolder the .sh
//     wrote one there too: nothing reads it, and it would be a new file of the tree it certifies.
//   - The checks read nothing from stdin (it is closed, as for an unattended run).
//   - Ctrl-C / SIGTERM stops the running check with its whole process tree (on Windows too: each tree is
//     taskkill'ed), then exits 130 / 143 — 129 when the terminal closes (SIGHUP). No stamp is written.
//   - `-h` / `--help` print the usage and exit 2 (the .sh took `--help` for the report file's name).
//   - On Windows a report named like a device (`nul`, `con.txt`) is refused: exit 2, nothing run.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  readCommand, runSteps, WIN,
  git, repoTop, mainCheckout, treeDigest, treeChanges, DIGEST_EXCLUDES, listNames, isInside, canonical, toPosix, writeText, deviceInPath, refusalLines, legacySecretScan, outsideCheckout, helpAsked, runMain, refusedByOldGate,
} = require('./lib/index.cjs');

const USAGE = 'usage: preflight.cjs <report-file> "<cmd>" ["<cmd>"...]\n';
const TAIL_LINES = 40;

/** `exit 3` · `exit 137, killed by SIGKILL`: 128 + n is how a shell, and runSteps, report a signal. */
function exitText(status) {
  const sig = WIN ? undefined : Object.keys(os.constants.signals).find((s) => os.constants.signals[s] === status - 128);
  return `exit ${status}${sig ? `, killed by ${sig}` : ''}`;
}

/**
 * The last `n` lines of a file, as bytes (what `tail -n` printed: nothing is decoded, nothing re-encoded).
 * Read from the end, a chunk at a time: a report of several gigabytes is not loaded to print forty lines.
 */
function tailBytes(file, n, chunk = 64 * 1024) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return Buffer.alloc(0); }
  try {
    const parts = [];
    let pos = fs.fstatSync(fd).size;
    let lines = 0; let last = true;
    while (pos > 0) {
      const len = Math.min(chunk, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) { const k = fs.readSync(fd, buf, got, len - got, pos + got); if (k <= 0) break; got += k; }
      const b = buf.subarray(0, got);
      let i = b.length - 1;
      if (last) { last = false; if (i >= 0 && b[i] === 0x0a) i--; } // the final newline ends the last line, it does not start one
      for (; i >= 0; i--) if (b[i] === 0x0a && ++lines === n) { parts.unshift(b.subarray(i + 1)); return Buffer.concat(parts); }
      parts.unshift(b);
    }
    return Buffer.concat(parts);
  } catch { return Buffer.alloc(0); } finally { try { fs.closeSync(fd); } catch { /* closed */ } }
}

// The checks are roots of their own process groups (so that a hung one can be killed with everything it started):
// a Ctrl-C in the terminal no longer reaches them by itself. The signal aborts the running check — runSteps stops
// every tree it started, on Windows too — and the preflight ends with 128 + the signal's number.
function abortOn(signals, controller, state) {
  const handlers = [];
  for (const [sig, code] of signals) {
    const h = () => { if (!state.code) state.code = code; controller.abort(); };
    try { process.on(sig, h); handlers.push([sig, h]); } catch { /* a signal this OS does not have */ }
  }
  return () => { for (const [sig, h] of handlers) process.removeListener(sig, h); };
}

/**
 * Runs the preflight; resolves to the exit code.
 * `io`: { cwd, env, out(text), err(text | Buffer), now() } — injectable for tests.
 */
async function main(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const env = io.env || process.env;
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));

  const [report = '', ...given] = argv;
  if (!report || helpAsked(argv)) { err(USAGE); return 2; }
  if (!given.length) { err('preflight: no commands given\n'); return 2; }
  const cmds = given.filter((c) => c.trim() !== '');

  const device = deviceInPath(report);
  if (device) { err(`preflight: cannot write the report ${report} — ${device}; nothing was verified\n`); return 2; }
  const reportPath = path.resolve(cwd, report);
  const outside = outsideCheckout(reportPath, cwd); // it is truncated, whatever it is
  if (outside) { err(`preflight: the report ${report} ${outside}; nothing was verified\n`); return 2; }
  let fd;
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fd = fs.openSync(reportPath, 'w'); // truncated even when a command is refused below: no stale report
    // Append mode: our headers and the children's output never overlap. Not on Windows, where Git's tail, grep… cannot
    // write to a handle that may only append (`pnpm test | tail -40` was red, its output lost): there, everyone writes
    // through this one handle, whose position they share.
    if (!WIN) { fs.closeSync(fd); fd = fs.openSync(reportPath, 'a'); }
  } catch (e) {
    err(`preflight: cannot write the report ${report}: ${e.code || e.message} — nothing was verified\n`);
    return 2;
  }

  // Content digest of the working tree: the git TREE id, built in a throwaway index so nothing touches the real one. The
  // sha alone is the wrong key — the reviewed tree is normally DIRTY (uncommitted feature work), so committing it
  // invalidates the stamp without changing a line of code, while an implementer's edit
  // changes every line without moving HEAD. A tree id is content-addressed: it survives a
  // commit of the same content and dies on any real edit (including new untracked files).
  // `.claude` (stamps, metrics) and `specs` (DoD ticks, report buffer) are excluded — the
  // pipeline writes those itself between the preflight and the dispatch it must not invalidate.
  // gate.py recomputes this identically (lib/git.cjs treeDigest); any change there must land in the gate too.
  const top = repoTop(cwd) || cwd;
  const digestOf = (opts) => { try { return treeDigest(top, opts); } catch { return null; } }; // no temp folder, no git
  // The report is written while the checks run: one that is not under a folder the digest leaves out is left out of the comparison.
  const rel = isInside(reportPath, top) ? toPosix(path.relative(canonical(top), canonical(reportPath))) : '';
  const apart = rel && !DIGEST_EXCLUDES.includes(rel.split('/')[0]) ? { extra: [rel] } : undefined;
  let before = null;

  try {
    // All-empty arguments verified nothing — stamping green here would gate reviews on a
    // check that never ran. Same failure as zero arguments, and the same exit (the report is left empty, as by the .sh).
    if (!cmds.length) { err('preflight: every command argument was empty — nothing was verified\n'); return 2; }

    // A project gate older than this script did not read the commands of this call: it is asked here (lib/oldgate.cjs).
    const held = refusedByOldGate('preflight', cmds, { cwd, env });
    if (held) { fs.writeSync(fd, held); err(held); return 2; }

    // Read every command before running any: one that needs a shell where there is none is a setup problem (exit 2), and finding
    // it after ten minutes of green tests would be the expensive way to say so.
    const notes = new Map();
    const parsed = [];
    for (const cmd of cmds) {
      const old = legacySecretScan(cmd);
      if (old) {
        // The documented recipe, word for word: the script that replaced it does the same steps (and is the one beside
        // this file, whatever folder the recipe names). Said on stderr and in the report: the profile still has to change.
        const note = `preflight: note — this secret scan is written the old way (it needed a shell); secret-scan.cjs was run in its place. In PIPELINE.md, commands.security, write instead: ${old.rewrite}\n`;
        err(note);
        notes.set(parsed.length, note);
        parsed.push([{ pipeline: [{ argv: [process.execPath, path.join(__dirname, 'secret-scan.cjs'), ...old.args], env: {}, mergeStderr: false }] }]);
        continue;
      }
      const p = readCommand(cmd, env, { cwd });
      if (!p.ok) {
        const why = `${refusalLines('preflight', cmd, p.reason, { list: true, env, cwd })}preflight: nothing was run, nothing was verified — fix the command in the profile\n`;
        try { fs.writeSync(fd, why); } catch { /* the reason is on stderr anyway */ }
        err(why);
        return 2;
      }
      parsed.push(p.steps);
    }

    // an empty command of the profile is nothing to run: said, never a failure
    const blank = given.length - cmds.length;
    if (blank) { const s = `preflight: ${blank} empty command(s): nothing to run\n`; fs.writeSync(fd, s); out(s); }

    before = digestOf(apart);
    const controller = new AbortController();
    const interrupted = { code: 0 };
    const restore = abortOn([['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ...(WIN ? [['SIGBREAK', 130]] : [])], controller, interrupted);
    try {
      for (let k = 0; k < cmds.length; k++) {
        fs.writeSync(fd, `\n$ ${cmds[k]}\n${notes.get(k) || ''}`);
        const r = await runSteps(parsed[k], { cwd, fullEnv: env, out: fd, signal: controller.signal });
        if (r.aborted) return interrupted.code || 130; // no stamp: the checks did not all run
        if (r.status !== 0) {
          err(`PREFLIGHT FAIL — ${cmds[k]}\n`);
          err(`--- ${exitText(r.status)} · last ${TAIL_LINES} lines of ${report} ---\n`);
          const tail = tailBytes(reportPath, TAIL_LINES);
          if (tail.length) err(tail);
          return 1;
        }
      }
      if (interrupted.code) return interrupted.code;
    } finally { restore(); }
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }

  // Stamp for the gate.py phase gate: epoch + HEAD sha of the checkout we verified.
  // The stamp MUST land where gate.py reads it: <main checkout>/.claude. CLAUDE_PROJECT_DIR
  // is only exported to hooks — in an agent's Bash call it is unset, and the current folder alone would
  // drop the stamp in the feature worktree where the gate never looks. git-common-dir
  // resolves to the MAIN checkout's .git from any worktree.
  const proj = env.CLAUDE_PROJECT_DIR ? path.resolve(cwd, env.CLAUDE_PROJECT_DIR) : mainCheckout(cwd);
  const head = git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd });
  const sha = head.status === 0 && head.stdout ? head.stdout : 'none';

  const digest = digestOf() || 'none';
  const after = apart ? digestOf(apart) : digest === 'none' ? null : digest;
  if (before !== after) {
    const names = before && after ? treeChanges(top, before, after) : [];
    const why = `preflight: files changed while the checks ran — no stamp: what was checked is not what is there now${names.length ? `: ${listNames(names)}` : ''}\n`
      + 'preflight:   the checks are green. Run the preflight again, with nothing editing the checkout meanwhile.\n'
      + 'preflight:   if files change on every run, a check of the profile writes them: give it its form that only checks (`prettier --check`, `eslint` without `--fix`, `jest --ci`), or add what it generates to .gitignore\n';
    try { fs.appendFileSync(reportPath, why); } catch { /* said on stderr anyway */ }
    err(why);
    return 2;
  }

  // Stamp BOTH the main checkout and this one: gate.py reads CLAUDE_PROJECT_DIR, which is the
  // worktree when the session was opened there and the main checkout when it wasn't — the two
  // disagree, and either layout is supported. (A session opened in a subfolder: the top is enough, the gate looks there.)
  const now = Math.floor((io.now ? io.now() : Date.now()) / 1000);
  const dirs = isInside(proj, top) ? [top] : [proj, top];
  for (const d of dirs) {
    try { writeText(path.join(d, '.claude', 'preflight.ok'), `${now} ${sha} ${digest}\n`); } catch { /* as the .sh: best effort */ }
  }

  out(`PREFLIGHT PASS (${cmds.length} checks green) — full log: ${report}\n`);
  return 0;
}

module.exports = { main, tailBytes };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line.
// A crash is exit 2: nothing was verified, and it is not the code under review that is red.
if (require.main === module) runMain(main, { name: 'preflight', crashCode: 2 });
