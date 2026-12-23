#!/usr/bin/env node
'use strict';
// verify-run.cjs — the deterministic half of /cohorte-verify (its down migration). The Node port of
// verify-run.sh: the same on macOS, Linux and Windows. It owns everything a prompt must not improvise: starting the
// dev server as the root of its own process tree, probing it, running the checks under timeouts, stopping the
// server on EVERY exit path, refusing to migrate a shared database, and writing the machine verdict.
// Doctrine: profile/schema/verify.md.
//
//   node verify-run.cjs run <id> [options]        run the checks, write <out>/<id>.<phase>.json + .md
//   node verify-run.cjs rollback-check <spec.md>  exit 1 when `migrations: true` and ## Rollback is empty
//   node verify-run.cjs stop <id> [--out <dir>]   reap a server a killed run left behind
//
// run options (every command is passed literally, as the profile spells it):
//   --dev "<cmd>"              start the app in the background (its output: <evidence>/dev.log)
//   --ready "<url|cmd>"        ready probe: an http(s) URL must answer 2xx/3xx, a command exit 0
//   --check "<name>=<cmd>"     repeatable: smoke, e2e, smoke:<surface> … run in order, app up
//   --screenshot "<name>=<url>"  repeatable: evidence at 360 px and desktop (a local Playwright CLI, never npx install);
//                              with the e2e PASS and every route captured at 360 px, a `mobile` check PASS (COH-52)
//   --port-from <n>            COH-52: the first free port from <n> becomes {port} in every command, URL and --env value
//   --env "<KEY>=<value>"      COH-52, repeatable: given to the dev server and the checks; {port} and {log} (the
//                              dev server's log, <evidence>/dev.log, absolute) substituted — e.g. the e2e's mail log
//   --migrate "<cmd>"          apply migrations before the app starts
//   --migrate-down "<cmd>"     down, then --migrate again (check `rollback`)
//   --db local|shared          required with any migration flag (profile verify.db)
//   --db-per-worktree true|false   (profile isolation.db_per_worktree)
//   --slots <path>             the isolation slot registry (profile isolation.registry, .worktrees/slots.tsv)
//   --skip "<name>=<reason>"   record a check as SKIPPED without running anything
//   --digest-base <sha>        record feature-diff --digest of the verified tree (ship compares it)
//   --out <dir>                default specs/reports
//   --ready-timeout <s>  (90)  --check-timeout <s> (600)  --deadline <s> (540, whole run)
//   --confirmed                the human approved, in this session, the commands the gate would ask for
//
// The project gate (.claude/hooks/cohorte-gate.py) is asked, in `--check` mode, about every command this script
// was handed BEFORE running any of them. Exit 0 (allow) means the gate approved it: no rule denies or asks, and it
// is a command of the project's .claude/profile.json or covered by a permissions.allow rule. Exit 2 (deny) ⇒ that
// check is SKIPPED, never run. Exit 1 (ask), 3 (defer: no gate rule matched, so only Claude Code's permission
// would have decided) or anything else (python3 missing included) ⇒ exit 4 with the list, nothing started, unless
// --confirmed. Claude Code approves this script itself through the allowlisted <core>/pipeline/scripts/, so a
// deferred command run from here would have had NO prompt at all: defer counts as ask.
//
// `--confirmed` is an ordinary argument: the agent can set it. It relays the human's approval, given in chat in an
// attended session, and that is all it does. It never overrides a deny (a denied command is SKIPPED whatever the
// flag says), and it approves nothing for the PreToolUse hook, which judges the commands of this call on its own
// and asks the human (denies, when unattended) for any it would not approve. The gate stays the authority; this
// script never widens what it allows.
//
// Exit: 0 PASS · 1 FAIL · 3 SKIPPED (nothing verified) · 4 needs the human's confirmation · 2 usage.
// Never touches git state: no checkout, commit, push or merge — it reads HEAD and diffs, that's all.
//
// ── process trees ─────────────────────────────────────────────────────────────────────────────────────────────
// `pnpm dev` is a tree (pnpm → node → watchers). Killing one pid orphans the server on its port, so every command
// is run by a LEADER: this file again, started as the root of its own tree (`node verify-run.cjs __leader
// verify-run:<token> <timeout> line "<cmd>"`). The leader reads the command without a shell and starts its programs
// inside its own process group; stopping it stops the group and every descendant (POSIX), or `taskkill /T /F` its
// tree (Windows). Every live leader is listed in <evidence>/pgids, one `<pid> <token>` per line: the end of the run
// stops them all, and a run that was killed outright (SIGKILL, TerminateProcess: no handler runs) is reaped by
// `stop` or by the next run from that list.
//
// That list sits in the worktree, where an agent can write, and `stop` runs unprompted: a pid read from it is never
// trusted as such. Before a recorded leader is stopped, the process must be alive, lead its own group (POSIX) and
// show `__leader verify-run:<token>` in its command line, with the token recorded beside it — a random token of
// the run that started it. The pid of anything else (the flow engine, a detached drive, a reused pid) is refused.
//
// Differences from the .sh, on purpose:
//   - A command is read WITHOUT a shell (lib/proc.cjs parseCommandLine): words, quotes, `\`, KEY=value prefixes,
//     $NAME / ${NAME}, a leading ~/, `a && b`, `a | b` with pipefail, `2>&1`. What only a shell can do (`;`, `||`,
//     `&`, `>`, `<`, `( )`, backticks, `$( )`, an unquoted glob, a `#` comment) is NOT run: the check is a FAIL
//     whose note says why, the reason is in its log, and nothing was started for it. Wrap such a command in a
//     script (`node scripts/x.mjs`, `npm run x`). This holds on macOS and Linux too: one behaviour for one profile.
//   - An option that takes a value and is the last argument is a usage error (exit 2). The .sh looped forever.
//   - A missing <id> / <spec.md> is a usage error, exit 2 with `verify-run: usage: …`. The .sh exited 1 with
//     bash's own `line N: 1: usage: …`, the code that also means "FAIL".
//   - --ready-timeout, --check-timeout and --deadline must be whole numbers (exit 2); the .sh went on with a
//     bash arithmetic error.
//   - The report is always valid JSON: control characters in a command or a note are escaped, --digest-base is
//     escaped, and `head` is "none" outside a repository or before the first commit (the .sh wrote a raw line break
//     there, between "HEAD" and "none").
//   - rollback-check reads a spec that starts with a BOM (Windows editors): the .sh did not see its front-matter
//     and answered "no migrations" — failing open.
//   - The ready probe of a URL is made by Node itself (no curl, wget or `node -e`); it ignores proxy variables.
//   - There is no watchdog process beside each check: the timeout is this process's timer, and the leader carries
//     a backstop of its own for the case where this process was killed outright.
//   - On a timeout or a stop the tree gets SIGTERM, a grace period, then SIGKILL on POSIX; on Windows there is no
//     graceful stop of a console tree: `taskkill /T /F` at once.
//   - A log file name replaces each character outside [A-Za-z0-9._-] by one `_` (the .sh: one per byte under
//     LC_ALL=C, so `é` gave `__` there and `_` here).
//   - A --check / --skip / --env value holding a line break stays ONE entry (the .sh split it in several). In a
//     command, a line break outside quotes is refused like `;` (never read as a space, which would run another
//     command than the one written); so is an empty command (`--check "smoke="`), which the .sh reported PASS.
//   - An empty --out is a usage error (exit 2): it named a folder at the root of the disk.
//   - {log} is substituted with forward slashes in a command on Windows (a `\` is an escape character there); in
//     an --env value it is the native path.
//   - The --out refusal looks at `.claude` under HOME, USERPROFILE and the OS's home folder, not HOME alone.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  WIN, run, spawnTree, killTree, killTreeSync, resolveCommand, spawnPlan, parseCommandLine, pidAlive, sleep,
  readText, readLines, writeText, canonical, pathKey, git, repoTop, mainCheckout,
} = require('./lib/index.cjs');

const SELF = __filename;
const USAGE = 'usage: verify-run.cjs run <id> [options] | rollback-check <spec.md> | stop <id>';
const PHASE = 'verify';

/** Leaves the command with this exit code (what `exit N` was in the .sh). */
class Exit { constructor(code) { this.code = code; } }
const ABORT = Symbol('interrupted');

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const nowS = () => Math.floor(Date.now() / 1000);
const isUrl = (s) => /^https?:\/\//.test(s);
const cut = (s) => { const i = s.indexOf('='); return i === -1 ? [s, s] : [s.slice(0, i), s.slice(i + 1)]; }; // ${s%%=*} ${s#*=}
const fileSafe = (s) => Array.from(s, (c) => (/[A-Za-z0-9._-]/.test(c) ? c : '_')).join('');
const needsShell = (reason) => `this command needs a shell (${reason}) and verify-run runs commands without one, the same on every OS — wrap it in a script (node scripts/x.mjs, npm run x)`;

/**
 * parseCommandLine, plus one rule it does not have: a line break outside quotes. A shell reads it as the end of a
 * command (`a⏎b` runs a, then b); parseCommandLine reads it as a space, which would run `a` with `b` as its
 * arguments and report that as the check. Refused like `;`. A line break inside quotes is part of the argument.
 */
function readCommand(text, env) {
  const s = String(text).trim();
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") { if (c === "'") quote = ''; continue; }
    if (c === '\\') {
      if (!quote && (s[i + 1] === '\n' || s[i + 1] === '\r')) return { ok: false, reason: 'a `\\` line continuation' };
      i++; continue;
    }
    if (quote === '"') { if (c === '"') quote = ''; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\n' || c === '\r') return { ok: false, reason: 'a line break between two commands' };
  }
  return parseCommandLine(s, env);
}

// What goes between the quotes of a JSON string. As the .sh: no carriage return, and a final line break dropped.
function jsonStr(s) { return JSON.stringify(String(s).replace(/\r/g, '').replace(/\n$/, '')).slice(1, -1); }

// ── safe_out ──────────────────────────────────────────────────────────────────────────────────────────────────
// This script runs unprompted (the allowlisted <core>/pipeline/scripts/) and writes <out>/<id>.<phase>.*: never
// inside the machine-wide cohorte install (the core every project runs, the flow's state, the global cohorte-*
// files), through a symlink or `..` either — and whatever the case of the letters where the disk ignores it.
function safeOut(out, id, base, env, die) {
  if (id === '' || id.startsWith('.') || /[^A-Za-z0-9._-]/.test(id)) die(`the id must be letters, digits, '.', '_' or '-' (got: ${id})`);
  if (out.split(WIN ? /[\\/]/ : '/').includes('..')) die(`--out must not contain '..' (got: ${out})`);
  const real = canonical(path.resolve(base, out));
  // Every folder that can be "the" home: HOME and USERPROFILE differ under Git Bash, and Claude Code reads the OS's.
  const homes = [env.HOME, env.USERPROFILE, os.homedir()].filter(Boolean).map((h) => path.join(h, '.claude'));
  for (const c of [...new Set([env.CLAUDE_CONFIG_DIR || '', ...homes])]) {
    if (!c || !isDir(c)) continue;
    const rel = path.relative(pathKey(c), pathKey(real));
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const [first, second = ''] = rel.split(path.sep);
    const folded = pathKey(c) !== canonical(c); // the keys are lower-cased where the disk ignores case
    const eq = (a, b) => (folded ? a.toLowerCase() === b : a === b);
    const inside = eq('cohorte', first) || eq('cohorte-ui', first)
      || (['commands', 'agents', 'workflows'].some((n) => eq(n, first)) && second.startsWith('cohorte-'));
    // the .sh named the spelling that matched: the variable as written, else its physical path
    if (inside) die(`--out ${out} is inside the cohorte install (${real.startsWith(c + path.sep) ? c : canonical(c)}) — refusing to write there`);
  }
}

// ── rollback-check ────────────────────────────────────────────────────────────────────────────────────────────
function rollbackCheck(args, io) {
  const { out, err, cwd, die } = io;
  const spec = args[0];
  if (!spec) die('usage: verify-run.cjs rollback-check <spec.md>');
  const file = path.resolve(cwd, spec);
  const text = isFile(file) ? readText(file) : null;
  if (text === null) die(`no such spec: ${spec}`);
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  // A missing `migrations:` key means false — legacy specs predate the field.
  let migrations = false;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length && lines[i] !== '---'; i++) {
      if (/^migrations:[ \t]*true([ \t]|#|$)/.test(lines[i])) { migrations = true; break; }
    }
  }
  if (!migrations) { out('rollback: spec declares no migrations — nothing to check\n'); return 0; }
  // Filled = at least one line in ## Rollback that is not blank, not a `>` note, not a comment, and not a template
  // stub (`- **Label:** …` with nothing but an ellipsis / <placeholder>).
  let inside = false; let filled = 0;
  for (const line of lines) {
    if (/^## /.test(line)) { inside = /^## Rollback[ \t]*$/.test(line); continue; }
    if (!inside) continue;
    if (/^[ \t]*$/.test(line) || /^[ \t]*>/.test(line) || /^[ \t]*<!--/.test(line)) continue;
    const l = line.replace(/<!--.*-->/g, '').replace(/^[ \t]*[-*][ \t]*/, '').replace(/^\*\*[^*]*\*\*[ \t]*:?[ \t]*/, '').replace(/[ \t]/g, '');
    if (l === '' || l === '…' || l === '...' || /^<[^>]*>$/.test(l) || l === '`none`' || l === 'none') continue;
    filled++;
  }
  if (filled > 0) { out(`rollback: filled (${filled} line(s))\n`); return 0; }
  err('rollback: EMPTY — the spec says `migrations: true` but ## Rollback has nothing to follow\n');
  return 1;
}

// ── who a recorded pid is ─────────────────────────────────────────────────────────────────────────────────────
/** → { leads: it leads its own process group (always true on Windows), args: string[] | null, line: string } · null when gone */
function procInfo(pid) {
  if (process.platform === 'linux') {
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // [0] state, [1] ppid, [2] pgrp
      return { leads: Number(f[2]) === pid, args, line: '' };
    } catch { return null; }
  }
  if (WIN) {
    const r = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { timeout: 20000, trim: true });
    return r.status === 0 && r.stdout ? { leads: true, args: null, line: r.stdout } : null;
  }
  const r = run('ps', ['-ww', '-o', 'pgid=', '-o', 'args=', '-p', String(pid)], { timeout: 5000, env: { LC_ALL: 'C' } });
  const m = /^\s*(\d+)\s+(.*)$/s.exec(r.stdout.replace(/\n+$/, ''));
  return r.status === 0 && m ? { leads: Number(m[1]) === pid, args: null, line: m[2] } : null;
}
/** Is <pid> alive and a leader this script started with <token>? */
function ours(pidText, token) {
  if (!/^\d+$/.test(pidText) || !/^[0-9a-f]{16,}$/.test(token)) return false;
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  const info = procInfo(pid);
  if (!info || !info.leads) return false;
  const marker = `verify-run:${token}`;
  if (info.args) return info.args.some((a, i) => a === '__leader' && info.args[i + 1] === marker);
  return new RegExp(`(^|[ "])__leader"? "?${marker}([ "]|$)`).test(info.line);
}
const signal0 = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function looksAlive(pidText) {
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  return pidAlive(pid) || (!WIN && pid > 1 && signal0(-pid));
}
/** Stop every leader a run recorded, once it is proven ours; then the list is gone. */
async function reapAll(file, err) {
  if (!isFile(file)) return;
  for (const line of readLines(file)) {
    const [g = '', t = ''] = line.trim().split(/[ \t]+/);
    if (!g) continue;
    if (ours(g, t)) await killTree(Number(g), { graceMs: 5000 });
    else if (/^\d+$/.test(g) && looksAlive(g)) err(`verify-run: not stopping ${g} — not a process group this script started (refused)\n`);
  }
  fs.rmSync(file, { force: true });
}
const recordedPids = (file) => readLines(file).map((l) => `${l.trim().split(/[ \t]+/)[0]} `).join('');

// ── the leader: one command, read without a shell, its programs in the leader's own group ─────────────────────
// `| tail -20` / `| head -5` where the machine has neither program (Windows without Git): the same filter, in Node.
const FILTER_JS = 'const[m,n]=process.argv.slice(1);let d="";process.stdin.setEncoding("utf8").on("data",c=>d+=c).on("end",()=>{const l=d.split("\\n");const t=l[l.length-1]===""?(l.pop(),"\\n"):"";const k=m==="tail"?l.slice(-n):l.slice(0,+n);process.stdout.write(k.length?k.join("\\n")+t:"")})';
function builtinFilter(argv) {
  if (argv[0] !== 'tail' && argv[0] !== 'head') return null;
  const rest = argv.slice(1);
  let n = 10;
  if (rest.length === 1 && /^-\d+$/.test(rest[0])) n = Number(rest[0].slice(1));
  else if (rest.length === 2 && rest[0] === '-n' && /^\d+$/.test(rest[1])) n = Number(rest[1]);
  else if (rest.length) return null;
  return [process.execPath, '-e', FILTER_JS, argv[0], String(n)];
}
const say2 = (text) => { try { fs.writeSync(2, text); } catch { /* the log is gone */ } };

/**
 * One pipeline, pipefail: the rightmost non-zero status. Nothing is detached: every program stays in OUR group.
 * The programs are started from the right, each one handed the stdin of its right-hand neighbour as its stdout
 * (and as its stderr for `2>&1`): a real pipe between the two, so `a 2>&1 | tail -1` keeps the order `a` wrote in.
 */
async function runPipeline(segs) {
  const n = segs.length;
  const done = new Array(n);
  let downstream = null; // the stdin of the program to the right, null when it did not start
  for (let k = n - 1; k >= 0; k--) {
    const seg = segs[k];
    const env = { ...process.env, ...seg.env };
    let argv = seg.argv;
    if (k > 0 && !resolveCommand(argv[0], { env })) argv = builtinFilter(argv) || argv;
    const last = k === n - 1;
    const sink = last ? 1 : downstream || 'ignore';
    const plan = spawnPlan(argv[0], argv.slice(1).map(String), { env });
    let child = null;
    if (plan.error) say2(`${argv[0]}: ${plan.error.message}\n`);
    else {
      try {
        child = spawn(plan.file, plan.args, { env, stdio: [k === 0 ? 'ignore' : 'pipe', sink, seg.mergeStderr && !last ? sink : 2], ...plan.options });
      } catch (e) { say2(`${argv[0]}: ${e.message}\n`); }
    }
    if (downstream) downstream.destroy(); // the writers are the programs now: the reader sees the end when they finish
    downstream = null;
    if (!child) { done[k] = Promise.resolve(126); continue; }
    done[k] = new Promise((resolve) => {
      child.once('error', (e) => {
        say2(e.code === 'ENOENT' ? `${argv[0]}: command not found\n` : `${argv[0]}: ${e.message}\n`);
        resolve(e.code === 'ENOENT' ? 127 : 126);
      });
      child.once('exit', (code, sig) => resolve(code === null ? 128 + (os.constants.signals[sig] || 0) : code));
    });
    if (child.stdin) {
      child.stdin.on('error', () => { /* the reader left first (EPIPE): its status tells */ });
      if (child.pid) downstream = child.stdin; else child.stdin.destroy();
    }
  }
  if (downstream) downstream.destroy();
  let status = 0;
  for (const s of await Promise.all(done)) if (s !== 0) status = s;
  return status;
}

/** __leader <marker> <timeout s> line "<cmd>" | argv '<json: [[program, arg…], …]>' (run in order, `&&`). */
async function leaderMain(args) {
  const [, timeoutText = '0', mode = '', payload = ''] = args;
  let steps;
  if (mode === 'argv') {
    try { steps = JSON.parse(payload).map((argv) => ({ pipeline: [{ argv, env: {}, mergeStderr: false }] })); } catch { say2('verify-run: bad leader arguments\n'); return 2; }
  } else if (mode === 'line') {
    const p = readCommand(payload, process.env);
    if (!p.ok) { say2(`verify-run: not run — ${needsShell(p.reason)}\n`); return 126; }
    steps = p.steps;
  } else { say2('verify-run: bad leader arguments\n'); return 2; }
  // Backstop: the run that started us enforces the timeout. Were it killed outright, nobody would: we end ourselves.
  const t = Number(timeoutText);
  if (t > 0) {
    setTimeout(() => {
      if (WIN) { killTreeSync(process.pid, { graceMs: 0 }); process.exit(124); }
      process.on('SIGTERM', () => {});
      try { process.kill(-process.pid, 'SIGTERM'); } catch { /* not a group leader */ }
      setTimeout(() => { try { process.kill(-process.pid, 'SIGKILL'); } catch { /* same */ } process.exit(124); }, 5000);
    }, (t + 15) * 1000).unref();
  }
  for (const step of steps) {
    const status = await runPipeline(step.pipeline);
    if (status !== 0) return status;
  }
  return 0;
}

// ── probes ────────────────────────────────────────────────────────────────────────────────────────────────────
/** An http(s) URL answers below 400 within 3 s (what `curl -s -f --max-time 3` said). Redirects are not followed. */
function httpOk(url) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve(false); return; }
    let settled = false; let req = null;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); if (req) req.destroy(); };
    const timer = setTimeout(() => finish(false), 3000);
    try {
      req = (u.protocol === 'https:' ? https : http).get(u, { agent: false }, (res) => { res.resume(); finish(res.statusCode < 400); });
      req.on('error', () => finish(false));
    } catch { finish(false); }
  });
}
/** Something accepts connections on 127.0.0.1:<port>. */
function portBusy(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; s.destroy(); resolve(v); };
    s.setTimeout(1000, () => finish(true)); // no answer either way: not ours to take
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
  });
}

// ── run ───────────────────────────────────────────────────────────────────────────────────────────────────────
const VALUE_FLAGS = {
  '--dev': 'dev', '--ready': 'ready', '--migrate': 'migrate', '--migrate-down': 'down', '--db': 'db',
  '--db-per-worktree': 'dbwt', '--slots': 'slots', '--digest-base': 'digestBase', '--out': 'out',
  '--ready-timeout': 'readyTo', '--check-timeout': 'checkTo', '--deadline': 'deadline', '--port-from': 'portFrom',
};
const LIST_FLAGS = { '--check': 'checks', '--screenshot': 'shots', '--skip': 'skips', '--env': 'envs' };

async function runCmd(args, io) {
  const { out, err, cwd, die } = io;
  const env = { ...io.env };
  const id = args[0];
  if (!id) die('usage: verify-run.cjs run <id> [options]');

  // Arguments, left to right: the first problem wins, as in the .sh's loop.
  const o = { out: 'specs/reports', dev: '', ready: '', migrate: '', down: '', db: '', dbwt: 'false', slots: '.worktrees/slots.tsv',
    digestBase: '', readyTo: '90', checkTo: '600', deadline: '540', portFrom: '', confirmed: false, checks: [], shots: [], skips: [], envs: [] };
  let nshots = 0;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--confirmed') { o.confirmed = true; continue; }
    if (!Object.hasOwn(VALUE_FLAGS, a) && !Object.hasOwn(LIST_FLAGS, a)) die(`unknown option: ${a}`);
    if (i + 1 >= args.length) die(`${a} needs a value`);
    const v = args[++i];
    if (a === '--env') {
      if (!/^[A-Za-z_][^=]*=/s.test(v)) die(`--env takes KEY=value (got: ${v})`);
      if (/[^A-Za-z0-9_]/.test(cut(v)[0])) die(`--env: not a variable name: ${cut(v)[0]}`);
    }
    if (a === '--port-from' && !/^[0-9]+$/.test(v)) die('--port-from takes a port number');
    if (a === '--screenshot') nshots++;
    if (LIST_FLAGS[a]) o[LIST_FLAGS[a]].push(v); else o[VALUE_FLAGS[a]] = v;
  }
  if (o.dev && !o.ready) die('--dev needs --ready (a server nobody probes is a guess)');
  if ((o.migrate || o.down) && o.db !== 'local' && o.db !== 'shared') die('--db local|shared is required with a migration flag');
  if (o.down && !o.migrate) die('--migrate-down needs --migrate (down, then up again)');
  for (const [flag, key] of [['--ready-timeout', 'readyTo'], ['--check-timeout', 'checkTo'], ['--deadline', 'deadline']]) {
    if (!/^[0-9]+$/.test(o[key])) die(`${flag} takes a number of seconds (got: ${o[key]})`);
  }
  const readyTo = Number(o.readyTo); const checkTo = Number(o.checkTo); const deadline = Number(o.deadline);

  const top = repoTop(cwd) || path.resolve(cwd);
  const abs = (p) => path.resolve(top, p);
  if (!o.out) die('--out must not be empty'); // `${out}/<id>.verify` would be a folder at the root of the disk
  safeOut(o.out, id, top, env, die);
  try { fs.mkdirSync(abs(o.out), { recursive: true }); } catch { die(`cannot create ${o.out}`); }
  // The names the report and the output show: as the .sh spelled them, relative to the checkout, with `/`.
  const json = `${o.out}/${id}.${PHASE}.json`; const md = `${o.out}/${id}.${PHASE}.md`; const evdir = `${o.out}/${id}.${PHASE}`;
  try { fs.mkdirSync(abs(evdir), { recursive: true }); } catch { die(`cannot create ${evdir}`); }

  // ── COH-52: the ticket's own port and the dev server's log, substituted before the gate sees anything ──
  let port = '';
  if (o.portFrom) {
    const from = Number(o.portFrom);
    for (let p = from; p < from + 200 && p < 65535; p++) {
      if (!(await portBusy(p))) { port = String(p); break; }
    }
    if (!port) die(`no free port from ${o.portFrom}`);
    env.VERIFY_PORT = port;
    out(`verify-run: port ${port} for ${id}\n`);
  }
  const devLogAbs = path.join(abs(evdir), 'dev.log');
  const substWith = (log) => (s) => (port ? s.split('{port}').join(port) : s).split('{log}').join(log); // {port} and {log} in one value
  const subst = substWith(devLogAbs);
  // In a COMMAND a `\` is an escape character (the POSIX rules a profile is written in): on Windows {log} is put
  // there with forward slashes, which every program takes, or `C:\repo\dev.log` would arrive as `C:repodev.log`.
  const substCmd = WIN ? substWith(devLogAbs.split(path.sep).join('/')) : subst;
  const dev = substCmd(o.dev); const ready = isUrl(o.ready) ? subst(o.ready) : substCmd(o.ready);
  const migrate = o.migrate; const down = o.down;
  const checks = o.checks.filter(Boolean).map(substCmd).map(cut);
  const shots = o.shots.filter(Boolean).map(subst).map(cut);
  for (const ev of o.envs.map(subst)) { const [k, v] = cut(ev); env[k] = v; }

  const registry = path.join(abs(evdir), 'pgids');
  // A run that was killed outright (no handler runs) left its leaders behind: reap them first.
  if (isFile(registry)) {
    out(`verify-run: reaping what a killed run left behind (${recordedPids(registry)})\n`);
    await reapAll(registry, err);
  }

  // ── ask the gate about every command, before running any ──
  let gate = path.join(top, '.claude', 'hooks', 'cohorte-gate.py');
  if (!isFile(gate)) gate = path.join(mainCheckout(top), '.claude', 'hooks', 'cohorte-gate.py');
  const gateVerdict = (cmd) => { // allow|ask|deny — only exit 0 is an allow; 3 (defer) is an ask, python3 missing too
    if (!isFile(gate)) return 'allow';
    const r = run('python3', [gate, '--check', '--cwd', top, '--', cmd], { cwd: top, fullEnv: env, stdout: 'ignore', stderr: 'ignore', timeout: 60000 });
    return r.status === 0 ? 'allow' : r.status === 2 ? 'deny' : 'ask';
  };
  const denied = new Set(); let asks = '';
  const consider = (name, cmd) => {
    if (!cmd) return;
    const v = gateVerdict(cmd);
    if (v === 'deny') denied.add(name);
    else if (v === 'ask') asks += `\n  - ${name}: ${cmd}`;
  };
  consider('migrate', migrate);
  consider('migrate-down', down);
  consider('dev', dev);
  if (ready && !isUrl(ready)) consider('ready', ready);
  for (const [name, cmd] of checks) consider(name, cmd);
  if (asks && !o.confirmed) {
    err(`verify-run: the project gate asks for confirmation before:${asks}\n`);
    err('verify-run: nothing was started. Ask the human; on yes re-run with --confirmed.\n');
    return 4;
  }

  // ── results ──
  const checksJson = []; const evidence = []; let mdRows = '';
  let anyPass = false; let anyFail = false; let e2eState = '';
  let digest = ''; let digestAfter = ''; let finalWritten = false;
  const addEvidence = (p) => { if (!evidence.includes(p)) evidence.push(p); };
  /** addCheck(name, PASS|FAIL|SKIPPED, exit|'' , seconds, cmd, log, note) */
  const addCheck = (name, status, exit, seconds, cmd, log, note) => {
    if (status === 'PASS') anyPass = true;
    if (status === 'FAIL') anyFail = true;
    if ((name === 'e2e' || name.startsWith('e2e:')) && e2eState !== 'FAIL') e2eState = status;
    checksJson.push(`{"name":"${jsonStr(name)}","status":"${status}","exit":${exit === '' ? 'null' : exit},"seconds":${seconds || 0},"cmd":"${jsonStr(cmd)}","log":"${jsonStr(log)}","note":"${jsonStr(note)}"}`);
    mdRows += `| \`${name}\` | ${status} | ${log ? `\`${log}\`` : ''} | ${note} |\n`;
    if (log) addEvidence(log);
    out(`  ${status}  ${name}${note ? ` — ${note}` : ''}\n`);
  };
  const writeReport = (verdict, reason) => {
    const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const h = git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: top });
    const head = h.status === 0 && h.stdout ? h.stdout : 'none';
    const q = (s) => (s ? `"${jsonStr(s)}"` : 'null');
    writeText(abs(json), `{"id":"${jsonStr(id)}","phase":"${PHASE}","ts":"${ts}","verdict":"${verdict}","reason":"${jsonStr(reason)}","head":"${head}",`
      + `"digest_base":${q(o.digestBase)},"digest":${q(digest)},"digest_after":${q(digestAfter)},"checks":[${checksJson.join(',')}],"evidence":[${evidence.map((e) => `"${jsonStr(e)}"`).join(',')}]}\n`);
    writeText(abs(md), `# ${PHASE} — ${id}\n\n**Verdict: ${verdict}**${reason ? ` — ${reason}` : ''}  \n\`${ts}\` · HEAD \`${head}\` · digest \`${digest || 'none'}\`\n\n`
      + `| check | status | evidence | note |\n| --- | --- | --- | --- |\n${mdRows}\nMachine verdict: \`${json}\`. Logs and screenshots: \`${evdir}/\`.\n`);
    finalWritten = true;
  };

  // ── leaders: started, recorded, stopped ──
  const token = crypto.randomBytes(12).toString('hex');
  const remember = (pid) => fs.appendFileSync(registry, `${pid} ${token}\n`);
  const forget = (pid) => {
    if (!isFile(registry)) return;
    const left = readLines(registry).filter((l) => l !== `${pid} ${token}`);
    if (left.length) fs.writeFileSync(registry, `${left.join('\n')}\n`); else fs.rmSync(registry, { force: true });
  };
  const startLeader = (seconds, logFd, mode, payload) => {
    const h = spawnTree(process.execPath, [SELF, '__leader', `verify-run:${token}`, String(seconds), mode, payload],
      { cwd: top, fullEnv: env, stdout: logFd, stderr: logFd, timeoutMs: seconds > 0 ? seconds * 1000 : 0, graceMs: 5000 });
    if (h.pid) remember(h.pid);
    return h;
  };
  const state = { aborted: 0, current: null };
  const guard = () => { if (state.aborted) throw ABORT; };
  let server = null;
  const stopServer = async (graceMs) => {
    if (!server) return;
    const pid = server.pid; server = null;
    await killTree(pid, { graceMs }); forget(pid);
  };

  /** Run under a timeout as the root of its own tree → { status (124 = timeout, 126 = needs a shell), unsupported } */
  const timed = async (seconds, log, mode, payload) => {
    const t = seconds > 0 ? seconds : 1;
    const fd = fs.openSync(abs(log), 'w');
    try {
      if (mode === 'line') {
        const p = readCommand(payload, env);
        if (!p.ok) { fs.writeSync(fd, `verify-run: not run — ${needsShell(p.reason)}\n`); return { status: 126, unsupported: p.reason }; }
      }
      const h = startLeader(t, fd, mode, payload);
      state.current = h;
      const r = await h.done;
      if (h.pid) {
        // A timed-out check's own children may survive the leader: reap the group either way. Not on Windows,
        // where a tree is found through its root and the root is gone (its pid may already be someone else's).
        if (!WIN) await killTree(h.pid, { graceMs: 2000 });
        forget(h.pid);
      }
      state.current = null;
      guard();
      return { status: r.status, unsupported: null };
    } finally { fs.closeSync(fd); }
  };

  const cleanup = async () => {
    await stopServer(10000);
    await reapAll(registry, err);
    if (!finalWritten) {
      addCheck('run', 'FAIL', '', 0, '', '', 'interrupted before the run completed');
      writeReport('FAIL', 'interrupted');
    }
  };
  // What `trap … INT TERM HUP` was. Windows delivers Ctrl+C, Ctrl+Break and the console closing; a
  // TerminateProcess (taskkill /F, process.kill) runs nothing: the crash-safe verdict and the list below stay.
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 143, ...(WIN ? { SIGBREAK: 130 } : {}) };
  const handlers = Object.entries(signals).map(([sig, code]) => {
    const fn = () => { if (state.aborted) return; state.aborted = code; if (state.current) state.current.kill(2000); };
    process.on(sig, fn);
    return [sig, fn];
  });
  // Last resort (an exception nobody caught): nothing asynchronous runs any more.
  const onExit = () => { if (server && server.pid) killTreeSync(server.pid, { graceMs: 0 }); if (state.current && state.current.pid) killTreeSync(state.current.pid, { graceMs: 0 }); };
  process.on('exit', onExit);

  const started = nowS();
  const remaining = () => Math.max(0, deadline - (nowS() - started));
  const featureDigest = () => {
    if (!o.digestBase) return '';
    const cjs = path.join(__dirname, 'feature-diff.cjs');
    if (isFile(cjs)) return run(process.execPath, [cjs, '--base', o.digestBase, '--digest'], { cwd: top, fullEnv: env }).stdout.trim();
    // Until the switch-over ships feature-diff.cjs beside this file: its shell version, where there is a `sh`.
    const sh = path.join(__dirname, 'feature-diff.sh');
    if (WIN || !isFile(sh)) return '';
    return run('sh', [sh, '--base', o.digestBase, '--digest'], { cwd: top, fullEnv: env }).stdout.trim();
  };
  const verdictAndExit = (reason) => {
    const [v, code] = anyFail ? ['FAIL', 1] : anyPass ? ['PASS', 0] : ['SKIPPED', 3];
    writeReport(v, reason);
    out(`verify-run: ${v} — ${json}\n`);
    throw new Exit(code);
  };
  /** runStep(name, cmd, timeout) → true on PASS */
  const runStep = async (name, cmd, timeout) => {
    if (denied.has(name)) { addCheck(name, 'SKIPPED', '', 0, cmd, '', 'denied by the project gate (gate.deny) — not run'); return false; }
    const left = remaining();
    if (left <= 0) { addCheck(name, 'FAIL', '', 0, cmd, '', 'run deadline reached before it started'); return false; }
    const tmo = timeout < left ? timeout : left;
    const log = `${evdir}/${fileSafe(name)}.log`;
    const t0 = nowS();
    const r = await timed(tmo, log, 'line', cmd);
    const dt = nowS() - t0;
    if (r.status === 0) { addCheck(name, 'PASS', 0, dt, cmd, log, ''); return true; }
    if (r.unsupported) addCheck(name, 'FAIL', r.status, dt, cmd, log, `not run — ${needsShell(r.unsupported)}`);
    else if (r.status === 124) addCheck(name, 'FAIL', 124, dt, cmd, log, `timed out after ${tmo}s`);
    else addCheck(name, 'FAIL', r.status, dt, cmd, log, `exit ${r.status}`);
    return false;
  };

  const body = async () => {
    // Crash-safe: an old PASS must never survive a run that dies half-way.
    writeText(abs(json), `{"id":"${jsonStr(id)}","phase":"${PHASE}","verdict":"FAIL","reason":"incomplete — a run is in progress or died","checks":[],"evidence":[]}\n`);
    digest = featureDigest();
    for (const s of o.skips) { if (s) { const [name, reason] = cut(s); addCheck(name, 'SKIPPED', '', 0, '', '', reason); } }

    // ── database guard: never a shared DB ──
    if (migrate || down) {
      // Its own DB = a linked worktree that new-feature registered: a row for this branch's last path segment
      // (feature/<id>, fix/patch-<slug>) in the slot registry. A bare `git worktree add` shares the main
      // checkout's .env, and so its database.
      let ownDb = false;
      const gitDir = git(['rev-parse', '--git-dir'], { cwd: top }); const common = git(['rev-parse', '--git-common-dir'], { cwd: top });
      if (o.dbwt === 'true' && gitDir.status === 0 && common.status === 0 && path.resolve(top, gitDir.stdout) !== path.resolve(top, common.stdout)) {
        const regFile = path.isAbsolute(o.slots) ? o.slots : path.join(mainCheckout(top), o.slots);
        const wid = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: top }).stdout.split('/').pop();
        if (wid && readLines(regFile).some((l) => l.split('\t')[0] === wid)) ownDb = true;
      }
      if (o.db === 'shared' && !ownDb) {
        const why = `the dev database is marked shared (verify.db: shared) and this checkout has no database of its own (a feature worktree registered in ${o.slots}, with isolation.db_per_worktree) — refusing to migrate it`;
        if (migrate) addCheck('migrate', 'SKIPPED', '', 0, migrate, '', why);
        if (down) addCheck('rollback', 'SKIPPED', '', 0, down, '', why);
        verdictAndExit('shared database: nothing was migrated and the app was not started');
      }
    }

    if (migrate) {
      if (!(await runStep('migrate', migrate, checkTo))) verdictAndExit('migrations did not apply — the app was not started');
      if (down) {
        if (denied.has('migrate-down')) addCheck('rollback', 'SKIPPED', '', 0, down, '', 'denied by the project gate (gate.deny) — rollback not verified');
        else {
          const t0 = nowS();
          const rlog = `${evdir}/rollback.log`; const reup = `${evdir}/rollback.reup.log`;
          const s1 = (await timed(remaining(), rlog, 'line', down)).status;
          if (s1 === 0) {
            const s2 = (await timed(remaining(), reup, 'line', migrate)).status;
            try { fs.appendFileSync(abs(rlog), fs.readFileSync(abs(reup))); } catch { /* no second log */ }
            try { fs.rmSync(abs(reup), { force: true }); } catch { /* still held open (Windows): it stays beside the log */ }
            if (s2 === 0) addCheck('rollback', 'PASS', 0, nowS() - t0, `${down} && ${migrate}`, rlog, 'down then up again');
            else {
              addCheck('rollback', 'FAIL', s2, nowS() - t0, `${down} && ${migrate}`, rlog, `down worked, re-applying failed (exit ${s2}) — the dev DB is now behind`);
              verdictAndExit('re-applying migrations after the rollback failed');
            }
          } else {
            addCheck('rollback', 'FAIL', s1, nowS() - t0, down, rlog, `down migration failed (exit ${s1})`);
            verdictAndExit('the down migration failed');
          }
        }
      }
    }

    env.VERIFY_ARTIFACTS = abs(evdir);
    if (isUrl(ready)) env.VERIFY_BASE_URL = /^https?:\/\/[^/]+/.exec(ready)[0];

    const probe = async () => {
      if (isUrl(ready)) { const ok = await httpOk(ready); guard(); return ok; }
      return (await timed(10, `${evdir}/.probe.log`, 'line', ready)).status === 0;
    };

    if (dev) {
      if (denied.has('dev')) {
        addCheck('dev', 'SKIPPED', '', 0, dev, '', 'denied by the project gate (gate.deny) — app not started');
        verdictAndExit('the dev command is denied by the gate');
      }
      if (denied.has('ready')) {
        addCheck('ready', 'SKIPPED', '', 0, ready, '', 'the ready probe is denied by the project gate (gate.deny) — app not started');
        verdictAndExit('the ready probe is denied by the gate');
      }
      const devParsed = readCommand(dev, env);
      if (!devParsed.ok) {
        addCheck('dev', 'FAIL', '', 0, dev, '', `not run — ${needsShell(devParsed.reason)}`);
        verdictAndExit('the dev command needs a shell — the app was not started');
      }
      const readyParsed = isUrl(ready) ? { ok: true } : readCommand(ready, env);
      if (!readyParsed.ok) {
        addCheck('ready', 'FAIL', '', 0, ready, '', `not run — ${needsShell(readyParsed.reason)}`);
        verdictAndExit('the ready probe needs a shell — the app was not started');
      }
      // Something already answering means we would verify someone else's server.
      if (await probe()) {
        addCheck('ready', 'FAIL', '', 0, ready, '', 'the ready probe answered BEFORE the dev server started — another process holds it (a stale server, the main checkout\'s app?); stop it and re-run');
        verdictAndExit('the ready probe was already answering');
      }
      const devLog = `${evdir}/dev.log`;
      const fd = fs.openSync(devLogAbs, 'w');
      try { server = startLeader(0, fd, 'line', dev); } finally { fs.closeSync(fd); }
      let exited = null;
      server.done.then((r) => { exited = r; });
      addEvidence(devLog);
      const t0 = nowS();
      const rt = readyTo < remaining() ? readyTo : remaining();
      let ok = false;
      while (nowS() - t0 < rt) {
        if (exited || !server.pid) {
          const dst = (exited || await server.done).status;
          addCheck('ready', 'FAIL', dst, nowS() - t0, ready, devLog, `the dev server exited (status ${dst}) before it was ready`);
          const pid = server.pid; server = null;
          if (pid) { if (!WIN) await killTree(pid, { graceMs: 2000 }); forget(pid); }
          verdictAndExit('the dev server died before it was ready');
        }
        if (await probe()) { ok = true; break; }
        await sleep(1000); guard();
      }
      if (!ok) {
        addCheck('ready', 'FAIL', '', rt, ready, devLog, `not ready after ${rt}s`);
        verdictAndExit('the app never became ready');
      }
      addCheck('ready', 'PASS', 0, nowS() - t0, ready, devLog, '');
    }

    for (const [name, cmd] of checks) await runStep(name, cmd, checkTo);

    let shotsOk = 0; let shotsBad = 0;
    if (nshots > 0) {
      // node_modules/.bin/playwright — playwright.cmd on Windows — else the one on PATH. Never `npx`, never an install.
      const pw = resolveCommand(path.join(top, 'node_modules', '.bin', 'playwright'), { env, cwd: top }) || resolveCommand('playwright', { env, cwd: top });
      for (const [sname, surl] of shots) {
        // The URL is data: a plain http(s) URL only, handed over as ONE argument.
        if (!isUrl(surl)) { addCheck(`screenshot:${sname}`, 'SKIPPED', '', 0, surl, '', 'not an http(s) URL — not captured'); continue; }
        if (!pw) { shotsBad++; addCheck(`screenshot:${sname}`, 'SKIPPED', '', 0, '', '', 'no local Playwright CLI (node_modules/.bin/playwright) — evidence not captured'); continue; }
        const f = `${evdir}/${fileSafe(sname)}`;
        const slog = `${f}.screenshot.log`;
        // COH-52: 360 px (the narrowest phone a mobile-first layout must hold) and desktop
        const r = await timed(60, slog, 'argv', JSON.stringify([
          [pw, 'screenshot', '--viewport-size=360,800', surl, `${f}.mobile.png`],
          [pw, 'screenshot', '--viewport-size=1280,800', surl, `${f}.desktop.png`]]));
        if (r.status === 0) {
          shotsOk++;
          addCheck(`screenshot:${sname}`, 'PASS', 0, 0, surl, `${f}.mobile.png`, '360 px and desktop — it proves the page rendered, not that it is right');
          addEvidence(`${f}.desktop.png`);
        } else {
          // Evidence tooling failing (no browser installed) never fails the verdict.
          shotsBad++;
          addCheck(`screenshot:${sname}`, 'SKIPPED', r.status, 0, surl, slog, 'screenshot failed — see the log');
        }
      }
      // COH-52: the flow works (the e2e passed) and every route the ticket touched rendered at 360 px — the
      // mobile-first DoD item is proven by the run, not left to "ship anyway?"
      if (e2eState === 'PASS' && shotsOk > 0 && shotsBad === 0) addCheck('mobile', 'PASS', 0, 0, '', '', `the e2e passed and every route rendered at 360 px (${shotsOk})`);
      else if (e2eState === 'FAIL') addCheck('mobile', 'SKIPPED', '', 0, '', '', 'the e2e failed — mobile-first not proven');
      else addCheck('mobile', 'SKIPPED', '', 0, '', '', `needs the e2e PASS and every route captured at 360 px (e2e: ${e2eState || 'not run'}, ${shotsOk}/${nshots} captured)`);
    }

    await stopServer(10000);
    guard(); // interrupted while the server was stopping: the report says so, never PASS with exit 143

    if (digest) {
      digestAfter = featureDigest();
      if (digestAfter && digestAfter !== digest) {
        addCheck('tree', 'FAIL', '', 0, '', '', 'the checks changed the feature diff (a file written outside specs/ and .claude/, not gitignored) — /cohorte-ship would call the review stale; send outputs to $VERIFY_ARTIFACTS or gitignore them');
      }
    }
    verdictAndExit('');
  };

  let code = 1; let crash = null;
  try { await body(); } catch (e) {
    if (e instanceof Exit) code = e.code;
    else if (e === ABORT) code = state.aborted;
    else crash = e;
  }
  try { await cleanup(); } catch (e) { crash = crash || e; }
  for (const [sig, fn] of handlers) process.removeListener(sig, fn);
  process.removeListener('exit', onExit);
  if (state.aborted) return state.aborted;
  if (crash) { err(`verify-run: internal error — ${crash && crash.stack ? crash.stack : crash}\n`); return 1; }
  return code;
}

// ── stop ──────────────────────────────────────────────────────────────────────────────────────────────────────
async function stopCmd(args, io) {
  const { out, err, cwd, die } = io;
  const id = args[0];
  if (!id) die('usage: verify-run.cjs stop <id> [--out <dir>]');
  let dir = 'specs/reports';
  for (let i = 1; i < args.length; i++) {
    if (args[i] !== '--out') die(`unknown option: ${args[i]}`);
    if (i + 1 >= args.length) die('--out needs a value');
    dir = args[++i];
  }
  const top = repoTop(cwd) || path.resolve(cwd);
  if (!dir) die('--out must not be empty');
  safeOut(dir, id, top, io.env, die);
  const reg = path.join(path.resolve(top, dir), `${id}.${PHASE}`, 'pgids');
  if (!isFile(reg)) { out(`verify-run: nothing recorded as running for ${id}\n`); return 0; }
  const gs = recordedPids(reg);
  await reapAll(reg, err);
  out(`verify-run: stopped process group(s) ${gs}\n`);
  return 0;
}

/** Runs the command; resolves to the exit code. `io`: { cwd, env, out(text), err(text) } — injectable for tests. */
async function main(argv, io = {}) {
  const err = io.err || ((s) => process.stderr.write(s));
  const ctx = {
    cwd: io.cwd || process.cwd(), env: io.env || process.env, err,
    out: io.out || ((s) => process.stdout.write(s)),
    die: (msg) => { err(`verify-run: ${msg}\n`); throw new Exit(2); },
  };
  const [cmd = '', ...rest] = argv;
  try {
    if (cmd === '__leader') return await leaderMain(rest);
    if (cmd === 'run') return await runCmd(rest, ctx);
    if (cmd === 'rollback-check') return rollbackCheck(rest, ctx);
    if (cmd === 'stop') return await stopCmd(rest, ctx);
    ctx.die(USAGE);
  } catch (e) {
    if (e instanceof Exit) return e.code;
    throw e;
  }
  return 2;
}

module.exports = { main, rollbackCheck: (spec, io = {}) => main(['rollback-check', spec], io) };
// No process.exit(): on Windows it can cut what was just written to a pipe. The exit code is set, Node ends by itself.
if (require.main === module) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`verify-run: ${e && e.stack ? e.stack : e}\n`); process.exitCode = 1; });
}
