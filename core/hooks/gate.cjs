#!/usr/bin/env node
'use strict';
// Starts the Cohorte gate (a Python program) on macOS, Linux and Windows, without a shell.
//
// `cohorte sync` copies this file next to the gate, as `.claude/hooks/cohorte-gate.cjs` beside `cohorte-gate.py`, and
// registers it in the project's committed settings — one form for every OS:
//
//   "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs"], "onFailure": "block"
//
//   node cohorte-gate.cjs                          the hook: a PreToolUse payload on stdin, the gate's answer on stdout
//   node cohorte-gate.cjs --check … "<command>"    the gate's own command line (docs/reference/gate.md)
//
// It finds a Python >= 3.9, hands it the gate with the same input, arguments and environment, and passes the answer
// back. It fails CLOSED: no Python, a crash, a timeout or an answer cut short is a refusal that says how to fix it. Only
// a folder that is no Cohorte project is let through then, as the gate itself does.
//
// The other places that ask the gate (doctor, verify-run, preflight, the engine) go through `runGate` and `findPython`
// below: this is the one place that knows what a Python is called. No dependency, nothing from the project is loaded.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WIN = process.platform === 'win32';
// The gate answers by itself within 10 s (runtime.py). This is the net for what holds the interpreter, and it must close
// before the hook's own limit, 60 s in Claude Code: until 2.1.295 a hook that ran out of time let the call through.
// COHORTE_GATE_TIMEOUT_MS can only lower it.
const TIMEOUT_MS = 25000;

// ── which Python ────────────────────────────────────────────────────────────────────────────────────────────────
// Candidates are listed from PATH, by absolute path, and tried in order; the first that runs the program below is the
// one. Nothing is cached: a file saying which interpreter to use would be a file an agent could write.
const envGet = (env, name) => {
  if (!WIN || env[name] !== undefined) return env[name];
  const k = Object.keys(env).find((x) => x.toUpperCase() === name.toUpperCase()); // Path, PATH, path
  return k && env[k];
};
const realOr = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const foldCase = (p) => (process.platform === 'linux' ? p : p.toLowerCase());
/** Is `p` the folder `root`, or in it? */
function inside(p, root) {
  const rel = path.relative(foldCase(root), foldCase(p));
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The main checkout of the linked worktree `root` · null (its `.git` is a file that says where). */
function mainCheckout(root) {
  try {
    const dir = /^gitdir: (.+)/.exec(fs.readFileSync(path.join(root, '.git'), 'utf8'));
    const m = dir && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(path.resolve(root, dir[1].trim()));
    return m && m[1];
  } catch { return null; }
}

/**
 * The folders whose files agents write: the gate's project, the session's, and their main checkouts. A Python there (a
 * `.venv/bin` first on PATH) is not used: rewriting it would rewrite the gate. A project that holds the home folder
 * would rule out every Python under it, and is left out.
 */
function agentFolders(gate, env) {
  const dirs = [];
  if (gate && path.basename(path.dirname(path.dirname(path.resolve(gate)))) === '.claude') dirs.push(path.resolve(gate, '..', '..', '..'));
  if (env.CLAUDE_PROJECT_DIR) dirs.push(path.resolve(env.CLAUDE_PROJECT_DIR));
  const home = realOr(os.homedir());
  return [...new Set(dirs.flatMap((d) => [d, mainCheckout(d)]).filter(Boolean).map(realOr))].filter((d) => !inside(home, d));
}

/** Windows ships `python.exe` / `python3.exe` aliases that only advertise the Microsoft Store. A Python installed from the Store has the same alias, leading elsewhere. */
function isStoreStub(file) {
  if (!/[\\/]Microsoft[\\/]WindowsApps[\\/][^\\/]+$/i.test(file)) return false;
  try { return /PythonRedirector|DesktopAppInstaller/i.test(fs.readlinkSync(file)); } catch { return false; } // unknown: running it tells
}

/** pyenv-win puts only .bat files on PATH, which need a shell: its interpreters are read from its folder, the chosen one first. */
function pyenvWin(env) {
  const root = envGet(env, 'PYENV');
  if (!root) return [];
  let chosen = ''; let all = [];
  try { chosen = fs.readFileSync(path.join(root, 'version'), 'utf8').trim().split(/\s+/)[0]; } catch { /* none chosen */ }
  try { all = fs.readdirSync(path.join(root, 'versions')); } catch { /* none installed */ }
  const n = (v) => v.split('.').map(Number);
  all = all.filter((v) => /^3\.\d+\.\d+$/.test(v)).sort((a, b) => (a === chosen ? -1 : b === chosen ? 1 : n(b)[1] - n(a)[1] || n(b)[2] - n(a)[2]));
  return all.map((v) => path.join(root, 'versions', v, 'python.exe'));
}

/** Every file that may be a Python, best first → [{ file, args }]. */
function candidates(gate, env) {
  const off = agentFolders(gate, env);
  const dirs = String(envGet(env, 'PATH') || '').split(path.delimiter).map((d) => d.replace(/^"(.*)"$/, '$1')).filter((d) => path.isAbsolute(d));
  const names = WIN ? [['python3.exe', []], ['py.exe', ['-3']], ['python.exe', []]] : [['python3', []], ['python', []]];
  const found = names.flatMap(([name, args]) => dirs.map((d) => ({ file: path.join(d, name), args })));
  if (WIN) found.push(...pyenvWin(env).map((file) => ({ file, args: [] })));
  const seen = new Set();
  return found.filter(({ file }) => {
    if (seen.has(foldCase(file))) return false;
    seen.add(foldCase(file));
    try { if (!fs.statSync(file).isFile()) return false; } catch (e) { if (!WIN || e.code === 'ENOENT') return false; } // (an alias of the Store may refuse stat)
    return !isStoreStub(file) && !off.some((d) => inside(realOr(path.dirname(file)), d) || inside(realOr(file), d)); // where it is, and what a link there leads to
  });
}

// ── running the gate ────────────────────────────────────────────────────────────────────────────────────────────
// What the interpreter is given to run: it says that it is a Python of a good version, runs the gate as its main
// program, and says that the gate came to its end. So a stub, an old Python, a crash and a cut answer are each told
// from a gate that has nothing to say, with no second process.
// Nothing can put a module in front of the standard library's: the PYTHON* variables are taken out of the interpreter's
// environment (the gate finds them back in its own), -S leaves the site-packages out, and the current folder leaves
// the path before the first import. (-I does the same and costs 45 ms a call on macOS, whose python3 keeps its
// compiled library where a PYTHON* variable of its own says.)
const BOOT = `
import sys
sys.path[:] = [p for p in sys.path if p]
def say(text):
    sys.stdout.write(text)
    sys.stdout.flush()
if sys.version_info < (3, 9):
    say('cohorte-gate:old %d.%d\\n' % tuple(sys.version_info[:2]))
    sys.exit(0)
say('cohorte-gate:start %d.%d\\n' % tuple(sys.version_info[:2]))
import os
for name in [n for n in os.environ if n.startswith('COHORTE_GATE_ENV_')]:
    os.environ[name[17:]] = os.environ.pop(name)
code, last = 0, 'fell'
sys.argv = sys.argv[1:]
if sys.argv:
    with open(sys.argv[0], 'rb') as f:
        text = f.read()
    try:
        exec(compile(text, sys.argv[0], 'exec'), {'__name__': '__main__', '__file__': sys.argv[0]})
    except SystemExit as e:
        code, last = e.code if isinstance(e.code, int) else 0 if e.code is None else 1, 'left'
say('\\ncohorte-gate:end %d %s\\n' % (code, last))
sys.exit(code)
`;
const PYTHON_ARGS = ['-S', '-c', BOOT];
function pythonEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) out[/^PYTHON/i.test(k) ? `COHORTE_GATE_ENV_${k}` : k] = v;
  if (WIN) out.PYTHON_MANAGER_AUTOMATIC_INSTALL = 'false'; // (its `py` would download a Python in the middle of a hook)
  return out;
}

/** How to get a Python that this file finds, on this OS. */
const PYTHON_FIX = WIN
  ? 'install Python 3.9 or later from python.org or with `winget install Python.Python.3.13` — `py -3 --version` or `python --version` must answer in a new terminal (the Microsoft Store alias does not count) —, then restart Claude Code'
  : process.platform === 'darwin'
    ? 'install Python 3.9 or later (`xcode-select --install` or `brew install python3`) — `python3 --version` must answer —, then restart Claude Code'
    : 'install Python 3.9 or later with the system\'s package manager (`python3`) — `python3 --version` must answer —, then restart Claude Code';

/**
 * Runs the gate file `gate` with `argv` on the first Python that works (`gate` null: only finds it).
 *   o: env · cwd · input (its stdin, a Buffer) · timeout (ms)
 * → { ok: true, status, stdout, stderr (Buffers), whole, python: { file, args, version } } — the gate came to its end
 *   (`whole`: by its own exit, which its last line is: a file that is empty or cut short has none)
 * · { ok: false, why, fix, noPython?, old? } — it did not, and what it said is no answer
 */
function runGate(gate, argv = [], o = {}) {
  const env = o.env || process.env;
  const pyEnv = pythonEnv(env);
  let old = null; let skipped = '';
  const end = Date.now() + (o.timeout || TIMEOUT_MS); // for all of them together
  for (const { file, args } of candidates(gate, env)) {
    const r = spawnSync(file, [...args, ...PYTHON_ARGS, ...(gate ? [gate, ...argv.map(String)] : [])], {
      cwd: o.cwd, input: o.input === undefined ? '' : o.input, timeout: Math.max(end - Date.now(), 1), killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: pyEnv,
    });
    const out = r.stdout || Buffer.alloc(0);
    const head = /^cohorte-gate:(old|start) (\d+\.\d+)\r?\n/.exec(out.toString('latin1', 0, 64));
    if (r.error && r.error.code === 'ETIMEDOUT') return { ok: false, why: `${gate ? 'the gate' : 'Python'} (${file}) did not answer in time`, fix: 'try the call again; if it goes on, run `cohorte doctor` in a terminal' };
    if (!head) { skipped = file; continue; }                  // not a Python
    if (head[1] === 'old') { old = old || { file, version: head[2] }; continue; }
    const tail = /\r?\ncohorte-gate:end (\d+) (left|fell)\r?\n$/.exec(out.toString('latin1'));
    if (r.error || !tail || r.status !== Number(tail[1])) {
      const said = String(r.stderr || '').trim().split('\n').pop().trim();
      return { ok: false, why: `the gate stopped before its answer (${said || (r.error ? r.error.message : r.signal || `exit ${r.status}`)})`.slice(0, 400), fix: 'run `cohorte sync` in a terminal, which writes the gate again' };
    }
    return { ok: true, status: r.status, whole: tail[2] === 'left', stdout: out.subarray(head[0].length, out.length - tail[0].length), stderr: r.stderr || Buffer.alloc(0), python: { file, args, version: head[2] } };
  }
  const why = old ? `the only Python found is ${old.version} (${old.file}), and the gate needs 3.9 or later`
    : `no Python 3.9 or later was found on PATH${skipped ? ` (${skipped} does not run)` : ''}; one inside the project folder is never used`;
  return { ok: false, noPython: true, old, why, fix: PYTHON_FIX };
}

/** The Python the gate runs on: { file, args, version } · { missing: true, why, fix, old? }. `gate`: the project's gate file. */
function findPython({ env, gate } = {}) {
  const off = gate ? path.resolve(gate, '..', '..', '..') : null;
  const e = env || process.env;
  const r = runGate(null, [], { env: off ? { ...e, CLAUDE_PROJECT_DIR: e.CLAUDE_PROJECT_DIR || off } : e, timeout: 15000 });
  return r.ok ? r.python : { missing: true, why: r.why, fix: r.fix, old: r.old || null };
}

// ── the hook ────────────────────────────────────────────────────────────────────────────────────────────────────
/** Whether one of these folders is in a Cohorte project — asked only when the gate could not run. In doubt, yes. */
function inCohorteProject(dirs) {
  const has = (p) => { try { fs.statSync(p); return true; } catch (e) { return e.code !== 'ENOENT' && e.code !== 'ENOTDIR'; } };
  const wired = (d) => ['gate-config.json', 'pipeline.json'].some((f) => has(path.join(d, '.claude', f)));
  return dirs.filter((d) => typeof d === 'string' && d).some((dir) => {
    for (let d = realOr(dir); ; d = path.dirname(d)) {
      const main = mainCheckout(d);
      if (wired(d) || (main && wired(main))) return true;
      if (path.dirname(d) === d) return false;
    }
  });
}

const pause = new Int32Array(new SharedArrayBuffer(4));
/** fd calls on a pipe that is not ready are tried again. */
function patiently(f) {
  for (;;) { try { return f(); } catch (e) { if (e.code !== 'EAGAIN') throw e; Atomics.wait(pause, 0, 0, 5); } }
}
function readAll(fd) {
  const parts = []; const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try { n = patiently(() => fs.readSync(fd, buf, 0, buf.length, null)); } catch (e) { if (e.code === 'EOF') n = 0; else throw e; } // (Windows: a closed pipe)
    if (!n) return Buffer.concat(parts);
    parts.push(Buffer.from(buf.subarray(0, n)));
  }
}
function writeAll(fd, buf) { for (let at = 0; at < buf.length;) at += patiently(() => fs.writeSync(fd, buf, at)); }

/** The gate's answer to a payload: nothing, or one envelope Claude Code reads as a decision. Anything else is not an answer. */
function isAnswer(r) {
  const text = r.stdout.toString('utf8').trim();
  if (r.status !== 0) return false;
  if (!text) return true;
  try { return ['allow', 'deny', 'ask', 'defer'].includes(JSON.parse(text).hookSpecificOutput.permissionDecision); } catch { return false; }
}

function main(argv) {
  const gate = path.join(__dirname, `${path.basename(__filename, '.cjs')}.py`);
  const lower = Number(process.env.COHORTE_GATE_TIMEOUT_MS);
  const timeout = lower > 0 ? Math.min(lower, TIMEOUT_MS) : TIMEOUT_MS;
  const check = argv[0] === '--check' || argv[0] === '--check-dispatch';
  const input = check ? undefined : readAll(0);
  let r = runGate(gate, argv, { input, timeout });
  if (r.ok && (!r.whole || (!check && !isAnswer(r)))) r = { ok: false, why: r.whole ? 'the gate\'s answer cannot be read' : `${path.basename(gate)} is empty or cut short`, fix: 'run `cohorte sync` in a terminal, which writes the gate again' };
  if (r.ok) {
    writeAll(2, r.stderr);
    writeAll(1, r.stdout);
    return r.status;
  }
  const reason = `${r.why}. To fix it: ${r.fix}.`;
  if (check) { writeAll(1, Buffer.from(`gate: deny — ${reason}\n`)); return 2; }
  let payload = null;
  try { payload = JSON.parse(input.toString('utf8')); } catch { /* judged by the folders below */ }
  let cwd = null;
  try { cwd = process.cwd(); } catch { /* removed */ }
  if (!inCohorteProject([payload && payload.cwd, process.env.CLAUDE_PROJECT_DIR, cwd, path.resolve(__dirname, '..', '..')])) return 0;
  writeAll(1, Buffer.from(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: `Cohorte gate: this call was not checked, so it is refused (fail closed): ${reason} Agent: report this to the human.`,
  } }) + '\n'));
  return 0;
}

module.exports = { runGate, findPython, PYTHON_FIX };

if (require.main === module) {
  let code = 2; // Claude Code reads 2 as "blocked", with stderr as the reason
  try { code = main(process.argv.slice(2)); } catch (e) {
    try { process.stderr.write(`Cohorte gate: the launcher failed (${e && e.message}) — refused. Run \`cohorte doctor\` in a terminal.\n`); } catch { /* the code says it */ }
  }
  process.exit(code);
}
