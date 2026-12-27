'use strict';
// Preloaded into every Node process of the test suite (NODE_OPTIONS=--require, set by scripts/test-all.mjs).
// It records — never blocks — any file-system call that reaches the developer's real Claude Code or cohorte
// state: ~/.claude*, ~/.cohorte, and the CLAUDE_CONFIG_DIR the suite was started with. A test that reads or
// writes there is not hermetic: it can pass or fail on what this machine holds, and it can change it.
//
//   COHORTE_TEST_PROTECT   JSON array of absolute path prefixes nothing may touch
//   COHORTE_TEST_TRIPWIRE  the file each violation is appended to (one JSON line); test-all.mjs fails on any
//
// Recording instead of throwing: a throw can be swallowed by the code under test (many reads are wrapped in
// try/catch on purpose), a line in a file cannot.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { fileURLToPath } = require('url');

// Windows removes no folder a process still stands in, and a program a test stopped takes a moment to be gone. Only a
// suite's own temporary folder waits for that: the product's own removals must meet Windows as it is.
if (process.platform === 'win32') {
  const rm = fs.rmSync; const temp = path.resolve(os.tmpdir()).toLowerCase();
  fs.rmSync = function rmSync(target, opts) {
    const own = opts && opts.recursive && typeof target === 'string' && path.dirname(path.resolve(target)).toLowerCase() === temp;
    for (const end = Date.now() + 15000; ; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)) {
      try { return rm(target, opts); }
      catch (e) { if (!own || !['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(e.code) || Date.now() > end) throw e; }
    }
  };
  require('module').syncBuiltinESMExports();
}

let protect = [];
try { protect = JSON.parse(process.env.COHORTE_TEST_PROTECT || '[]').filter((p) => typeof p === 'string' && path.isAbsolute(p)); } catch { protect = []; }
const tripwire = process.env.COHORTE_TEST_TRIPWIRE;

if (protect.length && tripwire) {
  const append = fs.appendFileSync; // the original, captured before patching
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const roots = protect.map((p) => norm(path.resolve(p)));
  const hit = (target) => {
    let p = target;
    if (p instanceof URL) { try { p = fileURLToPath(p); } catch { return false; } }
    else if (Buffer.isBuffer(p)) p = p.toString();
    if (typeof p !== 'string' || !p) return false;
    const abs = norm(path.resolve(p));
    return roots.some((r) => abs === r || abs.startsWith(r + path.sep));
  };
  // Looking a command up through PATH asks every folder of PATH whether it holds it, and a Claude Code session puts one
  // of its own (under ~/.claude*) there. That question is no touch of the developer's state: reading, listing or
  // writing in that folder still is, and so is any question about a protected folder itself.
  const onPath = new Set(String(process.env.PATH || '').split(path.delimiter).filter((p) => path.isAbsolute(p)).map((p) => norm(path.resolve(p))).filter((p) => !roots.includes(p)));
  const ASKS = new Set(['access', 'accessSync', 'existsSync', 'stat', 'statSync']);
  const lookup = (fn, target) => ASKS.has(fn) && typeof target === 'string' && onPath.has(path.dirname(norm(path.resolve(target))));
  let reporting = false;
  const report = (fn, target) => {
    if (reporting) return;
    reporting = true;
    try {
      const where = (new Error().stack || '').split('\n').slice(3, 6).map((l) => l.trim()).join(' < ');
      append(tripwire, JSON.stringify({ fn, path: String(target), script: process.argv[1] || '', pid: process.pid, where }) + '\n');
    } catch { /* the tripwire must never break a test */ }
    reporting = false;
  };
  const wrap = (obj, name, args = [0]) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    const patched = function (...a) {
      for (const i of args) if (hit(a[i]) && !lookup(name, a[i])) report(name, a[i]);
      return orig.apply(this, a);
    };
    Object.defineProperties(patched, Object.getOwnPropertyDescriptors(orig));
    obj[name] = patched;
  };
  const ONE = ['access', 'accessSync', 'appendFile', 'appendFileSync', 'chmod', 'chmodSync', 'createReadStream', 'createWriteStream',
    'existsSync', 'lstat', 'lstatSync', 'mkdir', 'mkdirSync', 'open', 'openSync', 'opendir', 'opendirSync', 'readdir', 'readdirSync',
    'readFile', 'readFileSync', 'readlink', 'readlinkSync', 'realpath', 'realpathSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync', 'stat',
    'statSync', 'truncate', 'truncateSync', 'unlink', 'unlinkSync', 'utimes', 'utimesSync', 'watch', 'watchFile', 'writeFile', 'writeFileSync'];
  const TWO = ['copyFile', 'copyFileSync', 'cp', 'cpSync', 'link', 'linkSync', 'rename', 'renameSync', 'symlink', 'symlinkSync'];
  for (const n of ONE) wrap(fs, n);
  for (const n of TWO) wrap(fs, n, [0, 1]);
  if (fs.realpathSync && fs.realpathSync.native) wrap(fs.realpathSync, 'native');
  const P = ['access', 'appendFile', 'chmod', 'lstat', 'mkdir', 'open', 'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'rm',
    'rmdir', 'stat', 'truncate', 'unlink', 'utimes', 'writeFile'];
  for (const n of P) wrap(fs.promises, n);
  for (const n of ['copyFile', 'cp', 'link', 'rename', 'symlink']) wrap(fs.promises, n, [0, 1]);
  // `import { readFileSync } from "node:fs"` binds the ESM named exports: re-sync them with the patched module.
  try { require('module').syncBuiltinESMExports(); } catch { /* old Node: CJS callers are still covered */ }
}
