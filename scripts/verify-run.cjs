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
//                              dev server's log, <evidence>/dev.log, absolute) substituted — e.g. the e2e's mail log.
//                              Only what verify.e2e_env declares, with the value declared there: a variable can make
//                              a program run anything (`MAKEFLAGS=--eval=…`), and no list of names would hold them
//                              all. Read from .claude/profile.json, which the gate keeps agents from writing
//   --migrate "<cmd>"          apply migrations before the app starts
//   --migrate-optional         the ticket declares no migration: a failing --migrate is SKIPPED with its reason, and
//                              nothing runs on that database (never a FAIL)
//   --migrate-down "<cmd>"     down, then --migrate again (check `rollback`)
//   --db local|shared          required with any migration flag (profile verify.db)
//   --db-per-worktree true|false   (profile isolation.db_per_worktree)
//   --slots <path>             the isolation slot registry (profile isolation.registry, .worktrees/slots.tsv)
//   --skip "<name>=<reason>"   record a check as SKIPPED without running anything
//   --digest-base <sha>        record feature-diff --digest of the verified tree (ship compares it)
//   --out <dir>                default specs/reports; inside the checkout or the temp folder
//   --ready-timeout <s>  (90)  --check-timeout <s> (600)  --deadline <s> (540, whole run)
//   --confirmed                the human approved, in this session, the commands the gate would ask for
//
// The project gate (.claude/hooks/cohorte-gate.py) is asked, in `--check` mode, about every command this script
// was handed BEFORE running any of them. Exit 0 (allow) means the gate approved it: no rule denies or asks, and it
// is a command of the project's .claude/profile.json or covered by a permissions.allow rule. Exit 2 (deny) ⇒ that
// check is SKIPPED, never run. Exit 1 (ask), 3 (defer: no gate rule matched, so only Claude Code's permission
// would have decided) or anything else (no Python for it included) ⇒ exit 4 with the list, nothing started, unless
// --confirmed. Claude Code approves this script itself through the allowlisted <core>/pipeline/scripts/, so a
// deferred command run from here would have had NO prompt at all: defer counts as ask.
//
// `--confirmed` is an ordinary argument: the agent can set it. It relays the human's approval, given in chat in an
// attended session, and that is all it does. It never overrides a deny (a denied command is SKIPPED whatever the
// flag says), and it approves nothing for the PreToolUse hook, which judges the commands of this call on its own
// and asks the human (denies, when unattended) for any it would not approve. The gate stays the authority; this
// script never widens what it allows. Under a gate older than the Node scripts, which cannot read this call, the flag
// does nothing.
//
// (`stop`: 0 nothing recorded is running any more · 1 something is, and it is not ours to stop.)
// Exit: 0 PASS · 1 FAIL · 3 SKIPPED (nothing verified) · 4 needs the human's confirmation · 2 usage, or a command
// that needs a shell (nothing was started; the report says FAIL) · 130 / 143 / 129 interrupted (INT / TERM / HUP).
// Never touches git state: no checkout, commit, push or merge — it reads HEAD and diffs, that's all.
//
// ── process trees ─────────────────────────────────────────────────────────────────────────────────────────────
// `pnpm dev` is a tree (pnpm → node → watchers). Killing one pid orphans the server on its port, so every command
// is run by a LEADER: this file again, started as the root of its own tree (`node verify-run.cjs __leader
// verify-run:<token>`). WHAT it runs is not on that command line: this script is allowlisted, so an argument that is
// executed would be a way around the gate for whoever can type one. The run hands it over on an IPC channel, and
// `__leader` without one runs nothing. That keeps a plain command line from ordering anything; it is no lock: a caller
// that sets NODE_CHANNEL_FD to a socket of its own can supply an order. What denies `__leader` to a caller is the gate
// (core/hooks/gate/indirect.py VERIFY_VERBS). The leader starts
// the programs inside its own process group (lib/proc.cjs runSteps with `detached: false` — the one runner preflight uses
// too); stopping it stops the group and every descendant (POSIX), or `taskkill /T /F` its tree (Windows). Every
// live leader is listed in <evidence>/pgids, one `<pid> <token>` per line: the end of the run
// stops them all, and a run that was killed outright (SIGKILL, TerminateProcess: no handler runs) is reaped by
// `stop` or by the next run from that list.
//
// That list sits in the worktree, where an agent can write, and `stop` runs unprompted: a pid read from it is never
// trusted as such. Before a recorded leader is stopped, the process must be alive, lead its own group (POSIX) and
// show `__leader verify-run:<token>` in its command line, with the token recorded beside it — a random token of
// the run that started it. (For this version also `bash … verify-run:<token>`: the leader of a run started by the .sh,
// before cohorte was updated.) The pid of anything else (the flow engine, a detached drive) is refused: said, KEPT in
// the list while it lives, never reported as stopped — `stop` then exits 1. A pid that was given to a newer process
// since the list was written is dropped.
//
// Differences from the .sh, on purpose:
//   - A command is read and run without a shell when that gives exactly what bash gives (lib/proc.cjs readCommand):
//     words, quotes, `\`, KEY=value prefixes, $NAME / ${NAME}, a leading ~/, `a && b`, `2>&1` (and `a | b` with pipefail, where there is no bash).
//     Any other line (`;`, `||`, `&`, `>`, `( )`, `$( )`, a glob, `test`, `export`…) is run by `bash -o pipefail -c`
//     on macOS and Linux, as the .sh did, in the same tree and under the same timeout. On Windows, or without bash, it
//     is NOT run: every command is read BEFORE anything runs, and one such command ⇒ exit 2, each one named on
//     stderr with its reason (and the rewrite, when it is mechanical), the report FAIL with the same note per check —
//     and nothing is started, not the migration, not the app, not the other checks. It is a mistake in the profile,
//     said the way preflight says it (exit 2), not a failed check.
//   - {log} in a command goes into a line a shell may read: a path a shell would act on (a blank or a `;` outside
//     quotes) is refused there (exit 2), or the path would be run.
//   - SIGHUP ends the run with 129 (128 + 1), as every port; the .sh's trap exited 143 for INT, TERM and HUP alike
//     (INT is 130 here, as it already was).
//   - An id that Windows cannot hold as a file name (`nul`, `con.x`, a final dot) is refused on every OS: it names
//     <out>/<id>.verify.json in a checkout shared across machines. A check with such a name keeps it in the
//     report; its log file gets a `_` in front (`_nul.log`).
//   - A spec saved as UTF-16 with its byte-order mark (Windows PowerShell's `>`) is read; the .sh saw no front
//     matter in it and answered "no migrations".
//   - An option that takes a value and is the last argument is a usage error (exit 2). The .sh looped forever.
//   - The usage line is `usage: verify-run.cjs …` at the start of the line, as in every port (the .sh prefixed it
//     with `verify-run: `).
//   - A missing <id> / <spec.md> is a usage error, exit 2 with `usage: verify-run.cjs …`. The .sh exited 1 with
//     bash's own `line N: 1: usage: …`, the code that also means "FAIL".
//   - --ready-timeout, --check-timeout and --deadline must be whole numbers (exit 2); the .sh went on with a
//     bash arithmetic error.
//   - The report is always valid JSON: control characters in a command or a note are escaped, --digest-base is
//     escaped, and `head` is "none" outside a repository or before the first commit (the .sh wrote a raw line break
//     there, between "HEAD" and "none").
//   - rollback-check reads a spec that starts with a BOM (Windows editors): the .sh did not see its front-matter
//     and answered "no migrations" — failing open.
//   - The ready probe of a URL is made by Node itself (no curl, wget or `node -e`); it ignores proxy variables. Node does
//     not read the system's certificate authorities, as curl did: on this machine any certificate is accepted; elsewhere
//     one Node cannot verify is not ready, and the report names NODE_EXTRA_CA_CERTS.
//   - There is no watchdog process beside each check: the timeout is this process's timer, and the leader carries
//     a backstop of its own for the case where this process was killed outright.
//   - On a timeout or a stop the tree gets SIGTERM, a grace period, then SIGKILL on POSIX; on Windows there is no
//     graceful stop of a console tree: `taskkill /T /F` at once.
//   - A log file name replaces each character outside [A-Za-z0-9._-] by one `_` (the .sh: one per byte under
//     LC_ALL=C, so `é` gave `__` there and `_` here).
//   - A --check / --skip / --env value holding a line break stays ONE entry (the .sh split it in several). In a
//     command, a line break outside quotes is never read as a space.
//   - `--check "smoke="` when the profile has no such command is SKIPPED, `nothing to run` (the .sh reported PASS); when
//     the profile has one, or knows no such name, it is a usage error (exit 2).
//   - An empty --out is a usage error (exit 2): it named a folder at the root of the disk.
//   - {log} is substituted with forward slashes in a command on Windows (a `\` is an escape character there); in
//     an --env value it is the native path.
//   - The --out refusal looks at `.claude` under HOME, USERPROFILE and the OS's home folder, not HOME alone.

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const {
  WIN, run, spawnTree, killTree, killTreeSync, resolveCommand, runSteps, readCommand, pidAlive, sleep, timerMs,
  readText, readLines, writeText, isFile, cohorteInstallOf, badFileName, deviceInPath, refusalText, refusalLines,
  git, repoTop, mainCheckout, outsideCheckout, oldGates, procStart, readProfile, pick, usable, runMain,
  runGate,
} = require('./lib/index.cjs');

const SELF = __filename;
const USAGE = 'usage: verify-run.cjs run <id> [options] | rollback-check <spec.md> | stop <id>';
const PHASE = 'verify';

/** Leaves the command with this exit code (what `exit N` was in the .sh). */
class Exit { constructor(code) { this.code = code; } }
const ABORT = Symbol('interrupted');

const nowS = () => Math.floor(Date.now() / 1000);
const isUrl = (s) => /^https?:\/\//.test(s);
const cut = (s) => { const i = s.indexOf('='); return i === -1 ? [s, s] : [s.slice(0, i), s.slice(i + 1)]; }; // ${s%%=*} ${s#*=}
/** A check's name as a file name: other characters become `_`, and a name Windows keeps for itself (`con`, `nul.x`, a final dot) gets a `_` in front. */
const fileSafe = (s) => { const f = Array.from(s, (c) => (/[A-Za-z0-9._-]/.test(c) ? c : '_')).join(''); return badFileName(f) ? `_${f.replace(/\.+$/, '')}` : f; };

// What goes between the quotes of a JSON string. As the .sh: no carriage return, and a final line break dropped.
function jsonStr(s) { return JSON.stringify(String(s).replace(/\r/g, '').replace(/\n$/, '')).slice(1, -1); }

// ── safe_out ──────────────────────────────────────────────────────────────────────────────────────────────────
// This script runs unprompted (the allowlisted <core>/pipeline/scripts/) and writes <out>/<id>.<phase>.*: never
// inside the machine-wide cohorte install (the core every project runs, the flow's state, the global cohorte-*
// files), through a symlink or `..` either — and whatever the case of the letters where the disk ignores it.
function safeOut(out, id, base, env, die) {
  if (id === '' || id.startsWith('.') || /[^A-Za-z0-9._-]/.test(id)) die(`the id must be letters, digits, '.', '_' or '-' (got: ${id})`);
  if (badFileName(id)) die(`the id cannot name a file: ${id} — ${badFileName(id)}`); // <out>/<id>.verify.json, on every machine
  if (out.split(WIN ? /[\\/]/ : '/').includes('..')) die(`--out must not contain '..' (got: ${out})`);
  if (deviceInPath(out)) die(`--out ${out} — ${deviceInPath(out)}`);
  const install = cohorteInstallOf(path.resolve(base, out), env);
  if (install) die(`--out ${out} is inside the cohorte install (${install.dir}) — refusing to write there`);
  const outside = outsideCheckout(path.resolve(base, out), base);
  if (outside) die(`--out ${out} ${outside}`);
}

// ── rollback-check ────────────────────────────────────────────────────────────────────────────────────────────
function rollbackCheck(args, io) {
  const { out, err, cwd, die } = io;
  const spec = args[0];
  if (!spec) io.usage('usage: verify-run.cjs rollback-check <spec.md>');
  if (deviceInPath(spec)) die(`no such spec: ${spec} — ${deviceInPath(spec)}`);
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
  if (info.args) return info.args.some((a, i) => a === '__leader' && info.args[i + 1] === marker) || (path.basename(info.args[0]) === 'bash' && info.args.includes(marker));
  return new RegExp(`(^|[ "])__leader"? "?${marker}([ "]|$)`).test(info.line)
    || (!WIN && new RegExp(`^(?:\\S*/)?bash .*\\s${marker}(?:\\s|$)`, 's').test(info.line)); // started by verify-run.sh, before the update
}
const signal0 = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function looksAlive(pidText) {
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  return pidAlive(pid) || (!WIN && pid > 1 && signal0(-pid));
}
/** The number was given to another process after the list was last written: what was recorded is long gone. */
function recycled(pidText, file) {
  const start = procStart(Number(pidText));
  try { return typeof start === 'number' && start > fs.statSync(file).mtimeMs / 1000 + 3; } catch { return false; }
}
/**
 * Stop every leader a run recorded, once it is proven ours. What is alive and not proven ours is left running AND in
 * the list; the list goes when nothing is left in it. → { stopped: pids, kept: pids }
 */
async function reapAll(file, err) {
  const stopped = []; const kept = []; const lines = [];
  if (!isFile(file)) return { stopped, kept };
  for (const line of readLines(file)) {
    const [g = '', t = ''] = line.trim().split(/[ \t]+/);
    if (!/^\d+$/.test(g) || Number(g) <= 1) continue; // no process a run could have recorded
    if (ours(g, t)) {
      await killTree(Number(g), { graceMs: 5000 });
      for (let i = 0; i < 20 && ours(g, t); i++) await sleep(100); // SIGKILL was sent: it is a matter of milliseconds
      if (!ours(g, t)) { stopped.push(g); continue; }
      err(`verify-run: could not stop ${g}\n`);
    } else if (!looksAlive(g) || recycled(g, file)) continue;
    else err(`verify-run: not stopping ${g} — not a process group this script started (refused)\n`);
    if (!kept.includes(g)) kept.push(g);
    lines.push(line);
  }
  if (lines.length) fs.writeFileSync(file, `${lines.join('\n')}\n`); else fs.rmSync(file, { force: true });
  return { stopped, kept };
}
const recordedPids = (file) => readLines(file).map((l) => `${l.trim().split(/[ \t]+/)[0]} `).join('');

// ── the leader: one command, read without a shell, its programs in the leader's own group ─────────────────────
const say2 = (text) => { try { fs.writeSync(2, text); } catch { /* the log is gone */ } };

/** What the run that started this process hands over · null without an IPC channel to it, or when it ended first. */
const handedOver = () => new Promise((resolve) => {
  if (!process.channel || !process.connected) { resolve(null); return; }
  process.once('message', resolve);
  process.once('disconnect', () => resolve(null));
});

/** __leader verify-run:<token>, and over the channel: { token, seconds, steps (readCommand's), env (the programs') }. */
async function leaderMain(args) {
  const order = await handedOver();
  if (process.connected) process.disconnect(); // the programs get no part of it, and it does not keep us alive
  if (!order || !Array.isArray(order.steps) || !order.env || args[0] !== `verify-run:${order.token}`) {
    say2('verify-run: __leader is started by a run, which hands it what to do — nothing was run\n');
    return 2;
  }
  const { steps, env, seconds: t } = order;
  // Backstop: the run that started us enforces the timeout. Were it killed outright, nobody would: we end ourselves.
  if (t > 0) {
    setTimeout(() => {
      if (WIN) { killTreeSync(process.pid, { graceMs: 0 }); process.exit(124); }
      process.on('SIGTERM', () => {});
      try { process.kill(-process.pid, 'SIGTERM'); } catch { /* not a group leader */ }
      setTimeout(() => { try { process.kill(-process.pid, 'SIGKILL'); } catch { /* same */ } process.exit(124); }, 5000);
    }, timerMs((t + 15) * 1000)).unref();
  }
  // The shared runner (lib/proc.cjs runSteps), with nothing detached: every program stays in OUR group, which is
  // what the run that started us stops. Our stdout and stderr are the check's log.
  return (await runSteps(steps, { fullEnv: env, detached: false, out: 1, err: 2 })).status;
}

// ── probes ────────────────────────────────────────────────────────────────────────────────────────────────────
const isLoopback = (ip) => /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/i.test(ip) || ip === '::1';
/** Does this host name lead to this machine, and nowhere else? */
async function leadsHere(host) {
  try { return (await dns.promises.lookup(host.replace(/^\[|\]$/g, ''), { all: true })).every((a) => isLoopback(a.address)); } catch { return false; }
}
// Certificates signed by an authority Node does not know. (Node reads its own list, not the system's, where mkcert puts its.)
const UNKNOWN_CA = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT']);
/**
 * Does an http(s) URL answer below 400 within 3 s (what `curl -s -f --max-time 3` said)? Redirects are not followed.
 * → { ok, why }: `why` when something did answer, and it was no. On this machine any certificate will do: the
 * question is whether the app is up, not who it is. Elsewhere it is verified. `here`: injectable for tests.
 */
function httpProbe(url, here = leadsHere) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve({ ok: false, why: 'not a URL' }); return; }
    let settled = false; let req = null;
    const finish = (ok, why = '') => { if (settled) return; settled = true; clearTimeout(timer); resolve({ ok, why }); if (req) req.destroy(); };
    const timer = setTimeout(() => finish(false, 'no answer within 3 s'), 3000);
    const ask = (rejectUnauthorized) => {
      if (settled) return;
      try {
        // `accept`, as curl sends it: without one, a dev server's single-page fallback (Vite 4, webpack) answers 404
        req = (u.protocol === 'https:' ? https : http).get(u, { agent: false, headers: { accept: '*/*' }, rejectUnauthorized },
          (res) => { res.resume(); finish(res.statusCode < 400, res.statusCode < 400 ? '' : `it answered HTTP ${res.statusCode}`); });
        req.on('error', (e) => finish(false, UNKNOWN_CA.has(e.code) ? `the certificate of ${u.host} is signed by an authority Node does not know (${e.code}): set NODE_EXTRA_CA_CERTS to that authority's file in the environment cohorte runs in`
          : /^(?:ERR_TLS|CERT_)/.test(e.code || '') ? `the certificate of ${u.host} is refused (${e.code})` : ''));
      } catch { finish(false); }
    };
    if (u.protocol === 'https:') here(u.hostname).then((local) => ask(!local)); else ask(true);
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

/**
 * Is `--env name=value` what verify.e2e_env declares? The value as written in the profile, or with {port} and {log}
 * already substituted by the caller. `profiles`: the .claude/profile.json of this checkout and of its main one, the
 * files the gate reads too (never PIPELINE.md, which an agent may edit). `logs`: the ways to write {log}.
 */
function declaredEnv(profiles, name, value, logs) {
  return profiles.some((p) => {
    const env = pick(p, 'verify.e2e_env');
    if (!env || typeof env !== 'object' || !Object.hasOwn(env, name) || !['string', 'number', 'boolean'].includes(typeof env[name])) return false;
    const want = String(env[name]);
    if (value === want) return true;
    const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${want.split(/(\{port\}|\{log\})/).map((t) => (t === '{port}' ? '\\d{1,5}' : t === '{log}' ? `(?:${logs.map(esc).join('|')})` : esc(t))).join('')}$`).test(value);
  });
}

const COMMAND_KEYS = new Set(['smoke', 'e2e', 'test', 'test_quiet', 'lint', 'lint_quiet', 'typecheck', 'build', 'format', 'generate']);
/** Where the profile keeps the command of the check `name` (`smoke`, `smoke:<surface>`), whether it fills it in or not; null: nowhere. */
function commandKey(name, profile) {
  if (!profile) return null;
  const at = name.indexOf(':'); const kind = at < 0 ? name : name.slice(0, at); const surface = name.slice(at + 1);
  if (!COMMAND_KEYS.has(kind)) return null;
  if (at < 0) return `commands.${kind}`;
  const listed = Array.isArray(profile.surfaces) && profile.surfaces.some((s) => s && s.key === surface);
  return listed || pick(profile, `verify.surfaces.${surface}`) !== undefined ? `verify.surfaces.${surface}.${kind}` : null;
}

/**
 * May `log` take the place of {log} in this command? The project gate judged the command with `{log}` in it, and a shell
 * may read what is put there: a path that a shell would act on (`--out 'x;evil'`) is not put in a command line.
 */
function logFits(cmd, log) {
  const file = WIN ? log.replace(/\\/g, '/') : log;
  const nested = /\$[('\"]|`|<<|(?:^|[\s;&|()])#/.test(cmd); // the quotes seen here may then not be the ones a shell sees
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    if (cmd.startsWith('{log}', i)) {
      const acts = nested || !q ? /[\s$`"'\\;&|<>()*?[\]{}]/ : q === '"' ? /[$`"\\]/ : /'/;
      if (acts.test(file)) return false;
    }
    if (cmd[i] === '\\' && q !== "'") i++;
    else if (q) { if (cmd[i] === q) q = ''; } else if (cmd[i] === '"' || cmd[i] === "'") q = cmd[i];
  }
  return true;
}

async function runCmd(args, io) {
  const { out, err, cwd, die } = io;
  const env = { ...io.env };
  const id = args[0];
  if (!id) io.usage('usage: verify-run.cjs run <id> [options]');

  // Arguments, left to right: the first problem wins, as in the .sh's loop.
  const o = { out: 'specs/reports', dev: '', ready: '', migrate: '', down: '', db: '', dbwt: 'false', slots: '.worktrees/slots.tsv',
    digestBase: '', readyTo: '90', checkTo: '600', deadline: '540', portFrom: '', confirmed: false, migrateOptional: false, checks: [], shots: [], skips: [], envs: [] };
  let nshots = 0;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--confirmed') { o.confirmed = true; continue; }
    if (a === '--migrate-optional') { o.migrateOptional = true; continue; }
    if (!Object.hasOwn(VALUE_FLAGS, a) && !Object.hasOwn(LIST_FLAGS, a)) die(`unknown option: ${a}`);
    if (i + 1 >= args.length) die(`${a} needs a value`);
    const v = args[++i];
    if (a === '--env') {
      if (!/^[A-Za-z_][^=]*=/s.test(v)) die(`--env takes KEY=value (got: ${v})`);
      const name = cut(v)[0];
      if (/[^A-Za-z0-9_]/.test(name)) die(`--env: not a variable name: ${name}`);
    }
    if (a === '--port-from' && !/^[0-9]+$/.test(v)) die('--port-from takes a port number');
    if (a === '--screenshot') nshots++;
    if (LIST_FLAGS[a]) o[LIST_FLAGS[a]].push(v); else o[VALUE_FLAGS[a]] = v;
  }
  for (const k of ['dev', 'ready', 'migrate', 'down']) if (!o[k].trim()) o[k] = ''; // an empty command of the profile: there is none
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
  const devLogRel = `${o.out}/${id}.${PHASE}/dev.log`;
  const devLogAbs = path.join(abs(`${o.out}/${id}.${PHASE}`), 'dev.log');
  if (o.envs.length) {
    const profiles = [...new Set([top, mainCheckout(top)])].map((d) => readProfile(d, { pipeline: false })).filter(Boolean);
    for (const ev of o.envs) {
      const [name, value] = cut(ev);
      if (!declaredEnv(profiles, name, value, [devLogAbs, devLogRel])) die(`--env ${ev}: verify.e2e_env in .claude/profile.json does not declare this variable with this value — nothing was started. Declare it in PIPELINE.md and run \`cohorte sync\`, or write it in front of the command itself (\`${name}=… <command>\`)`);
    }
  }
  // `--check "smoke="`: the profile has no such command ⇒ nothing to run, and the run says so (SKIPPED). It has one, or
  // the name is none of its ⇒ the empty command is the caller's: a usage error, never a check that passes on nothing.
  const all = o.checks.filter(Boolean); o.checks = [];
  let profile;
  for (const c of all) {
    const [name, cmd] = cut(c);
    if (cmd.trim()) { o.checks.push(c); continue; }
    if (profile === undefined) profile = readProfile([top, mainCheckout(top)]);
    const key = commandKey(name, profile);
    if (!key) die(`--check "${c}": no command to run${profile ? ', and it is no command of the profile' : ', and there is no profile that would say why'} — give one, or --skip "${name}=<reason>"`);
    if (usable(pick(profile, key))) die(`--check "${c}": no command to run, and the profile has one (${key}: ${pick(profile, key)}) — pass it as it is there`);
    o.skips.push(`${name}=nothing to run: the profile has no ${key}`);
  }
  for (const c of [o.dev, isUrl(o.ready) ? '' : o.ready, ...o.checks]) {
    if (!logFits(c, devLogAbs)) die(`a command uses {log}, and the path of the log holds a character a shell acts on (${devLogAbs}) — write "{log}" in double quotes in the profile, or give --out a plain folder name; nothing was started: ${c}`);
  }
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

  // ── results ──
  const checksJson = []; const evidence = []; let mdRows = '';
  let anyPass = false; let anyFail = false; let e2eState = ''; const notChecked = [];
  let digest = ''; let digestAfter = ''; let finalWritten = false;
  const addEvidence = (p) => { if (!evidence.includes(p)) evidence.push(p); };
  /** addCheck(name, PASS|FAIL|SKIPPED, exit|'' , seconds, cmd, log, note) */
  const addCheck = (name, status, exit, seconds, cmd, log, note) => {
    if (status === 'PASS') anyPass = true;
    if (status === 'FAIL') anyFail = true;
    if (status === 'SKIPPED') notChecked.push(name);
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

  // ── every command is read before anything runs ──
  // One that only a shell can run, where there is no bash (Windows), is a mistake in the profile, not a failed
  // check: it is said now — exit 2, the report FAIL so that an older PASS does not survive — and nothing is started,
  // not the migration, not the app, not the checks that could have run (a half-run verify proves nothing).
  const refused = [];
  // what the app and the checks see besides (a migration does not): set before they start
  const appEnv = { VERIFY_ARTIFACTS: abs(evdir), ...(isUrl(ready) ? { VERIFY_BASE_URL: (/^https?:\/\/[^/]+/.exec(ready) || [ready])[0] } : {}) };
  const readCmd = (name, cmd, more = appEnv) => {
    if (!cmd) return;
    const p = readCommand(cmd, { ...env, ...more }, { cwd: top });
    if (!p.ok) refused.push([name, cmd, p.reason]);
  };
  readCmd('migrate', migrate, {});
  readCmd('migrate-down', down, {});
  readCmd('dev', dev);
  if (ready && !isUrl(ready)) readCmd('ready', ready);
  for (const [name, cmd] of checks) readCmd(name, cmd);
  if (refused.length) {
    for (const [name, cmd, reason] of refused) {
      err(refusalLines('verify-run', cmd, reason, { name, env, cwd: top }));
      addCheck(name, 'FAIL', '', 0, cmd, '', `not run — ${refusalText(reason)}`);
    }
    writeReport('FAIL', `${refused.length === 1 ? 'a command needs' : `${refused.length} commands need`} a shell — nothing was started`);
    err(`verify-run: nothing was started — fix the command${refused.length === 1 ? '' : 's'} in the profile. FAIL — ${json}\n`);
    return 2;
  }

  // ── ask the gate about every command, before running any ──
  let gate = path.join(top, '.claude', 'hooks', 'cohorte-gate.py');
  if (!isFile(gate)) gate = path.join(mainCheckout(top), '.claude', 'hooks', 'cohorte-gate.py');
  // allow|ask|deny — an allow is exit 0 and the word: a gate that crashed on its refusal ended with 0 (before 1.13.0).
  // 3 (defer) is an ask, a gate that could not run too: the reason is said once.
  let silent = '';
  const gateVerdict = (cmd) => {
    if (!isFile(gate)) return 'allow';
    const r = runGate(gate, ['--check', '--cwd', top, '--', cmd], { cwd: top, env: io.env });
    if (!r.ok) { silent = `${r.why} — ${r.fix}`; return 'ask'; }
    return r.status === 0 ? (/^gate: allow\s*$/.test(r.stdout.toString('utf8')) ? 'allow' : 'deny') : r.status === 2 ? 'deny' : 'ask';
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
  if (silent) err(`verify-run: the project gate could not answer: ${silent}\n`);
  // A gate older than the Node scripts says nothing about the commands of this call: nobody was asked, whatever the flag says.
  if (asks && oldGates(top, io.env).length) {
    err(`verify-run: this checkout's gate is older than the installed cohorte, and does not allow:${asks}\n`);
    err('verify-run: nothing was started, and --confirmed does not change that. Run `cohorte sync` in the project and commit it.\n');
    return 4;
  }
  if (asks && !o.confirmed) {
    err(`verify-run: the project gate asks for confirmation before:${asks}\n`);
    err('verify-run: nothing was started. Ask the human; on yes re-run with --confirmed.\n');
    return 4;
  }

  // ── leaders: started, recorded, stopped ──
  const token = crypto.randomBytes(12).toString('hex');
  const remember = (pid) => fs.appendFileSync(registry, `${pid} ${token}\n`);
  const forget = (pid) => {
    if (!isFile(registry)) return;
    const left = readLines(registry).filter((l) => l !== `${pid} ${token}`);
    if (left.length) fs.writeFileSync(registry, `${left.join('\n')}\n`); else fs.rmSync(registry, { force: true });
  };
  // The leader itself runs with OUR environment (a declared NODE_OPTIONS is for the app); the programs get `env`.
  const startLeader = (seconds, logFd, steps) => {
    const h = spawnTree(process.execPath, [SELF, '__leader', `verify-run:${token}`],
      { message: { token, seconds, steps, env }, cwd: top, fullEnv: io.env, stdout: logFd, stderr: logFd, timeoutMs: seconds > 0 ? seconds * 1000 : 0, graceMs: 5000 });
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

  /** Run `what` — a command, or steps — under a timeout as the root of its own tree → { status (124 = timeout, 126 = needs a shell), unsupported } */
  const timed = async (seconds, log, what) => {
    const t = seconds > 0 ? seconds : 1;
    const fd = fs.openSync(abs(log), 'w');
    try {
      let steps = what;
      if (typeof what === 'string') {
        const p = readCommand(what, env, { cwd: top }); // read once already, before anything ran
        if (!p.ok) { fs.writeSync(fd, `verify-run: not run — ${refusalText(p.reason)}\n`); return { status: 126, unsupported: p.reason }; }
        steps = p.steps;
      }
      const h = startLeader(t, fd, steps);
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
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, ...(WIN ? { SIGBREAK: 130 } : {}) }; // 128 + n, as every port (lib/entry.cjs)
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
  // feature-diff.cjs, which ships beside this file — the one implementation of the digest, the one ship-check asks
  // too. As its own process: it runs with THIS run's environment (--env), as the .sh ran feature-diff.sh.
  const featureDigest = () => {
    if (!o.digestBase) return '';
    return run(process.execPath, [path.join(__dirname, 'feature-diff.cjs'), '--base', o.digestBase, '--digest'], { cwd: top, fullEnv: env }).stdout.trim();
  };
  const verdictAndExit = (reason) => {
    const [v, code] = anyFail ? ['FAIL', 1] : anyPass ? ['PASS', 0] : ['SKIPPED', 3];
    // a PASS is about what ran: what did not run is said with it, never read as checked
    const why = [reason, v === 'PASS' && notChecked.length ? `not checked: ${notChecked.join(', ')}` : ''].filter(Boolean).join(' — ');
    writeReport(v, why);
    out(`verify-run: ${v}${why ? ` (${why})` : ''} — ${json}\n`);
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
    const r = await timed(tmo, log, cmd);
    const dt = nowS() - t0;
    if (r.status === 0) { addCheck(name, 'PASS', 0, dt, cmd, log, ''); return true; }
    if (r.unsupported) addCheck(name, 'FAIL', r.status, dt, cmd, log, `not run — ${refusalText(r.unsupported)}`);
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
      if (o.migrateOptional && !denied.has('migrate')) {
        const left = remaining(); const tmo = checkTo < left ? checkTo : left; const mlog = `${evdir}/migrate.log`; const t0 = nowS();
        const st = tmo > 0 ? (await timed(tmo, mlog, migrate)).status : 124;
        if (st !== 0) {
          const why = `the database could not be brought up to date (${st === 124 ? `timed out after ${tmo}s` : `exit ${st}`})`;
          addCheck('migrate', 'SKIPPED', st, nowS() - t0, migrate, tmo > 0 ? mlog : '', `${why} — this ticket declares no migration`);
          verdictAndExit(`${why}, and this ticket declares no migration: nothing was run on it`);
        }
        addCheck('migrate', 'PASS', 0, nowS() - t0, migrate, mlog, '');
      } else if (!(await runStep('migrate', migrate, checkTo))) verdictAndExit('migrations did not apply — the app was not started');
      if (down) {
        if (denied.has('migrate-down')) addCheck('rollback', 'SKIPPED', '', 0, down, '', 'denied by the project gate (gate.deny) — rollback not verified');
        else {
          const t0 = nowS();
          const rlog = `${evdir}/rollback.log`; const reup = `${evdir}/rollback.reup.log`;
          const s1 = (await timed(remaining(), rlog, down)).status;
          if (s1 === 0) {
            const s2 = (await timed(remaining(), reup, migrate)).status;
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

    Object.assign(env, appEnv);

    let answer = ''; // what the last probe of the URL was told, when that was no
    const probe = async () => {
      if (isUrl(ready)) { const r = await httpProbe(ready); guard(); answer = r.why; return r.ok; }
      return (await timed(10, `${evdir}/.probe.log`, ready)).status === 0;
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
      // Something already answering means we would verify someone else's server.
      if (await probe()) {
        addCheck('ready', 'FAIL', '', 0, ready, '', 'the ready probe answered BEFORE the dev server started — another process holds it (a stale server, the main checkout\'s app?); stop it and re-run');
        verdictAndExit('the ready probe was already answering');
      }
      const devLog = `${evdir}/dev.log`;
      const fd = fs.openSync(devLogAbs, 'w');
      try { server = startLeader(0, fd, readCommand(dev, env, { cwd: top }).steps); } finally { fs.closeSync(fd); }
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
        addCheck('ready', 'FAIL', '', rt, ready, devLog, `not ready after ${rt}s${answer ? ` — ${answer}` : ''}`);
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
        const r = await timed(60, slog, [
          [pw, 'screenshot', '--viewport-size=360,800', surl, `${f}.mobile.png`],
          [pw, 'screenshot', '--viewport-size=1280,800', surl, `${f}.desktop.png`],
        ].map((argv) => ({ pipeline: [{ argv, env: {}, mergeStderr: false }] })));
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
  if (!id) io.usage('usage: verify-run.cjs stop <id> [--out <dir>]');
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
  const { stopped, kept } = await reapAll(reg, err);
  if (stopped.length || !kept.length) out(stopped.length ? `verify-run: stopped process group(s) ${stopped.join(' ')}\n` : `verify-run: nothing recorded for ${id} is running any more\n`);
  if (kept.length) out(`verify-run: still running, NOT stopped: ${kept.join(' ')} — kept in ${dir}/${id}.${PHASE}/pgids\n`);
  return kept.length ? 1 : 0;
}

/** Runs the command; resolves to the exit code. `io`: { cwd, env, out(text), err(text) } — injectable for tests. */
async function main(argv, io = {}) {
  const err = io.err || ((s) => process.stderr.write(s));
  const ctx = {
    cwd: io.cwd || process.cwd(), env: io.env || process.env, err,
    out: io.out || ((s) => process.stdout.write(s)),
    die: (msg) => { err(`verify-run: ${msg}\n`); throw new Exit(2); },
    usage: (line) => { err(`${line}\n`); throw new Exit(2); }, // `usage: <script> …` at the start of the line, as every port
  };
  const [cmd = '', ...rest] = argv;
  try {
    if (cmd === '__leader') return await leaderMain(rest);
    if (cmd === 'run') return await runCmd(rest, ctx);
    if (cmd === 'rollback-check') return rollbackCheck(rest, ctx);
    if (cmd === 'stop') return await stopCmd(rest, ctx);
    ctx.usage(USAGE);
  } catch (e) {
    if (e instanceof Exit) return e.code;
    throw e;
  }
  return 2;
}

/**
 * `rollback-check <spec>` for a caller in this process (ship-check.cjs): synchronous, nothing printed.
 * → { status: 0 | 1 | 2, stdout, stderr } — the exit code and the text the command gives.
 */
function rollbackCheckOf(spec, io = {}) {
  let stdout = ''; let stderr = '';
  const ctx = {
    cwd: io.cwd || process.cwd(), out: (t) => { stdout += t; }, err: (t) => { stderr += t; },
    die: (msg) => { stderr += `verify-run: ${msg}\n`; throw new Exit(2); },
    usage: (line) => { stderr += `${line}\n`; throw new Exit(2); },
  };
  let status;
  try { status = rollbackCheck([spec], ctx); } catch (e) { if (!(e instanceof Exit)) throw e; status = e.code; }
  return { status, stdout, stderr };
}

module.exports = { main, rollbackCheck: rollbackCheckOf, httpProbe };
// runMain (lib/entry.cjs): no process.exit() after writing, a closed stdout/stderr is not a crash, an uncaught
// exception is one line.
if (require.main === module) runMain(main, { name: 'verify-run' });
