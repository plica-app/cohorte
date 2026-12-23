'use strict';
// Files, the same on macOS, Linux and Windows.
//
//   readText / readLines / readJson     text in: a BOM dropped, CRLF read as LF
//   toLF / writeAtomic / writeText / appendLine   text out: LF, a whole file or nothing
//   canonical / pathKey / sameFile / isInside / toPosix / caseInsensitive   comparing paths
//   isFile / isDir / byteOrder / cohorteInstallOf   what several ports asked the disk, each its own way
//   tempDir / withTempDir / nullDevice  scratch space from os.tmpdir(), never a /tmp literal
//   acquireLock / withLock / lockPathFor   a lock that survives its holder dying

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { sleepSync, pidAlive, procStart, selfProc } = require('./proc.cjs');

// ── text in ─────────────────────────────────────────────────────────────────────────────────────────────────────
/** A text as the scripts compare it: no BOM, LF line ends. */
const toLF = (s) => String(s).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
/** The file's text (BOM dropped, CRLF → LF), or null when it cannot be read. */
function readText(p) { try { return toLF(fs.readFileSync(p, 'utf8')); } catch { return null; } }
/** Its lines, without the empty one a final newline leaves; [] when it cannot be read. */
function readLines(p) {
  const s = readText(p);
  if (s === null || s === '') return [];
  const l = s.split('\n');
  if (l[l.length - 1] === '') l.pop();
  return l;
}
/** Parsed JSON · undefined when the file is absent or unreadable · null when it is not valid JSON. */
function readJson(p) {
  const s = readText(p);
  if (s === null) return undefined;
  try { return JSON.parse(s); } catch { return null; }
}

// ── text out ────────────────────────────────────────────────────────────────────────────────────────────────────
// Windows refuses a rename while an editor, an indexer or an antivirus holds the target: retry briefly.
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
function renameRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (!BUSY.has(e.code) || attempt >= 9) throw e;
      sleepSync(20 * (attempt + 1)); // 20 ms … 180 ms: 0.9 s in all
    }
  }
}
/**
 * Replace `p` with `data` in one step: written to a temp file beside it, then renamed over it — a reader sees the
 * old file or the new one, never half of it. Parent folders are created. `data` is written as given (use writeText
 * for LF). opts: mode · followSymlink (write through a symlink instead of replacing it).
 */
function writeAtomic(p, data, opts = {}) {
  let target = path.resolve(p);
  if (opts.followSymlink) { try { target = fs.realpathSync(target); } catch { /* not there yet */ } }
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  let mode = opts.mode;
  if (mode === undefined) { try { mode = fs.statSync(target).mode & 0o777; } catch { mode = 0o666; } }
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch { /* a filesystem without fsync */ }
    fs.closeSync(fd); fd = null;
    renameRetry(tmp, target);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ }
    throw e;
  }
  return target;
}
/** writeAtomic of a text, with LF line ends whatever it was built from. */
const writeText = (p, text, opts) => writeAtomic(p, toLF(text), opts);
/** Append ONE line (its newline added, LF) — a single O_APPEND write, so concurrent appenders do not interleave. */
function appendLine(p, line) {
  fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
  fs.appendFileSync(p, `${String(line).replace(/\r?\n$/, '')}\n`);
}

// ── comparing paths ─────────────────────────────────────────────────────────────────────────────────────────────
const toPosix = (p) => String(p).split(path.sep).join('/');
const sensitivity = new Map();
/** Whether the filesystem holding `dir` (an existing folder) ignores case: asked of the disk, not of the OS name. */
function caseInsensitive(dir = process.cwd()) {
  const guess = process.platform === 'win32' || process.platform === 'darwin';
  let real;
  try { real = fs.realpathSync.native(dir); } catch { return guess; }
  if (sensitivity.has(real)) return sensitivity.get(real);
  let answer = guess;
  const flipped = real.replace(/[a-zA-Z](?=[^a-zA-Z]*$)/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  if (flipped !== real) {
    try {
      const a = fs.statSync(real, { bigint: true }); const b = fs.statSync(flipped, { bigint: true });
      // The other spelling exists: the same folder (insensitive) or, rarely, a sibling that differs by case only.
      answer = a.dev === b.dev && a.ino === b.ino;
    } catch (e) { if (e.code === 'ENOENT') answer = false; }
  }
  sensitivity.set(real, answer);
  return answer;
}
/** The physical path of `p`: symlinks resolved as far as the path exists, the rest appended as written. */
function canonical(p) {
  let head = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(head), ...rest); } catch { /* climb */ }
    const up = path.dirname(head);
    if (up === head) return path.join(head, ...rest);
    rest.unshift(path.basename(head));
    head = up;
  }
}
const existingDir = (p) => { for (let d = p; ; d = path.dirname(d)) { try { if (fs.statSync(d).isDirectory()) return d; } catch { /* climb */ } if (path.dirname(d) === d) return d; } };
/** A string equal for two spellings of one path: physical, and case-folded where the filesystem ignores case. */
function pathKey(p) {
  const c = canonical(p);
  return caseInsensitive(existingDir(c)) ? c.normalize('NFC').toLowerCase() : c;
}
/** Both name the same file or folder — through symlinks, `.`/`..`, and case where the disk ignores it. */
function sameFile(a, b) {
  try {
    const x = fs.statSync(a, { bigint: true }); const y = fs.statSync(b, { bigint: true });
    if (x.ino !== 0n && y.ino !== 0n) return x.dev === y.dev && x.ino === y.ino;
  } catch { /* one of them does not exist: compare the names */ }
  return pathKey(a) === pathKey(b);
}
/** `child` is `parent` or lies under it (same comparison as sameFile). */
function isInside(child, parent) {
  const c = pathKey(child); const p = pathKey(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** A regular file / a folder is there (through symlinks, as `[ -f ]` / `[ -d ]`). */
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
/** A comparator: the order of the UTF-8 bytes, what `LC_ALL=C sort` and a C-locale glob give — the same on every machine. */
const byteOrder = (a, b) => Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));

/**
 * `p` lies inside the machine-wide cohorte install: the core every project runs and the flow's state
 * (`<config>/cohorte`, `<config>/cohorte-ui`), or a global cohorte-* command, agent or workflow
 * (`<config>/{commands,agents,workflows}/cohorte-*`). The pipeline scripts run unprompted and write where they are
 * told (a board, a report folder): never there — through a symlink or `..` either, whatever the case of the letters
 * where the disk ignores it. `<config>` is CLAUDE_CONFIG_DIR and `.claude` under every folder that can be "the"
 * home (HOME and USERPROFILE differ under Git Bash, and Claude Code reads the OS's).
 * → null · { dir: the config folder (as the variable spells it, else its physical path), core: true for the two
 *   install folders, false for a cohorte-* file }
 */
function cohorteInstallOf(p, env = process.env) {
  const real = canonical(p);
  const key = pathKey(real);
  const homes = [env.HOME, env.USERPROFILE, os.homedir()].filter(Boolean).map((h) => path.join(h, '.claude'));
  for (const c of [...new Set([env.CLAUDE_CONFIG_DIR || '', ...homes])]) {
    if (!c || !isDir(c)) continue;
    const rel = path.relative(pathKey(c), key);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    // pathKey lower-cases where the disk ignores case: there `Cohorte` arrives as `cohorte`, elsewhere it is another name
    const [first, second = ''] = rel.split(path.sep);
    const core = first === 'cohorte' || first === 'cohorte-ui';
    if (!core && !(['commands', 'agents', 'workflows'].includes(first) && second.startsWith('cohorte-'))) continue;
    return { dir: real.startsWith(c.endsWith(path.sep) ? c : c + path.sep) ? c : canonical(c), core };
  }
  return null;
}

// ── scratch space ───────────────────────────────────────────────────────────────────────────────────────────────
const nullDevice = os.devNull;
const rmrf = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* still held: the OS clears its temp */ } };
const scratch = new Set();
let scratchHook = false;
/** A fresh private folder under os.tmpdir(), removed when the process exits. → its physical path */
function tempDir(prefix = 'cohorte-') {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratch.add(d);
  if (!scratchHook) { scratchHook = true; process.on('exit', () => { for (const s of scratch) rmrf(s); }); }
  return d;
}
/** Run fn(dir) with a fresh temp folder, removed afterwards whatever happens. Sync or async fn. */
function withTempDir(prefix, fn) {
  const d = tempDir(prefix);
  const done = () => { scratch.delete(d); rmrf(d); };
  let r;
  try { r = fn(d); } catch (e) { done(); throw e; }
  if (r && typeof r.then === 'function') return r.finally(done);
  done();
  return r;
}

// ── a lock ──────────────────────────────────────────────────────────────────────────────────────────────────────
// An atomic mkdir, on every OS. The folder holds `owner.json`: { pid, start, host, token, at }. Stale recovery does
// not rest on `kill -0` alone — a recycled pid answers it forever. A lock is stale when
//   - its holder's pid is gone, or is now another process (its start time differs), on this host;
//   - it has no readable owner and is older than ORPHAN_MS (its creator died between the mkdir and the write);
//   - `staleMs` is given and the lock is older (for a holder on another host — a synced vault — nothing else tells).
// Breaking is serialized under `<lock>.break` and removes the lock only if it still names the same dead owner, so
// two waiters never break a lock a third one just took.
const ORPHAN_MS = 5000;
const BREAK_STALE_MS = 10000;
const START_SLACK_S = 3;

/** A lock folder in os.tmpdir() for the resource `key` names (a path: its physical, case-folded form is hashed). */
function lockPathFor(name, key) {
  const h = crypto.createHash('sha256').update(pathKey(key)).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `cohorte-${name}-${h}.lock`);
}
const ownerFile = (lock) => path.join(lock, 'owner.json');
function readOwner(lock) {
  try { const o = JSON.parse(fs.readFileSync(ownerFile(lock), 'utf8')); return o && typeof o === 'object' ? o : null; } catch { return null; }
}
const ageMs = (p) => { try { return Date.now() - fs.statSync(p).mtimeMs; } catch { return null; } };
// Who a pid is costs a process on macOS (`ps`) and on Windows (`powershell Get-Process`, 0.3–1 s): asked on every
// 50 ms poll, eight waiters spent their whole wait spawning. A waiter now asks it ONCE per holder (pid + token),
// then again only every RECHECK_MIN_MS — or 20× what the last answer cost, whichever is longer, so that identity
// checks stay under 5 % of the wait however slow the OS is. Between two answers the holder is still judged on every
// poll by what is free to ask: its pid being alive, and `staleMs`. Nothing is trusted for longer than before
// except "this live pid is still the process I identified a moment ago"; a recycled pid is still found, at the next
// re-check instead of the next poll.
const RECHECK_MIN_MS = 2000;
const lockStats = { startProbes: 0 }; // how many times a holder's start time was asked of the OS (tests, diagnostics)
/** `seen`: what this waiter already learned about the current holder — { token, pid, at, costMs } (mutated). */
function isStale(lock, owner, staleMs, seen = {}) {
  if (!owner) { const age = ageMs(lock); return age !== null && age > ORPHAN_MS; }
  if (staleMs > 0 && typeof owner.at === 'number' && Date.now() - owner.at > staleMs) return true;
  if (owner.host !== os.hostname()) return false;
  if (!pidAlive(owner.pid)) return true;
  if (typeof owner.start !== 'number') return false;
  const known = seen.token === owner.token && seen.pid === owner.pid;
  if (known && Date.now() - seen.at < Math.max(RECHECK_MIN_MS, 20 * seen.costMs)) return false; // identified a moment ago
  const t0 = Date.now();
  lockStats.startProbes++;
  const now = procStart(owner.pid);
  Object.assign(seen, { token: owner.token, pid: owner.pid, at: Date.now(), costMs: Date.now() - t0 });
  return now !== null && Math.abs(now - owner.start) > START_SLACK_S;
}
function breakLock(lock, owner) {
  const brk = `${lock}.break`;
  try { fs.mkdirSync(brk); } catch {
    const age = ageMs(brk);
    if (age !== null && age > BREAK_STALE_MS) rmrf(brk); // a breaker that died mid-way
    return false;
  }
  try {
    const now = readOwner(lock);
    if ((now && owner && now.token === owner.token) || (!now && !owner)) rmrf(lock);
  } finally { try { fs.rmdirSync(brk); } catch { /* gone */ } }
  return true;
}
/**
 * Take the lock folder `lock`, waiting up to timeoutMs (30 000) for another holder.
 *   opts: timeoutMs · pollMs (50) · staleMs (0 = never by age alone)
 * → { path, token, release() } · null when it stayed held. Released at process exit if the caller forgot; a holder
 *   that is killed leaves a lock the next taker breaks.
 */
function acquireLock(lock, opts = {}) {
  const timeoutMs = opts.timeoutMs === undefined ? 30000 : opts.timeoutMs;
  const pollMs = opts.pollMs || 50;
  const end = Date.now() + timeoutMs;
  const token = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(path.dirname(path.resolve(lock)), { recursive: true });
  const seen = {}; // the holder this call already identified (see isStale)
  for (;;) {
    let taken = false;
    try { fs.mkdirSync(lock); taken = true; } catch (e) {
      // EEXIST: held. EPERM/EACCES/EBUSY: Windows, while another process is deleting it — held, for a moment.
      if (e.code !== 'EEXIST' && !BUSY.has(e.code)) throw e;
    }
    if (taken) {
      fs.writeFileSync(ownerFile(lock), `${JSON.stringify({ pid: process.pid, start: selfProc.start, host: os.hostname(), token, at: Date.now() })}\n`);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.removeListener('exit', release);
        const o = readOwner(lock);
        if (o && o.token === token) rmrf(lock); // never someone else's: ours may have been broken and retaken
      };
      process.on('exit', release);
      return { path: lock, token, release };
    }
    const owner = readOwner(lock);
    if (isStale(lock, owner, opts.staleMs || 0, seen) && breakLock(lock, owner) && Date.now() < end) continue;
    if (Date.now() >= end) return null;
    sleepSync(pollMs);
  }
}
/** Run fn() holding the lock; released afterwards whatever happens. Throws { code: 'ELOCKED' } when it stays held. */
function withLock(lock, opts, fn) {
  const l = acquireLock(lock, opts);
  if (!l) throw Object.assign(new Error(`locked: ${lock}`), { code: 'ELOCKED', owner: readOwner(lock) });
  let r;
  try { r = fn(l); } catch (e) { l.release(); throw e; }
  if (r && typeof r.then === 'function') return r.finally(l.release);
  l.release();
  return r;
}

module.exports = {
  toLF, readText, readLines, readJson, writeAtomic, writeText, appendLine,
  toPosix, caseInsensitive, canonical, pathKey, sameFile, isInside, isFile, isDir, byteOrder, cohorteInstallOf,
  nullDevice, tempDir, withTempDir, lockPathFor, acquireLock, withLock, readOwner, lockStats,
};
