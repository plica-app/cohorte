'use strict';
// cohorte run <epic|ticket…> — the orchestrator: every ticket of an epic (or of a list), from take to merge.
//
//   1. The tickets: an epic's children (the tickets whose `parent` is the epic, rejected ones aside), or the ids given.
//      Their order is dependencyOrder (engine/shared/ticket-format.ts); a loop is refused, named (exit 1).
//   2. Each ticket is driven by the detached-drive machinery of bin/flow.js (`--detach`/`--driven`): `take` (worktree +
//      the lead frames it → CP1, which waits for the developer), then — once the developer approves — the autopilot in
//      a background process of its own. Nothing here re-implements a run: the orchestrator starts drives and answers.
//   3. Parallelism: at most --parallel N tickets in flight (default 2) — started and not shipped yet. A ticket starts
//      once every ticket it depends on is MERGED (done): its branch starts from the default branch, so before the merge
//      it would be built without the code it depends on.
//   4. The developer is asked only what waits on them, grouped across the tickets: CP1 plans, CP2, CP3 (shipping),
//      the questions a run handed over (the decider settles the rest and traces it), a reply to the lead, a merge.
//      A question that only a terminal may answer (security, irreversible, cost, a permission) is driven here, in the
//      foreground, so it is asked on this terminal. With no terminal (a pipe, --no-interactive) nothing is asked: the
//      run starts what it can, waits for its drives to rest, then exits 2 (something waits on you) or 0 (all done).
//   5. The run's plan and progress: <data>/orchestrations/<project>/<key>.json (key = the epic id, or the ids given),
//      rewritten at every change — what `cohorte run --status [--json]` and `cohorte watch` show.
//   6. Tracker statuses: the flow already moves each ticket (framing, building, pr, done) in the local store; the run
//      adds `checkpoint` while a ticket rests at CP2/CP3, and hands every change to the remote provider when the
//      project has one (bin/tracker-mirror.js — each drive does the same for its own ticket).
//
//   7. --detach runs the orchestrator itself in the background: it stays until every ticket has ended, starting what
//      becomes ready as the developer answers elsewhere (`cohorte checkpoint`, a host app), and closes a ticket whose
//      PR was merged on the forge. It answers nothing itself. --cancel, or a run nothing can move any more, ends it.
//
//   --pause | --cancel | --resume apply to every ticket of the run (autopilot --pause|--cancel|--resume on each).
//
//   8. The orchestrator stays for hours, and `npm i -g @plica/cohorte` replaces its code under it. At the top of its
//      loop — no ticket action in flight — it looks (lib/self.js) and hands the run to a fresh process of the new
//      version: same tickets, same --parallel, same log, the pause marker left as it is (`--handover <pid>`). Nothing
//      is cancelled, no checkpoint is answered. A version that does not start leaves the run with the one it has.
//   9. A run nobody drives is never silent. The run file says whether its orchestrator is one that stays (`stay`: a
//      detached one, or one at a terminal) and how it ended (`ended`); `--status` says "no orchestrator", why, and the
//      command that starts it again. When it is gone without the person having asked (killed, a crash, a reboot, a
//      terminal closed, nothing could move then) a decision on one of its tickets starts it again in the background
//      (revive) — not after `--cancel`, `--pause` or Ctrl-C, which are the person's: those are said in one line.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const trackerMirror = require('./tracker-mirror.js');
const self = require('../lib/self.js');
const { renameOver, readShared } = require('../scripts/lib/files.cjs');

const SHIPPED = ['pr', 'merging', 'closing', 'done'];
const { runAutonomy } = require(path.join(__dirname, '..', 'engine', 'dist', 'src', 'autonomy.js'));

const usd = (n) => `$${(n || 0).toFixed(2)}`;
const dur = (ms) => { const m = Math.round((ms || 0) / 60000); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`; };
/** One ticket's autonomy (COH-38), on two lines under its row. */
function autonomyLines(a) {
  const d = a.decisions;
  const kinds = [['CP0', d.cp0], ['CP1', d.cp1], ['CP2', d.cp2], ['CP3', d.cp3], ['merge', d.merge], ['questions', d.questions], ['lead replies', d.leadReplies]].filter(([, n]) => n).map(([k, n]) => `${k} ${n}`);
  const r = a.rounds;
  return [
    `            decisions ${d.total}${kinds.length ? ` (${kinds.join(', ')})` : ''} · permissions ${a.permissions.asked}${a.permissions.asked ? ` (${a.permissions.granted} granted, ${a.permissions.denied} denied)` : ''}${a.permissions.deniedInBackground ? ` · ${a.permissions.deniedInBackground} denied in background (autopilot --status lists them)` : ''}`,
    `            rounds: build ${r.build}${r.buildFailed ? ` (${r.buildFailed} failed)` : ''}, fix ${r.fix}, review ${r.review}${r.blocks ? ` (${r.blocks} BLOCK)` : ''}${r.escalations ? `, ${r.escalations} escalation${r.escalations === 1 ? '' : 's'}` : ''}`
      + ` · ${usd(a.cost.totalUsd)}${a.cost.topModel ? ` (most on ${a.cost.topModel})` : ''} · ${dur(a.duration.totalMs)}, ${dur(a.duration.waitingOnHumanMs)} waiting on you`,
  ];
}
/** The run's autonomy line (COH-38): totals, average per closed ticket, the target. */
function autonomyLine(x) {
  if (!x || !x.tickets) return null;
  const avg = x.closed ? ` · per closed ticket: ${x.average.decisions} decisions, ${x.average.permissions} permissions, ${usd(x.average.costUsd)}, ${dur(x.average.durationMs)}` : '';
  return `autonomy: ${x.totals.decisions} decisions, ${x.totals.permissions} permissions, ${usd(x.totals.costUsd)}, ${dur(x.totals.waitingOnHumanMs)} waiting on you${avg} · target ${x.target.decisions} decisions, ${x.target.permissions} permissions per ticket`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(f) { try { return JSON.parse(readShared(f)); } catch { return null; } }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v, null, 2)); renameOver(tmp, f); }

/** Where a project's runs are recorded. */
const dirOf = (eng, p) => path.join(eng.dataDir, 'orchestrations', p.id);
/** The file name of a run: the epic id, or the ticket ids given (hashed when long). */
function keyOf(ids, epic) {
  if (epic) return epic;
  const k = [...ids].sort().join('+');
  return k.length <= 100 ? k : `tickets-${crypto.createHash('sha1').update(k).digest('hex').slice(0, 12)}`;
}
/** A CP2 that asks nothing about the work — a pause, a cancel, a process closed or lost: `--resume` goes on from it.
 *  Without a cause (before 1.12), its words say it. */
const isStopped = (cp) => (cp.cause ? ['paused', 'cancelled', 'interrupted'].includes(cp.cause)
  : /^(paused|cancelled) from a (host|terminal)|^(stopped from the terminal|cohorte restarted|taken over).*continue to resume$/.test(cp.reason || ''));
/**
 * A pause is a marker beside the run file, written by `--pause` / `--cancel` and removed by `--resume` (or a new
 * `cohorte run`): the live orchestrator rewrites the run file from memory, so a pause written there would be lost.
 */
const pauseOf = (file) => `${file}.paused`;
const isPaused = (file) => fs.existsSync(pauseOf(file));
const isCancelled = (file) => { try { return fs.readFileSync(pauseOf(file), 'utf8') === 'cancel'; } catch { return false; } };
const logOf = (file) => file.replace(/\.json$/, '.log');
/** The command that starts a run's orchestrator again, in the background. */
const restartOf = (plan) => `cohorte run ${plan.epic ? plan.epic.id : plan.order.join(' ')}${plan.parallel && plan.parallel !== 2 ? ` --parallel ${plan.parallel}` : ''} --detach`;
/**
 * Who drives a run, from its file alone: `running`, or why nobody does —
 *   done         every ticket has ended
 *   cancelled    `cohorte run --cancel` (its marker is there): the person's, until the run is started or resumed again
 *   interrupted  Ctrl-C at its terminal: the person's too
 *   rested       it was run without a terminal: it starts what it can and ends, by design — it moves when run again
 *   gone         an orchestrator that stays (detached, or at a terminal) is no longer there, and nobody asked for that:
 *                killed, a crash, a reboot, its terminal closed, or nothing could move when it looked
 * A run file from before this was recorded (no `stay`) is `gone` when its detached orchestrator died without a word.
 */
function orchestratorState(plan, file, running) {
  if (running) return 'running';
  if (plan.state === 'done') return 'done';
  if (isCancelled(file)) return 'cancelled';
  if (plan.ended && plan.ended.why === 'interrupted') return 'interrupted';
  const stays = typeof plan.stay === 'boolean' ? plan.stay : !!plan.pid && fs.existsSync(logOf(file));
  return stays ? 'gone' : 'rested';
}
/** …and with where its tickets stand: how many it still has to start, how to start it again, whether a decision does. */
function orchestratorOf(plan, file, running, rows) {
  const left = rows.filter((r) => ['waiting', 'ready'].includes(r.state)).length;
  const state = running ? 'running' : rows.every((r) => ['done', 'abandoned'].includes(r.state)) ? 'done' : orchestratorState({ ...plan, state: null }, file, false);
  return { state, left, restart: ['running', 'done'].includes(state) ? null : restartOf(plan), auto: state === 'gone' && left > 0 && !isPaused(file) };
}
const WHY_NONE = {
  gone: 'its process is gone, and nobody asked for that',
  cancelled: 'it was cancelled (cohorte run --cancel)',
  interrupted: 'it was stopped from its terminal (Ctrl-C)',
  rested: 'it was run without a terminal, where it starts what it can and ends',
};
const ticketsLeft = (n) => `${n} ticket${n === 1 ? '' : 's'}`;
/** The line `--status` adds under the run's first one when nobody drives it. */
function orchestratorLine(s) {
  const o = s.orchestrator;
  if (!o || !WHY_NONE[o.state]) return null;
  const left = o.left ? `${ticketsLeft(o.left)} not started yet will not start` : 'every ticket left is already started';
  return `! no orchestrator: ${WHY_NONE[o.state]} — ${left}. Start it again: ${o.restart}`
    + (o.auto ? ' (a decision on one of its tickets starts it too)' : s.paused && o.state !== 'cancelled' ? ' (it is paused: starting it again lifts the pause)' : '');
}

/** The run most recently written in this project (for `--status` with no ids). */
function latest(eng, p) {
  const dir = dirOf(eng, p);
  let best = null;
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith('.json')) continue;
      const m = fs.statSync(path.join(dir, n)).mtimeMs;
      if (!best || m > best.m) best = { m, file: path.join(dir, n) };
    }
  } catch { /* none yet */ }
  return best ? best.file : null;
}

/** The tickets of the run: an epic's children, or the ids given; their order, or the loop that forbids one. */
function resolve(flow, p, ids) {
  const tr = flow.tracker(flow.project(p.id));
  const { dependencyOrder, dependencyLoop } = require(path.join(__dirname, '..', 'engine', 'dist', 'shared', 'ticket-format.js'));
  let epic = null; let tickets = [];
  if (ids.length === 1 && tr.get(ids[0])?.type === 'epic') {
    epic = tr.get(ids[0]);
    tickets = tr.list().filter((t) => t.parent === epic.id && t.type !== 'epic' && t.status !== 'rejected');
    if (!tickets.length) throw new Error(`the epic ${epic.id} has no tickets (a ticket joins it with --parent ${epic.id})`);
  } else {
    for (const id of ids) {
      const t = tr.get(id);
      if (!t) throw new Error(`no ticket ${id} in ${p.root}`);
      if (t.type === 'epic') throw new Error(`${id} is an epic — run it alone (cohorte run ${id}) to drive its tickets`);
      tickets.push(t);
    }
  }
  const order = dependencyOrder(tickets);
  if (!order) {
    const loop = dependencyLoop(tickets) || [];
    const e = new Error(`these tickets depend on each other in a loop: ${loop.join(' → ')} — fix their depends_on first`);
    e.loop = loop;
    throw e;
  }
  const byId = new Map(tickets.map((t) => [t.id, t]));
  return { epic, tickets: order.map((id) => byId.get(id)) };
}

/** Where each ticket stands, from the features and drives on disk (the source of truth; the run file is a summary). */
function survey(h, plan) {
  const { eng, p, drives, history, restOf, parked, whatOf } = h;
  const { flow } = eng;
  const tr = flow.tracker(flow.project(p.id));
  // audit reopened-ticket-untakeable: a ticket moved back from done is open again — the record of its first delivery
  // (phase done) neither counts it done nor in flight: it is taken again like a ticket nobody took
  const reopened = (t, f) => flow.constructor.reopened(t, f);
  const mergedTicket = (id) => {
    const t = tr.get(id); const f = flow.features.get(p.id, id);
    if (!t && !f) return true; // nothing on record to wait for
    return (t && t.status === 'done') || (f && f.phase === 'done' && !reopened(t, f));
  };
  const rows = []; const waits = [];
  for (const id of plan.order) {
    const t = tr.get(id);
    const f = flow.features.get(p.id, id);
    const prev = plan.tickets.find((x) => x.id === id) || {};
    const info = readJson(path.join(drives, `${id}.json`));
    const driveLive = !!info && history.alive(info.pid, info.start);
    const elsewhere = !!f && flow.drivenElsewhere(f) && !flow.lostDriver(f);
    const deps = (t?.dependsOn || prev.dependsOn || []);
    const row = { id, title: t ? t.title : prev.title || id, dependsOn: deps, status: t ? t.status : null, phase: f ? f.phase : null,
      checkpoint: f && f.checkpoint ? { kind: f.checkpoint.kind, reason: oneLine(f.checkpoint.reason), ...(f.checkpoint.answerAt ? { answerAt: f.checkpoint.answerAt } : {}) } : null,
      pr: f && f.pr ? f.pr.url : (t && t.pr) || null, worktree: f ? f.worktree : null,
      drive: info ? { pid: info.pid, running: driveLive, log: info.log } : null,
      startedAt: prev.startedAt || null, startedTick: prev.startedTick ?? null, waitingOn: [], state: 'waiting',
      // COH-42: a feature's state is read from it now — an error the plan kept (a take that failed once) is not carried over it
      error: f ? null : prev.error || null };
    if ((t && t.status === 'done') || (f && f.phase === 'done' && !reopened(t, f))) row.state = 'done';
    else if ((t && t.status === 'rejected') || (f && f.phase === 'abandoned')) row.state = 'abandoned';
    else if (!f || reopened(t, f)) {
      row.waitingOn = deps.filter((d) => !mergedTicket(d));
      // audit run-respawn-loop-untakeable-ticket: `take` only accepts a backlog (or framing) ticket. Any other one read
      // as ready was taken, refused, and taken again at every tick, for ever: it is said instead — CP0 is the
      // requester's (it rests on a person), a ticket the tracker shows under way with no feature here is a failure
      const no = t ? untakeable(t) : null;
      row.state = row.waitingOn.length ? 'waiting' : no ? no.state : 'ready';
      // (the reason of a status it has left — validated since — is not carried over the ticket)
      if (no && !row.waitingOn.length) row.error = no.error; else if (prev.status && untakeable({ id, status: prev.status })) row.error = null;
    } else if (driveLive || elsewhere || flow.active(p.id, id)) {
      row.state = 'running';
      // a question a background run handed over (the decider passed on it): asked here, answered through the store
      for (const [r, x] of parked(eng, p, id)) {
        if (x.kind !== 'question') continue; // a permission parks the feature at CP2 (answered in the foreground)
        waits.push({ kind: 'question', ticket: id, reason: whatOf(x), run: r.id, requestId: x.requestId, stage: r.meta.stage || r.meta.role, _r: r, _x: x });
      }
      // 1.5.4: a question a detached drive waits on — "Waiting on you", answered with --follow, even when its run's file does not show it
      const w = f.waiting;
      if (w && !f.checkpoint && !waits.some((x) => x.ticket === id && x.requestId === w.requestId))
        waits.push({ kind: 'question', ticket: id, reason: `${w.stage} asks: ${w.what} — answer it with: cohorte autopilot ${id} --follow`, run: w.runId, requestId: w.requestId, stage: w.stage });
    } else if (SHIPPED.includes(f.phase)) {
      row.state = 'shipped';
      const notMerged = deps.filter((d) => !mergedTicket(d));
      row.waitingOn = notMerged;
      if (f.phase === 'pr' && !notMerged.length) waits.push({ kind: 'merge', ticket: id, reason: f.pr && f.pr.checks === 'failure' ? `the PR is open${row.pr ? ` (${row.pr})` : ''} and its checks are red — ${oneLine(f.warning) || `cohorte autopilot ${id} reads what failed and opens the fix`}` : `the PR is open${row.pr ? ` (${row.pr})` : ''} — merge it?` });
    } else {
      const rest = restOf(f, flow);
      if (rest.code === 1) { row.state = 'failed'; row.error = oneLine(rest.reason) || row.error; } else if (rest.code === 2 || rest.code === 3) {
        row.state = 'you';
        waits.push({ kind: rest.waiting, ticket: id, reason: oneLine(rest.reason), ...(rest.answerAt ? { answerAt: rest.answerAt } : {}) });
      } else row.state = rest.waiting === 'framing' ? 'you' : 'running';
    }
    if (f) { const a = flow.autonomy(p.id, id); if (a) row.autonomy = a; } // COH-38
    rows.push(row);
  }
  return { rows, waits };
}

/** Why `cohorte take` would refuse this ticket (it has no feature yet), and where that leaves it in a run; null when it can be taken. */
function untakeable(t) {
  if (['backlog', 'framing'].includes(t.status)) return null;
  if (['discussion', 'validate'].includes(t.status)) return { state: 'you', error: `not validated yet (CP0) — cohorte ticket move ${t.id} backlog` };
  return { state: 'failed', error: `it is ${t.status} in the tracker and has no feature here — cohorte adopt ${t.id} if its spec is here, else cohorte ticket move ${t.id} backlog` };
}

/** A row the run could not take: no feature, and it rests on a person (CP0) or failed (refused by `take`). */
const untaken = (r) => !r.phase && ['you', 'failed'].includes(r.state);

/** COH-42: one line of a reason or an error — a command's output is in its log, never pasted on a ticket line. */
/** What the gate said when a take in the background was left to a person, from its log: `: <the reason>`, or nothing. */
function gateWhy(log) {
  let text = ''; try { text = fs.readFileSync(log, 'utf8'); } catch { /* no log: the take itself says it again */ }
  const said = [...text.matchAll(/gate asks before `[^`\n]*` \((.*)\) is a person's decision/g)].pop();
  return said ? `: ${said[1].replace(/^gate: ask — /, '').replace(/^.*content is checked like a command: /, '')}` : '';
}
function oneLine(s) {
  const t = String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!t.length) return '';
  const log = t.find((l) => /full output: |see .*\.log\b/.test(l));
  const first = t[0].length > 200 ? `${t[0].slice(0, 200)}…` : t[0];
  return log && log !== t[0] ? `${first} (${log.replace(/^.*?(full output: |see )/, 'log: ')})` : first;
}

const publicWait = (w) => Object.fromEntries(Object.entries(w).filter(([k]) => !k.startsWith('_')));

/** What the run reports (`cohorte.run/1`): the plan, each ticket where it stands, what waits on the developer. */
function summary(plan, rows, waits, file) {
  const counts = {};
  for (const r of rows) counts[r.state] = (counts[r.state] || 0) + 1;
  return { key: plan.key, project: plan.project, epic: plan.epic, order: plan.order, parallel: plan.parallel, startedAt: plan.startedAt, updatedAt: plan.updatedAt,
    pid: plan.pid ?? null, running: plan.running === true, paused: plan.paused === true, state: plan.state, counts, tickets: rows, waiting: waits.map(publicWait), events: plan.events.slice(-30),
    tracker: plan.tracker, autonomy: runAutonomy(rows),
    orchestrator: orchestratorOf(plan, file || path.join('.', `${plan.key}.json`), plan.running === true, rows) };
}

function human(s, drives) {
  const L = [`run ${s.key}${s.epic ? ` (epic ${s.epic.id} — ${s.epic.title})` : ''} · ${s.state}${s.running ? ` (pid ${s.pid})` : ''} · parallel ${s.parallel}`];
  const none = orchestratorLine(s);
  if (none) L.push(none);
  for (const r of s.tickets) {
    const where = r.state === 'waiting' ? `waits for ${r.waitingOn.join(', ')} to be merged`
      : r.state === 'shipped' && r.waitingOn.length ? `${r.phase} · merges after ${r.waitingOn.join(', ')}`
        : `${r.phase || '-'}${r.checkpoint ? ` · ${r.checkpoint.kind.toUpperCase()}${r.checkpoint.reason ? ` — ${oneLine(r.checkpoint.reason)}` : ''}` : ''}`;
    L.push(`  ${r.state.padEnd(9)} ${r.id.padEnd(32)} ${where}${r.pr ? ` · ${r.pr}` : ''}${r.error ? ` · ${oneLine(r.error)}` : ''}`);
    if (r.autonomy) L.push(...autonomyLines(r.autonomy));
  }
  const al = autonomyLine(s.autonomy);
  if (al) L.push('', al);
  if (s.waiting.length) L.push('', `Waiting on you (${s.waiting.length}):`, ...s.waiting.map((w) => `  ${w.kind.padEnd(8)} ${w.ticket}: ${w.reason}`));
  if (drives) L.push('', `logs: ${drives}/<ticket>.log · follow one: cohorte autopilot <ticket> --follow`);
  return L.join('\n');
}

/** The run verb. `h`: what bin/flow.js lends it (engine, project, output, asker, the drive helpers). */
async function runVerb(h) {
  const { pos, o, eng, p, out, ask, drives, history, detach } = h;
  const { flow } = eng;
  const quiet = { ...out, result: () => {} }; // a drive started from here prints its own line, never a JSON document

  // --status: read-only — the run named, or the latest one
  if (o.status === true || o.pause || o.cancel || o.resume) {
    let file = null;
    if (pos.length) {
      const k = pos.length === 1 ? pos[0] : keyOf(pos, null);
      file = path.join(dirOf(eng, p), `${k}.json`);
    } else file = latest(eng, p);
    const plan = file && readJson(file);
    if (!plan) throw new Error(pos.length ? `no run of ${pos.join(' ')} in ${p.root} — start it with: cohorte run ${pos.join(' ')}` : `no run in ${p.root} yet — cohorte run <epic|ticket…>`);
    plan.running = !!plan.pid && history.alive(plan.pid, plan.pidStart);
    if (!plan.running && plan.state === 'running') plan.state = 'stopped';
    plan.paused = isPaused(file);
    if (o.status === true) {
      const { rows, waits } = survey(h, plan);
      const s = summary(plan, rows, waits, file);
      out.result('run', { run: s }, human(s, drives));
      return 0;
    }
    // --pause | --cancel | --resume: every ticket of the run
    const action = o.pause ? 'pause' : o.cancel ? 'cancel' : 'resume';
    if ([o.pause, o.cancel, o.resume].filter(Boolean).length > 1) throw new h.UsageError('one of --pause, --cancel, --resume');
    // first, so that nothing starts while the tickets are gone through
    if (action === 'resume') fs.rmSync(pauseOf(file), { force: true }); else fs.writeFileSync(pauseOf(file), action);
    plan.paused = action !== 'resume';
    const applied = [];
    for (const id of plan.order) {
      const f = flow.features.get(p.id, id);
      if (!f) continue;
      if (action !== 'resume') {
        if (f.phase === 'autopilot' && flow.requestControl(p.id, id, action)) applied.push({ ticket: id, state: 'requested' });
        continue;
      }
      if (f.phase === 'autopilot' && flow.clearControl(p.id, id)) { applied.push({ ticket: id, state: 'withdrawn' }); continue; }
      if (f.checkpoint?.kind !== 'cp2') continue;
      // what the pause, the cancel or a closed process stopped goes on. Any other CP2 asks something of the person — a
      // review that does not converge, a security finding, a red PR: --resume is not their answer
      if (!isStopped(f.checkpoint)) { applied.push({ ticket: id, state: `waits for you at CP2 — cohorte autopilot ${id}` }); continue; }
      if (!f.checkpoint.answerAt) {
        const code = await detach({ args: ['checkpoint', id, 'continue', '--note', o.note || 'resumed with cohorte run --resume'], id, p, eng, out: quiet, drives, history });
        applied.push({ ticket: id, state: code === 0 ? 'resumed' : `exit ${code}` });
      }
    }
    plan.events.push({ at: new Date().toISOString(), ticket: null, what: `${action}: ${applied.map((a) => `${a.ticket} ${a.state}`).join(', ') || 'nothing to apply'}` });
    if (!plan.running) writeJson(file, plan); // a live orchestrator owns the file, and logs the change itself
    // resumed: when its orchestrator is gone and nobody asked for that, it is started again (as any decision does)
    const back = action === 'resume' ? await revive(h, file) : null;
    if (back && back.started) { const now = readJson(file); if (now) { Object.assign(plan, now); plan.running = true; plan.paused = isPaused(file); } }
    const { rows, waits } = survey(h, plan);
    out.result('run', { action, applied, run: summary(plan, rows, waits, file) },
      `${action}: ${applied.length ? applied.map((a) => `${a.ticket} ${a.state}`).join(' · ') : 'no ticket of the run is in the autopilot'}${back ? `\n${back.line}` : ''}`);
    return 0;
  }

  if (!pos.length) throw new h.UsageError('cohorte run <epic|ticket…> — an epic id, or ticket ids');
  const parallel = o.parallel === undefined ? 2 : Number(o.parallel);
  if (!Number.isInteger(parallel) || parallel < 1) throw new h.UsageError('--parallel takes a whole number ≥ 1');
  const { epic, tickets } = resolve(flow, p, pos);
  const key = keyOf(tickets.map((t) => t.id), epic && epic.id);
  const file = path.join(dirOf(eng, p), `${key}.json`);
  const prev = readJson(file);
  // --handover <pid>: the orchestrator of this run, of the version before, hands it to this process (it then ends)
  const heir = o.handover !== undefined && prev && prev.pid === Number(o.handover) ? prev.pid : null;
  if (prev && prev.pid && prev.pid !== process.pid && prev.pid !== heir && history.alive(prev.pid, prev.pidStart)) {
    throw new Error(`this run is already being driven (pid ${prev.pid}) — cohorte run ${pos.join(' ')} --status`);
  }
  if (o.detach) return detachRun(h, { pos, parallel, key, file });
  const stay = o.driven === true; // the background half of --detach
  const now = () => new Date().toISOString();
  const plan = {
    key, project: { id: p.id, root: p.root }, epic: epic ? { id: epic.id, title: epic.title } : null,
    order: tickets.map((t) => t.id), parallel, startedAt: prev?.startedAt || now(), updatedAt: now(),
    pid: process.pid, pidWas: process.pid, pidStart: history.startOf(process.pid), state: 'running', paused: heir ? isPaused(file) : false, tick: prev?.tick || 0,
    // an orchestrator that stays (detached, or asking at a terminal) — or one run without a terminal, which ends by design
    stay: stay || ask.interactive === true, ended: null,
    tickets: tickets.map((t) => ({ ...(prev?.tickets || []).find((x) => x.id === t.id), id: t.id, title: t.title, dependsOn: t.dependsOn || [] })),
    events: prev?.events || [], tracker: prev?.tracker || { remote: false, pushed: {} },
  };
  const event = (ticket, what) => { plan.events.push({ at: now(), ticket, what }); if (plan.events.length > 200) plan.events.splice(0, plan.events.length - 200); out.line(`${ticket ? `${ticket}: ` : ''}${what}`); };
  if (!heir) fs.rmSync(pauseOf(file), { force: true }); // running it again is a resume — a hand-over is not: the marker keeps its meaning
  const readPause = () => {
    const v = isPaused(file);
    if (v !== plan.paused) { plan.paused = v; event(null, v ? 'paused — no other ticket starts' : 'resumed'); }
    return v;
  };
  event(null, heir ? `cohorte was updated to ${self.version() || 'a new version'} — the run goes on with it`
    : `${prev ? 'resumed' : 'started'} — ${plan.order.length} ticket(s), in this order: ${plan.order.join(', ')} · parallel ${parallel}`);
  const save = (rows) => {
    plan.updatedAt = now();
    for (const r of rows) {
      const t = plan.tickets.find((x) => x.id === r.id);
      if (t) Object.assign(t, { state: r.state, phase: r.phase, status: r.status, startedAt: r.startedAt, startedTick: r.startedTick, error: r.error });
    }
    writeJson(file, plan);
  };

  // COH-24: a ticket resting at CP2/CP3 reads `checkpoint` on the board; every status change goes to the remote
  const syncStatuses = async (rows) => {
    const tr = flow.tracker(flow.project(p.id));
    for (const r of rows) {
      let t = tr.get(r.id);
      if (!t) continue;
      if (r.checkpoint && ['cp2', 'cp3'].includes(r.checkpoint.kind) && t.status === 'building') {
        t = tr.update(t.id, { status: 'checkpoint' });
        void tr.move(t);
        r.status = 'checkpoint';
      }
      // a live drive mirrors its own ticket (tracker-mirror.js); a ticket nothing drives is the run's
      // (a ticket the run could not take was never the run's: its status is left to whoever moves it)
      if (plan.tracker.pushed[t.id] !== t.status && r.state !== 'running' && r.state !== 'waiting' && r.state !== 'ready' && !untaken(r)) {
        const res = await trackerMirror.sync(eng, p, t.id, history);
        plan.tracker.remote = res.remote;
        plan.tracker.pushed[t.id] = t.status;
        if (res.error) plan.tracker.error = `${t.id}: ${res.error}`; else delete plan.tracker.error;
      }
    }
  };

  const seen = new Map(); // ticket → last state, for the event log
  // COH-33: an answer that left the ticket at the same checkpoint, for the same reason, with no stage run since, is
  // said once and not asked again in this run (else the prompt loops on it); the run goes on or exits 2 as on any wait
  h.answered = new Map(); const said = new Set();
  const unmoved = (w) => {
    if (!['cp1', 'cp2', 'cp3'].includes(w.kind)) return false;
    const a = h.answered.get(w.ticket); const f = flow.features.get(p.id, w.ticket);
    if (!a || !f || !f.checkpoint || f.checkpoint.kind !== a.kind || f.checkpoint.reason !== a.reason || (f.stages || []).length !== a.stages) return false;
    if (!said.has(w.ticket)) { said.add(w.ticket); event(w.ticket, `answering ${a.action} did not move ${w.ticket}: ${a.reason} — try correct/reframe/abandon`); }
    return true;
  };
  // audit run-respawn-loop-untakeable-ticket: a take that was refused and left the ticket as it was (no feature: the
  // gate asked for a person, the worktree's folder exists, …) is not started again in this run — it reads failed, with
  // why. Running `cohorte run` again tries it again.
  const refused = new Map();
  const look = () => {
    const s = survey(h, plan);
    for (const r of s.rows) if (r.state === 'ready' && refused.has(r.id)) { r.state = 'failed'; r.error = refused.get(r.id); }
    return s;
  };
  let stop = false; let stopBy = null; let cancelled = false; let code = 0; let polled = Date.now();
  // 8. the package changed under this process: the run is handed to a fresh one, of the version now installed
  const watch = self.watch(); let handed = null; let looked = false;
  const handOver = async (up) => {
    const flowing = !stay && process.stdin.listenerCount('data') > 0 && !process.stdin.isPaused();
    if (flowing) process.stdin.pause(); // the terminal is the successor's to read
    let exited = null; let child = null;
    try {
      child = require('child_process').spawn(process.execPath, [path.join(__dirname, 'cli.js'), 'run', ...pos, '--parallel', String(parallel), ...(stay ? ['--driven'] : []),
        ...(o['no-interactive'] ? ['--no-interactive'] : []), ...(o.json ? ['--json'] : []), '--handover', String(process.pid), '--project', p.root],
      { detached: stay, stdio: [stay ? 'ignore' : 'inherit', 'inherit', 'inherit'], env: { ...process.env }, cwd: p.root, windowsHide: true }); // the same log, the same terminal
      child.on('exit', (c) => { exited = c == null ? 1 : c; });
      child.on('error', () => { exited = 1; });
      const end = Date.now() + 20000;
      while (exited === null && Date.now() < end && readJson(file)?.pid !== child.pid) await sleep(100);
    } catch { exited = exited === null ? 1 : exited; }
    if (exited !== null && readJson(file)?.pidWas !== (child && child.pid)) {
      // it did not take the run (an install still in progress, a version that does not start): this one goes on
      watch.skip(up);
      if (flowing) process.stdin.resume();
      event(null, `cohorte was updated to ${up.version}, but that version did not take the run (exit ${exited}) — it goes on with the one it has`);
      return null;
    }
    if (stay) { child.unref(); return { wait: async () => 0 }; }
    // at a terminal (or a pipe): this process only waits for its successor, and ends as it ends
    return { wait: () => new Promise((res) => {
      process.on('SIGINT', () => {}); process.on('SIGHUP', () => {}); // the terminal sends them to the successor too
      process.on('SIGTERM', () => { try { child.kill('SIGTERM'); } catch { /* gone */ } });
      if (exited !== null) res(exited); else child.on('exit', (c) => res(c == null ? 1 : c));
    }) };
  };
  // audit orphaned-claude-never-reaped: what this process itself drives (an answer applied in the foreground) is
  // killed before it quits at once; a terminal that closes (SIGHUP) stops the run as Ctrl-C does
  const onInt = (sig) => { if (stop) { eng.runs.stopAll(true); eng.jobs.stopAll(true); process.exit(130); } stop = true; stopBy = typeof sig === 'string' ? sig : 'SIGHUP'; try { out.line('\n(stopping the run — its drives go on in the background; Ctrl-C again to quit at once)'); } catch { /* the terminal is gone */ } };
  const onHup = () => { for (const st of [process.stdout, process.stderr]) st.on('error', () => {}); if (!stop) onInt(); }; // a second one (the kernel's, after the terminal app's) quits nothing at once
  process.on('SIGINT', onInt); process.on('SIGTERM', onInt); process.on('SIGHUP', onHup);
  try {
    for (;;) {
      // a safe point: nothing of this loop is in flight (no take being started, no answer being applied)
      const up = looked && !stop && !isCancelled(file) ? watch.changed() : null;
      if (up) { handed = await handOver(up); if (handed) break; }
      looked = true;
      plan.tick++;
      let { rows, waits } = look();
      // start what may start, in the dependency order, within the parallelism
      const inFlight = rows.filter((r) => ['running', 'you'].includes(r.state) && !untaken(r)).length; // a ticket not taken holds no place
      let room = readPause() ? 0 : parallel - inFlight;
      for (const r of rows) {
        if (room <= 0 || stop || readPause()) break;
        if (r.state !== 'ready') continue;
        room--;
        r.startedAt = now(); r.startedTick = plan.tick;
        event(r.id, 'take — worktree, then the lead frames it (CP1 waits for you)');
        const t = plan.tickets.find((x) => x.id === r.id); Object.assign(t, { startedAt: r.startedAt, startedTick: r.startedTick });
        writeJson(file, plan);
        try {
          const c = await detach({ args: ['take', r.id], id: r.id, p, eng, out: quiet, drives, history });
          if (c === 1 || c === 5) {
            t.error = r.error = c === 5 ? `take needs you at a terminal: cohorte take ${r.id} — the project's gate asks${gateWhy(path.join(drives, `${r.id}.log`))}` : `take failed — see ${path.join(drives, `${r.id}.log`)}`;
            refused.set(r.id, r.error); event(r.id, r.error);
          }
        } catch (e) { t.error = r.error = e.message; refused.set(r.id, r.error); event(r.id, `take refused: ${e.message}`); }
      }
      ({ rows, waits } = look());
      waits = waits.filter((w) => !unmoved(w));
      for (const r of rows) { if (seen.get(r.id) !== `${r.state}|${r.phase}|${r.checkpoint?.kind || ''}`) { if (seen.has(r.id)) event(r.id, `${r.state}${r.phase ? ` · ${r.phase}` : ''}${r.checkpoint ? ` · ${r.checkpoint.kind.toUpperCase()}` : ''}`); seen.set(r.id, `${r.state}|${r.phase}|${r.checkpoint?.kind || ''}`); } }
      await syncStatuses(rows);
      const allEnded = rows.every((r) => ['done', 'abandoned'].includes(r.state));
      // a ready ticket keeps the run busy only while there is room for it (else it waits on what is in flight)
      const flying = rows.filter((r) => ['running', 'you'].includes(r.state) && !untaken(r)).length;
      const busy = rows.some((r) => r.state === 'running') || (rows.some((r) => r.state === 'ready') && !plan.paused && flying < parallel);
      plan.state = allEnded ? 'done' : waits.length && !busy ? 'waiting' : 'running';
      save(rows);
      if (allEnded) { code = 0; break; }
      if (stop) { code = 130; break; }
      if (stay) {
        if (isCancelled(file)) { cancelled = true; code = 2; break; }
        // a failed ticket, and only what depends on it: no answer moves the run any more
        if (!busy && !waits.length && !plan.paused && !rows.some((r) => r.state === 'you' || r.state === 'ready')) { code = rows.some((r) => r.state === 'failed') ? 1 : 2; break; }
        if (Date.now() - polled > MERGE_POLL_MS) { polled = Date.now(); await closeMerged(h, rows, { quiet, event }); }
        await sleep(busy ? 500 : 2000);
        continue;
      }

      if (waits.length && ask.interactive) {
        out.line(`\n${waits.length} thing(s) wait on you:`);
        for (const w of waits) out.line(`  ${w.kind.padEnd(8)} ${w.ticket}: ${w.reason}`);
        for (const w of waits) { if (stop) break; await answer(h, w, { quiet, event }); }
        continue;
      }
      if (!busy) {
        // nothing more moves without the developer (or everything that could start is blocked by a failure)
        if (!ask.interactive) { code = waits.length || rows.some((r) => r.state === 'you') ? 2 : rows.some((r) => r.state === 'failed') ? 1 : 2; break; }
        if (!waits.length) { code = rows.some((r) => r.state === 'failed') ? 1 : 2; break; }
      }
      await sleep(500);
    }
  } finally {
    process.removeListener('SIGINT', onInt); process.removeListener('SIGTERM', onInt); process.removeListener('SIGHUP', onHup);
    if (!handed) { // (handed over: the run file is the successor's from here on)
      plan.pid = null;
      // how it ended, for whoever reads the run later: only Ctrl-C and --cancel are the person's
      plan.ended = { at: now(), why: plan.state === 'done' ? 'done' : cancelled ? 'cancelled' : stop ? (stopBy === 'SIGINT' ? 'interrupted' : 'signal') : plan.stay ? 'stuck' : 'rested' };
      if (plan.state === 'running') plan.state = 'stopped';
      const { rows, waits } = look();
      save(rows);
      const s = summary(plan, rows, waits, file);
      out.result('run', { run: s, exit: code }, `\n${human(s, drives)}`);
    }
  }
  return handed ? handed.wait() : code;
}

const MERGE_POLL_MS = Number(process.env.COHORTE_MERGE_POLL_MS) || 60000;

/** A PR the developer merged on the forge: its drive closes the ticket (journal → done), as `cohorte autopilot` would. */
async function closeMerged(h, rows, { quiet, event }) {
  const { eng, p, drives, history, detach } = h;
  const gitinfo = require(path.join(__dirname, '..', 'engine', 'dist', 'src', 'gitinfo.js'));
  for (const r of rows) {
    if (r.state !== 'shipped' || r.phase !== 'pr') continue;
    const f = eng.flow.features.get(p.id, r.id);
    if (!f || !f.branch || f.integrity) continue; // changed outside cohorte: a person looks at it first
    try {
      const pull = await gitinfo.pullFor(p.root, f.branch);
      if (!pull) continue;
      // its checks went red on a job that failed: its drive reads what failed and starts the fix round — or opens the
      // CP2 that waits on you, as any CP2 of the run does. (Cancelled, timed out, still running: nothing to start.)
      // …and what it read is kept: a red repaired since stayed on the record, and `cohorte merge` refused a green PR
      const seen = pull.state === 'OPEN' ? eng.flow.seenPull(p.id, r.id, pull) : null;
      if (seen && eng.flow.prFixDue(p.id, r.id, seen)) {
        if (eng.flow.drivenElsewhere(f)) continue;
        event(r.id, `the checks of its PR are red (${pull.survey.failed.map((c) => c.name).slice(0, 3).join(', ')}) — reading what failed`);
        await detach({ args: ['autopilot', r.id], id: r.id, p, eng, out: quiet, drives, history });
        continue;
      }
      if (pull.state !== 'MERGED') continue;
      event(r.id, 'its PR is merged — closing the ticket');
      await detach({ args: ['autopilot', r.id], id: r.id, p, eng, out: quiet, drives, history });
    } catch (e) { event(r.id, `not closed: ${e.message}`); }
  }
}

/** `cohorte run … --detach`: the orchestrator in a background process of its own; returns once it has the run. */
async function detachRun(h, { pos, parallel, key, file }) {
  const { out, drives } = h;
  const { child, log, exited, plan } = await startOrchestrator(h, { pos, parallel, key, file });
  if (exited !== null && exited !== 0 && plan?.pidWas !== child.pid) throw new Error(`the run did not start — see ${log}`);
  plan.running = exited === null && plan.pid === child.pid;
  plan.paused = isPaused(file);
  const { rows, waits } = survey(h, plan);
  out.result('run', { run: summary(plan, rows, waits, file), detached: plan.running ? { pid: child.pid, log } : null, ...(exited === null ? {} : { exit: exited }) },
    plan.running ? `running in the background (pid ${child.pid}) — its log: ${log}\n  where it stands: cohorte run ${pos.join(' ')} --status` : human(summary(plan, rows, waits, file), drives));
  return exited === null ? 0 : exited;
}

/** The orchestrator in a background process; resolves once it has the run (or ended). `again`: its log is kept. */
async function startOrchestrator(h, { pos, parallel, key, file, again = false }) {
  const { p, drives } = h;
  fs.mkdirSync(drives, { recursive: true });
  const log = logOf(file);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const head = `# cohorte run ${pos.join(' ')} --parallel ${parallel} — ${new Date().toISOString()}${again ? ' — started again: it had no orchestrator' : ''}\n`;
  if (again) fs.appendFileSync(log, head); else fs.writeFileSync(log, head);
  const fd = fs.openSync(log, 'a');
  const child = require('child_process').spawn(process.execPath, [path.join(__dirname, 'cli.js'), 'run', ...pos, '--parallel', String(parallel), '--driven', '--project', p.root],
    { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env }, cwd: p.root, windowsHide: true });
  fs.closeSync(fd);
  let exited = null;
  child.on('exit', (c) => { exited = c == null ? 1 : c; });
  child.on('error', () => { exited = 1; });
  child.unref();
  const end = Date.now() + 20000;
  while (exited === null && Date.now() < end && readJson(file)?.pid !== child.pid) await sleep(100);
  return { child, log, exited, plan: readJson(file) };
}

/**
 * 9. A run nobody drives, seen as one of its tickets is moved: when its orchestrator is gone and nobody asked for that,
 * it is started again in the background; when the person holds it (cancel, pause, Ctrl-C) or it was run without a
 * terminal, that is said. Null when there is nothing to say: it is driven and not paused, or it has no ticket left to
 * start. `h`: the engine, the project, the drives' folder, proc.js, and restOf/parked/whatOf of bin/flow.js.
 */
async function revive(h, file) {
  const plan = readJson(file);
  if (!plan || !Array.isArray(plan.order)) return null;
  const running = !!plan.pid && h.history.alive(plan.pid, plan.pidStart);
  const o = orchestratorOf(plan, file, running, survey(h, plan).rows);
  if (!o.left) return null;
  const name = `the run of ${plan.key}`; const n = ticketsLeft(o.left);
  // `kind`: started | ended | failed (it was gone) · cancelled | paused | interrupted | rested (it is left as it is)
  const said = (kind, line) => ({ key: plan.key, kind, started: null, line });
  if (o.state === 'cancelled') return said('cancelled', `${name} is cancelled: its ${n} not started yet will not start — start it again with: ${o.restart}`);
  if (isPaused(file)) return said('paused', running ? `${name} is paused: its ${n} not started yet wait — cohorte run ${plan.epic ? plan.epic.id : plan.order.join(' ')} --resume`
    : `${name} is paused and has no orchestrator: its ${n} not started yet will not start — ${o.restart} lifts the pause and starts it again`);
  if (running || o.state === 'done') return null;
  if (o.state === 'interrupted') return said('interrupted', `${name} was stopped from its terminal (Ctrl-C): its ${n} not started yet will not start — start it again with: ${o.restart}`);
  if (o.state === 'rested') return said('rested', `${name} has no orchestrator (it was run without a terminal): its ${n} not started yet start when it is run again — ${o.restart}`);
  // gone: one starter at a time (two decisions at once would start two)
  const lock = `${file}.starting`;
  try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.rmSync(lock, { force: true }); } catch { /* none */ }
  try { fs.closeSync(fs.openSync(lock, 'wx')); } catch { return null; } // another decision is starting it
  try {
    const r = await startOrchestrator(h, { pos: plan.epic ? [plan.epic.id] : plan.order, parallel: plan.parallel || 2, key: plan.key, file, again: true });
    const took = r.plan?.pidWas === r.child.pid;
    if (r.exited === null) return { key: plan.key, kind: 'started', started: { pid: r.child.pid, log: r.log },
      line: `${name} had no orchestrator (its process was gone): started again in the background (pid ${r.child.pid}) — its ${n} not started yet start as what they depend on is merged` };
    return took ? said('ended', `${name} had no orchestrator: started again, it ended at once — nothing of it can move now (cohorte run ${plan.epic ? plan.epic.id : plan.order.join(' ')} --status)`)
      : said('failed', `${name} has no orchestrator and could not be started again (see ${r.log}) — ${o.restart}`);
  } catch (e) { return said('failed', `${name} has no orchestrator and could not be started again (${e.message}) — ${o.restart}`); } finally { fs.rmSync(lock, { force: true }); }
}

/** The runs of a project that hold this ticket, each looked at as above: the lines to say (often none). */
async function reviveFor(h, id) {
  const dir = dirOf(h.eng, h.p);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const n of names) {
    const plan = readJson(path.join(dir, n));
    if (!plan || !Array.isArray(plan.order) || !plan.order.includes(id)) continue;
    try { const r = await revive(h, path.join(dir, n)); if (r) out.push(r); } catch { /* a run file that cannot be read is not this decision's failure */ }
  }
  return out;
}

/** One thing that waits on the developer, asked here; applied through the same paths as the single-ticket verbs. */
async function answer(h, w, { quiet, event }) {
  const { eng, p, out, ask, drives, history, detach, drive, confirm, ctx } = h;
  const { flow } = eng;
  const id = w.ticket;
  const f = flow.features.get(p.id, id);
  if (!f) return;
  const bg = (args) => detach({ args, id, p, eng, out: quiet, drives, history });
  try {
    if (w.kind === 'question' && !w._r) { out.line(`? ${id} — ${w.reason}`); return; } // its run is not readable here: --follow answers it
    if (w.kind === 'question') {
      const a = await ask.pending(w._r, w._x, new Promise((res) => { const t = setInterval(() => { if (!h.parked(eng, p, id).some(([, y]) => y.requestId === w._x.requestId)) { clearInterval(t); res('changed'); } }, 300); t.unref(); }));
      if (!a || a.cancelled) return;
      flow.answerRun(w._r, w._x.requestId, a.behavior, a.answers);
      event(id, `answered (${w.stage}): ${w.reason}`);
      return;
    }
    if (w.kind === 'lead') {
      out.prompt(`\n? ${id} — the lead waits for your reply (${w.reason})\n  your reply (empty: later): `);
      const l = await h.reader.next();
      if (!l || !l.trim()) return;
      await bg(['lead', id, '--note', l.trim()]);
      event(id, 'replied to the lead');
      return;
    }
    if (w.kind === 'merge') {
      out.prompt(`\n? ${id} — ${w.reason} [merge/later]: `);
      const l = await h.reader.next();
      if (!l || !/^m(erge)?$/i.test(l.trim())) return;
      await confirm(`Merge the PR of ${id}`);
      flow.merge(p.id, id, { defer: true });
      await bg(['autopilot', id]);
      event(id, 'merging');
      return;
    }
    if (w.kind === 'lost') { await bg(['autopilot', id]); event(id, 'its driver died — resumed'); return; }
    if (!f.checkpoint) return;
    out.line(`\n— ${id}: ${f.title}`);
    const c = await ask.checkpoint(f);
    if (!c || c.cancelled) return;
    const kind = f.checkpoint.kind;
    if (h.answered) h.answered.set(id, { kind, reason: f.checkpoint.reason, stages: (f.stages || []).length, action: c.action });
    const note = c.text || `${c.action} (cohorte run)`;
    if (kind === 'cp3' && c.action === 'approve') {
      await confirm(`CP3 — ship ${id} (opens the PR)`);
      flow.checkpoint(p.id, id, { action: 'approve', text: c.text, defer: true });
      await bg(['autopilot', id]);
    } else if (kind === 'cp2' && c.action === 'defer') {
      // audit run-defer-refused: defer (a review not converging) is a person's decision, as in `cohorte checkpoint
      // <id> defer` — a background drive refuses to take one (exit 5), so the ticket never left its CP2. Confirmed and
      // recorded here; the review run it starts is left pending for the background drive
      await confirm(`CP2 defer on ${id}`);
      flow.checkpoint(p.id, id, { action: 'defer', text: c.text, defer: true });
      await bg(['autopilot', id]);
    } else if (c.action === 'abandon' || c.action === 'reframe' || (kind === 'cp3' && c.action === 'correct') || (kind === 'cp2' && f.checkpoint.answerAt === 'terminal')) {
      // a person's decision, or a question only this terminal may answer: applied and driven here, in the foreground
      if (c.action === 'abandon') await confirm(`Abandon ${id}`);
      flow.checkpoint(p.id, id, { action: c.action, text: c.text });
      await drive(ctx, id, { mode: ['continue', 'correct'].includes(c.action) || kind === 'cp3' ? 'autopilot' : 'once' });
    } else {
      // CP1 approve/reply, CP2 continue/correct: relayed with the developer's words, run in the background
      await bg(['checkpoint', id, c.action, '--note', note]);
    }
    event(id, `${kind.toUpperCase()} ${c.action}`);
  } catch (e) { out.line(`  ${id}: ${e.message}`); }
}

/** What `cohorte watch` reads: the runs of a project, summarised (no drive is touched). */
function runsOf(eng, p, history) {
  const dir = dirOf(eng, p);
  const outv = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return outv; }
  for (const n of names) {
    const plan = readJson(path.join(dir, n));
    if (!plan) continue;
    const running = !!plan.pid && history.alive(plan.pid, plan.pidStart);
    outv.push({ key: plan.key, epic: plan.epic, state: running ? plan.state : plan.state === 'running' ? 'stopped' : plan.state, running, order: plan.order,
      orchestrator: orchestratorState(plan, path.join(dir, n), running), parallel: plan.parallel || 2,
      tickets: (plan.tickets || []).map((t) => ({ id: t.id, state: t.state || null, phase: t.phase || null })) });
  }
  return outv;
}

/** Whether a run of this project is paused (its marker). */
const pausedRun = (eng, p, key) => isPaused(path.join(dirOf(eng, p), `${key}.json`));

module.exports = { runVerb, runsOf, pausedRun, resolve, keyOf, oneLine, human, revive, reviveFor, orchestratorOf };
