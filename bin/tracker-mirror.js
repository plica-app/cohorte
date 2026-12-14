'use strict';
// The team's tracker follows the flow: a ticket's status goes to the remote provider (Jira) when it changes there.
//
// Each push is a `claude -p` session on the developer's quota, so:
//   · only a change the tracker can show is pushed: framing, building and checkpoint are all "in progress";
//   · what was pushed is on record, per ticket, shared by every process (a drive, `cohorte run`, `cohorte ticket`),
//     and a lock keeps two of them from pushing the same change;
//   · a push that failed is recorded and not tried again until the next change (or `cohorte ticket push <id>`).
// The local store is the flow's truth: nothing here throws, and no drive fails because of its mirror.

const fs = require('fs');
const path = require('path');

/** What the tracker can tell apart (the statuses the agent sheet has a transition for). */
const shown = (status) => (['framing', 'building', 'checkpoint'].includes(status) ? 'building' : status);

const fileOf = (eng, p, id) => path.join(eng.dataDir, 'tracker-mirror', p.id, `${id}.json`);
function read(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function write(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v)); fs.renameSync(tmp, f); }

function remoteOf(flow, p) {
  try {
    const pv = typeof flow.provider === 'function' ? flow.provider(p.id) : null;
    return { provider: pv && pv.capabilities && pv.capabilities.remote ? pv : null };
  } catch (e) { return { provider: null, error: String((e && e.message) || e) }; }
}

function lock(f, history) {
  const l = `${f}.lock`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(l, JSON.stringify({ pid: process.pid, start: history.startOf(process.pid) }), { flag: 'wx' }); return () => fs.rmSync(l, { force: true }); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const h = read(l);
      if (!h || history.alive(h.pid, h.start)) return null; // another process is pushing it
      fs.rmSync(l, { force: true }); // its holder died
    }
  }
  return null;
}

/** The ticket was pushed by a verb of its own (`ticket create|move|push`): on record, so no drive pushes it again. */
function pushed(eng, p, t) { try { write(fileOf(eng, p, t.id), { status: shown(t.status), at: new Date().toISOString() }); } catch { /* a mirror */ } }

/** Pushes the ticket's status when the tracker does not show it yet. `{remote, pushed?, error?}` — never throws. */
async function sync(eng, p, id, history) {
  const { flow } = eng;
  const { provider, error } = remoteOf(flow, p);
  if (!provider) return { remote: false, ...(error ? { error } : {}) };
  let unlock = null;
  try {
    const tr = flow.tracker(flow.project(p.id));
    const f = fileOf(eng, p, id);
    const due = () => { const t = tr.get(id); const r = read(f); return t && !(r && r.status === shown(t.status)) ? t : null; };
    const last = () => { const r = read(f); return r && r.error ? { error: r.error } : {}; };
    if (!due()) return { remote: true, ...last() };
    unlock = lock(f, history);
    if (!unlock) return { remote: true };
    const t = due(); // another process may have pushed it just before the lock
    if (!t) return { remote: true, ...last() };
    const status = shown(t.status);
    try {
      const { key } = await provider.push({ ...t, status });
      if (key && key !== t.key) tr.update(id, { key }); // created there: the next push updates it
      write(f, { status, at: new Date().toISOString() });
      return { remote: true, pushed: status };
    } catch (e) {
      const message = String((e && e.message) || e);
      write(f, { status, at: new Date().toISOString(), error: message });
      return { remote: true, error: message };
    }
  } catch (e) { return { remote: true, error: String((e && e.message) || e) }; } finally { if (unlock) unlock(); }
}

/** Follows a ticket while a drive runs; `stop()` pushes what is left and resolves once the tracker is up to date. */
function follow(eng, p, id, history, say) {
  if (!remoteOf(eng.flow, p).provider) return { stop: async () => {} };
  let busy = null;
  const step = () => {
    if (!busy) busy = sync(eng, p, id, history).then((r) => { if (r.pushed) say(`tracker: ${id} → ${r.pushed}`); else if (r.error && r.error !== step.said) { step.said = r.error; say(`tracker: ${id} not updated — ${r.error}`); } }).finally(() => { busy = null; });
    return busy;
  };
  const timer = setInterval(() => { void step(); }, 1000);
  timer.unref();
  return { stop: async () => { clearInterval(timer); if (busy) await busy; await step(); } };
}

module.exports = { sync, follow, pushed, shown };
