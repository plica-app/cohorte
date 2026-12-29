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
const { renameOver, readShared } = require('../scripts/lib/files.cjs');

/** What the tracker can tell apart (the statuses the agent sheet has a transition for). */
const shown = (status) => (['framing', 'building', 'checkpoint'].includes(status) ? 'building' : status);

const fileOf = (eng, p, id) => path.join(eng.dataDir, 'tracker-mirror', p.id, `${id}.json`);
function read(f) { try { return JSON.parse(readShared(f)); } catch { return null; } }
function write(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v)); renameOver(tmp, f); }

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

/**
 * A verb's own push (`ticket create|move|push`), one at a time per ticket: two at once both saw a ticket with no key and
 * each made an issue (a ticket validated while the one that filed it was still writing it: FRAN-194 and FRAN-195). It waits
 * for the other, reads the ticket again — its key may be there now — and pushes that. A failure is the verb's to say.
 */
async function pushNow(eng, p, id, provider, history, waitMs = 300000) {
  const tr = eng.flow.tracker(eng.flow.project(p.id));
  const f = fileOf(eng, p, id);
  let unlock = lock(f, history);
  for (const end = Date.now() + waitMs; !unlock; unlock = lock(f, history)) {
    if (Date.now() > end) throw new Error(`another cohorte is still writing ${id} to the tracker — cohorte ticket push ${id}, once it has ended`);
    await new Promise((r) => setTimeout(r, 200));
  }
  try {
    const t = tr.get(id);
    if (!t) throw new Error(`no such ticket: ${id}`);
    const { key } = await provider.push(t);
    const next = (key && key !== t.key && tr.update(id, { key })) || t;
    pushed(eng, p, t);
    return { key, ticket: next };
  } finally { unlock(); }
}

/** The ticket is in the tracker as it is here (pushed, or pulled): on record, so no drive pushes it again. */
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

/**
 * COH-66: an epic is pushed when the flow moved it — closed with its last ticket, or reopened by a new one. Its status
 * differs from what was last pushed (or pulled); never on record, only once it is done: an epic the flow never moved
 * keeps the status the team gave it (each push is a session).
 */
function epicDue(eng, p, e) {
  if (!e || e.type !== 'epic') return false;
  const r = read(fileOf(eng, p, e.id));
  return r ? r.status !== shown(e.status) : e.status === 'done';
}

/** The epics of these tickets that the flow moved, pushed. Never throws. */
async function syncEpicsOf(eng, p, ids, history) {
  const out = [];
  try {
    const tr = eng.flow.tracker(eng.flow.project(p.id));
    const parents = [...new Set(ids.map((id) => { const t = tr.get(id); return t && t.parent; }).filter(Boolean))];
    for (const e of parents) if (epicDue(eng, p, tr.get(e))) out.push({ id: e, ...(await sync(eng, p, e, history)) });
  } catch { /* a mirror */ }
  return out;
}

/** Follows a ticket while a drive runs; `stop()` pushes what is left and resolves once the tracker is up to date. */
function follow(eng, p, id, history, say) {
  if (!remoteOf(eng.flow, p).provider) return { stop: async () => {} };
  let busy = null;
  const one = (x) => sync(eng, p, x, history).then((r) => { if (r.pushed) say(`tracker: ${x} → ${r.pushed}`); else if (r.error && r.error !== step.said) { step.said = r.error; say(`tracker: ${x} not updated — ${r.error}`); } });
  // COH-63, COH-66: its epic, once the flow closed or reopened it (see epicDue)
  const epic = () => { try { const tr = eng.flow.tracker(eng.flow.project(p.id)); const t = tr.get(id); return t && t.parent && epicDue(eng, p, tr.get(t.parent)) ? t.parent : null; } catch { return null; } };
  const step = () => {
    if (!busy) busy = one(id).then(() => { const e = epic(); return e ? one(e) : undefined; }).finally(() => { busy = null; });
    return busy;
  };
  const timer = setInterval(() => { void step(); }, 1000);
  timer.unref();
  return { stop: async () => { clearInterval(timer); if (busy) await busy; await step(); } };
}

module.exports = { sync, pushNow, follow, pushed, shown, epicDue, syncEpicsOf };
