'use strict';
// Whether the installed package changed under a process that stays (the orchestrator of `cohorte run`, a detached
// drive that chains stages): `npm i -g @plica/cohorte` replaces the files, the process keeps the code it loaded.
//
// The signal is the CONTENT of the code a staying process loads — package.json, bin/, lib/, scripts/lib/, engine/dist/src
// and engine/dist/shared — hashed once at start and again only when a file's metadata moved:
//   - the version alone misses a reinstall of the same version with other code (a local tarball, a checkout rebuilt);
//   - metadata alone (mtime, inode, ctime) moves at every reinstall, the same code included — a hand-over for nothing;
//   - the content says exactly "the code on disk is no longer the code in memory".
// An install in progress is never acted on: the change must have been at rest for `settleMs` (no file touched since),
// with a package.json that parses and the entry points present. What the hand-over then starts is checked by the
// caller: a new version that does not start is skipped (`skip()`), and tried again only once the files change again.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CODE = ['package.json', 'bin', 'lib', path.join('scripts', 'lib'), path.join('engine', 'dist', 'src'), path.join('engine', 'dist', 'shared')];
const ENTRY = ['package.json', path.join('bin', 'cli.js'), path.join('engine', 'dist', 'src', 'engine.js')];
const POLL_MS = Number(process.env.COHORTE_UPDATE_POLL_MS) || 5000;

function files(root) {
  const out = [];
  const walk = (rel) => {
    let st;
    try { st = fs.statSync(path.join(root, rel)); } catch { return; }
    if (st.isDirectory()) { let names = []; try { names = fs.readdirSync(path.join(root, rel)).sort(); } catch { return; } for (const n of names) walk(path.join(rel, n)); return; }
    if (/\.(c|m)?js$|\.json$/.test(rel)) out.push({ rel, st });
  };
  for (const c of CODE) walk(c);
  return out;
}

/** The files' metadata as one string (cheap: no file is read), and when the newest of them last changed. */
function stat(root) {
  let newest = 0; const parts = [];
  for (const { rel, st } of files(root)) {
    parts.push(`${rel}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`);
    newest = Math.max(newest, st.mtimeMs, st.ctimeMs);
  }
  return { key: parts.join('|'), newest };
}

/** A hash of the code's content, or null while it cannot be read whole (an install in progress). */
function hash(root) {
  try {
    const h = crypto.createHash('sha256');
    for (const { rel } of files(root)) { h.update(rel.split(path.sep).join('/')); h.update('\0'); h.update(fs.readFileSync(path.join(root, rel))); h.update('\0'); }
    return h.digest('hex');
  } catch { return null; }
}

/** The version of the package on disk now (not the one this process loaded), or null. */
function version(root = ROOT) {
  try { const v = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version; return typeof v === 'string' && v ? v : null; } catch { return null; }
}

/**
 * Watches the package this process runs from. `changed()` answers null, or `{ version }` — the version on disk — once
 * its code differs from the code loaded at `watch()` and has been at rest for `settleMs`. It looks at most every
 * `pollMs` (a tick of the caller's loop costs nothing in between).
 */
function watch({ root = ROOT, pollMs = POLL_MS, settleMs = pollMs * 2, now = Date.now } = {}) {
  let seen = stat(root).key;
  const loaded = hash(root);
  let skipped = null; let last = null; let at = 0;
  return {
    changed() {
      if (at && now() - at < pollMs) return last;
      at = now(); last = null;
      try {
        const s = stat(root);
        if (s.key === seen) return null;
        if (now() - s.newest < settleMs && s.newest <= now()) return null; // still being written
        if (!ENTRY.every((e) => fs.existsSync(path.join(root, e)))) return null;
        const v = version(root); const h = hash(root);
        if (!v || !h || loaded === null) return null;
        if (stat(root).key !== s.key) return null; // it moved while it was read
        if (h === loaded) { seen = s.key; return null; } // reinstalled, the same code
        if (h === skipped) return null;
        last = { version: v, hash: h };
        return last;
      } catch { return null; }
    },
    /** The change `changed()` reported could not be handed to: not reported again until the files change again. */
    skip(c) { if (c && c.hash) skipped = c.hash; last = null; },
  };
}

module.exports = { watch, version, ROOT };
