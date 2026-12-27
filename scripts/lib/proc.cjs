'use strict';
// Processes, the same on macOS, Linux and Windows.
//
//   run(cmd, args, opts)            run to completion (sync) → { status, stdout, stderr, signal, timedOut, error }
//   startProgram / startProgramSync  child_process.spawn / spawnSync for a program given by NAME (the engine, bin, lib)
//   spawnTree(cmd, args, opts)      start in the background as the root of its own tree → handle
//   killTree(pid, opts)             stop a whole tree (async) · killTreeSync for exit handlers
//   resolveCommand(cmd, opts)       `command -v`: the file a command name runs, PATHEXT and .cmd shims included
//   npmShim(file, opts)             what a .cmd written by npm or pnpm runs: the .exe, or the script and its node
//   parseCommandLine / runSteps     a command the profile spells as ONE string, read and run without a shell
//   readCommand / runCommandLine    the same, and on macOS and Linux bash for the lines that need it
//   procStart / sameProcess / pidAlive  who a pid is (a pid alone is not an identity) · processes  every one there is
//   sleepSync / sleep
//
// Windows: Node refuses to spawn a `.cmd`/`.bat` without a shell (CVE-2024-27980), and `npm`, `pnpm`, `gh` shims,
// `node_modules/.bin/*` are exactly that. Such a file is run through `cmd.exe /d /s /c "<line>"` with the line
// escaped here, argument by argument (the cross-spawn rules), and `windowsVerbatimArguments` so Node adds nothing.
// A `.exe`/`.com` is spawned directly — and so is what a shim npm or pnpm wrote runs (npmShim): no cmd.exe between us
// and the program, so any argument arrives as it is (a line break, a quote beside a `%`), and the pid we hold is the
// program's own. The one other interpreter is bash, for a profile line written for a shell
// (readCommand), and never on Windows.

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
/** A delay setTimeout can hold: above 2^31-1 ms (24.8 days) it fires at once. */
const timerMs = (ms) => Math.min(ms, 2 ** 31 - 1);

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
// A node_modules/.bin shim re-expands %* through cmd a second time: its arguments are escaped twice.
const BIN_SHIM = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;
// Any other batch file (npm.cmd, pnpm.cmd, a global playwright.cmd, a project's own .cmd) hands its arguments on in a
// way nobody can know from here — `%*`, `%1`, through `call`, inside a `( … )` block — so how often cmd reads them
// again is unknown. Escaped once, an argument is safe there as long as it stays inside its quotes; a `"` leaves them
// on the second reading, and cmd carries that state to the end of the line: after `x"`, the `&` of a LATER argument is
// a command. So the arguments are judged together: a quote in one, such a character in any. Refused, never guessed.
const BATCH_BREAKOUT = /[&|<>^%()]/;
/** Why `args` cannot be handed to batch file `file` · null when they can. */
function winBatchRefusal(file, args) {
  const all = args.map(String); const name = path.win32.basename(file);
  if (all.some((a) => /[\r\n]/.test(a))) return `an argument with a line break cannot be passed to ${name} (a batch file)`;
  if (!BIN_SHIM.test(file) && all.some((a) => a.includes('"')) && all.some((a) => BATCH_BREAKOUT.test(a))) return `arguments with a double quote and one of & | < > ^ % ( ), in the same argument or in two, cannot be passed safely to ${name} (a batch file: cmd.exe would read what follows the quote as a command) — run the program with \`node <its script>\`, or from node_modules/.bin, or put the command in a script`;
  return null;
}
/** The text after `cmd.exe /d /s /c` that runs batch file `file` with `args`, each argument arriving intact. */
function winCommandLine(file, args) {
  const twice = BIN_SHIM.test(file);
  return `"${[winEscapeCommand(file), ...args.map((a) => winEscapeArg(a, twice))].join(' ')}"`;
}

// ── what an npm shim runs ───────────────────────────────────────────────────────────────────────────────────────
// `npm i -g` and node_modules/.bin hold a `<name>.cmd` that only starts a program: npm's cmd-shim (three layouts over
// the years) and pnpm's. Every line of such a file is one of these; a file with any other line does something we do not
// know (npm.cmd itself, Volta's, a project's own) and is left to cmd.exe.
const SHIM_DIR = '(?:%~dp0|%dp0%)\\\\';
const SHIM_LINE = [
  /^@?ECHO off$/i, /^GOTO start$/i, /^:find_dp0$/, /^SET dp0=%~dp0$/i, /^EXIT \/b$/i, /^:start$/, /^@?SETLOCAL$/i, /^CALL :find_dp0$/i,
  new RegExp(`^@?IF EXIST "${SHIM_DIR}node\\.exe" \\($`, 'i'), new RegExp(`^SET "_prog=(?:${SHIM_DIR}node\\.exe|node)"$`, 'i'),
  /^\) ELSE \($/i, /^\)$/, /^@?SET PATHEXT=%PATHEXT:;\.JS;=;%$/i, /^@IF NOT DEFINED NODE_PATH \($/, /^@SET "NODE_PATH=[^"%]*(?:;%NODE_PATH%)?"$/,
];
const SHIM_AT = `"(${SHIM_DIR}|[A-Za-z]:\\\\)([^"%]+)"`;
const SHIM_EXE = new RegExp(`^@?${SHIM_AT}\\s+%\\*$`);
const SHIM_NODE = new RegExp(`^(?:@|endLocal & goto #_undefined_# 2>NUL \\|\\| title %COMSPEC% & )?(?:"%_prog%"|"${SHIM_DIR}node\\.exe"|node)\\s+((?:--?[\\w=.:-]+\\s+)*)${SHIM_AT}\\s+%\\*$`, 'i');
/**
 * What `file` (a .cmd) starts → { script, file, args } — `file` an .exe, or (`script`) what node runs with `args`
 * before it — with `nodePath` when the shim sets NODE_PATH · null when it is not such a shim, or its program is gone.
 * `read`, `exists` are injectable for tests.
 */
function npmShim(file, opts = {}) {
  const exists = opts.exists || isFile;
  let text;
  try { text = opts.read ? opts.read(file) : fs.readFileSync(file, 'utf8'); } catch { return null; }
  if (typeof text !== 'string' || text.length > 20000) return null;
  let found = null; let nodePath = null;
  for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const np = /^@SET "NODE_PATH=([^"%]*)"$/.exec(line);
    if (np) nodePath = np[1];
    if (SHIM_LINE.some((re) => re.test(line))) continue;
    const exe = SHIM_EXE.exec(line);
    const js = exe ? null : SHIM_NODE.exec(line);
    if (!exe && !js) return null;
    const [base, rest] = exe ? [exe[1], exe[2]] : [js[2], js[3]];
    const at = path.win32.normalize(base.startsWith('%') ? path.win32.join(path.win32.dirname(file), rest) : base + rest);
    const one = { script: !exe, file: at, args: exe ? [] : js[1].split(/\s+/).filter(Boolean) };
    if (exe && !/\.(exe|com)$/i.test(at)) return null;
    if (found && JSON.stringify(found) !== JSON.stringify(one)) return null; // its two branches run the same program
    found = one;
  }
  return found && exists(found.file) ? { ...found, ...(nodePath ? { nodePath } : {}) } : null;
}

// Windows takes one string as the command line: 32 767 characters with its closing NUL (CreateProcess), 8 191 through
// cmd.exe. Past that the start fails with a code that says nothing (ENAMETOOLONG, or cmd's own localized sentence).
const WIN_LINE_MAX = 32766;
const CMD_LINE_MAX = 8191;
/** The length of the line Node builds from these: each quoted, a quote and the backslashes before it escaped. */
const winLineLength = (file, args) => [file, ...args].reduce((n, a) => n + String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1').length + 3, 0);
const tooLong = (file, n, max) => ({ error: Object.assign(new Error(`the command line of ${path.win32.basename(file)} is ${n} characters long, Windows takes ${max} at most`), { code: 'E2BIG' }) });
const winDirect = (file, args, options = {}) => {
  const n = winLineLength(file, args);
  return n > WIN_LINE_MAX ? tooLong(file, n, WIN_LINE_MAX) : { file, args, options: { windowsHide: true, ...options } };
};
const NODE_SCRIPT = /\.[cm]?js$/i;

/** How to spawn (cmd, args) on this platform: { file, args, options } or { error }. `missing`: no such program. */
function spawnPlan(cmd, args, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return { file: cmd, args, options: {} };
  const env = opts.env || process.env;
  const exists = opts.exists || isFile;
  let resolved = resolveCommand(cmd, { ...opts, platform, env });
  if (!resolved && /[\\/]/.test(cmd) && NODE_SCRIPT.test(cmd)) { // a script given by its path: `#!` means nothing here
    const at = path.win32.resolve(opts.cwd || process.cwd(), cmd);
    if (exists(at)) resolved = at;
  }
  if (!resolved) {
    // Spawned as given, a bare name would be looked for in the current folder first (a `gh.exe` planted in a checkout):
    // it is asked of a folder that is on PATH, where it was just not found — spawn reports ENOENT itself.
    const file = /[\\/]/.test(cmd) ? cmd : path.win32.join(envGet(env, 'SystemRoot') || 'C:\\Windows', 'System32', cmd);
    return { file, args, options: { windowsHide: true }, missing: true };
  }
  const node = (from) => {
    const beside = from && path.win32.join(path.win32.dirname(from), 'node.exe'); // as the shim does
    if (beside && exists(beside)) return beside;
    const found = resolveCommand('node', { ...opts, platform, env });
    return found && /\.exe$/i.test(found) ? found : process.execPath;
  };
  if (NODE_SCRIPT.test(resolved)) return winDirect(node(null), [resolved, ...args]);
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const shim = npmShim(resolved, opts);
    if (shim) {
      const more = shim.nodePath ? { env: { ...env, NODE_PATH: [shim.nodePath, envGet(env, 'NODE_PATH')].filter(Boolean).join(';') } } : {};
      return shim.script ? winDirect(node(resolved), [...shim.args, shim.file, ...args], more) : winDirect(shim.file, args, more);
    }
    const why = winBatchRefusal(resolved, args);
    if (why) return { error: Object.assign(new Error(why), { code: 'EINVAL' }) };
    const line = winCommandLine(resolved, args);
    if (line.length + 40 > CMD_LINE_MAX) return tooLong(resolved, line.length, CMD_LINE_MAX);
    return {
      file: envGet(env, 'ComSpec') || 'cmd.exe',
      args: ['/d', '/s', '/c', line],
      options: { windowsVerbatimArguments: true, windowsHide: true },
    };
  }
  return winDirect(resolved, args);
}

// ── the engine's, bin's and lib's way to start a program ────────────────────────────────────────────────────────
// Node's own spawn and spawnSync, with the same arguments and the same answer: on macOS and Linux nothing else. On
// Windows the name is resolved as above, a shim is seen through, no console window opens (a background drive has none to
// lend: each git would flash one). What cannot be passed throws (startProgram), as spawn does for an argument it refuses,
// or is the result's `error` (startProgramSync).
const asNamed = (e, cmd) => { if (e && e.code === 'ENOENT') { e.path = cmd; e.message = `spawn ${cmd} ENOENT`; } return e; };
function startProgram(cmd, args = [], options = {}) {
  if (!WIN) return spawn(cmd, args, options);
  const plan = spawnPlan(cmd, args.map(String), { env: options.env, cwd: options.cwd });
  if (plan.error) throw plan.error;
  const child = spawn(plan.file, plan.args, { ...options, ...plan.options });
  if (plan.missing) child.prependListener('error', (e) => asNamed(e, cmd));
  return child;
}
function startProgramSync(cmd, args = [], options = {}) {
  if (!WIN) return spawnSync(cmd, args, options);
  const plan = spawnPlan(cmd, args.map(String), { env: options.env, cwd: options.cwd });
  if (plan.error) return { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error: plan.error };
  const r = spawnSync(plan.file, plan.args, { ...options, ...plan.options });
  if (plan.missing) asNamed(r.error, cmd);
  return r;
}
/**
 * `child.kill(sig)` — on Windows with all it started: there a kill ends one process, and a shim's program is another.
 * A program of Git Bash (a `sleep` its shell started) has no living parent to be found by, and may outlive this: it still
 * holds the output, so the output is closed here — else the child's `close` waits for a program nobody waits for.
 */
function endProgram(child, sig = 'SIGTERM') {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode) return;
  if (WIN) {
    child.once('exit', () => setTimeout(() => { for (const s of [child.stdout, child.stderr]) if (s) s.destroy(); }, 300));
    winKill(child.pid);
    return;
  }
  try { child.kill(sig); } catch { /* gone */ }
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
// The same rules as engine/src/proc.ts, which asks Windows through the functions here (the installed scripts cannot
// require the engine: it is in the npm package only): a holder is its pid AND its start time. `kill -0` alone says "alive" for a recycled pid and for another user's process.
const SLACK_S = 3;
const selfProc = { pid: process.pid, start: Math.round(Date.now() / 1000 - process.uptime()) };

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
// Windows PowerShell is part of Windows, at a known place; PowerShell 7 where an image left it out. 0.3 to 1 s a call, more
// on a loaded machine: a short timeout would read as "the OS will not say", which keeps a dead holder's lock.
function powershell(command) {
  const args = ['-NoProfile', '-NonInteractive', '-Command', command];
  const sys = process.env.SystemRoot || process.env.windir;
  const own = sys ? path.win32.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell';
  const r = run(own, args, { timeout: 20000, trim: true });
  return r.status === 127 ? run('pwsh', args, { timeout: 20000, trim: true }) : r;
}
let bootS;
/** When this Linux started, in epoch seconds · null. */
function bootTime() {
  try {
    if (bootS === undefined) bootS = Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)/m) || [])[1]) || null;
  } catch { bootS = null; }
  return bootS;
}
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
    const boot = bootTime();
    const f = linuxStat(pid);
    const ticks = f ? Number(f[19]) : NaN;
    return boot && Number.isFinite(ticks) ? Math.round(boot + ticks / 100) : null;
  }
  const r = WIN
    ? powershell(`(Get-Process -Id ${Number(pid)}).StartTime.ToUniversalTime().ToString('o')`)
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
/**
 * Windows never gives a dead parent's children another parent, and gives its number to a new process: the `ppid` of a
 * process may name a stranger. One that started after its child is not its parent: `ppid` 0, and the number it was
 * given in `orphanOf`. Windows has no process groups: `pgid` 0. (Pure, for the tests: `rows` { pid, ppid, ms }.)
 */
function winFamily(rows) {
  const at = new Map(rows.map((p) => [p.pid, p]));
  return rows.map(({ pid, ppid, ms }) => {
    const up = at.get(ppid);
    const own = !!up && ppid !== pid && (up.ms === null || ms === null || up.ms <= ms);
    return { pid, ppid: own ? ppid : 0, orphanOf: own ? null : ppid, pgid: 0, start: ms === null ? null : Math.round(ms / 1000), zombie: false };
  });
}
/** Every process there is: { pid, ppid, pgid, start (epoch seconds), zombie } · [] when the OS will not say. */
function processes() {
  const out = [];
  if (process.platform === 'linux') {
    const boot = bootTime();
    let names = [];
    try { names = fs.readdirSync('/proc'); } catch { /* no /proc */ }
    for (const n of names) {
      if (!/^\d+$/.test(n)) continue;
      const f = linuxStat(n);
      if (f) out.push({ pid: Number(n), ppid: Number(f[1]), pgid: Number(f[2]), start: boot ? Math.round(boot + Number(f[19]) / 100) : null, zombie: f[0] === 'Z' });
    }
  } else if (WIN) {
    const r = powershell("Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '-' }) }");
    const rows = r.stdout.split('\n').map((l) => /^(\d+) (\d+) (\d+|-)\s*$/.exec(l)).filter((m) => m && m[1] !== '0');
    return winFamily(rows.map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), ms: m[3] === '-' ? null : Number(m[3]) })));
  } else {
    const r = run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart='], { env: { LC_ALL: 'C' }, timeout: 5000 });
    for (const l of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)/.exec(l);
      if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: Math.round(Date.parse(m[5]) / 1000) || null, zombie: m[4].startsWith('Z') });
    }
  }
  return out;
}
/** Every live descendant pid of `root`. (To stop a tree on Windows, taskkill walks it itself.) */
function descendants(root, all = processes()) {
  const kids = new Map();
  for (const { pid, ppid } of all) { if (!kids.has(ppid)) kids.set(ppid, []); kids.get(ppid).push(pid); }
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
/**
 * Windows: stops `pid` and its tree, or — `pid` ended without them — what it had started and left behind, which nothing
 * but the number of their dead parent tells: `since` (epoch seconds) is when that parent started, and a process of that
 * number there now started after them. Blocking. `all`: a listing just made. → whether there was anything to stop.
 */
function winEndTree(pid, since = null, all = null) {
  if (!validPid(pid)) return false;
  if (pidAlive(pid) && (since === null || sameProcess(pid, since))) return winKill(pid).status === 0;
  if (since === null) return false;
  const left = (all || processes()).filter((p) => p.orphanOf === pid && p.start !== null && p.start >= since - SLACK_S);
  for (const p of left) winKill(p.pid);
  return left.length > 0;
}
/**
 * `pid`, what it started and what is left in its group, each with its start time: the pids of a tree are signalled
 * again after the grace period, and one that ended meanwhile may be another program's by then.
 */
function members(pid, all = processes()) {
  const under = new Set([pid, ...descendants(pid, all)]);
  return all.filter((p) => under.has(p.pid) || p.pgid === pid).map(({ pid: id, start }) => ({ pid: id, start }));
}
function termTree(pid) {
  const tree = members(pid);
  const rest = tree.map((p) => p.pid).filter((p) => p !== pid);
  // The group can outlive its leader (children re-parented to init are no longer descendants): probe it too.
  if (!signal(-pid, 0) && !running(pid) && !rest.some(pidAlive)) return null;
  if (!signal(-pid, 'SIGTERM')) signal(pid, 'SIGTERM'); // the group when it leads one (spawnTree), else the process
  for (const p of rest) signal(p, 'SIGTERM');
  return tree;
}
/**
 * SIGKILL to those of `tree` that are still the process they were, and to what these started since. `start`s are read
 * the same way both times: a second apart at most (Linux adds a rounded boot time).
 */
function finishTree(pid, tree, all = processes()) {
  if (!all.length) { // the OS lists nothing (no `ps`): the group it was given, and those it still says are the same
    if (!signal(-pid, 'SIGKILL')) signal(pid, 'SIGKILL');
    for (const p of tree) if (p.start !== null && procStart(p.pid) === p.start) signal(p.pid, 'SIGKILL');
    return;
  }
  const now = new Map(all.map((p) => [p.pid, p]));
  const same = tree.filter((p) => { const n = now.get(p.pid); return n && n.start !== null && p.start !== null && Math.abs(n.start - p.start) <= 1; });
  // the group is still this one while no other process has its number (it cannot get it while a member lives)
  if (!now.has(pid) || same.some((p) => p.pid === pid)) signal(-pid, 'SIGKILL');
  for (const p of new Set(same.flatMap((s) => [s.pid, ...descendants(s.pid, all)]))) signal(p, 'SIGKILL');
}
/** Does a process still run in group `g`, its leader gone or not? (A zombie nobody reaped yet does not.) */
function groupRunning(g) {
  if (!signal(-g, 0)) return false;
  const all = processes();
  return !all.length || all.some((p) => p.pgid === g && !p.zombie);
}
const treeRunning = (pid, tree) => running(pid) || tree.some((p) => p.pid !== pid && pidAlive(p.pid)) || groupRunning(pid);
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
 *         timeoutMs (then the tree is killed and the result says timedOut, status 124) · graceMs (5000) ·
 *         message: handed to a Node child over an IPC channel, not on its command line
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
      stdio: [opts.stdin === undefined ? 'ignore' : opts.stdin, opts.stdout === undefined ? 'ignore' : opts.stdout, opts.stderr === undefined ? 'ignore' : opts.stderr, ...(opts.message === undefined ? [] : ['ipc'])],
      ...plan.options,
    });
    if (opts.message !== undefined && child.pid) child.send(opts.message, () => { /* it ended first: its status tells */ });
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
    timer = setTimeout(() => { timedOut = true; killTree(pid, { graceMs: grace }); }, timerMs(opts.timeoutMs));
  }
  return { pid, child, start: pid ? Math.round(Date.now() / 1000) : null, done, kill: (graceMs) => (pid ? killTree(pid, { graceMs: graceMs === undefined ? grace : graceMs }) : Promise.resolve(false)) };
}

// ── a command written as ONE string (the profile's `commands.*`, a verify check) ────────────────────────────────
// The .sh ran these through `bash -o pipefail -c`. There is no bash on Windows, so the string is read here, with
// the POSIX rules a profile is written in, and each program is spawned directly:
//   words · 'single' and "double" quotes · \ escapes · KEY=value prefixes · $NAME and ${NAME} (from the env) ·
//   a leading ~/ · `a && b` · `a | b` (pipefail) · `2>&1` · the builtins of COMMAND_BUILTINS
//   and, in front of the whole command, `set -o pipefail;` — read and dropped: a pipeline here always has it. Cohorte
//   told projects to write their quiet commands that way (`set -o pipefail; pnpm test 2>&1 | tail -40`), and an agent
//   that runs one in its own Bash call still needs it there.
//
// THE RULE: a line is run exactly as `bash -o pipefail -c` would run it — the same programs, arguments, environment,
// folder, exit code and output — or this reader refuses it, with the reason. A refused line then goes to bash itself
// where there is one (readCommand: macOS, Linux), so a command that worked when the scripts were shell scripts still
// does; without bash, and on Windows always, it is NOT run: the result says `unsupported`, and the caller reports it
// (exit 2, with the line to write). bash also runs, where there is one, a line that is read but not the same without it:
// one with a pipe (startPipeline says why), and any line when the environment has bash read something first (BASH_ENV).
// A Git Bash found on a Windows machine is not used: the same profile would pass on
// one and stop on the next. Never "nearly": `git diff --check -- src/{a,b}` with the braces left
// as they are checks two folders that do not exist, and is green. scripts/test-reader-fuzz.mjs holds the two against
// each other on generated lines. Refused by the reader, besides the operators (; || & > < ( ) ` $( … ) and globs:
//   - a brace expansion ({a,b}, {1..3}); braces that expand to nothing else are text ({port}, {log}, {}, @{u})
//   - an unquoted $NAME whose VALUE holds a blank or a glob character: bash makes several words, or file names, of it
//   - a variable of the shell itself ($UID, $RANDOM, $PPID, $SHLVL…: SHELL_VARS), one bash gives a default when the
//     environment has none (SHELL_DEFAULTS)
//   - a ~ anywhere bash expands it other than a leading ~/ (~user, KEY=~/x, KEY=a:~/x)
//   - every other builtin, quoted or not (`"exit" 0` is the builtin too), and the shell's grammar
// What stays different, on purpose: the variables that describe the shell process (`SHLVL`, `_`) are not set for the
// programs; and a line break or a CR around the command (a value copied with its CRLF) is no part of it.
// A line break inside, outside quotes, is refused: a shell ends a command there (`a⏎b` runs a, then b) and `\`⏎ joins
// two lines; read as a blank it would run `a` with `b` as its arguments, and a red second line would be green.

// bash's builtins other than those run here (COMMAND_BUILTINS): they act on the shell itself, and there is none.
const SHELL_ONLY = new Set(('. [ alias bg bind break builtin caller command compgen complete compopt continue declare dirs disown enable eval exec '
  + 'exit export fc fg getopts hash help history jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return set shift '
  + 'shopt source suspend test times trap type typeset ulimit umask unalias unset wait').split(' '));
// Those that are also the name of a program, which is not the same (its options, what it prints).
const TWINS = new Set(['[', 'kill', 'printf', 'pwd', 'test']);
// The shell's own grammar, where a program's name is expected (`if …`, `for …`, `{ …`, `! grep …`): no program either.
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function', 'time', 'coproc', '{', '}', '[[', ']]', '!']);
// Variables bash keeps itself, whatever the environment says. OLDPWD, PS4…: its own values too.
const SHELL_VARS = /^(?:_|BASH|BASHOPTS|BASHPID|BASH_\w+|COMP_(?:CWORD|KEY|LINE|POINT|TYPE|WORDBREAKS|WORDS)|DIRSTACK|EPOCHREALTIME|EPOCHSECONDS|EUID|FUNCNAME|GROUPS|HISTCMD|IFS|LINENO|OLDPWD|OPTARG|OPTERR|OPTIND|PIPESTATUS|PPID|PS[0-4]|RANDOM|SECONDS|SHELLOPTS|SHLVL|SRANDOM|UID)$/;
// …and those it fills in when the environment has none.
const SHELL_DEFAULTS = new Set(['HOSTNAME', 'HOSTTYPE', 'MACHTYPE', 'MAILCHECK', 'OSTYPE', 'PATH', 'SHELL', 'TERM', 'COLUMNS', 'LINES']);
const PIPEFAIL_PREFIX = /^[ \t\r\n]*set -e?o pipefail[ \t]*(?:;|&&)/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const builtinReason = (name) => SHELL_KEYWORDS.has(name) ? `\`${name}\` (shell syntax, not a program)`
  : TWINS.has(name) ? `\`${name}\` (a shell builtin: the program of that name, where there is one, is not the same)`
    : `\`${name}\` (a shell builtin: it changes the shell itself, and there is none — a variable is set with a \`KEY=value\` prefix on the command)`;
const LINE_BREAK = 'a line break outside quotes (a shell runs each line as a command of its own — join them with `&&`, or give each line as its own command)';
const CONTINUATION = 'a `\\` line continuation';
const BRACES = 'a brace expansion (a shell writes several words from `{a,b}` or `{1..3}` — write each word out, or quote it when it is literal)';
const ONLY_ENV = 'a `KEY=value` with no command after it (it would only set a variable of a shell, and there is none)';

/** The folder a shell started in `cwd` would call $PWD: the environment's name for it when that is the same folder (a path through a symlink), else its real path. */
function shellCwd(cwd, env = process.env) {
  const at = path.resolve(cwd || process.cwd());
  if (WIN) return at;
  const said = env.PWD;
  try {
    if (said && path.isAbsolute(said) && !said.split('/').some((x) => x === '.' || x === '..')) {
      const a = fs.statSync(said); const b = fs.statSync(at);
      if (a.dev === b.dev && a.ino === b.ino) return said;
    }
    return fs.realpathSync(at);
  } catch { return at; }
}
/** What `~` stands for: HOME as the environment gives it, else the account's home folder. */
function shellHome(env) {
  const h = envGet(env, 'HOME') ?? (WIN ? envGet(env, 'USERPROFILE') : undefined);
  if (h !== undefined) return h;
  try { return os.userInfo().homedir; } catch { return os.homedir(); }
}

/**
 * Read a command. → { ok: true, steps: [{ pipeline: [{ argv, env, mergeStderr }] }] } · { ok: false, reason }.
 * `env` and `opts.cwd` are those the command will run with: whether a line can be run may depend on a value.
 */
function parseCommandLine(text, env = process.env, opts = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const steps = [];
  let pipeline = []; let words = []; let cur = null;
  let refusal = null; // why the segment just ended cannot be run
  let pwd = null; const here = () => (pwd === null ? (pwd = shellCwd(opts.cwd, env)) : pwd); // $PWD, followed through `cd`
  const s = String(text);
  if (s.includes('\0')) return fail('a NUL character');
  const prefix = PIPEFAIL_PREFIX.exec(s);
  let i = prefix ? prefix[0].length : 0;
  const isMerge = (w) => !w.quoted && w.text === '2>&1';
  const isAssignment = (w) => !w.gone && ASSIGNMENT.test(w.head); // the name and the `=` unquoted; the value quoted or not
  /** No program's name yet: only assignments (and `2>&1`) so far. */
  const beforeProgram = () => words.every((w) => isMerge(w) || isAssignment(w));
  /** Is the word being read a `KEY=…` in front of the program? Its value is one word whatever it holds. */
  const inAssignment = () => cur !== null && ASSIGNMENT.test(cur.head) && beforeProgram();
  const push = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const endSegment = () => {
    push(); refusal = null;
    const seg = { argv: [], env: {}, mergeStderr: false };
    let name = null; let gone = false;
    for (const w of words) {
      if (isMerge(w)) { seg.mergeStderr = true; continue; }
      if (w.gone) { gone = true; continue; } // an unset $NAME: no word, but what follows is no longer an assignment, nor a keyword
      if (!seg.argv.length && !gone && isAssignment(w)) {
        const cut = w.text.indexOf('=');
        const key = w.text.slice(0, cut);
        if (SHELL_VARS.test(key)) { refusal = `\`${key}=\` (a variable the shell keeps itself, and there is none)`; return false; }
        seg.env[key] = w.text.slice(cut + 1);
        continue;
      }
      if (!seg.argv.length) {
        name = w.text;
        if (/^[A-Za-z_][A-Za-z0-9_]*\+=/.test(w.head)) { refusal = '`KEY+=value` (it appends to a variable of the shell, and there is none — write the whole value)'; return false; }
        if (SHELL_KEYWORDS.has(name) && !w.quoted && !gone && !Object.keys(seg.env).length) { refusal = builtinReason(name); return false; }
      }
      seg.argv.push(w.text);
    }
    const any = words.length > 0;
    words = [];
    if (!seg.argv.length) { refusal = Object.keys(seg.env).length ? ONLY_ENV : any ? 'a command that is empty once its variables are read' : null; return false; }
    if (SHELL_ONLY.has(name)) { refusal = builtinReason(name); return false; }
    if (env[`BASH_FUNC_${name}%%`] !== undefined) { refusal = `\`${name}\` (a function of your shell, and there is none here)`; return false; }
    if (name === 'echo' && echoOptions(seg.argv.slice(1)).escapes) { refusal = '`echo -e` / `echo -E` (an option of the shell\'s own echo — use `node -e` or a script)'; return false; }
    if (name === 'cd') { refusal = cdRefusal(seg, env); if (refusal) return false; }
    pipeline.push(seg);
    return true;
  };
  const endStep = () => {
    if (pipeline.some((g) => g.argv[0] === 'cd')) {
      if (pipeline.length > 1) return '`cd` in a pipeline (a shell runs it in a process of its own: it changes nothing) — write `cd <dir> && …`';
      pwd = cdTarget(pipeline[0].argv, here(), env); // when it does not exist the line ends there
    }
    steps.push({ pipeline }); pipeline = [];
    return null;
  };
  const add = (t, quoted) => {
    if (cur === null) cur = { text: '', head: '', quoted: false, brace: 0, dot: false };
    if (quoted) cur.quoted = true; else if (!cur.quoted) cur.head += t;
    cur.dot = false;
    cur.text += t;
  };
  /** The value of $NAME here → { value } · { refuse } */
  const lookup = (name) => {
    if (name === 'PWD') return { value: here() };
    if (SHELL_VARS.test(name)) return { refuse: `\`$${name}\` (a variable of the shell itself, and there is none)` };
    // `A=1 B=$A cmd`: which A B gets depends on the shell's version and on whether the environment has one
    if (inAssignment() && words.some((w) => isAssignment(w) && w.text.startsWith(`${name}=`))) return { refuse: `\`$${name}\` right after \`${name}=…\` in front of the same command (write its value again)` };
    const v = WIN ? envGet(env, name) : env[name]; // names are case-sensitive, except on Windows
    if (v === undefined && SHELL_DEFAULTS.has(name)) return { refuse: `\`$${name}\` (not in the environment: a shell gives it a value of its own)` };
    return { value: v === undefined ? '' : String(v) };
  };
  /** Reads the $… at s[i]. → null, or the reason it cannot be read. */
  const variable = (quoted) => {
    const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(s.slice(i));
    if (!m) return 'a `$` expansion other than $NAME / ${NAME}';
    const name = m[1] || m[2];
    const { value: t, refuse } = lookup(name);
    if (refuse) return refuse;
    if (!quoted && !inAssignment() && /[ \t\n*?[]/.test(t)) return `an unquoted \`$${name}\` whose value holds a blank or a glob character (a shell makes several words, or file names, of it — write \`"$${name}"\` when it is one argument)`;
    if (!quoted && cur !== null && cur.home) return 'a `~/…` that also holds an unquoted variable, while your home folder\'s name holds a blank (write `"$HOME/…"`)';
    if (t !== '' || quoted || cur !== null) add(t, true);
    else if (i + m[0].length >= s.length || /[ \t\r\n&|]/.test(s[i + m[0].length])) words.push({ text: '', head: '', quoted: true, gone: true }); // an unset $NAME alone is no word at all
    i += m[0].length;
    return null;
  };
  const begin = i;
  /** Nothing of this word was read yet — not even an empty $NAME, after which `~`, `#` and `2>&1` are ordinary text. */
  const atWordStart = () => cur === null && (i === begin || /[ \t\r\n&|]/.test(s[i - 1]));
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t') { push(); i++; continue; }
    if (c === '\n' || c === '\r') {
      const leading = cur === null && !words.length && !pipeline.length && !steps.length;
      if (leading || /^[ \t\r\n]*$/.test(s.slice(i))) { push(); i++; continue; }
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
        if (d === '$') { const why = variable(true); if (why) return fail(why); continue; }
        add(d, true); i++;
      }
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= s.length) return fail('a trailing backslash');
      if (s[i + 1] === '\n' || s[i + 1] === '\r') return fail(CONTINUATION);
      const ch = String.fromCodePoint(s.codePointAt(i + 1));
      add(ch, true); i += 1 + ch.length; continue;
    }
    if (c === '$') { const why = variable(false); if (why) return fail(why); continue; }
    if (c === '&' && s[i + 1] === '&') {
      if (!endSegment()) return fail(refusal || '`&&` with no command before it');
      const why = endStep(); if (why) return fail(why);
      i += 2; continue;
    }
    if (c === '|' && s[i + 1] !== '|') {
      if (!endSegment()) return fail(refusal || '`|` with no command before it');
      i++; if (s[i] === '&') return fail('`|&` (write `2>&1 |`)');
      continue;
    }
    if (c === '2' && atWordStart() && s.startsWith('2>&1', i) && (i + 4 === s.length || /[ \t\r\n|&]/.test(s[i + 4]))) { add('2>&1', false); i += 4; continue; }
    if (c === '~' && atWordStart()) {
      if (i + 1 < s.length && !/[ \t\r\n/|&]/.test(s[i + 1])) return fail('a `~` that is not `~/…` (a shell reads `~user`, `~+` as other folders — write the path, or quote it)');
      const home = shellHome(env);
      add(home, true); cur.home = /[ \t\n*?[]/.test(home); // (bash 3.2 splits it when the word holds a variable too)
      i++; continue;
    }
    if (c === '~' && cur !== null && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(cur.head) && (s[i - 1] === '=' || s[i - 1] === ':')) return fail('a `~` inside `KEY=…` (a shell expands it there — write `KEY="$HOME/…"`)');
    if (c === '#' && atWordStart()) return fail('a `#` comment');
    if (c === '|') return fail('`||`');
    if (';&<>()`'.includes(c)) return fail(`\`${c}\` (a shell operator)`);
    if ('*?['.includes(c) && !inAssignment()) return fail(`an unquoted \`${c}\` (a glob — quote it when it is literal)`);
    const dots = c === '.' && cur !== null && cur.dot;
    const literalBraces = inAssignment(); // `KEY={a,b} cmd`: a value is not expanded
    add(c, false); i++;
    cur.dot = c === '.';
    if (!literalBraces) {
      if (c === '{' && !cur.brace) cur.brace = 1;
      else if ((c === ',' || dots) && cur.brace) cur.brace = 2;
      else if (c === '}' && cur.brace === 2) return fail(BRACES);
    }
  }
  if (!endSegment()) return fail(refusal || (pipeline.length || steps.length ? 'an operator with no command after it' : 'an empty command'));
  const why = endStep(); if (why) return fail(why);
  return { ok: true, steps };
}

// What bash takes from the environment before it reads the line: a file to source, options to turn on.
const BASH_STARTUP = ['BASH_ENV', 'SHELLOPTS', 'BASHOPTS'];
/** Why a line the reader reads is given to bash all the same, where there is one · null when it is not. */
function betterInBash(steps, env) {
  const set = BASH_STARTUP.find((k) => env[k]);
  if (set) return `${set} is set (bash reads it before the line)`;
  return steps.some((s) => s.pipeline.length > 1) ? 'a pipeline (between two programs, bash puts a real pipe)' : null;
}
/**
 * Read a command, as this machine will run it: parseCommandLine's steps when it reads the line; on macOS and Linux with a
 * bash on PATH, for a line it refuses and for those of betterInBash, ONE step that is `bash -o pipefail -c <the line,
 * unchanged>` — what the shell scripts ran — with `viaBash`: the reason. Same runner either way (runSteps): what is left
 * running is reaped, the timeout and the exit codes are the same. → { ok: true, steps, viaBash? } · { ok: false, reason }
 * An empty command is refused all the same: it checks nothing, and bash would call that green.
 * opts: cwd · bash: false ⇒ as on a machine without bash.
 */
function readCommand(text, env = process.env, opts = {}) {
  const p = parseCommandLine(text, env, opts);
  if (opts.bash === false || !hasBash(env) || String(text).includes('\0') || !String(text).trim()) return p;
  const why = p.ok ? betterInBash(p.steps, env) : p.reason;
  if (!why) return p;
  return { ok: true, viaBash: why, steps: [{ pipeline: [{ argv: ['bash', '-o', 'pipefail', '-c', String(text)], env: {}, mergeStderr: false }] }] };
}
/** Is there a bash for the lines that need one? On PATH, and not on Windows. */
const hasBash = (env = process.env) => !WIN && resolveCommand('bash', { env }) !== null;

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

// The builtins run here, the same on every OS: `: cohorte-security-scans` is the marker every review with security
// scans passes; `cd pkg && pnpm test` is how a profile enters a package. Alone in a step they need no process; in a
// pipeline (not `cd`, which parseCommandLine refuses there) a small Node program stands in for them.
const COMMAND_BUILTINS = new Set([':', 'true', 'false', 'cd', 'echo']);
/** bash's echo: leading words made of `-` and n, e, E are options; `-` and `--` are text. */
function echoOptions(args) {
  let k = 0; let escapes = false;
  while (k < args.length && /^-[neE]+$/.test(args[k])) { if (/[eE]/.test(args[k])) escapes = true; k++; }
  return { escapes, text: args.slice(k).join(' ') + (k ? '' : '\n') };
}
const BUILTIN_JS = 'let[n,...a]=process.argv.slice(1);if(n==="echo"){let e="\\n";while(/^-n+$/.test(a[0]||"")){e="";a.shift()}process.stdout.on("error",()=>process.exit(141)).write(a.join(" ")+e)}process.exitCode=n==="false"?1:0';

/** Why this `cd` cannot be run as bash would (its options, CDPATH, a missing HOME) · null when it can. */
function cdRefusal(seg, env) {
  const rest = seg.argv.slice(1);
  if (Object.keys(seg.env).length) return '`KEY=value` in front of `cd`';
  if (!rest.length) return envGet(env, 'HOME') ? null : '`cd` without a folder, and no HOME';
  if (rest.length > 1 || rest[0] === '' || rest[0].startsWith('-') || rest[0].startsWith('//')) return '`cd` with anything but one folder';
  if (env.CDPATH && !/^(?:\/|\.\.?(?:\/|$))/.test(rest[0])) return `\`cd ${rest[0]}\` while CDPATH is set (a shell may enter another folder) — write \`cd ./${rest[0]}\``;
  return null;
}
/** Where `cd` leads from `from`, by the names as written (a symlink is not resolved: `cd link/..` stays here). */
const cdTarget = (argv, from, env) => path.resolve(from, argv.length > 1 ? argv[1] : envGet(env, 'HOME'));
/** Can a shell enter it? By the path as written: `cd gone/..` fails, although its text leads here. */
function canEnter(argv, from, env) {
  const to = argv.length > 1 ? argv[1] : envGet(env, 'HOME');
  const raw = path.isAbsolute(to) ? to : `${from}/${to}`;
  if (!isDir(raw) || !isDir(cdTarget(argv, from, env))) return false;
  if (WIN) return true;
  try { fs.accessSync(raw, fs.constants.X_OK); return true; } catch { return false; }
}

/**
 * Is `file` a script without a `#!` line? bash runs one itself, exec hands it to /bin/sh, Windows does nothing with
 * it: three answers for one line, so bash is asked to run it (as `"$@"`), and without bash it is not run. (A program has a NUL before its first line break: that is how bash tells, too.)
 */
function noInterpreter(file) {
  if (WIN) return false;
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return false; } // executable but not readable: the OS decides
  try {
    const b = Buffer.alloc(128);
    const line = b.subarray(0, fs.readSync(fd, b, 0, b.length, 0));
    if (line[0] === 0x23 && line[1] === 0x21) return false;
    const nul = line.indexOf(0); const nl = line.indexOf(0x0a);
    return nul === -1 || (nl !== -1 && nl < nul);
  } catch { return false; } finally { fs.closeSync(fd); }
}

/**
 * Start ONE pipeline (`a | b | c`), without a shell. The programs are started from the right, each one handed the
 * stdin of its right-hand neighbour as its stdout (and as its stderr for `2>&1`): one channel between the two, so
 * `a 2>&1 | tail -1` keeps the order `a` wrote in — nothing is relayed through this process.
 * That channel is a named pipe on Windows, but a SOCKET elsewhere (what Node's 'pipe' is), and Linux opens no socket by
 * its name: `… | cat /dev/stdin`, `tee /dev/stdout | …`, `/proc/self/fd/0` fail there (ENXIO: red, never a false
 * green). So a line with a pipe goes to bash where there is one (readCommand); without bash that limit stays.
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
    const file = COMMAND_BUILTINS.has(argv[0]) ? null : resolveCommand(argv[0], { env, cwd: o.cwd });
    if (COMMAND_BUILTINS.has(argv[0])) argv = [process.execPath, '-e', BUILTIN_JS, '--', ...argv];
    else if (k > 0 && !file) argv = builtinFilter(argv) || argv;
    const last = k === n - 1;
    const sink = last ? o.stdout : downstream || 'ignore';
    const errSink = seg.mergeStderr ? (last && o.stdout === 'pipe' ? 'pipe' : sink) : o.stderr;
    const bare = file !== null && noInterpreter(file);
    if (bare && hasBash(env)) argv = ['bash', '-o', 'pipefail', '-c', '"$@"', 'bash', ...argv];
    const plan = bare && !hasBash(env)
      ? { error: new Error('a script without a `#!` line (a shell would guess the interpreter; there is no bash here) — add one, e.g. `#!/usr/bin/env bash`') }
      : spawnPlan(argv[0], argv.slice(1).map(String), { env, cwd: o.cwd });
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
        const missing = e.code === 'ENOENT' && !file; // ENOENT on a file that is there: the interpreter its `#!` names is not
        o.say(missing ? `${argv[0]}: command not found\n` : `${argv[0]}: ${e.message}\n`);
        resolve(missing ? 127 : 126);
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

/** Stop what is left in process group `g`, whose leader has ended. (While a member lives, no new process gets that pid.) */
async function reapGroup(g, graceMs = 2000) {
  if (WIN || !signal(-g, 0) || running(g)) return; // empty by now; or its number belongs to somebody else's process
  for (const [sig, ms] of [['SIGTERM', graceMs], ['SIGKILL', 1000]]) {
    signal(-g, sig);
    for (const end = Date.now() + ms; Date.now() < end && signal(-g, 0);) await sleep(20);
  }
}

/**
 * Run parsed steps (parseCommandLine's `steps`) in order — `a && b`: the first failing step ends the line.
 *   opts: cwd · env (added to process.env) / fullEnv (replaces it) ·
 *         out: a file descriptor for stdout AND stderr (default: both captured into `output`) · err: another one
 *              for stderr alone ·
 *         timeoutMs (the whole line; then everything started is killed, status 124) · graceMs (5000) ·
 *         signal: an AbortSignal — on abort everything started is stopped (taskkill /T /F of each tree on Windows)
 *              and the result says `aborted` ·
 *         detached (default true): every program is the root of its own tree, and what the programs left running in
 *              their groups is reaped once, at the END of the line — `./start-db.sh && pnpm test` needs what the
 *              first one started. false: the programs stay in THIS process's group (a caller that is itself the root
 *              of a tree — verify-run's leader).
 * → Promise<{ status, timedOut, aborted, unsupported: null, output }>
 *   status: the first failing step's; in a pipeline the rightmost non-zero one (pipefail). null when aborted.
 * The programs get PWD (and OLDPWD after a `cd`) as a shell would set them.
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
  const result = (status, extra = {}) => ({ status, timedOut: false, aborted: false, ...extra });
  let dir = shellCwd(opts.cwd, base);
  if (!WIN || envGet(base, 'PWD') !== undefined) base.PWD = dir;
  const left = []; // the process groups in which a finished program left something running
  const streams = [];

  const go = async () => {
    for (const step of steps) {
      if (opts.signal && opts.signal.aborted) return result(null, { aborted: true });
      const remaining = deadline === null ? 0 : deadline - Date.now();
      if (deadline !== null && remaining <= 0) return result(124, { timedOut: true });
      const { argv: first, mergeStderr } = step.pipeline[0];
      if (step.pipeline.length === 1 && COMMAND_BUILTINS.has(first[0])) {
        if (first[0] === 'false') return result(1);
        if (first[0] === 'echo') write(sinkOut, echoOptions(first.slice(1)).text);
        if (first[0] === 'cd') {
          if (!canEnter(first, dir, base)) { write(mergeStderr ? sinkOut : sinkErr, `cd: ${first[1]}: No such file or directory\n`); return result(1); }
          const to = cdTarget(first, dir, base);
          if (base.PWD !== undefined) { base.OLDPWD = dir; base.PWD = to; }
          dir = to;
        }
        continue;
      }
      const p = startPipeline(step.pipeline, {
        cwd: dir, env: base, detached, stdout: sinkOut, stderr: sinkErr,
        onData: capture ? (c) => { output += c; } : null, say: (text) => write(sinkErr, text),
      });
      let timedOut = false; let aborted = false;
      const timer = deadline === null ? null : setTimeout(() => { timedOut = true; p.kill(grace); }, timerMs(remaining));
      const onAbort = () => { aborted = true; p.kill(Math.min(grace, 2000)); };
      if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
      const status = await p.done;
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      // Not on Windows: a tree is found through its (gone) root.
      const kept = detached && !WIN ? p.pids.filter((pid) => signal(-pid, 0)) : [];
      left.push(...kept);
      // A program can exit before the last of what it wrote was read here. (Bounded: something it left running may
      // hold the pipe open; then the rest is read at the end.)
      if (capture) { streams.push(p.flushed); await Promise.race([p.flushed, sleep(kept.length ? 100 : 1000)]); }
      if (aborted) return result(null, { aborted: true });
      if (timedOut) return result(124, { timedOut: true });
      if (status !== 0) return result(status);
    }
    return result(0);
  };
  const r = await go();
  await Promise.all(left.map((g) => reapGroup(g)));
  if (capture && left.length) await Promise.race([Promise.all(streams), sleep(1000)]);
  return { ...r, unsupported: null, output };
}

/**
 * Run a one-string command: readCommand, then runSteps (its options and its result). opts.bash: false ⇒ never bash.
 * → Promise<{ status, timedOut, aborted, unsupported, output }>
 *   unsupported: the reason the line cannot be run on this machine — NOTHING was run, status is null.
 */
async function runCommandLine(text, opts = {}) {
  const parsed = readCommand(text, mergedEnv(opts), { cwd: opts.cwd, bash: opts.bash });
  if (!parsed.ok) return { status: null, timedOut: false, aborted: false, unsupported: parsed.reason, output: '' };
  return runSteps(parsed.steps, opts);
}

module.exports = {
  startProgram, startProgramSync, endProgram, npmShim, processes, winFamily, winEndTree,
  WIN, run, spawnTree, killTree, killTreeSync, finishTree, descendants, resolveCommand, spawnPlan, winCommandLine, winEscapeArg, winBatchRefusal,
  parseCommandLine, readCommand, hasBash, runCommandLine, runSteps, COMMAND_BUILTINS, pidAlive, procStart, sameProcess, selfProc, sleepSync, sleep, timerMs,
};
