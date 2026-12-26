'use strict';
// Processes, the same on macOS, Linux and Windows — no shell anywhere.
//
//   run(cmd, args, opts)            run to completion (sync) → { status, stdout, stderr, signal, timedOut, error }
//   spawnTree(cmd, args, opts)      start in the background as the root of its own tree → handle
//   killTree(pid, opts)             stop a whole tree (async) · killTreeSync for exit handlers
//   resolveCommand(cmd, opts)       `command -v`: the file a command name runs, PATHEXT and .cmd shims included
//   parseCommandLine / runCommandLine / runSteps   a command the profile spells as ONE string, without a shell
//   procStart / sameProcess / pidAlive  who a pid is (a pid alone is not an identity)
//   sleepSync / sleep
//
// Windows: Node refuses to spawn a `.cmd`/`.bat` without a shell (CVE-2024-27980), and `npm`, `pnpm`, `gh` shims,
// `node_modules/.bin/*` are exactly that. Such a file is run through `cmd.exe /d /s /c "<line>"` with the line
// escaped here, argument by argument (the cross-spawn rules), and `windowsVerbatimArguments` so Node adds nothing.
// A `.exe`/`.com` is spawned directly. Nothing else ever goes through a command interpreter.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const WIN = process.platform === 'win32';

// ── sleeping ────────────────────────────────────────────────────────────────────────────────────────────────────
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
/** Block this thread for `ms` (no child process, no busy loop). */
function sleepSync(ms) { if (ms > 0) Atomics.wait(sleepCell, 0, 0, ms); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── which file a command name runs ──────────────────────────────────────────────────────────────────────────────
const envGet = (env, name) => {
  if (env[name] !== undefined) return env[name];
  const k = Object.keys(env).find((x) => x.toUpperCase() === name.toUpperCase()); // Windows: Path, PATH, path
  return k === undefined ? undefined : env[k];
};
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isExecutable = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return isFile(p); } catch { return false; } };

/**
 * The file `cmd` would run, or null. A name is searched on PATH; a name with a separator is taken relative to
 * `cwd`. On Windows every PATHEXT extension is tried (a bare `npm` is `npm.cmd`), and the current folder is NOT
 * searched for a bare name (cmd.exe would: a file planted in a checkout must not shadow `git`).
 * `platform`, `exists` are injectable for tests.
 */
function resolveCommand(cmd, opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const cwd = opts.cwd || process.cwd();
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const exists = opts.exists || (win ? isFile : isExecutable);
  if (typeof cmd !== 'string' || !cmd) return null;
  const exts = win
    ? (envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim()).filter(Boolean)
    : [];
  const variants = (base) => {
    if (!win) return [base];
    const own = P.extname(base);
    const out = [];
    if (own && exts.some((e) => e.toLowerCase() === own.toLowerCase())) out.push(base);
    for (const e of exts) out.push(base + e.toLowerCase());
    return out;
  };
  const hasSep = cmd.includes('/') || (win && cmd.includes('\\'));
  const dirs = hasSep ? [null] : String(envGet(env, 'PATH') || '').split(win ? ';' : ':').filter(Boolean);
  for (const d of dirs) {
    const base = d === null ? P.resolve(cwd, cmd) : P.join(d.replace(/^"(.*)"$/, '$1'), cmd);
    for (const v of variants(base)) if (exists(v)) return v;
  }
  return null;
}

// ── the cmd.exe line of a batch file (pure, tested on every platform) ───────────────────────────────────────────
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
function winEscapeCommand(file) { return file.replace(CMD_META, '^$1'); }
function winEscapeArg(arg, twice) {
  let a = String(arg);
  a = a.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"'); // backslashes before a quote are doubled, the quote escaped
  a = a.replace(/(?=(\\+?)?)\1$/, '$1$1');      // trailing backslashes doubled: they precede our closing quote
  a = `"${a}"`;
  a = a.replace(CMD_META, '^$1');
  if (twice) a = a.replace(CMD_META, '^$1');
  return a;
}
// A node_modules/.bin shim re-expands %* through cmd a second time.
const BIN_SHIM = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;
/** The text after `cmd.exe /d /s /c` that runs batch file `file` with `args`, each argument arriving intact. */
function winCommandLine(file, args) {
  const twice = BIN_SHIM.test(file);
  return `"${[winEscapeCommand(file), ...args.map((a) => winEscapeArg(a, twice))].join(' ')}"`;
}

/** How to spawn (cmd, args) on this platform: { file, args, options } or { error }. */
function spawnPlan(cmd, args, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return { file: cmd, args, options: {} };
  const env = opts.env || process.env;
  const resolved = resolveCommand(cmd, { ...opts, platform, env });
  if (!resolved) return { file: cmd, args, options: { windowsHide: true } }; // spawn reports ENOENT itself
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const bad = args.find((a) => /[\r\n]/.test(String(a)));
    if (bad !== undefined) return { error: Object.assign(new Error(`an argument with a line break cannot be passed to ${path.win32.basename(resolved)} (a batch file)`), { code: 'EINVAL' }) };
    return {
      file: envGet(env, 'ComSpec') || 'cmd.exe',
      args: ['/d', '/s', '/c', winCommandLine(resolved, args)],
      options: { windowsVerbatimArguments: true, windowsHide: true },
    };
  }
  return { file: resolved, args, options: { windowsHide: true } };
}

const mergedEnv = (opts) => (opts.fullEnv ? { ...opts.fullEnv } : { ...process.env, ...(opts.env || {}) });
const signalNumber = (sig) => (os.constants.signals[sig] || 0);

/**
 * Run a command to completion. Never throws, never uses a shell.
 *   opts: cwd · env (added to process.env) · fullEnv (replaces it) · input (a text for its stdin) · stdin (a file
 *         descriptor to read instead: bytes, never decoded here) · timeout (ms) · trim (strip the output's
 *         surrounding whitespace) · stdout / stderr: a file descriptor or 'ignore' instead of capturing
 * → { status, stdout, stderr, signal, timedOut, error }
 *   status is always a number, the one a shell would report: 127 command not found, 126 not executable,
 *   124 timed out, 128+n killed by signal n. `timeout` stops the process itself, not its children: a command
 *   that starts a tree goes through spawnTree.
 */
function run(cmd, args = [], opts = {}) {
  const env = mergedEnv(opts);
  const plan = spawnPlan(cmd, args.map(String), { env, cwd: opts.cwd });
  if (plan.error) return { status: 126, stdout: '', stderr: plan.error.message, signal: null, timedOut: false, error: plan.error };
  const r = spawnSync(plan.file, plan.args, {
    cwd: opts.cwd, env, input: opts.input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    timeout: opts.timeout || undefined, killSignal: 'SIGKILL',
    stdio: [opts.input !== undefined ? 'pipe' : opts.stdin === undefined ? 'ignore' : opts.stdin, opts.stdout === undefined ? 'pipe' : opts.stdout, opts.stderr === undefined ? 'pipe' : opts.stderr],
    ...plan.options,
  });
  const clean = (s) => { const t = typeof s === 'string' ? s : ''; return opts.trim ? t.trim() : t; };
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  let status = r.status;
  if (timedOut) status = 124;
  else if (r.error && r.error.code === 'ENOENT') status = 127;
  else if (r.error && status === null) status = 126;
  else if (status === null) status = 128 + signalNumber(r.signal);
  let stderr = clean(r.stderr);
  if (r.error && !timedOut && !stderr) stderr = `${cmd}: ${r.error.code === 'ENOENT' ? 'command not found' : r.error.message}`;
  return { status, stdout: clean(r.stdout), stderr, signal: r.signal || null, timedOut, error: r.error || null };
}

// ── who a pid is ────────────────────────────────────────────────────────────────────────────────────────────────
// The same rules as engine/src/proc.ts (the engine is a bundle the installed scripts cannot require): a holder is
// its pid AND its start time. `kill -0` alone says "alive" for a recycled pid and for another user's process.
const SLACK_S = 3;
const selfProc = { pid: process.pid, start: Math.round(Date.now() / 1000 - process.uptime()) };

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
let bootS;
function linuxStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' '); // [0] state, [1] ppid, [19] start ticks
  } catch { return null; }
}
/** When `pid` started, in epoch seconds; null when it is gone or the OS will not say. */
function procStart(pid) {
  if (pid === process.pid) return selfProc.start;
  if (process.platform === 'linux') {
    try {
      if (bootS === undefined) bootS = Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)/m) || [])[1]) || null;
    } catch { bootS = null; }
    const f = linuxStat(pid);
    const ticks = f ? Number(f[19]) : NaN;
    return bootS && Number.isFinite(ticks) ? Math.round(bootS + ticks / 100) : null;
  }
  const r = WIN
    ? run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)}).StartTime.ToUniversalTime().ToString('o')`], { timeout: 5000, trim: true })
    : run('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C' }, timeout: 3000, trim: true });
  const t = Date.parse(r.stdout);
  return r.status === 0 && Number.isFinite(t) ? Math.round(t / 1000) : null;
}
/** The process that recorded (pid, start) is still running. Its start unknown ⇒ judged by the pid (alive). */
function sameProcess(pid, start) {
  if (!pidAlive(pid)) return false;
  if (typeof start !== 'number') return true;
  const now = procStart(pid);
  return now === null ? true : Math.abs(now - start) <= SLACK_S;
}

// ── process trees ───────────────────────────────────────────────────────────────────────────────────────────────
/** Every live descendant pid of `root` (POSIX; on Windows taskkill walks the tree itself). */
function descendants(root) {
  const kids = new Map();
  const link = (pid, ppid) => { if (!kids.has(ppid)) kids.set(ppid, []); kids.get(ppid).push(pid); };
  if (process.platform === 'linux') {
    let names = [];
    try { names = fs.readdirSync('/proc'); } catch { /* no /proc */ }
    for (const n of names) {
      if (!/^\d+$/.test(n)) continue;
      const f = linuxStat(n);
      if (f) link(Number(n), Number(f[1]));
    }
  } else if (!WIN) {
    const r = run('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { timeout: 5000 });
    for (const l of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(l);
      if (m) link(Number(m[1]), Number(m[2]));
    }
  }
  const out = [];
  const queue = [root];
  while (queue.length) for (const k of kids.get(queue.pop()) || []) { out.push(k); queue.push(k); }
  return out;
}
// A child we did not reap yet still answers `kill -0`: a zombie is not a running process.
function isZombie(pid) {
  if (WIN) return false;
  if (process.platform === 'linux') { const f = linuxStat(pid); return !f || f[0] === 'Z'; }
  const r = run('ps', ['-o', 'stat=', '-p', String(pid)], { timeout: 3000, trim: true });
  return r.status !== 0 || r.stdout.startsWith('Z');
}
const running = (pid) => pidAlive(pid) && !isZombie(pid);
const signal = (pid, sig) => { try { process.kill(pid, sig); return true; } catch { return false; } };

function winKill(pid) {
  // /T the whole tree, /F because a console program has no window to close. 128: no such process.
  const sys = process.env.SystemRoot || process.env.windir;
  const exe = sys ? path.win32.join(sys, 'System32', 'taskkill.exe') : 'taskkill';
  return run(isFile(exe) ? exe : 'taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 15000 });
}
function termTree(pid) {
  const tree = descendants(pid);
  // The group can outlive its leader (children re-parented to init are no longer descendants): probe it too.
  if (!signal(-pid, 0) && !running(pid) && !tree.some(pidAlive)) return null;
  if (!signal(-pid, 'SIGTERM')) signal(pid, 'SIGTERM'); // the group when it leads one (spawnTree), else the process
  for (const p of tree) signal(p, 'SIGTERM');
  return tree;
}
function finishTree(pid, tree) {
  signal(-pid, 'SIGKILL'); signal(pid, 'SIGKILL');
  for (const p of tree) signal(p, 'SIGKILL');
}
// An unreaped leader keeps its group "alive": then only the leader and the known descendants are waited for
// (whatever else is left in the group gets the SIGKILL below, without the grace).
const treeRunning = (pid, tree) => running(pid) || tree.some(pidAlive) || (signal(-pid, 0) && !isZombie(pid) && pidAlive(pid));
const validPid = (pid) => Number.isInteger(pid) && pid > 1;

/**
 * Stop `pid` and everything it started: on Windows `taskkill /T /F`; elsewhere SIGTERM to its process group and
 * to every descendant (one that left the group included), `graceMs` to finish, then SIGKILL. Resolves when the
 * tree is gone. A pid ≤ 1 is refused (false).
 */
async function killTree(pid, opts = {}) {
  if (!validPid(pid)) return false;
  if (WIN) { winKill(pid); return true; }
  const tree = termTree(pid);
  if (tree === null) return true;
  const end = Date.now() + (opts.graceMs === undefined ? 10000 : opts.graceMs);
  while (Date.now() < end && treeRunning(pid, tree)) await sleep(100);
  finishTree(pid, tree);
  return true;
}
/** The same, blocking — for a `process.on('exit')` handler, where nothing asynchronous runs any more. */
function killTreeSync(pid, opts = {}) {
  if (!validPid(pid)) return false;
  if (WIN) { winKill(pid); return true; }
  const tree = termTree(pid);
  if (tree === null) return true;
  const end = Date.now() + (opts.graceMs === undefined ? 10000 : opts.graceMs);
  while (Date.now() < end && treeRunning(pid, tree)) sleepSync(100);
  finishTree(pid, tree);
  return true;
}

/**
 * Start a command in the background as the root of its own tree (its own process group on POSIX), so that
 * killTree stops all of it.
 *   opts: cwd · env / fullEnv · stdin, stdout, stderr: 'ignore' (default) | 'pipe' | a file descriptor ·
 *         timeoutMs (then the tree is killed and the result says timedOut, status 124) · graceMs (5000)
 * → { pid, child, start, done: Promise<{ status, signal, timedOut, error }>, kill(graceMs) }
 *   `done` never rejects; status follows run(). `start` is the epoch second it started, to record with the pid.
 */
function spawnTree(cmd, args = [], opts = {}) {
  const env = mergedEnv(opts);
  const plan = spawnPlan(cmd, args.map(String), { env, cwd: opts.cwd });
  const failed = (error, status) => ({ pid: null, child: null, start: null, kill: async () => false,
    done: Promise.resolve({ status, signal: null, timedOut: false, error }) });
  if (plan.error) return failed(plan.error, 126);
  let child;
  try {
    child = spawn(plan.file, plan.args, {
      cwd: opts.cwd, env, detached: !WIN,
      stdio: [opts.stdin === undefined ? 'ignore' : opts.stdin, opts.stdout === undefined ? 'ignore' : opts.stdout, opts.stderr === undefined ? 'ignore' : opts.stderr],
      ...plan.options,
    });
  } catch (e) { return failed(e, e.code === 'ENOENT' ? 127 : 126); }
  let timedOut = false; let timer = null;
  const pid = child.pid || null;
  const grace = opts.graceMs === undefined ? 5000 : opts.graceMs;
  const done = new Promise((resolve) => {
    let settled = false;
    const settle = (v) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(v); };
    child.once('error', (error) => settle({ status: error.code === 'ENOENT' ? 127 : 126, signal: null, timedOut: false, error }));
    child.once('exit', (code, sig) => settle({
      status: timedOut ? 124 : code === null ? 128 + signalNumber(sig) : code, signal: sig || null, timedOut, error: null,
    }));
  });
  if (pid && opts.timeoutMs > 0) {
    timer = setTimeout(() => { timedOut = true; killTree(pid, { graceMs: grace }); }, opts.timeoutMs);
  }
  return { pid, child, start: pid ? Math.round(Date.now() / 1000) : null, done, kill: (graceMs) => (pid ? killTree(pid, { graceMs: graceMs === undefined ? grace : graceMs }) : Promise.resolve(false)) };
}

// ── a command written as ONE string (the profile's `commands.*`, a verify check) ────────────────────────────────
// The .sh ran these through `bash -o pipefail -c`. There is no bash on Windows, so the string is read here, with
// the POSIX rules a profile is written in, and each program is spawned directly:
//   words · 'single' and "double" quotes · \ escapes · KEY=value prefixes · $NAME and ${NAME} (from the env, no
//   word splitting) · a leading ~/ · `a && b` · `a | b` (pipefail) · `2>&1`
//   and, in front of the whole command, `set -o pipefail;` — read and dropped: a pipeline here always has it. Cohorte
//   told projects to write their quiet commands that way (`set -o pipefail; pnpm test 2>&1 | tail -40`), and an agent
//   that runs one in its own Bash call still needs it there.
// Everything else a shell would interpret (; || & > < ( ) ` $( … ) unquoted * ? [ , a # comment, and the builtins
// that only change the shell itself: export, exit, source…) is NOT run:
// the result says `unsupported` with the reason, and the caller reports it instead of guessing.
// So is a line break outside quotes: a shell ends a command there (`a⏎b` runs a, then b) and `\`⏎ joins two lines;
// read as a blank it would run `a` with `b` as its arguments — another command than the one written, and a red
// second line reported green. Line breaks around the command (a value copied with its CRLF) are no separator, and
// one inside quotes is part of the argument.
// Words only a shell runs: they change the shell itself (its variables, its options, its exit), and there is none.
// Spawned as programs they would end as `export: command not found` after the steps before them had run.
const SHELL_ONLY = new Set(['export', 'unset', 'source', '.', 'exit', 'set', 'eval', 'exec', 'alias', 'trap']);
// The shell's own grammar, where a program's name is expected (`if …`, `for …`, `{ …`, `! grep …`): no program either.
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function', '{', '}', '[[', '!']);
const PIPEFAIL_PREFIX = /^\s*set -e?o pipefail[ \t]*(?:;|&&)/;
const builtinReason = (name) => SHELL_KEYWORDS.has(name) ? `\`${name}\` (shell syntax, not a program)` : `\`${name}\` (a shell builtin: it changes the shell itself, and there is none — a variable is set with a \`KEY=value\` prefix on the command)`;
const LINE_BREAK = 'a line break outside quotes (a shell runs each line as a command of its own — join them with `&&`, or give each line as its own command)';
const CONTINUATION = 'a `\\` line continuation';
function parseCommandLine(text, env = process.env) {
  const fail = (reason) => ({ ok: false, reason });
  const steps = [];
  let pipeline = []; let words = []; let cur = null;
  let shellOnly = null; let onlyEnv = false;
  const s = String(text);
  const prefix = PIPEFAIL_PREFIX.exec(s);
  let i = prefix ? prefix[0].length : 0;
  const push = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const endSegment = () => {
    push();
    const seg = { argv: [], env: {}, mergeStderr: false };
    for (const w of words) {
      if (!w.quoted && w.text === '2>&1') { seg.mergeStderr = true; continue; }
      // KEY=value before the program: the name and the `=` unquoted, the value quoted or not (FOO="a b" cmd)
      const m = !seg.argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.head) ? /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w.text) : null;
      if (m) seg.env[m[1]] = m[2]; else { if (!seg.argv.length) seg.quotedName = w.quoted; seg.argv.push(w.text); }
    }
    onlyEnv = !seg.argv.length && Object.keys(seg.env).length > 0;
    words = [];
    if (!seg.argv.length) return false;
    if ((SHELL_ONLY.has(seg.argv[0]) || SHELL_KEYWORDS.has(seg.argv[0])) && !seg.quotedName) { shellOnly = seg.argv[0]; return false; }
    pipeline.push(seg);
    return true;
  };
  const add = (t, quoted) => {
    if (cur === null) cur = { text: '', head: '', quoted: false };
    if (quoted) cur.quoted = true; else if (!cur.quoted) cur.head += t;
    cur.text += t;
  };
  const variable = (quoted) => { // s[i] === '$'
    const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(s.slice(i));
    if (!m) return false;
    const v = envGet(env, m[1] || m[2]);
    const t = v === undefined ? '' : String(v);
    if (t !== '' || quoted || cur !== null) add(t, true); // an unset $NAME alone is no word at all, as in a shell
    i += m[0].length;
    return true;
  };
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t') { push(); i++; continue; }
    if (c === '\n' || c === '\r') {
      const leading = cur === null && !words.length && !pipeline.length && !steps.length;
      if (leading || /^\s*$/.test(s.slice(i))) { push(); i++; continue; }
      return fail(LINE_BREAK);
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) return fail('an unclosed single quote');
      add(s.slice(i + 1, end), true); i = end + 1; continue;
    }
    if (c === '"') {
      i++; add('', true);
      for (;;) {
        if (i >= s.length) return fail('an unclosed double quote');
        const d = s[i];
        if (d === '"') { i++; break; }
        if (d === '\\' && (s[i + 1] === '\n' || s[i + 1] === '\r')) return fail(CONTINUATION);
        if (d === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) { add(s[i + 1], true); i += 2; continue; }
        if (d === '`') return fail('a command substitution (`…`)');
        if (d === '$') { if (!variable(true)) return fail('a `$` expansion other than $NAME / ${NAME}'); continue; }
        add(d, true); i++;
      }
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= s.length) return fail('a trailing backslash');
      if (s[i + 1] === '\n' || s[i + 1] === '\r') return fail(CONTINUATION);
      add(s[i + 1], true); i += 2; continue;
    }
    if (c === '$') { if (!variable(false)) return fail('a `$` expansion other than $NAME / ${NAME}'); continue; }
    if (c === '&' && s[i + 1] === '&') {
      if (!endSegment()) return fail(shellOnly ? builtinReason(shellOnly) : onlyEnv ? 'a `KEY=value` with no command after it (it would only set a variable of a shell, and there is none)' : '`&&` with no command before it');
      steps.push({ pipeline }); pipeline = []; i += 2; continue;
    }
    if (c === '|' && s[i + 1] !== '|') {
      if (!endSegment()) return fail(shellOnly ? builtinReason(shellOnly) : '`|` with no command before it');
      i++; continue;
    }
    if (c === '2' && cur === null && s.startsWith('2>&1', i) && (i + 4 === s.length || /[\s|&]/.test(s[i + 4]))) { add('2>&1', false); i += 4; continue; }
    if (c === '~' && cur === null && (i + 1 === s.length || /[\s/]/.test(s[i + 1]))) { add(os.homedir(), false); i++; continue; }
    if (c === '#' && cur === null) return fail('a `#` comment');
    if (c === '|') return fail('`||`');
    if (';&<>()`'.includes(c)) return fail(`\`${c}\` (a shell operator)`);
    if ('*?['.includes(c)) return fail(`an unquoted \`${c}\` (a glob — quote it when it is literal)`);
    add(c, false); i++;
  }
  if (!endSegment()) return fail(shellOnly ? builtinReason(shellOnly) : onlyEnv ? 'a `KEY=value` with no command after it (it would only set a variable of a shell, and there is none)' : pipeline.length || steps.length ? 'an operator with no command after it' : 'an empty command');
  steps.push({ pipeline });
  return { ok: true, steps };
}

// `| tail -20` / `| head -5` where the machine has no tail/head (Windows without Git): the same filter, in Node.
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

// Words that are no program anywhere (`:`, `cd`) or only on POSIX (`true`, `false`, `echo`): run here when they
// stand alone in a step (not inside a pipeline), the same on every OS. `: cohorte-security-scans` is the marker
// every review with security scans passes; `cd pkg && pnpm test` is how a profile enters a package.
const COMMAND_BUILTINS = new Set([':', 'true', 'false', 'cd', 'echo']);

/**
 * Start ONE pipeline (`a | b | c`), without a shell. The programs are started from the right, each one handed the
 * stdin of its right-hand neighbour as its stdout (and as its stderr for `2>&1`): a real pipe between the two, so
 * `a 2>&1 | tail -1` keeps the order `a` wrote in — nothing is relayed through this process.
 *   o: cwd · env (complete) · detached (every program the root of its own tree; false: they stay in OUR group) ·
 *      stdout / stderr: a file descriptor, or 'pipe' (then o.onData(text) receives it) · say(text): where a
 *      message of ours goes (`x: command not found`)
 * → { pids, done: Promise<status> (pipefail: the rightmost non-zero), kill(graceMs), flushed: Promise }
 */
function startPipeline(segs, o) {
  const n = segs.length;
  const done = new Array(n);
  const children = [];
  const flushed = []; // one promise per captured stream: everything it carried was handed to o.onData
  let downstream = null; // the stdin of the program to the right, null when it did not start
  for (let k = n - 1; k >= 0; k--) {
    const seg = segs[k];
    const env = { ...o.env, ...seg.env };
    let argv = seg.argv;
    if (k > 0 && !resolveCommand(argv[0], { env, cwd: o.cwd })) argv = builtinFilter(argv) || argv;
    const last = k === n - 1;
    const sink = last ? o.stdout : downstream || 'ignore';
    const errSink = seg.mergeStderr ? (last && o.stdout === 'pipe' ? 'pipe' : sink) : o.stderr;
    const plan = spawnPlan(argv[0], argv.slice(1).map(String), { env, cwd: o.cwd });
    let child = null;
    if (plan.error) o.say(`${argv[0]}: ${plan.error.message}\n`);
    else {
      try {
        child = spawn(plan.file, plan.args, { cwd: o.cwd, env, detached: !!o.detached && !WIN, stdio: [k === 0 ? 'ignore' : 'pipe', sink, errSink], ...plan.options });
      } catch (e) { o.say(`${argv[0]}: ${e.message}\n`); }
    }
    if (downstream) downstream.destroy(); // the writers are the programs now: the reader sees the end when they finish
    downstream = null;
    if (!child) { done[k] = Promise.resolve(126); continue; }
    done[k] = new Promise((resolve) => {
      child.once('error', (e) => {
        o.say(e.code === 'ENOENT' ? `${argv[0]}: command not found\n` : `${argv[0]}: ${e.message}\n`);
        resolve(e.code === 'ENOENT' ? 127 : 126);
      });
      child.once('exit', (code, sig) => resolve(code === null ? 128 + signalNumber(sig) : code));
    });
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream || !o.onData) continue;
      stream.setEncoding('utf8').on('data', o.onData);
      flushed.push(new Promise((resolve) => { stream.once('end', resolve); stream.once('close', resolve); stream.once('error', resolve); }));
    }
    if (child.stdin) {
      child.stdin.on('error', () => { /* the reader left first (EPIPE): its status tells */ });
      if (child.pid) downstream = child.stdin; else child.stdin.destroy();
    }
    if (child.pid) children.push(child);
  }
  if (downstream) downstream.destroy();
  const kill = async (graceMs = 5000) => {
    if (o.detached) { await Promise.all(children.map((c) => killTree(c.pid, { graceMs }))); return; }
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    const end = Date.now() + graceMs;
    while (Date.now() < end && children.some((c) => c.exitCode === null && c.signalCode === null)) await sleep(50);
    for (const c of children) { if (c.exitCode === null && c.signalCode === null) { try { c.kill('SIGKILL'); } catch { /* gone */ } } }
  };
  const status = Promise.all(done).then((all) => all.reduce((st, x) => (x !== 0 ? x : st), 0));
  return { pids: children.map((c) => c.pid), done: status, kill, flushed: Promise.all(flushed) };
}

/**
 * Run parsed steps (parseCommandLine's `steps`) in order — `a && b`: the first failing step ends the line.
 *   opts: cwd · env (added to process.env) / fullEnv (replaces it) ·
 *         out: a file descriptor for stdout AND stderr (default: both captured into `output`) · err: another one
 *              for stderr alone ·
 *         timeoutMs (the whole line; then everything started is killed, status 124) · graceMs (5000) ·
 *         signal: an AbortSignal — on abort everything started is stopped (taskkill /T /F of each tree on Windows)
 *              and the result says `aborted` ·
 *         detached (default true): every program is the root of its own tree, and what a finished program left
 *              running in its group is reaped after each step. false: the programs stay in THIS process's group (a
 *              caller that is itself the root of a tree — verify-run's leader).
 * → Promise<{ status, timedOut, aborted, unsupported: null, output }>
 *   status: the first failing step's; in a pipeline the rightmost non-zero one (pipefail). null when aborted.
 * `:`, `true`, `false`, `cd <dir>` (for the steps after it) and `echo` standing alone in a step are run here.
 */
async function runSteps(steps, opts = {}) {
  const base = mergedEnv(opts);
  const detached = opts.detached !== false;
  const capture = opts.out === undefined;
  const sinkOut = capture ? 'pipe' : opts.out;
  const sinkErr = capture ? 'pipe' : opts.err === undefined ? opts.out : opts.err;
  const grace = opts.graceMs === undefined ? 5000 : opts.graceMs;
  const deadline = opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : null;
  let output = '';
  const write = (fd, text) => { if (capture) output += text; else { try { fs.writeSync(fd, text); } catch { /* the log is gone */ } } };
  const result = (status, extra = {}) => ({ status, timedOut: false, aborted: false, unsupported: null, output, ...extra });
  let dir = opts.cwd;
  for (const step of steps) {
    if (opts.signal && opts.signal.aborted) return result(null, { aborted: true });
    const left = deadline === null ? 0 : deadline - Date.now();
    if (deadline !== null && left <= 0) return result(124, { timedOut: true });
    const first = step.pipeline[0].argv;
    if (step.pipeline.length === 1 && COMMAND_BUILTINS.has(first[0])) {
      const [name, ...args] = first;
      if (name === 'false') return result(1);
      if (name === 'echo') { const bare = args[0] === '-n'; write(sinkOut, (bare ? args.slice(1) : args).join(' ') + (bare ? '' : '\n')); }
      if (name === 'cd') {
        const to = path.resolve(dir || process.cwd(), args.length ? args[0] : os.homedir());
        if (!isDir(to)) { write(sinkErr, `cd: ${args[0]}: No such file or directory\n`); return result(1); }
        dir = to;
      }
      continue;
    }
    const p = startPipeline(step.pipeline, {
      cwd: dir, env: base, detached, stdout: sinkOut, stderr: sinkErr,
      onData: capture ? (c) => { output += c; } : null, say: (text) => write(sinkErr, text),
    });
    let timedOut = false; let aborted = false;
    const timer = deadline === null ? null : setTimeout(() => { timedOut = true; p.kill(grace); }, left);
    const onAbort = () => { aborted = true; p.kill(Math.min(grace, 2000)); };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    const status = await p.done;
    if (timer) clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    // What a finished program left running in its group. Not on Windows: a tree is found through its (gone) root.
    if (detached && !WIN) for (const pid of p.pids) await killTree(pid, { graceMs: 2000 });
    // A program can exit before the last of what it wrote was read here. (Bounded: on Windows something it left
    // running may hold the pipe open.)
    if (capture) await Promise.race([p.flushed, sleep(1000)]);
    if (aborted) return result(null, { aborted: true });
    if (timedOut) return result(124, { timedOut: true });
    if (status !== 0) return result(status);
  }
  return result(0);
}

/**
 * Run a one-string command without a shell: parseCommandLine, then runSteps (its options and its result).
 * → Promise<{ status, timedOut, aborted, unsupported, output }>
 *   unsupported: the reason the line is outside what parseCommandLine reads — NOTHING was run, status is null.
 */
async function runCommandLine(text, opts = {}) {
  const parsed = parseCommandLine(text, mergedEnv(opts));
  if (!parsed.ok) return { status: null, timedOut: false, aborted: false, unsupported: parsed.reason, output: '' };
  return runSteps(parsed.steps, opts);
}

module.exports = {
  WIN, run, spawnTree, killTree, killTreeSync, descendants, resolveCommand, spawnPlan, winCommandLine, winEscapeArg,
  parseCommandLine, runCommandLine, runSteps, COMMAND_BUILTINS, pidAlive, procStart, sameProcess, selfProc, sleepSync, sleep,
};
