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
// - Each command is ONE string, read with the POSIX rules a profile is written in and run WITHOUT a shell
//   (lib/proc.cjs `runCommandLine`): words, quotes, `KEY=value` prefixes, `$NAME`, `a && b`, `a | b` with
//   pipefail, `2>&1`. All output is appended to <report-file> — a `| tail` in a check cannot hide its failure;
//   the bulk never enters the calling agent's context.
// - First failure: prints the last 40 lines of the report raw to stderr and exits 1.
//   The caller must stop there — no agents.
// - All green: writes `<project>/.claude/preflight.ok` ("<epoch> <HEAD sha> <tree digest>")
//   — the stamp `hooks/gate.py` checks (gate-config.json `preflight` block) before letting
//   review agents dispatch.
//
// It runs whatever it is handed, and Claude Code approves the call itself (`cohorte sync`
// allowlists <core>/pipeline/scripts/). So the project gate judges each command argument of a
// `preflight …` call: one that no gate rule denies or asks still needs to be a command of the
// project's .claude/profile.json (or covered by a permissions.allow rule), else the call is asked
// (denied when unattended). /cohorte-review passes exactly the profile's commands.
//
// The stamp is a LOCAL, GITIGNORED artifact. Versioning it breaks the gate outright: the
// stamp records the pre-commit sha, committing it moves HEAD, so the checked-out stamp can
// never match its own commit — every dispatch then reports "HEAD moved" on a clean tree.
// A tracked stamp also rides into every new worktree, handing it a green it never earned.
//
// Exit codes: 0 all green, stamped · 1 a check failed · 2 nothing was verified (no report file, no command, every
// command empty, a command this script cannot run without a shell, a report that cannot be written).
//
// Differences from the .sh, on purpose:
//   - No shell. A command that needs one (`;`, `||`, `>`, `<`, `$( )`, a glob, …) is refused BEFORE anything runs:
//     exit 2 with the reason, nothing verified, no stamp. The .sh handed it to bash. Wrap such a check in a script
//     (`node scripts/x.mjs`, `npm run x`). `:`, `true`, `false`, `cd` and `echo` — shell builtins a profile and
//     the `: cohorte-security-scans` marker rely on — are run here, the same on every OS.
//   - A command of several lines (a line break outside quotes) is refused the same way: the .sh ran each line.
//   - No report file argument ⇒ exit 2 with the usage (bash-as-sh exited 1, dash 2).
//   - A report that cannot be written ⇒ exit 2 with the reason, nothing run (the .sh died on the redirection, 1).
//   - A command that is only blanks counts as empty (the .sh ran `bash -c " "` and counted a green check).
//   - A repository with no commit stamps `none` as the sha (the .sh stamped "HEAD\nnone": four fields, two lines).
//   - The stamp is written once when the main checkout IS the current folder (the .sh compared "." with $PWD and
//     wrote the same file twice).
//   - The checks read nothing from stdin (it is closed, as for an unattended run).
//   - Ctrl-C / SIGTERM stops the running check with its whole process tree, then exits 130 / 143.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseCommandLine, runCommandLine, descendants, killTreeSync, WIN,
  git, mainCheckout, treeDigest, writeText, sameFile,
} = require('./lib/index.cjs');

const USAGE = 'usage: preflight.cjs <report-file> "<cmd>" ["<cmd>"...]\n';
const TAIL_LINES = 40;

// ── one-string commands ─────────────────────────────────────────────────────────────────────────────────────────
// runCommandLine spawns every word as a program. A few words are no program anywhere (`:`, `cd`) or only on POSIX
// (`true`, `false`, `echo`): those are run here, when they stand alone in a step (not inside a pipeline).
const BUILTINS = new Set([':', 'true', 'false', 'cd', 'echo']);
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
/** One parsed step back to text runCommandLine reads to the very same step (everything quoted: nothing re-expands). */
function stepText(step) {
  return step.pipeline.map((seg) => [
    ...Object.entries(seg.env).map(([k, v]) => `${k}=${quote(v)}`),
    ...seg.argv.map(quote),
    ...(seg.mergeStderr ? ['2>&1'] : []),
  ].join(' ')).join(' | ');
}
const isBuiltin = (step) => step.pipeline.length === 1 && BUILTINS.has(step.pipeline[0].argv[0]);

/** Runs one parsed command, its output appended to `fd`. → the exit status (0 green). */
async function runCheck(steps, { cwd, env, fd }) {
  let dir = cwd;
  const say = (text) => { try { fs.writeSync(fd, text); } catch { /* the report is gone */ } };
  for (const step of steps) {
    if (isBuiltin(step)) {
      const [name, ...args] = step.pipeline[0].argv;
      if (name === 'false') return 1;
      if (name === 'echo') { const bare = args[0] === '-n'; say((bare ? args.slice(1) : args).join(' ') + (bare ? '' : '\n')); }
      if (name === 'cd') {
        const to = path.resolve(dir, args.length ? args[0] : os.homedir());
        let ok = false;
        try { ok = fs.statSync(to).isDirectory(); } catch { /* absent */ }
        if (!ok) { say(`cd: ${args[0]}: No such file or directory\n`); return 1; }
        dir = to;
      }
      continue;
    }
    const r = await runCommandLine(stepText(step), { cwd: dir, fullEnv: env, out: fd });
    if (r.unsupported) { say(`preflight: ${r.unsupported}\n`); return 2; } // cannot happen: the line was parsed before
    if (r.status !== 0) return r.status === null ? 1 : r.status;
  }
  return 0;
}

/**
 * A line break outside quotes, between two parts of the command. A shell runs each line as a command of its own (and
 * `\`+newline joins two lines); parseCommandLine reads a line break as a blank, so `a\nb` would run `a b` — ONE
 * program, the second line passed to it as arguments and never run: a red check stamped green. Refused instead.
 * A line break at either end (a command copied with its CRLF) is no command separator and is left alone.
 */
function hasLineBreak(text) {
  const s = String(text).trim();
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") { const end = s.indexOf("'", i + 1); if (end === -1) return false; i = end; continue; }
    if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++; continue; }
    if (c === '\\') { if (s[i + 1] === '\n' || s[i + 1] === '\r') return true; i++; continue; }
    if (c === '\n') return true;
  }
  return false;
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
// a Ctrl-C in the terminal no longer reaches them by itself. On Windows they share our console and get it directly.
function stopChildrenOn(signals) {
  const handlers = [];
  for (const [sig, code] of signals) {
    const h = () => {
      if (!WIN) for (const pid of descendants(process.pid)) killTreeSync(pid, { graceMs: 2000 });
      process.exit(code); // nothing was written to stdout: there is no output to cut
    };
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
  if (!report) { err(USAGE); return 2; }
  if (!given.length) { err('preflight: no commands given\n'); return 2; }
  const cmds = given.filter((c) => c.trim() !== '');

  const reportPath = path.resolve(cwd, report);
  let fd;
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.closeSync(fs.openSync(reportPath, 'w')); // truncated even when a command is refused below: no stale report
    fd = fs.openSync(reportPath, 'a');           // append mode: our headers and the children's output never overlap
  } catch (e) {
    err(`preflight: cannot write the report ${report}: ${e.code || e.message} — nothing was verified\n`);
    return 2;
  }

  try {
    // All-empty arguments verified nothing — stamping green here would gate reviews on a
    // check that never ran. Same failure as zero arguments, and the same exit (the report is left empty, as by the .sh).
    if (!cmds.length) { err('preflight: every command argument was empty — nothing was verified\n'); return 2; }

    // Read every command before running any: one that needs a shell is a setup problem (exit 2), and finding
    // it after ten minutes of green tests would be the expensive way to say so.
    const parsed = [];
    for (const cmd of cmds) {
      const p = hasLineBreak(cmd)
        ? { ok: false, reason: 'a line break outside quotes (a shell runs each line as a command of its own: pass each line as its own argument, or join them with `&&`)' }
        : parseCommandLine(cmd, env);
      if (!p.ok) {
        const why = `preflight: cannot run this command without a shell — ${p.reason}: ${cmd}\n`
          + 'preflight: wrap it in a script (node scripts/x.mjs, npm run x) and put that in the profile — nothing was verified\n';
        try { fs.writeSync(fd, why); } catch { /* the reason is on stderr anyway */ }
        err(why);
        return 2;
      }
      parsed.push(p.steps);
    }

    const restore = stopChildrenOn([['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]);
    try {
      for (let k = 0; k < cmds.length; k++) {
        fs.writeSync(fd, `\n$ ${cmds[k]}\n`);
        const status = await runCheck(parsed[k], { cwd, env, fd });
        if (status !== 0) {
          err(`PREFLIGHT FAIL — ${cmds[k]}\n`);
          err(`--- last ${TAIL_LINES} lines of ${report} ---\n`);
          const tail = tailBytes(reportPath, TAIL_LINES);
          if (tail.length) err(tail);
          return 1;
        }
      }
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

  // Content digest of the state we actually verified: the git TREE id of the working tree,
  // built in a throwaway index so nothing touches the real one. The sha alone is the wrong
  // key — the reviewed tree is normally DIRTY (uncommitted feature work), so committing it
  // invalidates the stamp without changing a line of code, while an implementer's edit
  // changes every line without moving HEAD. A tree id is content-addressed: it survives a
  // commit of the same content and dies on any real edit (including new untracked files).
  // `.claude` (stamps, metrics) and `specs` (DoD ticks, report buffer) are excluded — the
  // pipeline writes those itself between the preflight and the dispatch it must not invalidate.
  // gate.py recomputes this identically (lib/git.cjs treeDigest); any change there must land in the gate too.
  let digest = null;
  try { digest = treeDigest(cwd); } catch { /* no temp folder, no git: stamped `none`, which the gate refuses */ }
  digest = digest || 'none';

  // Stamp BOTH the main checkout and the cwd: gate.py reads CLAUDE_PROJECT_DIR, which is the
  // worktree when the session was opened there and the main checkout when it wasn't — the two
  // disagree, and either layout is supported.
  const now = Math.floor((io.now ? io.now() : Date.now()) / 1000);
  const dirs = sameFile(proj, cwd) ? [proj] : [proj, cwd];
  for (const d of dirs) {
    try { writeText(path.join(d, '.claude', 'preflight.ok'), `${now} ${sha} ${digest}\n`); } catch { /* as the .sh: best effort */ }
  }

  out(`PREFLIGHT PASS (${cmds.length} checks green) — full log: ${report}\n`);
  return 0;
}

module.exports = { main, tailBytes, hasLineBreak };
// No process.exit() on the way out: on Windows it can cut what was just written to a pipe.
if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => { process.stderr.write(`preflight: ${e && e.stack ? e.stack : e}\n`); process.exitCode = 2; },
  );
}
