'use strict';
// `cohorte ticket ask` (COH-65) — a conversation with the product owner, as the screen starts it: the PO's turn runs
// (in the background with --detach), a question it asks is kept for the developer and stops the turn (nobody answers
// in a background drive), and the developer's answer — or a change to the tickets it wrote — is the next turn.
// The tickets it writes are filed `validate` (CP0) by the engine, and sent to the team's tracker here.

const fs = require('fs');
const path = require('path');
const os = require('os');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REFUSED = 'Refused: this conversation runs in the background, nobody can grant a permission here. Go on without it, with what the project holds.';

/** Drives one PO turn to its end; what it said is printed as it comes. */
async function converse({ eng, p, run, out, whatOf }) {
  const { flow, runs } = eng;
  let cursor = run.dropped + run.events.length - 1; // the developer's own words are printed by the caller
  let stopped = false;
  for (;;) {
    const total = run.dropped + run.events.length;
    for (const e of run.events.slice(Math.max(0, cursor - run.dropped))) if (e.kind === 'text' && !e.sub) out.say('product owner', e.text);
    cursor = total;
    if (run.status !== 'running') break;
    const t = flow.talk(p.id, run.id);
    if (t && t.dropped && !stopped) { stopped = true; runs.stop(run); }
    for (const x of [...run.pending.values()]) {
      if (x.deciding || stopped) continue;
      if (x.kind === 'question') { flow.keepPOQuestion(run, x); out.line(`? the product owner asks: ${whatOf(x)}`); stopped = true; runs.stop(run); break; }
      if (!flow.denyInBackground(run, x)) runs.respond(run, x.requestId, 'deny', undefined, 'decider', REFUSED);
      out.line(`  refused in the background: ${whatOf(x)}`);
    }
    await sleep(100);
  }
  await flow.idle(p.id, `talk-${run.id}`); // its end files the tickets it wrote
}

/** The tickets the conversation filed, sent to the team's tracker (created there, or updated after a change). */
async function mirror({ eng, p, run, out, trackerMirror, history }) {
  const { flow } = eng;
  const pv = flow.provider(p.id);
  const tr = flow.tracker(flow.project(p.id));
  const filed = [];
  for (const id of Object.values(run.tickets || {})) {
    let t = tr.get(id);
    if (!t) continue;
    if (pv.capabilities.remote) {
      try {
        const { key } = await pv.push(t);
        if (key && key !== t.key) t = tr.update(t.id, { key });
        trackerMirror.pushed(eng, p, t);
      } catch (e) { out.line(`  ${t.id} is filed here but not in ${pv.kind}: ${String((e && e.message) || e)} — retry with: cohorte ticket push ${t.id}`); }
    }
    filed.push(t);
  }
  // COH-66: an epic these tickets reopened (it was done) or closed goes to the tracker too
  if (pv.capabilities.remote) for (const e of await trackerMirror.syncEpicsOf(eng, p, filed.map((t) => t.id), history)) if (e.pushed) out.line(`  ${e.id} → ${e.pushed}`);
  return filed;
}

async function talkVerb({ pos, o, eng, p, out, driven, drives, history, UsageError, whatOf, trackerMirror, argv }) {
  const { flow } = eng;
  const to = typeof o.to === 'string' ? o.to : null;
  const drop = typeof o.drop === 'string' ? o.drop : null;
  if (drop) {
    flow.dropPO(p.id, drop);
    out.result('talk', { talk: flow.talk(p.id, drop), tickets: [] }, `dropped the conversation ${drop}`);
    return 0;
  }
  const text = (to ? o.note : (typeof o.need === 'string' ? o.need : pos.join(' '))) || '';
  if (!String(text).trim()) throw new UsageError(to ? '--note is your reply to the product owner' : 'say what you need: cohorte ticket ask "<your need>"');

  if (o.detach && !driven) {
    fs.mkdirSync(drives, { recursive: true });
    const log = path.join(drives, `talk-${Date.now()}.log`);
    fs.writeFileSync(log, `# cohorte ${argv.join(' ')} — ${new Date().toISOString()}\n`);
    const fd = fs.openSync(log, 'a');
    const child = require('child_process').spawn(process.execPath, [path.join(__dirname, 'cli.js'), ...argv.filter((a) => a !== '--detach' && a !== '--json'), '--driven', '--project', p.root],
      { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env }, cwd: p.root, windowsHide: true });
    fs.closeSync(fd);
    let exited = null;
    child.on('exit', (code) => { exited = code == null ? 1 : code; });
    child.unref();
    // under way once its turn is started (it says which conversation); a refusal ends it at once
    const end = Date.now() + 20000;
    let runId = to;
    while (exited === null && Date.now() < end) {
      const m = /^talk: (\S+)$/m.exec(fs.readFileSync(log, 'utf8'));
      if (m) { runId = m[1]; break; }
      await sleep(100);
    }
    const rel = log.replace(os.homedir(), '~');
    if (exited !== null && exited !== 0) {
      const said = fs.readFileSync(log, 'utf8').split('\n').slice(1).filter((l) => l.trim()).pop() || `exit ${exited}`;
      throw new Error(said.replace(/^cohorte: /, ''));
    }
    out.result('detached', { detached: { pid: child.pid, log }, feature: null, talk: runId, next: 'cohorte' },
      `the product owner is on it, in the background (pid ${child.pid})${runId ? ` — conversation ${runId}` : ''}\n  its log: ${rel}\n  its questions and tickets come up in the screen: cohorte`);
    return 0;
  }

  const run = to ? flow.replyPO(p.id, to, text) : flow.askPO(p.id, text);
  out.line(`talk: ${run.id}`);
  out.say('you', String(text));
  await converse({ eng, p, run, out, whatOf });
  const talk = flow.talk(p.id, run.id);
  const asks = (talk && talk.questions) || [];
  const tickets = await mirror({ eng, p, run, out, trackerMirror, history });
  const lines = [];
  if (asks.length) lines.push(`→ the product owner asks you: ${asks.flatMap((k) => k.questions.map((q) => q.question)).join(' · ')}`, `  answer: cohorte ticket ask --to ${run.id} --note "…"`);
  else if (tickets.length) lines.push(...tickets.map((t) => `→ ${t.id}${t.key && t.key !== t.id ? ` (${t.key})` : ''} — ${t.title} (to validate)`), `  next: validate it (cohorte ticket move <id> backlog), or ask for a change: cohorte ticket ask --to ${run.id} --note "…"`);
  else lines.push(`→ the product owner waits for your reply: cohorte ticket ask --to ${run.id} --note "…"`);
  out.result('talk', { talk, tickets }, lines.join('\n'));
  return 0;
}

module.exports = { talkVerb };
