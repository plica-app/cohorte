'use strict';
// cohorte <ticket|take|lead|checkpoint|autopilot|merge|adopt|take-over|watch|run> — the company flow from a terminal.
//
// Built on the flow engine (engine/dist/src/engine.js), on the files every process shares (a host such as François
// reads the same state through these verbs). Every verb is one transition, then it DRIVES what that transition started — runs are child processes of this one, and a
// run's end is what moves the flow on — until the flow rests on a person:
//
//   take        worktree + feature record (id = ticket id) → the lead frames → the plan (CP1)
//   lead        a reply to the lead (framing, or after CP1/CP2 asked to re-frame) → its next turn
//   checkpoint  CP1 approve → spec frozen → the autopilot runs to the next checkpoint; CP2/CP3 likewise
//   autopilot   the advance loop headless: one line per stage; CP2/CP3 and handed-over questions asked here
//   merge       gh pr merge → learn → done
//   adopt       a spec written in a plain session (no feature record) joins the flow, at the phase its files say
//   take-over   clears a stuck lease (a hung or vanished driver) — a person's decision, typed at a terminal
//   run         an epic (or a list of tickets) end to end: dependency order, parallel drives, grouped questions (bin/flow-run.js)
//
// Reads — `ticket list|show`, `autopilot <id> --status` — build a read-only engine: nothing is recovered, migrated or
// registered (an observer that polls them changes nothing). With --json every result, and every failure, is one JSON
// document tagged with its versioned schema (lib/schemas.js, schemas/*.json, docs/reference/json.md).
//
// Mid-run questions go to the decider first; what it hands over is asked on this terminal — and is visible to any
// other process at the same time (run files carry what a run parked; an answer from elsewhere reaches this process
// through the store). With no terminal (stdin not a TTY, or --no-interactive) the run is stopped and the feature
// parked at CP2, and the verb exits 3.
//
// Who may move the flow. An agent of a run cohorte started (COHORTE_RUN_ID in its env) may read, never move. The
// person's own decisions — CP0, shipping at CP3, merging, abandoning, a ticket straight to the backlog, taking
// over a lease — are typed at a terminal (stdin a TTY, a `yes`); nothing else can make them.
// What a Claude Code session relays for the developer — CP1 approve, CP2 continue/correct, a reply to the lead —
// may come from a pipe, with `--note "<their words>"`, recorded as relayed — outside a run only. A permission ask a run raises is
// answered only on the terminal that runs it; a detached drive that gets one parks the feature at CP2.
//
// --detach runs the verb in a background process of its own (`--driven`: it holds the feature's lease, logs to
// <data>/drives/<project>/<id>.log, waits for answers from `cohorte autopilot <id> --follow`, and
// stops at the next checkpoint). Exit codes:
//   0 nothing waits on the developer (PR open, done, detached) · 1 error
//   2 a checkpoint or the lead waits on the developer · 3 a question was parked (CP2) · 4 another process drives it
//   5 a person's decision asked of something that is not one (no terminal, or an agent of a cohorte run): refused

const fs = require('fs');
const os = require('os');
const path = require('path');
const { startProgramSync: spawnSync } = require('../scripts/lib/proc.cjs');
const { readShared } = require('../scripts/lib/files.cjs');
const schemas = require('../lib/schemas.js');

const EXIT = { ok: 0, error: 1, waiting: 2, parked: 3, elsewhere: 4, person: 5 };
const VERBS = ['ticket', 'take', 'lead', 'checkpoint', 'autopilot', 'merge', 'adopt', 'take-over', 'watch', 'run'];
/** The verbs that drive runs — the ones --detach can send to the background. */
const DRIVING = ['take', 'lead', 'checkpoint', 'autopilot', 'merge', 'adopt'];
const trackerMirror = require('./tracker-mirror.js');

const BOOL = new Set(['help', 'json', 'no-lead', 'no-interactive', 'detach', 'driven', 'follow', 'resume', 'pause', 'cancel', 'once', 'all', 'detail']);
/** A value when one follows (`ticket list --status backlog`), else a switch (`autopilot <id> --status`). */
const OPTIONAL = new Set(['status']);
const MULTI = new Set(['criteria', 'out-of-scope', 'depends-on']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class UsageError extends Error {}
/** A person's decision asked of something that is not one (no terminal, or an agent): refused, exit 5. */
class PersonError extends Error {}

function parse(argv) {
  const pos = []; const o = { criteria: [], 'out-of-scope': [], 'depends-on': [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    let [k, v] = a.slice(2).split(/=(.*)/s);
    if (BOOL.has(k)) { o[k] = v === undefined ? true : v !== 'false'; continue; }
    if (v === undefined && OPTIONAL.has(k) && (argv[i + 1] === undefined || argv[i + 1].startsWith('--'))) { o[k] = true; continue; }
    if (v === undefined) { v = argv[++i]; if (v === undefined) throw new UsageError(`--${k} needs a value`); }
    if (MULTI.has(k)) o[k].push(v); else o[k] = v;
  }
  return { pos, o };
}

function usage() {
  return `The company flow from a terminal.

  cohorte ticket list [--status S]            the project's tickets
  cohorte ticket show <id> [--detail]         a ticket and its feature (phase, checkpoint, stages); --detail: what there is to
                                              decide, what is proven, the questions, what failed on its PR, what it changed
  cohorte ticket log <id> [--follow]          what its stage does now, or did last
  cohorte ticket diff <id> <file>             what it changed in one file (the files: show --detail)
  cohorte ticket answer <id> --to REQUEST --answers JSON
                                              answers a stage's question ({"the question": "the answer"}); one of security,
                                              cost or what cannot be undone is typed at a terminal
  cohorte ticket ask "<need>" [--detach]      the product owner writes the ticket with you: it asks what it must know,
                                              then files it for CP0 (validate) — and in your tracker
  cohorte ticket ask --to RUN --note TEXT     your answer, or a change to the tickets it wrote: its next turn
  cohorte ticket ask --drop RUN               drop the conversation
  cohorte ticket create --title T [--body-file F | --need TEXT] [--type epic|feature|bug|tech] [--criteria C]…
        [--value V] [--out-of-scope X]… [--priority high|medium|low] [--size S|M|L|?] [--parent ID] [--depends-on ID]…
        [--requester NAME] [--key KEY] [--status validate]
                                              straight to the backlog;
                                              --status validate files it for the requester's CP0 (the PO's way);
                                              --key ORB-412: already an issue in the team's tracker — linked, not created there
  cohorte ticket move <id> <status>           validate→backlog|rejected is CP0; anything else moves the card
  cohorte ticket pull [--epic KEY]            the team's tracker into the local store (an epic and its tickets)
  cohorte ticket push <id>                    one ticket to the team's tracker (its key is kept)
  cohorte take <ticket> [--no-lead]           worktree + feature record (id = ticket id), the lead frames → CP1
                                              --no-lead: the calling session is the lead (/cohorte-plan in Claude Code);
                                              its CP1 approve then needs the spec it froze
  cohorte lead <ticket> --note TEXT           reply to the lead
  cohorte checkpoint <ticket> <action> [--note TEXT]
        CP1 approve | correct (= reply to the lead) | abandon   — approve freezes the spec, starts the autopilot
        CP2 continue | correct | reframe | abandon  (+ defer when the review is not converging, or on an item no stage
            can do; no continue on a security BLOCK)
        CP3 approve (ships: opens the PR) | correct | abandon
        correct and reframe need your words: --note, or asked for at a terminal
  cohorte autopilot <ticket>                  run build → review → fix → verify here, ask CP2/CP3 and questions here
  cohorte autopilot <ticket> --follow         attach to a detached drive: its log, and its questions asked here
  cohorte autopilot <ticket> --status         where it stands, what it waits for, the drive's last lines
  cohorte merge <ticket>                      merge the PR (gh) → journal → done
  cohorte adopt <spec-id>                     a spec from a plain session joins the flow (ticket linked or created)
  cohorte run <epic|ticket…> [--parallel N] [--detach]
                                              every ticket, in dependency order, N at a time (default 2): take → CP1 →
                                              autopilot → PR → merge; what waits on you is asked here, grouped
  cohorte run [<epic|ticket…>] --status       the run's plan and where each ticket stands
  cohorte run [<epic|ticket…>] --pause|--cancel|--resume   applied to every ticket of the run

  --project PATH       the project (default: the repo of the current folder; a worktree counts as its repo)
  --json               the result as JSON on stdout, tagged "schema": "cohorte.<name>/<major>" (progress goes to
                       stderr; a failure is a cohorte.error/1 document) — docs/reference/json.md
  --no-interactive     never ask, even on a terminal
  --detach             take|lead|checkpoint|autopilot|merge|adopt|run in the background: returns at once, prints where
                       to follow it; its questions wait for an answer from --follow
  cohorte take-over <ticket>                  clear a stuck lease (a hung or vanished driver) — typed at a terminal
  cohorte autopilot <ticket> --pause          stop at CP2 when the stage in flight ends (nothing is lost)
  cohorte autopilot <ticket> --cancel         stop the stage in flight now, rest at CP2
  cohorte autopilot <ticket> --resume         go on from that CP2 (CP2 continue; from a pipe, with --note), or
                                              withdraw a pause not applied yet
  cohorte watch [--all] [--interval MS] [--once] --json
                                              one NDJSON line per change — features, stages, checkpoints, tickets,
                                              what waits on a person — until stopped; writes nothing

  A person's decisions — ticket move (CP0), ticket create to the backlog, CP3 approve (ship), abandon,
  merge, take-over — are confirmed at a terminal (type yes); a pipe or an agent cannot.
  CP1 approve, CP2 continue|correct and lead replies may be relayed from a pipe with --note "<the developer's words>".
  An agent of a cohorte run (COHORTE_RUN_ID set) may only read: ticket list|show, autopilot --status.

  Exit: 0 nothing waits on you · 2 a checkpoint or the lead waits on you · 3 a question was parked (CP2)
        · 4 another process is driving this feature · 5 a person's decision, refused
          here (no terminal, or an agent) · 1 error`;
}

// ---------------------------------------------------------------------------------------------------------------
// The engine

function loadEngine() {
  const dist = path.join(__dirname, '..', 'engine', 'dist', 'src');
  if (!fs.existsSync(path.join(dist, 'engine.js'))) {
    throw new Error('the flow engine is not built in this checkout — run `npm run build:engine` here first (the published package ships it built)');
  }
  require('../lib/engine-build.js').assertFresh(path.join(__dirname, '..', 'engine')); // a checkout's stale build is refused
  return { engine: require(path.join(dist, 'engine.js')), tracker: require(path.join(dist, 'tracker.js')), history: require(path.join(dist, 'proc.js')),
    runsLib: require(path.join(dist, 'runs.js')) };
}

/** The main checkout of the repo `dir` is in — a feature worktree resolves to the project it belongs to. */
function repoOf(dir) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout.trim()) return dir;
  const common = r.stdout.trim();
  return path.basename(common) === '.git' ? path.resolve(path.dirname(common)) : dir; // (git prints forward slashes on Windows)
}

// ---------------------------------------------------------------------------------------------------------------
/** What the person types so that the next commands use another Claude profile (Windows: PowerShell, its default shell). */
const useProfile = (dir) => (process.platform === 'win32' ? `$env:CLAUDE_CONFIG_DIR = '${dir.replace(/'/g, "''")}'` : `export CLAUDE_CONFIG_DIR=${dir}`);

// The terminal: one line reader for the whole command (answers are read in order, from a TTY or a pipe)

function lineReader() {
  const queue = []; let waiter = null; let closed = false; let rl = null;
  const start = () => {
    if (rl) return;
    rl = require('readline').createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (l) => {
      if (process.platform === 'win32' && l.startsWith('\x1a')) { rl.close(); return; } // ^Z then Enter ends an input at a Windows console; Node hands it over as text
      if (waiter) { const w = waiter; waiter = null; w(l); } else queue.push(l);
    });
    rl.on('close', () => { closed = true; if (waiter) { const w = waiter; waiter = null; w(null); } });
  };
  return {
    /** The next line, or null at EOF — or when `cancel` resolves first (the line then goes to the next prompt). */
    next(cancel) {
      start();
      if (queue.length) return Promise.resolve(queue.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        const w = (l) => resolve(l);
        waiter = w;
        if (cancel) cancel.then((why) => { if (waiter === w) { waiter = null; resolve({ cancelled: why }); } });
      });
    },
    close() { if (rl) rl.close(); },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Driving: what a verb started, until the flow rests on a person

const money = (n) => (typeof n === 'number' ? ` · $${n.toFixed(2)}` : '');
const whatOf = (x) => (x.kind === 'question' ? (x.questions || []).map((q) => q.question).join(' · ') : `${x.tool}: ${x.summary || ''}`);
/** Resolves 'changed' once `cond()` holds (polled) — a prompt's cancel when the answer came from elsewhere. */
function until(cond, ms = 250) {
  return new Promise((resolve) => { const t = setInterval(() => { if (cond()) { clearInterval(t); resolve('changed'); } }, ms); t.unref(); });
}

/** The project's ticket provider name, read straight from its profile (a read stays a read). */
function providerKind(root) {
  try { const t = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'profile.json'), 'utf8')).tickets; return (t && typeof t.provider === 'string' && t.provider) || 'markdown'; } catch { return 'markdown'; }
}

/** Other Claude config folders (~/.claude*) that hold tickets or features of this project: a terminal on the wrong profile. Read only. */
function otherProfiles(globalDir, projectId) {
  const real = (d) => { try { return fs.realpathSync(d); } catch { return d; } };
  const holds = (d, kind, ext) => { try { return fs.readdirSync(path.join(d, 'cohorte-ui', kind, projectId)).some((f) => f.endsWith(ext)); } catch { return false; } };
  let dirs = [];
  try { dirs = fs.readdirSync(os.homedir()).filter((d) => d.startsWith('.claude')).map((d) => path.join(os.homedir(), d)); } catch { return []; }
  return dirs.filter((d) => real(d) !== real(globalDir) && (holds(d, 'tickets', '.md') || holds(d, 'features', '.json')));
}

/** The Jira project the tickets mirror to, when the provider is Jira: what a host checks a key against. */
function jiraOf(root) {
  if (providerKind(root) !== 'jira') return {};
  try { const j = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'profile.json'), 'utf8')).tickets.jira || {}; return { jira: { project: typeof j.project === 'string' ? j.project : null, site: typeof j.site === 'string' ? j.site : null } }; } catch { return {}; }
}

/** Every action a CP2 may take: which ones it does depends on why it is open (cp2Actions). */
const CP2_ACTIONS = ['continue', 'correct', 'defer', 'reframe', 'abandon'];
/** CP2's actions, by why it opened (COH-37): a security BLOCK takes no continue; a review not converging offers defer;
 *  an item no stage can do takes correct (once what was missing is given) or defer (left open until CP3) — `continue` is still
 *  taken from `cohorte checkpoint <id> continue`, and does what defer does, but it is not offered: its name does not say it. */
function cp2Actions(cp) {
  if (cp && cp.cause === 'security') return ['correct', 'reframe', 'abandon'];
  if (cp && cp.cause === 'not-converging') return ['defer', 'continue', 'correct', 'reframe', 'abandon'];
  if (cp && cp.cause === 'out-of-reach') return ['defer', 'correct', 'reframe', 'abandon'];
  return ['continue', 'correct', 'reframe', 'abandon'];
}

function restOf(f, flow) {
  if (!f) return { code: EXIT.ok, waiting: 'nothing' };
  const lost = flow && flow.lostDriver(f);
  if (lost) return { code: EXIT.waiting, waiting: 'lost', reason: `the process driving it (pid ${lost.pid}) died — cohorte autopilot ${f.id} resumes it` };
  if (f.pending && f.phase === 'shipping' && !(flow && flow.drivenElsewhere(f))) return { code: EXIT.waiting, waiting: 'lost', reason: `ship was approved at CP3 and did not finish — cohorte autopilot ${f.id} resumes it (no new CP3)` };
  // a merge decided in a terminal that detached, never started: said, as the approved ship above (not a silent `merging`)
  if (f.pending && f.phase === 'merging' && !(flow && flow.drivenElsewhere(f))) return { code: EXIT.waiting, waiting: 'lost', reason: `the merge was decided and did not start — cohorte autopilot ${f.id} starts it` };
  if (f.pending && f.phase === 'freezing' && !(flow && flow.drivenElsewhere(f))) return { code: EXIT.waiting, waiting: 'lost', reason: `the plan was approved and the lead was not asked to freeze it yet — cohorte autopilot ${f.id} asks it` };
  if (f.pending && f.phase === 'framing' && !(flow && flow.drivenElsewhere(f))) return { code: EXIT.waiting, waiting: 'lost', reason: `the lead was not asked to re-frame yet — cohorte autopilot ${f.id} asks it` };
  if (!f.checkpoint && f.waiting) return { code: EXIT.waiting, waiting: 'question', reason: `${f.waiting.stage} asks: ${f.waiting.what} — answer it with: cohorte autopilot ${f.id} --follow`, question: f.waiting };
  if (f.checkpoint) return { code: EXIT.waiting, waiting: f.checkpoint.kind, reason: f.checkpoint.reason, ...(f.checkpoint.answerAt ? { answerAt: f.checkpoint.answerAt } : {}) };
  if (f.phase === 'framing' && f.sessionLead) return { code: EXIT.ok, waiting: 'framing', reason: `framed in your Claude Code session, in ${f.worktree}` };
  if (f.phase === 'framing') {
    const asks = (f.questions || []).filter((k) => k.stage === 'lead' && !k.answers).flatMap((k) => k.questions.map((q) => q.question));
    const message = flow && flow.leadMessage(f); // what it last said, whole: a host shows the conversation from it
    return { code: EXIT.waiting, waiting: 'lead', reason: f.error || (asks.length ? `the lead asks: ${asks.join(' · ')}` : 'the lead waits for your reply'), ...(message ? { message } : {}) };
  }
  if (f.phase === 'failed') return { code: EXIT.error, waiting: 'failed', reason: f.error || 'failed' };
  // its checks are red and no fix is cohorte's to start (a job cancelled or timed out, a commit pushed from elsewhere): said
  if (f.phase === 'pr' && f.pr && f.pr.checks === 'failure' && f.warning) return { code: EXIT.ok, waiting: 'pr', reason: f.warning };
  return { code: EXIT.ok, waiting: f.phase };
}

async function drive(ctx, id, { mode }) {
  const { eng, p, out, ask } = ctx;
  const { flow, runs } = eng;
  const seenStages = new Map(); const seenDecisions = new Set(); const cursors = new Map();
  const f0 = flow.features.get(p.id, id);
  for (const s of f0?.stages || []) if (s.status !== 'running') seenStages.set(s.runId, s.status); // the one the verb just started is announced
  for (const d of f0?.decisions || []) seenDecisions.add(d.id);
  // a conversation already under way (a reply just sent) prints from here on, not its earlier turns
  for (const r of runs.runs.values()) if (r.projectId === p.id && r.meta.featureId === id) cursors.set(r.id, r.dropped + r.events.length);
  let kicked = false; let prChecked = false; let resumed = false; let followed = false;
  const announced = new Set();

  const report = (f) => {
    for (const s of f.stages) {
      const was = seenStages.get(s.runId);
      if (was === s.status) continue;
      seenStages.set(s.runId, s.status);
      if (s.status === 'running') out.line(`▶ ${s.stage} · ${s.model}${s.note ? ` · ${s.note}` : ''}`);
      else out.line(`${s.status === 'done' ? '✓' : '✗'} ${s.stage} · ${s.status}${money(s.costUsd)}${s.status !== 'done' && s.note ? ` · ${s.note}` : ''}`);
    }
    for (const d of f.decisions) {
      if (seenDecisions.has(d.id)) continue;
      seenDecisions.add(d.id);
      out.line(`  ${d.by === 'decider' ? 'decider' : 'you'}: ${d.question} → ${d.chosen}${d.source && d.source.kind !== 'none' ? ` (${d.source.kind}${d.source.ref ? ` ${d.source.ref}` : ''})` : ''}`);
    }
    // the lead's conversation: its words are the point — streamed as they come
    for (const r of runs.runs.values()) {
      if (r.projectId !== p.id || r.meta.featureId !== id || r.meta.role === 'stage' || !r.child) continue;
      const total = r.dropped + r.events.length;
      const from = cursors.has(r.id) ? cursors.get(r.id) : (r.status === 'running' ? r.dropped : total);
      for (const e of r.events.slice(Math.max(0, from - r.dropped))) if (e.kind === 'text' && !e.sub) out.say(r.meta.role, e.text);
      cursors.set(r.id, total);
    }
  };

  for (;;) {
    const f = flow.features.get(p.id, id);
    if (!f) return { code: EXIT.error, waiting: 'nothing', reason: 'no feature for this ticket' };
    report(f);

    // what a run of ours parked on a person (the decider already passed on it)
    const asked = [];
    for (const r of runs.runs.values()) {
      if (r.projectId !== p.id || r.meta.featureId !== id || !r.child || r.status !== 'running') continue;
      for (const x of r.pending.values()) if (!x.deciding) asked.push([r, x]);
    }
    // detached: no terminal — and a permission, a ship-stage question or a security/irreversible/cost one is never
    // answered from elsewhere (runs.ts remoteAnswerable): stop safely, as with no terminal
    // COH-58: …but a tool the gate does not see (a Read outside the project) is refused, and the run goes on
    const refused = ctx.driven ? asked.filter(([r, x]) => flow.denyInBackground(r, x)) : [];
    if (refused.length) { for (const [r, x] of refused) out.line(`  refused in the background (${r.meta.stage || r.meta.role}): ${whatOf(x)}`); continue; }
    const perm = ctx.driven ? asked.find(([r, x]) => !ctx.remoteAnswerable(r, x)) : null;
    if (perm) {
      const [r, x] = perm;
      if (r.meta.role === 'lead' && x.kind === 'question') { // kept on the feature: the developer's reply answers it
        const reason = `the lead asks: ${whatOf(x)} — answer it with: cohorte lead ${id} --note "…"`;
        out.line(`? ${reason}`);
        await flow.park(p.id, id, reason);
        return { code: EXIT.parked, waiting: 'question', reason, question: x.questions };
      }
      const reason = x.kind === 'permission'
        ? `${r.meta.stage || r.meta.role} asks to run ${whatOf(x)} — a permission is answered only where its run runs: run \`cohorte autopilot ${id}\` in a terminal`
        : `${r.meta.stage || r.meta.role} asks: ${whatOf(x)} — a ${(x.questions || [])[0]?.header || 'ship'} question is answered only at the terminal that runs it: run \`cohorte autopilot ${id}\` in a terminal`;
      out.line(`! ${reason}`);
      await flow.park(p.id, id, reason, { answerAt: 'terminal' });
      return { code: EXIT.parked, waiting: 'question', reason, answerAt: 'terminal' };
    }
    // 1.5.4: the question it said it waits on was answered (or its run ended): no longer waiting on anyone
    if (f.waiting && !asked.some(([, x]) => x.requestId === f.waiting.requestId)) flow.noteWaiting(p.id, id, null);
    if (asked.length && ctx.driven) {
      // detached: nobody types here — the question waits on disk for `--follow`
      for (const [r, x] of asked) {
        if (announced.has(x.requestId)) continue;
        announced.add(x.requestId);
        flow.noteWaiting(p.id, id, { runId: r.id, requestId: x.requestId, stage: r.meta.stage || r.meta.role, what: whatOf(x), at: new Date(x.at || Date.now()).toISOString() });
        out.line(`? waiting for an answer (${r.meta.stage || r.meta.role}): ${whatOf(x)} — answer it with: cohorte autopilot ${id} --follow`);
      }
    } else if (asked.length) {
      const [r, x] = asked[0];
      const what = whatOf(x);
      // COH-41: a ship question with nobody to type here — the approved ship goes on in a detached drive, whose
      // question waits for \`cohorte autopilot <id> --follow\` (never a CP2, never a new CP3)
      const shipHandOff = async (why) => {
        if (r.meta.stage !== 'ship' || !ctx.handOff || !ctx.remoteAnswerable(r, x)) return null;
        const g = await flow.park(p.id, id, why);
        if (!(g.phase === 'shipping' && g.pending)) return null;
        try { await ctx.handOff(id); } catch (e) { out.line(`  ${e.message}`); }
        const reason = `ship asks: ${what} — answer it with: cohorte autopilot ${id} --follow`;
        out.line(`? ${reason}`);
        return { code: EXIT.parked, waiting: 'question', reason, question: x.kind === 'question' ? x.questions : what };
      };
      if (!ask.interactive) {
        const handed = await shipHandOff('ship asked a question with no terminal to answer it');
        if (handed) return handed;
        const reason = `a question waits for you (${r.meta.stage || r.meta.role}): ${what} — ${r.meta.role === 'lead' ? `answer it with \`cohorte lead ${id} --note "…"\`` : `run \`cohorte autopilot ${id}\` in a terminal to answer it`}`;
        // a question only a terminal may answer (security/irreversible/cost/ship, a permission) says so in a field
        const atTerminal = !ctx.remoteAnswerable(r, x) ? { answerAt: 'terminal' } : {};
        await flow.park(p.id, id, reason, atTerminal);
        return { code: EXIT.parked, waiting: 'question', reason, question: x.kind === 'question' ? x.questions : what, ...atTerminal };
      }
      const a = await ask.pending(r, x, until(() => !r.pending.has(x.requestId)));
      if (a && a.cancelled) { out.line('  (answered elsewhere)'); continue; }
      if (a === null) { // stdin ran out mid-question: same as no terminal
        const handed = await shipHandOff('the terminal closed while ship asked a question');
        if (handed) return handed;
        const reason = `a question was left unanswered (${r.meta.stage || r.meta.role}): ${what}`;
        await flow.park(p.id, id, reason);
        return { code: EXIT.parked, waiting: 'question', reason };
      }
      runs.respond(r, x.requestId, a.behavior, a.answers, 'human');
      continue;
    }

    if (flow.active(p.id, id)) { await sleep(80); continue; }

    // nothing of ours in flight: where does it rest?
    // audit elsewhere-null-driver-crash: who holds it is what the lease says — a poll of its PR, a sync after a
    // sibling's merge hold the lease without ever being the record's `driver` (null then, or a stale entry)
    if (flow.drivenElsewhere(f)) { const h = flow.leases.holder(p.id, id); return { code: EXIT.elsewhere, waiting: 'elsewhere', reason: `driven by another process (pid ${(h || f.driver || {}).pid ?? '?'})` }; }
    // cohorte was updated under this detached drive: the stage that just ended was the last one this process starts —
    // the next one is a fresh drive's (ctx.succeed), of the version now installed. When that version does not start
    // it, this drive goes on.
    const up = ctx.yielded ? ctx.yielded() : null;
    if (up && f.phase === 'autopilot' && !f.checkpoint) {
      const handed = await ctx.succeed(id, up);
      if (handed) return handed;
      kicked = false;
      continue;
    }
    if (mode === 'autopilot') {
      // a sibling merged while it rested: this drive takes the default branch (a re-review, a conflict fix run here)
      if (f.baseStale && !followed && ['cp2', 'cp3', 'pr'].includes(f.phase)) { followed = true; try { flow.followBase(p.id, id); } catch (e) { out.line(`  ${e.message}`); } continue; }
      if (f.pending && !resumed) { resumed = true; flow.resume(p.id, id); continue; } // checked against the person's decision on file
      if (f.phase === 'autopilot' && !kicked) { kicked = true; await flow.advance(flow.project(p.id), f); continue; }
      // at its PR — or at the CP2 its red checks opened, which closes by itself once they are green again: read it now.
      // Red on a job that failed: the fix round starts here, or its CP2 opens (engine/src/prchecks.ts)
      if (flow.constructor.atPR(f) && !prChecked) { prChecked = true; await flow.checkPR(p.id, id); continue; }
      if (f.checkpoint && ask.interactive) {
        const c = await ask.checkpoint(f);
        if (c === null) return restOf(flow.features.get(p.id, id), flow);
        if (c.cancelled) { out.line(`  (answered elsewhere — the feature is now ${flow.features.get(p.id, id).phase})`); kicked = false; continue; }
        try { flow.checkpoint(p.id, id, { action: c.action, text: c.text }); } catch (e) { out.line(`  ${e.message}`); }
        kicked = false; prChecked = false;
        continue;
      }
    }
    return restOf(f, flow);
  }
}

function asker(reader, out, interactive, flow, p) {
  const prompt = (text) => out.prompt(text);
  return {
    interactive,
    /** A parked question or permission ask, asked here. {cancelled} when `cancel` resolves first (answered elsewhere). */
    async pending(r, x, cancel, memo = null, words = []) {
      if (x.kind === 'permission') {
        prompt(`\n? ${r.meta.stage || r.meta.role} asks to run ${x.tool}: ${x.summary || ''}${x.reason ? `\n  (${x.reason})` : ''}\n  allow? [y/N] `);
        const l = await reader.next(cancel);
        if (l === null) return null;
        if (typeof l === 'object') return l;
        return { behavior: /^y(es)?$/i.test(l.trim()) ? 'allow' : 'deny', answers: {} };
      }
      // 1.5.4: several questions in one batch — numbered, each answer acknowledged, and (with a memo: --follow) kept
      // across re-runs, so only the unanswered ones are asked again
      const qs = x.questions || [];
      const n = qs.length;
      const answers = { ...((memo && memo.get()) || {}) };
      const stage = r.meta.stage || r.meta.role;
      if (n > 1) prompt(`\n${n} questions from ${stage}${Object.keys(answers).length ? ` — ${qs.filter((q) => q.question in answers).length} already answered` : ''}\n`);
      for (const [i, q] of qs.entries()) {
        if (q.question in answers) continue;
        const k = n > 1 ? ` ${i + 1}/${n}` : '';
        prompt(`\n?${k} [${stage}] ${q.header ? `${q.header} · ` : ''}${q.question}\n`
          + q.options.map((o, i) => `  ${i + 1}) ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n')
          + (x.advice ? `\n  the decider would pick: ${x.advice.choice || '(nothing)'} — handed to you: ${x.advice.escalated}` : '')
          + `\n  answer [1-${q.options.length}${q.multiSelect ? ', comma-separated' : ''}, or your own words]: `);
        // audit cli-typeahead-answers: an empty line is not an answer — Enter pressed while the stage ran is read
        // here the instant the question is printed, and was sent to the agent as the answer "" (allowed). Asked again,
        // as a checkpoint is
        let picks;
        for (;;) {
          const l = await reader.next(cancel);
          if (l === null) return null;
          if (typeof l === 'object') return l;
          // a word that is not an answer (the checkpoint's action, `later`) — unless the question offers it
          const w = l.trim().toLowerCase();
          if (words.includes(w) && !q.options.some((o) => o.label.trim().toLowerCase() === w)) return { word: w };
          picks = l.split(q.multiSelect ? ',' : /$^/).map((s) => s.trim()).filter(Boolean)
            .map((s) => (/^\d+$/.test(s) && q.options[Number(s) - 1] ? q.options[Number(s) - 1].label : s));
          if (picks.length) break;
          prompt(`  an answer is needed [1-${q.options.length}${q.multiSelect ? ', comma-separated' : ''}, or your own words]: `);
        }
        answers[q.question] = q.multiSelect ? picks : picks[0];
        if (memo) memo.set(answers);
        if (n > 1) prompt(`  recorded ${i + 1}/${n}${i + 1 < n ? '' : ' — sent'}\n`);
      }
      return { behavior: 'allow', answers };
    },
    /**
     * The questions a stopped stage left on the feature, asked here with their options; each answer is recorded and
     * applied when the stage resumes. Only a person at a terminal gets here. `later` leaves one open. An action of the
     * checkpoint typed alone is the checkpoint's, never an answer the decider learns from: {action}, the questions stay
     * open (`lead`: no checkpoint follows here, so where it is given is said). False: the terminal ended first.
     */
    async kept(id, { lead = false } = {}) {
      const left = () => ((flow.features.get(p.id, id) || {}).questions || []).filter((k) => !k.answers && (lead || k.stage !== 'lead'));
      const atCp2 = ((flow.features.get(p.id, id) || {}).checkpoint || {}).kind === 'cp2';
      for (const k of left()) {
        let over = false;
        const elsewhere = (async () => { while (!over) { if (!left().some((y) => y.requestId === k.requestId)) return 'changed'; await sleep(300); } return null; })();
        const a = await this.pending({ meta: { stage: k.stage } }, { kind: 'question', requestId: k.requestId, questions: k.questions }, elsewhere, null, ['later', ...(atCp2 ? CP2_ACTIONS : [])]);
        over = true;
        if (!a) return false;
        if (a.cancelled) { out.line('  (answered elsewhere)'); continue; }
        if (a.word === 'later') { out.line('  left open — asked again next time'); continue; }
        if (a.word && lead) { out.line(`  "${a.word}" is the checkpoint's, not an answer: cohorte checkpoint ${id} ${a.word} — the question stays open`); return true; }
        if (a.word) return { action: a.word };
        flow.answerKept(p.id, id, k.requestId, Object.fromEntries(Object.entries(a.answers).map(([q, v]) => [q, Array.isArray(v) ? v.join(', ') : String(v)])));
        out.line('  recorded — applied when the stage resumes');
      }
      return true;
    },
    /** The open checkpoint, asked here; resolves {cancelled} when it is answered elsewhere meanwhile. */
    async checkpoint(f) {
      const cp = f.checkpoint;
      // what the stopped stage asked comes first: the checkpoint is only there because nobody could answer it, and
      // `continue` typed over it sent the stage on without the answer
      const kept = cp.kind !== 'cp2' || (await this.kept(f.id));
      if (!kept) return null;
      const actions = cp.kind === 'cp1' ? ['approve', 'correct', 'abandon'] : cp.kind === 'cp2' ? cp2Actions(cp) : ['approve', 'correct', 'abandon'];
      const lines = [`\n■ ${cp.kind.toUpperCase()} · ${cp.reason}`];
      if (cp.kind === 'cp2' && cp.cause === 'security') lines.push('  continue does not clear a security finding: correct it, or abandon');
      if (cp.kind === 'cp2' && cp.cause === 'not-converging') lines.push('  defer: the open findings are parked (Deferred), then verify and CP3 — where each may become a ticket');
      if (cp.kind === 'cp2' && cp.cause === 'out-of-reach') lines.push('  correct: once you gave what is missing, a fix run tries it again (say what you gave) · defer: it stays open, listed at CP3 — the rest goes on');
      if (cp.kind === 'cp2' && cp.cause === 'not-ready') lines.push('  correct: the lead completes the spec with your note · continue: the readiness check runs again');
      if (cp.kind === 'cp2' && cp.cause === 'pr-checks') lines.push('  continue: a fix round repairs what failed, is reviewed and verified, then pushed to the same PR (no new CP3 while it stays a small repair of the PR\'s own files) · correct: the same with your note, approved again at CP3');
      if (cp.kind === 'cp2' && cp.cause === 'conflict') lines.push('  correct: a fix stage resolves the conflict markers (your note joins its brief) · continue: once you resolved them yourself');
      if (cp.kind === 'cp1' && f.plan) {
        lines.push(`  plan: ${f.plan.summary}`, ...f.plan.criteria.map((c) => `    ${c.id} ${c.text}`));
        // COH-69: the lead's consistency check — what it could not settle, or one line saying it held
        const co = f.plan.coherence;
        if (co && co.length) lines.push('  to look at before approving:', ...co.map((x) => `    · ${x}`));
        else if (co) lines.push('  consistency checked');
        // audit PLAN-QUESTIONS-NOT-HONOURED: what approving accepts — the assumptions made on the developer's behalf
        // (theirs to veto), the risks, and the questions the lead still asks. The screen shows them; this prompt did not
        const more = (title, list) => { if (Array.isArray(list) && list.length) lines.push(`  ${title}:`, ...list.map((x) => `    · ${x}`)); };
        more('assumed on your behalf (correct to veto one)', f.plan.assumptions);
        more('risks', f.plan.risks);
        more('still asked by the lead (approving leaves them open)', f.plan.questions);
      }
      if (cp.kind === 'cp3') {
        const by = require(path.join(__dirname, '..', 'engine', 'dist', 'src', 'decide.js')).toSignOff(f.decisions);
        if (by.length) lines.push('  decided on your behalf (shipping confirms them):', ...by.map((d) => `    ${d.question} → ${d.chosen}${d.by === 'remote' ? ' (answered from elsewhere)' : ''}`));
        // COH-37: what the review deferred — each may become a ticket (cohorte ticket create --type tech) before it ships
        try {
          const { parseReviewReport } = require(path.join(__dirname, '..', 'engine', 'dist', 'src', 'findings.js'));
          const rr = f.worktree ? parseReviewReport(fs.readFileSync(path.join(f.worktree, 'specs', 'reports', `${f.id}.md`), 'utf8')) : null;
          if (rr && rr.deferred.length) lines.push(`  deferred by the review (${rr.deferred.length}) — turn one into a ticket with cohorte ticket create --type tech --title …:`, ...rr.deferred.slice(0, 10).map((d) => `    ${d.severity} ${d.file ? `${d.file}${d.line ? `:${d.line}` : ''} ` : ''}${d.problem}`));
        } catch { /* no report: nothing deferred to show */ }
      }
      const typed = kept.action && actions.includes(kept.action) ? kept.action : null; // at the question's prompt
      if (kept.action) lines.push(typed ? `  you typed ${typed} at the question, which stays open — Enter takes it, or type an action:` : `  ${kept.action} is not offered here; the question stays open`);
      lines.push(`  ${actions.join(' | ')} [note]: `);
      prompt(lines.join('\n'));
      const stamp = `${cp.kind}|${cp.openedAt}`;
      let stop = false;
      const elsewhere = (async () => {
        while (!stop) {
          await sleep(300);
          const g = flow.features.get(p.id, f.id);
          if (!g || `${g.checkpoint?.kind}|${g.checkpoint?.openedAt}` !== stamp) return 'changed';
        }
        return null;
      })();
      for (;;) {
        const l = await reader.next(elsewhere);
        if (l === null) { stop = true; return null; }
        if (typeof l === 'object') { stop = true; return l; }
        const m = l.trim().match(/^(\S+)\s*([\s\S]*)$/);
        let action = m ? m[1].toLowerCase() : typed;
        if (action && !actions.includes(action)) { prompt(`  one of: ${actions.join(', ')} — `); continue; }
        if (!action) { prompt(`  one of: ${actions.join(', ')} — `); continue; }
        if (cp.kind === 'cp1' && action === 'correct') action = 'reply';
        stop = true;
        return { action, text: (m && m[2]) || '' };
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The verbs

function ticketLine(t, f) {
  return `${t.id.padEnd(32)} ${t.status.padEnd(10)} ${t.type.padEnd(7)} ${t.title}${f ? `  [${f.phase}${f.checkpoint ? ` · ${f.checkpoint.kind}` : ''}]` : ''}`;
}

/** Text an agent or a CI job wrote, safe on a terminal line. */
// eslint-disable-next-line no-control-regex
const plain = (s) => String(s == null ? '' : s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

/** What there is to see of a ticket (ticket-view.js), over the engine of this verb. */
function viewOf(eng, runsLib) {
  const { createView, logOf } = require('./ticket-view.js');
  return { logOf, view: createView({ eyes: eng, runsLib, whatOf, lib: (n) => require(path.join(__dirname, '..', 'engine', 'dist', 'src', `${n}.js`)) }) };
}

/** `--answers`: one answer to each question asked, and to nothing else. */
function answersOf(text, questions) {
  let v = null;
  try { v = JSON.parse(text); } catch { /* said below */ }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new UsageError('--answers is a JSON object: {"the question": "the answer"}');
  const out = {};
  for (const q of questions) {
    const a = Object.hasOwn(v, q.question) ? v[q.question] : null;
    const said = (Array.isArray(a) ? a : [a]).filter((x) => typeof x === 'string' && x.trim()).join(', ').trim();
    if (!said) throw new UsageError(`--answers says nothing to: ${q.question}`);
    out[q.question] = said;
  }
  const extra = Object.keys(v).find((k) => !Object.hasOwn(out, k));
  if (extra !== undefined) throw new UsageError(`--answers has a question that is not asked: ${extra}`);
  return out;
}

function detailText(d) {
  const lines = []; const add = (title, xs) => { if (xs.length) lines.push('', `${title}:`, ...xs.map((x) => `  ${plain(x)}`)); };
  add('To answer', d.questions.flatMap((a) => a.questions.map((q) => `? (${a.stage}) ${q.question}`)));
  const v = d.decide;
  if (v) {
    add('To decide', [...v.points.map((x) => `${x.what}${x.needs ? ` — needs: ${x.needs}` : ''}`), ...v.items.map((x) => `${x.item} — ${x.why}${x.needs ? ` — needs: ${x.needs}` : ''}`)]);
    if (v.unread) add('Criteria', [`unknown: ${v.unread}`]);
    else { add('Not proven', v.unproven.map((x) => `${x.text} — ${x.why}`)); if (v.proven.n) add('Proven', [`${v.proven.n} of ${v.criteria.total} criteria${v.proven.by.length ? `, by ${v.proven.by.join(', ')}` : ''}`]); }
    add('Decided on your behalf', v.decided.choices.map((x) => `${x.question} → ${x.chosen}`));
  }
  if (d.red) add(`What failed on PR #${d.red.pr}`, [...d.red.failed.flatMap((x) => [x.name, ...(x.errors.length ? x.errors : [x.why]).map((e) => `  ${e}`)]), ...(d.red.note ? [d.red.note] : [])]);
  add('Findings of the review', d.findings.map((x) => `${x.severity} ${x.where} ${x.problem}`));
  add('Left aside by the review', d.deferred.map((x) => `${x.severity} ${x.where} ${x.problem}`));
  if (d.changes) add('Changes', d.changes.error ? [d.changes.error] : d.changes.groups.flatMap((g) => [`${g.name} +${g.plus} -${g.minus}`, ...g.files.map((x) => `  ${x.path} ${x.binary ? 'binary' : `+${x.plus} -${x.minus}`}`)]));
  return lines.join('\n');
}

/** What the stage says, now or last; `--follow`: again at each change, one JSON document a line, until stopped. */
async function ticketLog({ id, p, eng, runsLib, o, out, json }) {
  const { view, logOf } = viewOf(eng, runsLib);
  const read = () => {
    const f = eng.flow.features.get(p.id, id); const run = f ? view.runOf(f) : null;
    return { ticket: id, run: run ? { id: run.id, stage: run.meta.stage || run.meta.role || null, running: run.status === 'running' } : null, lines: run ? logOf(run, f.worktree) : [] };
  };
  const text = (l) => `${l.kind === 'text' ? '' : `${l.kind}: `}${plain(l.text)}`;
  let now = read();
  if (!o.follow) return out.result('ticket-log', now, now.lines.length ? now.lines.map(text).join('\n') : 'nothing ran yet');
  process.stdout.on('error', () => process.exit(0)); // the reader went away
  let stop = false; const bye = () => { stop = true; };
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
  const interval = Math.max(200, Number(o.interval) || 1000);
  let was = ''; let shown = [];
  while (!stop) {
    const doc = JSON.stringify(schemas.tag('ticket-log', now));
    if (doc !== was) {
      was = doc;
      if (json) process.stdout.write(`${doc}\n`);
      else {
        // the log is a window that slides: what is new follows the longest end of the last one it still starts with
        const cur = now.lines.map(text); let k = Math.min(shown.length, cur.length);
        while (k > 0 && !shown.slice(-k).every((l, i) => l === cur[i])) k -= 1;
        for (const l of cur.slice(k)) console.log(l);
        shown = cur;
      }
    }
    await sleep(interval);
    if (!stop) now = read();
  }
}

function ticketText(t, f) {
  const L = [`${t.id} — ${t.title}`, `  ${t.status} · ${t.type} · priority ${t.priority} · size ${t.size}${t.requester ? ` · ${t.requester}` : ''}${t.pr ? ` · PR ${t.pr}` : ''}`];
  if (t.need) L.push('', '  Need:', ...t.need.split('\n').map((x) => `    ${x}`));
  if (t.criteria.length) L.push('', '  Acceptance criteria:', ...t.criteria.map((c, i) => `    C${i + 1} ${c}`));
  if ((t.dependsOn || []).length) L.push('', `  Depends on: ${t.dependsOn.join(', ')}`);
  if (f) {
    L.push('', `  Feature: ${f.phase}${f.checkpoint ? ` · ${f.checkpoint.kind.toUpperCase()}: ${f.checkpoint.reason}` : ''}${f.worktree ? ` · ${f.worktree}` : ''}`);
    if (f.driver) L.push(`  driven by ${f.driver.by} (pid ${f.driver.pid})`);
    if (f.integrity) L.push(`  ! ${f.integrity.reason} — nothing automatic runs on it until you act (a checkpoint, or cohorte take-over ${f.id})`);
    for (const s of f.stages) L.push(`    ${s.stage.padEnd(10)} ${s.status.padEnd(8)} ${s.model}${money(s.costUsd)}`);
    if (f.error) L.push(`  error: ${f.error}`);
  }
  return L.join('\n');
}

const NEXT = {
  cp1: (id) => `cohorte checkpoint ${id} approve   (or correct --note "…", abandon)`,
  lost: (id) => `cohorte autopilot ${id}   (its driver died: this opens CP2 — continue resumes it)`,
  cp2: (id, cp) => cp && cp.cause === 'security' ? `cohorte checkpoint ${id} correct --note "…"   (or abandon — continue does not clear a security finding)`
    : cp && cp.cause === 'not-converging' ? `cohorte checkpoint ${id} defer   (or abandon, correct, continue)`
      : cp && cp.cause === 'out-of-reach' ? `cohorte checkpoint ${id} correct --note "…"   (once you gave what is missing — or defer: it stays open until CP3)`
      : cp && cp.cause === 'pr-checks' ? `cohorte checkpoint ${id} continue   (the fix round, pushed to the same PR — or correct --note "…", abandon; cohorte autopilot ${id} asks it at a terminal)`
      : `cohorte autopilot ${id}   (or cohorte checkpoint ${id} continue|correct|reframe|abandon)`,
  cp3: (id) => `cohorte checkpoint ${id} approve   (ships: opens the PR — or correct --note "…", abandon)`,
  lead: (id) => `cohorte lead ${id} --note "…"`,
  question: (id) => `cohorte autopilot ${id}   (in a terminal, to answer it)`,
  pr: (id) => `merge the PR, or: cohorte merge ${id}   (then cohorte autopilot ${id} picks the merge up)`,
  framing: (id) => `once the developer approves the frozen spec: cohorte checkpoint ${id} approve --detach`,
  elsewhere: (id) => `cohorte autopilot ${id} --follow`,
};

async function run(argv, globalDir) {
  const { pos, o } = parse(argv);
  let verb = pos.shift();
  if (!verb || o.help) { console.log(usage()); return EXIT.ok; }
  const json = o.json === true;
  const driven = o.driven === true; // the background half of --detach
  // a person at a terminal: stdin is a TTY (a pipe, an agent's Bash call, a detached drive are not)
  const tty = !driven && !!process.stdin.isTTY;
  const interactive = tty && !o['no-interactive'];
  const readOnly = (verb === 'ticket' && ['list', 'show', 'log', 'diff', undefined].includes(pos[0])) || (verb === 'autopilot' && o.status === true) || verb === 'watch' || (verb === 'run' && o.status === true);
  if ('COHORTE_RUN_ID' in process.env && !readOnly) {
    throw new PersonError(`cohorte ${verb} is not available to an agent of a cohorte run (run ${process.env.COHORTE_RUN_ID || '?'}) — moving the flow is the developer's: say what you need in your answer instead`);
  }
  const err = (s) => process.stderr.write(`${s}\n`);
  const out = {
    line: (s) => (json ? err(s) : console.log(s)),
    say: (who, text) => (json ? err : console.log)(`\n${who}: ${text.trim().replace(/\n/g, '\n  ')}\n`),
    prompt: (s) => (json ? process.stderr : process.stdout).write(s),
    /** The verb's result: its JSON (tagged with its versioned schema, lib/schemas.js) under --json, else the human text. */
    result: (name, obj, human) => { if (json) console.log(JSON.stringify(schemas.tag(name, obj), null, 2)); else if (human) console.log(human); },
  };

  const { engine, tracker, history, runsLib } = loadEngine();
  const registry = require('../lib/registry.js');
  // a read (ticket list|show, autopilot --status) builds an observer's engine: it recovers, migrates and registers nothing
  const eng = engine.createEngine({ globalDir, by: 'cli', readOnly });
  const { flow } = eng;
  // the env can be scrubbed (`env -u`): the ancestry cannot — a cohorte run's `claude` among our ancestors is a run
  if (!readOnly && !driven) {
    const live = [...eng.runs.runs.values()].filter((r) => r.status === 'running' && r.childPid);
    const up = live.length ? history.ancestors() : [];
    const run = live.find((r) => up.some((a) => a.pid === r.childPid && (a.start == null || r.childStart == null || Math.abs(a.start - r.childStart) <= 5)));
    if (run) throw new PersonError(`cohorte ${verb} is not available inside a cohorte run (run ${run.id}, ${run.command}) — moving the flow is the developer's`);
  }
  const reader = lineReader();
  const typed = `cohorte ${argv.filter((a) => a !== '--json' && a !== '--driven').join(' ')}`;
  /**
   * A person's decision: typed `yes` at a terminal; a pipe, an agent or a background drive is refused (with the command
   * to type). With --detach, the terminal applies the decision itself, then hands only what follows to the background.
   */
  const confirm = async (what) => {
    // a background drive has no authority at all: the terminal that detached it took the person's decision itself
    if (driven) throw new PersonError(`${what} is a person's decision — a background drive never takes one`);
    if (!tty) throw new PersonError(`${what} is a person's decision — type it yourself in a terminal:\n  ${typed}`);
    out.prompt(`${what} — type yes to confirm: `);
    const l = await reader.next();
    if (!l || l.trim().toLowerCase() !== 'yes') throw new PersonError('not confirmed — nothing was done');
  };
  /** The words an action needs, asked at the terminal when --note did not bring them — before the `yes`, if it takes one. */
  const words = async (question) => {
    out.prompt(`${question} `);
    const l = await reader.next();
    if (!l || !l.trim()) throw new PersonError('nothing typed — nothing was changed');
    return l.trim();
  };
  if (verb === 'watch' && o.all) return watch({ o, eng, out, projects: registry.load(globalDir), json });
  const root = repoOf(path.resolve(o.project || process.cwd()));
  // idempotent; refuses a repo without cohorte. A read does not register the project: it reads it as it is
  const p = readOnly ? (() => { const r = registry.resolve(globalDir, root); return r.registered ? r.project : flow.remember(r.project); })()
    : registry.add(globalDir, root).project;
  const ask = asker(reader, out, interactive, flow, p);
  const ctx = { eng, p, out, ask, driven, remoteAnswerable: runsLib.remoteAnswerable };
  // 1.5.4: a detached drive — nobody answers a permission: the gate denies (with a reason the agent follows) instead of asking
  if (driven) eng.runs.detached = { denyDir: path.join(eng.dataDir, 'denied') };
  // COH-41: an approved ship whose question nobody can answer here goes on in the background (its question: --follow)
  ctx.handOff = driven ? null : (id) => detach({ args: ['autopilot', id], id, p, eng, out: { ...out, result: () => {} }, drives: path.join(eng.dataDir, 'drives', p.id), history });
  const drives = path.join(eng.dataDir, 'drives', p.id);
  // audit sibling-stage-orphaned: this process drives one ticket and exits. When that ticket merges, an open sibling's
  // re-review (or conflict fix) is not started here, where it would die with us: it goes to a background drive of its own
  if (!readOnly) flow.handOff = (projectId, sid) => {
    if (projectId !== p.id) return;
    detach({ args: ['autopilot', sid], id: sid, p, eng, out: { ...out, line: () => {}, result: () => {} }, drives, history })
      .catch((e) => out.line(`${sid}: not handed to a background drive (${e.message}) — it takes the default branch before its next stage`));
    out.line(`${sid}: follows the merge in the background — cohorte autopilot ${sid} --follow`);
  };

  /**
   * A decision that moves a ticket of a `cohorte run` whose orchestrator is gone — and not because the person stopped
   * it — starts that orchestrator again in the background (bin/flow-run.js revive); a run they cancelled, paused or
   * stopped is said in one line instead. The background half of --detach says nothing: its terminal did.
   */
  const revived = async (tid) => {
    if (driven || readOnly) return;
    try { for (const r of await require('./flow-run.js').reviveFor({ eng, p, drives, history, restOf, parked, whatOf }, tid)) out.line(r.line); } catch { /* never the decision's failure */ }
  };
  const finish = async (code) => {
    reader.close();
    if (readOnly) return code; // nothing was moved, nothing to flush
    await tracker.settleMoves();
    eng.runs.flush();
    return code;
  };
  /** A ticket — or, for adopt, a spec id that may have no ticket yet. */
  const mustTicketOrSpec = (id) => (verb === 'adopt' ? (tracker.isTicketId(id) || (() => { throw new UsageError('a spec id is required'); })()) : mustTicket(id));
  const mustTicket = (id) => {
    if (!tracker.isTicketId(id)) throw new UsageError('a ticket id is required');
    const t = flow.tracker(flow.project(p.id)).get(id);
    if (!t) throw new Error(`no ticket ${id} in ${p.root}`);
    return t;
  };
  /** Drives, then reports where the flow rests and what to type next. */
  /** `adjust(rest, feature)`: a verb's own reading of where its drive ended (merge: a refused merge is not a success). */
  const settle = async (id, mode, extra = {}, adjust = null) => {
    await revived(id); // the decision is taken: a run of this ticket that nobody drives is started again, or said
    // a detached drive chains the stages of the autopilot in this one process: when the installed package changes
    // under it (lib/self.js), the stage in flight ends as it is and the next one is left to a fresh drive
    if (driven && mode === 'autopilot') {
      const watch = require('../lib/self.js').watch();
      let up = null;
      flow.yieldStage = (pid, fid) => { if (pid !== p.id || fid !== id) return false; up = up || watch.changed(); return !!up; };
      ctx.yielded = () => { const y = up; up = null; return y; };
      ctx.succeed = async (fid, y) => {
        out.line(`cohorte was updated to ${y.version} — the next stage starts with it`);
        let c;
        try { c = await detach({ args: ['autopilot', fid], id: fid, p, eng, out: { line: () => {}, result: () => {} }, drives, history, again: true }); } catch { c = EXIT.error; }
        const g = flow.features.get(p.id, fid);
        if (c === EXIT.error && g && g.phase === 'autopilot' && !g.checkpoint && !flow.drivenElsewhere(g)) {
          watch.skip(y);
          out.line('  that version did not start it — this drive goes on with the one it has');
          return null;
        }
        return { code: EXIT.ok, waiting: 'elsewhere', handedOver: true, reason: `cohorte was updated to ${y.version}: a fresh drive goes on with it` };
      };
    }
    let stopping = null; // once asked: the parking, then the exit code
    const onInt = () => {
      // audit orphaned-claude-never-reaped: quitting at once leaves nothing behind — the agents and jobs of this
      // process are their own process groups (no signal reaches them when we exit) and are killed first
      if (stopping) { eng.runs.stopAll(true); eng.jobs.stopAll(true); process.exit(130); }
      stopping = Promise.resolve();
      try { out.line('\n(stopping — Ctrl-C again to quit at once)'); } catch { /* the terminal is gone */ }
      stopping = flow.park(p.id, id, 'stopped from the terminal — continue to resume', { cause: 'interrupted' }).then(() => finish(130)).catch(() => 130);
      stopping.then((c) => process.exit(c));
    };
    // audit orphaned-claude-never-reaped: a terminal that closes (SIGHUP: the window, an SSH session that drops) stops
    // what it drives, as Ctrl-C does — unhandled, the signal killed this process alone and its agent worked on, unseen
    // (twice, often: the terminal app signals it, then the kernel as the terminal goes — only a Ctrl-C or a SIGTERM quits at once)
    const onHup = () => { for (const st of [process.stdout, process.stderr]) st.on('error', () => {}); if (!stopping) onInt(); };
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onInt);
    process.on('SIGHUP', onHup);
    let rest;
    const mirror = trackerMirror.follow(eng, p, id, history, (s) => out.line(s));
    try { rest = await drive(ctx, id, { mode }); } finally { process.removeListener('SIGINT', onInt); process.removeListener('SIGTERM', onInt); process.removeListener('SIGHUP', onHup); }
    if (rest.handedOver) { await mirror.stop(); return finish(EXIT.ok); } // the drive's record and log are its successor's
    if (driven) { try { fs.rmSync(path.join(drives, `${id}.json`), { force: true }); } catch { /* gone */ } }
    if (stopping) return stopping; // the drive saw its agent end before the parking was over: the stop still says how this ends
    const t = flow.tracker(flow.project(p.id)).get(id);
    const f = flow.features.get(p.id, id);
    if (adjust) rest = adjust(rest, f);
    const next = NEXT[rest.waiting] ? NEXT[rest.waiting](id, f && f.checkpoint) : null;
    out.result('flow-step', { ...extra, rest, next, ticket: t, feature: f },
      `\n${rest.waiting === 'nothing' ? 'done' : `→ ${rest.waiting}`}${rest.reason ? ` · ${rest.reason}` : ''}${next ? `\n  next: ${next}` : ''}`);
    await mirror.stop();
    return finish(rest.code);
  };

  if (verb === 'ticket') {
    const sub = pos.shift();
    const tr = flow.tracker(flow.project(p.id));
    const elsewhere = tr.list().length ? [] : otherProfiles(globalDir, p.id);
    const wrongProfile = elsewhere.length
      ? `this project's tickets are in another Claude profile (${elsewhere.join(', ')}), not in ${globalDir} — run:\n  ${useProfile(elsewhere[0])}` : '';
    if (wrongProfile && (json || (sub && sub !== 'list'))) err(`cohorte: ${wrongProfile}`);
    if (sub === 'list' || !sub) {
      const ts = tr.list().filter((t) => typeof o.status !== 'string' || t.status === o.status);
      const adoptable = flow.adoptable(p.id);
      const human = [ts.length ? ts.map((t) => ticketLine(t, flow.features.get(p.id, t.id))).join('\n') : `no tickets (${tr.info.kind === 'local' ? tr.info.dir : tr.info.board})`];
      if (wrongProfile) human.push('', wrongProfile);
      else if (adoptable.length) human.push('', 'Started in a Claude Code session (no feature here yet — cohorte adopt <id>):', ...adoptable.map((a) => `  ${a.id.padEnd(30)} ${String(a.status).padEnd(8)} ${a.title}${a.worktree ? '' : '  (main checkout)'}`));
      out.result('ticket-list', { project: p.root, tracker: tr.info, provider: providerKind(p.root), ...jiraOf(p.root), tickets: ts.map((t) => ({ ...t, feature: flow.features.get(p.id, t.id) })), adoptable, talks: flow.talkViews(p.id) }, human.join('\n'));
      return finish(EXIT.ok);
    }
    if (sub === 'show') {
      const t = mustTicket(pos[0]);
      const f = flow.features.get(p.id, t.id);
      if (!o.detail) { out.result('ticket-show', { ticket: t, feature: f }, ticketText(t, f)); return finish(EXIT.ok); }
      const seen = f ? await viewOf(eng, runsLib).view.wholeOf(p, f, eng.runs.forProject(p.id)) : null;
      out.result('ticket-detail', { ticket: t, feature: f, detail: seen }, `${ticketText(t, f)}${seen ? `\n${detailText(seen)}` : ''}`);
      return finish(EXIT.ok);
    }
    if (sub === 'log') {
      const t = mustTicket(pos[0]);
      await ticketLog({ id: t.id, p, eng, runsLib, o, out, json });
      return finish(EXIT.ok);
    }
    if (sub === 'diff') {
      const t = mustTicket(pos[0]);
      const f = flow.features.get(p.id, t.id);
      if (!pos[1]) throw new UsageError(`cohorte ticket diff ${t.id} <file> — its files: cohorte ticket show ${t.id} --detail`);
      if (!f) throw new Error(`${t.id} has not been taken: it changed nothing`);
      const d = await viewOf(eng, runsLib).view.diffOf(p, f, pos[1]);
      out.result('ticket-diff', d, [`${d.path}${d.state ? ` · ${d.state}` : ''}`, ...d.lines.map((l) => ('hunk' in l ? `@@ ${plain(l.hunk)}` : 'note' in l ? `\\ ${l.note}` : `${l.s}${plain(l.t)}`)), ...(d.note ? [d.note] : [])].join('\n'));
      return finish(EXIT.ok);
    }
    if (sub === 'answer') {
      const t = mustTicket(pos[0]);
      const f = flow.mustFeature(p.id, t.id);
      if (typeof o.to !== 'string' || typeof o.answers !== 'string') throw new UsageError(`cohorte ticket answer ${t.id} --to REQUEST --answers '{"the question":"the answer"}' — both: cohorte ticket show ${t.id} --detail --json`);
      const ask = viewOf(eng, runsLib).view.asksOf(f, eng.runs.forProject(p.id), false).asks.find((a) => a.requestId === o.to);
      if (!ask) throw new Error(`${t.id} asks no such question any more: it was answered, or its stage ended`);
      if (ask.stage === 'lead') throw new Error(`this is the lead's question: answer it with cohorte lead ${t.id} --note "…"`);
      const answers = answersOf(o.answers, ask.questions);
      let state = 'kept';
      if (ask.kept) {
        const known = (f.questions || []).find((k) => k.requestId === ask.requestId);
        if (!(known && known.remote)) await confirm(`answer ${t.id}: ${ask.questions.map((q) => `${plain(q.question)} → ${plain(answers[q.question])}`).join(' · ')}`);
        flow.answerKept(p.id, t.id, ask.requestId, answers, tty ? 'typed at a terminal' : 'relayed by a tool', !tty);
      } else {
        const r = eng.runs.get(ask.runId);
        const sent = r && ask.here && (tty ? flow.answerRun(r, ask.requestId, 'allow', answers) : eng.runs.respond(r, ask.requestId, 'allow', answers));
        if (!sent) throw new PersonError(`only the terminal that runs this stage may answer it:\n  cohorte autopilot ${t.id}`);
        state = 'sent';
      }
      out.result('ticket-answer', { answered: ask.requestId, state, feature: flow.features.get(p.id, t.id) }, state === 'sent' ? 'answer sent: the stage goes on' : `recorded: applied when the stage resumes — cohorte autopilot ${t.id}`);
      return finish(EXIT.ok);
    }
    if (sub === 'create') {
      let need = o.need || '';
      if (o['body-file']) need = fs.readFileSync(o['body-file'] === '-' ? 0 : path.resolve(o['body-file']), 'utf8');
      if (o.status && !['validate', 'backlog'].includes(o.status)) throw new UsageError('a new ticket goes to validate (CP0) or backlog');
      if (o.key !== undefined) { // an issue that already exists in the team's tracker: one local ticket per key
        if (!/^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(o.key)) throw new UsageError(`--key must be an issue key, like COH-12 (got "${o.key}")`);
        const same = tr.list().find((x) => x.key === o.key);
        if (same) throw new Error(`${o.key} is already the ticket ${same.id}`);
      }
      if (o.status !== 'validate') await confirm(`File "${o.title}" straight to the backlog, with no CP0`);
      let t = flow.createTicket(p.id, { title: o.title, type: o.type, need, value: o.value, criteria: o.criteria, outOfScope: o['out-of-scope'], dependsOn: o['depends-on'],
        priority: o.priority, size: o.size, parent: o.parent, requester: o.requester, status: o.status });
      const pv = flow.provider(p.id);
      if (o.key !== undefined) t = tr.update(t.id, { key: o.key });
      else if (pv.capabilities.remote) {
        // the ticket is stored: a failed mirror is retried with `ticket push`, which finds an issue the attempt made (COH-32)
        try { t = (await trackerMirror.pushNow(eng, p, t.id, pv, history)).ticket; } catch (e) { throw new Error(`${t.id} is filed locally but not in ${pv.kind}: ${String((e && e.message) || e)} — retry with \`cohorte ticket push ${t.id}\` (never create it again: that would make a second ticket)`); }
        await trackerMirror.syncEpicsOf(eng, p, [t.id], history); // COH-66: an epic it reopened
      }
      out.result('ticket', { ticket: t }, `${t.id}${t.key && t.key !== t.id ? ` (${t.key})` : ''} — ${t.title} (${t.status})\n  next: ${t.status === 'validate' ? `the requester validates it (cohorte ticket move ${t.id} backlog)` : `cohorte take ${t.id}`}`);
      return finish(EXIT.ok);
    }
    if (sub === 'move') {
      const t = mustTicket(pos[0]);
      const to = pos[1];
      if (!tracker.STATUSES.includes(to)) throw new UsageError(`the status must be one of ${tracker.STATUSES.join(', ')}`);
      await confirm(['discussion', 'validate'].includes(t.status) && ['backlog', 'rejected'].includes(to)
        ? `CP0 — ${to === 'backlog' ? 'validate' : 'reject'} "${t.title}"` : `Move "${t.title}" from ${t.status} to ${to}`);
      let next;
      if (['discussion', 'validate'].includes(t.status) && ['backlog', 'rejected'].includes(to)) {
        next = flow.decideTicket(p.id, t.id, to === 'backlog' ? 'validate' : 'reject'); // CP0
      } else {
        const f = flow.features.get(p.id, t.id);
        if (f && flow.drivenElsewhere(f)) throw new Error(`${t.id} is being driven by another process — not moved`);
        next = tr.update(t.id, { status: to });
        await tr.move(next);
        flow.syncEpics(flow.project(p.id)); // COH-66: its epic follows (closed by its last ticket, reopened by one moved back)
      }
      const pv = flow.provider(p.id);
      if (pv.capabilities.remote) { next = (await trackerMirror.pushNow(eng, p, next.id, pv, history)).ticket; await trackerMirror.syncEpicsOf(eng, p, [next.id], history); }
      out.result('ticket', { ticket: next }, `${next.id}: ${t.status} → ${next.status}`);
      return finish(EXIT.ok);
    }
    if (sub === 'pull') {
      // the team's tracker into the local store: an epic and its tickets (--epic KEY), or every open ticket
      const pv = flow.provider(p.id);
      const { pulled } = await pv.pull({ epic: typeof o.epic === 'string' ? o.epic : undefined });
      if (pv.capabilities.remote) {
        // COH-66: what was pulled is what the tracker shows; an epic it shows done with a ticket still open is reopened
        for (const t of pulled) trackerMirror.pushed(eng, p, t);
        flow.syncEpics(flow.project(p.id));
        await trackerMirror.syncEpicsOf(eng, p, pulled.map((t) => t.id), history);
      }
      out.result('ticket-list', { project: p.root, tracker: tr.info, provider: pv.kind, tickets: pulled.map((t) => ({ ...t, feature: flow.features.get(p.id, t.id) })), adoptable: [] },
        pulled.length ? pulled.map((t) => `${t.id}${t.key && t.key !== t.id ? ` (${t.key})` : ''} · ${t.status} · ${t.type} · ${t.title}`).join('\n') : `nothing to pull (${pv.kind})`);
      return finish(EXIT.ok);
    }
    if (sub === 'ask') {
      return finish(await require('./flow-talk.js').talkVerb({ pos, o, eng, p, out, driven, drives, history, UsageError, whatOf, trackerMirror,
        argv: ['ticket', 'ask', ...argv.slice(argv.indexOf('ask') + 1)] }));
    }
    if (sub === 'push') {
      const t = mustTicket(pos[0]);
      const pv = flow.provider(p.id);
      const { key, ticket: next } = await trackerMirror.pushNow(eng, p, t.id, pv, history);
      out.result('ticket', { ticket: next }, `${next.id} → ${pv.kind}${key ? ` (${key})` : ''}`);
      return finish(EXIT.ok);
    }
    throw new UsageError(`unknown: cohorte ticket ${sub}`);
  }

  if (verb === 'watch') return watch({ o, eng, out, projects: [p], json });
  if (verb === 'run') {
    return finish(await require('./flow-run.js').runVerb({ pos, o, eng, p, out, ask, reader, ctx, drives, history, confirm, UsageError, schemas,
      detach, drive, restOf, parked, whatOf }));
  }
  const id = pos.shift();
  // pause / cancel: a request the driver applies (Flow.requestControl); resume: CP2 continue, or a pause withdrawn
  if (verb === 'autopilot' && (o.pause || o.cancel)) {
    if (o.pause && o.cancel) throw new UsageError('--pause or --cancel, not both');
    mustTicket(id);
    const f = flow.mustFeature(p.id, id);
    const action = o.pause ? 'pause' : 'cancel';
    if (!flow.requestControl(p.id, id, action)) throw new Error(`${id} is not running the autopilot (it is at ${f.checkpoint ? f.checkpoint.kind.toUpperCase() : f.phase}) — nothing to ${action}`);
    // a cancel is applied at once by the driver (it stops the run): wait for it a little; a pause waits for the stage's end
    const end = Date.now() + (action === 'cancel' ? 15000 : 0);
    let g = flow.features.get(p.id, id);
    while (Date.now() < end && g && g.phase === 'autopilot') { await sleep(200); g = flow.features.get(p.id, id); }
    const applied = !!g && g.phase !== 'autopilot';
    out.result('autopilot-control', { action, state: applied ? 'applied' : 'requested', feature: g, rest: restOf(g, flow) },
      applied ? `${id}: ${action === 'pause' ? 'paused' : 'cancelled'} · ${g.checkpoint ? g.checkpoint.reason : g.phase}\n  next: cohorte autopilot ${id} --resume`
        : `${id}: ${action} requested — ${action === 'pause' ? 'the autopilot stops at CP2 when the stage in flight ends' : 'its driver has not applied it yet'}${flow.drivenElsewhere(g) ? '' : ' (no process drives it now: the next one to drive it applies it)'}`);
    return finish(EXIT.ok);
  }
  if (verb === 'autopilot' && o.resume) {
    mustTicket(id);
    const f = flow.mustFeature(p.id, id);
    if (f.phase === 'autopilot' && flow.clearControl(p.id, id)) { // the pause had not been applied yet: withdrawn
      out.result('autopilot-control', { action: 'resume', state: 'withdrawn', feature: f, rest: restOf(f, flow) }, `${id}: the pending pause is withdrawn — the autopilot goes on`);
      return finish(EXIT.ok);
    }
    if (f.checkpoint?.kind !== 'cp2') throw new Error(`${id} is not paused (it is at ${f.checkpoint ? f.checkpoint.kind.toUpperCase() : f.phase})`);
    verb = 'checkpoint'; pos.unshift('continue'); // resuming is CP2's continue — the same rules (a pipe relays it with --note)
  }
  // what this call may decide, settled before anything runs (and before --detach hands it to a background process)
  let relayed = false;
  let confirmed = false;
  if (verb === 'checkpoint' && !o.help) {
    mustTicket(id);
    const f = flow.mustFeature(p.id, id);
    const cp = f.checkpoint?.kind || (f.sessionLead && ['framing', 'cp1'].includes(f.phase) ? 'cp1' : null);
    const act = cp === 'cp1' && pos[0] === 'correct' ? 'reply' : pos[0];
    const relayable = (cp === 'cp1' && ['approve', 'reply'].includes(act)) || (cp === 'cp2' && ['continue', 'correct'].includes(act));
    const needs = { cp1: { reply: 'What do you answer the lead?' }, cp2: { reframe: 'What should the lead change?', correct: 'What should be corrected?' }, cp3: { correct: 'What should be corrected?' } };
    const question = cp && needs[cp][act];
    if (question && interactive && !(o.note && String(o.note).trim())) o.note = await words(question);
    if (!relayable) { await confirm(act === 'abandon' ? `Abandon ${id}` : cp === 'cp3' && act === 'approve' ? `CP3 — ship ${id} (opens the PR)` : `${String(cp || f.phase).toUpperCase()} ${act} on ${id}`); confirmed = true; }
    else if (!tty) {
      if (!o.note || !String(o.note).trim()) throw new UsageError(`not typed at a terminal: --note "<the developer's own words>" is required — it is recorded with the ${String(cp).toUpperCase()} answer`);
      relayed = true;
    }
  }
  if (verb === 'merge') { mustTicket(id); await confirm(`Merge the PR of ${id}`); confirmed = true; }
  if (verb === 'take-over') {
    mustTicket(id);
    const h = flow.leases.holder(p.id, id);
    await confirm(`Take over ${id}${h ? ` from another process (pid ${h.pid}, still running — it will no longer be obeyed)` : ' (no live holder)'}`);
    const r = flow.takeOver(p.id, id);
    out.result('take-over', { feature: r.feature, was: r.was }, `${id}: lease cleared${r.was ? ` (was pid ${r.was.pid})` : ''} · ${r.feature.phase}`);
    return finish(EXIT.ok);
  }
  // audit detach-eq-true-spawn-chain: the background half (`--driven`) never detaches again, however --detach reached it
  if (o.detach && !driven && DRIVING.includes(verb)) {
    mustTicketOrSpec(id);
    // COH-47: a decision typed here (CP1 approve, CP3 approve/correct, CP2 continue/correct/defer/reframe) is applied here — recorded as the
    // person's, the stage it starts left `pending` — and that stage runs in the background drive, never in this
    // terminal (which may close: the stage would die with it, and a question it asks would be lost)
    const background = async (args) => { const c = await detach({ args, id, p, eng, out, drives, history }); await revived(id); return c; };
    const fNow = verb === 'checkpoint' ? flow.features.get(p.id, id) : null;
    const cpNow = fNow && (fNow.checkpoint?.kind || (fNow.sessionLead && ['framing', 'cp1'].includes(fNow.phase) ? 'cp1' : null));
    const deferrable = verb === 'checkpoint' && !relayed && ((cpNow === 'cp1' && pos[0] === 'approve') || (cpNow === 'cp3' && ['approve', 'correct'].includes(pos[0]))
      || (cpNow === 'cp2' && ['continue', 'correct', 'defer', 'reframe'].includes(pos[0])));
    if (deferrable) {
      flow.checkpoint(p.id, id, { action: pos[0], text: o.note, defer: true });
      out.line(`${cpNow.toUpperCase()} · ${pos[0]} — recorded; what it starts runs in the background`);
      return finish(await background(['autopilot', id]));
    }
    if (confirmed && verb === 'merge') {
      flow.merge(p.id, id, { defer: true });
      return finish(await background(['autopilot', id]));
    }
    // (`--detach=true`, `--json=false`: the forms parse() accepts are dropped as the bare ones — left in, the child
    // detached a child of its own, which did the same, without end, and the feature was never driven)
    // words typed here, at the question (a CP1 reply), go with it: the background half has no terminal to ask them again
    const typedWords = verb === 'checkpoint' && o.note && !argv.some((a) => /^--note(=|$)/.test(a)) ? [`--note=${o.note}`] : [];
    if (!confirmed) return finish(await background([...argv.filter((a) => !/^--(detach|json)(=|$)/.test(a)), ...typedWords]));
    out.line('(this decision runs here, in the foreground)'); // abandon and the rest: short, and the person's
  }
  if (verb === 'autopilot' && (o.follow || o.status)) {
    mustTicket(id);
    flow.mustFeature(p.id, id);
    return finish(o.status ? status({ id, p, eng, out, drives, history }) : await follow({ id, p, eng, out, ask, drives, history }));
  }
  if (verb === 'adopt') {
    if (!tracker.isTicketId(id)) throw new UsageError('a spec id is required: cohorte adopt <id>');
    const f = await flow.adopt(p.id, id);
    out.line(`adopted ${id} · ${f.phase}${f.checkpoint ? ` · ${f.checkpoint.reason}` : ''}`);
    return settle(id, 'once');
  }
  if (verb === 'take') {
    mustTicket(id);
    let gateOk = false;
    for (;;) {
      try { flow.take(p.id, id, { confirmed: gateOk, lead: !o['no-lead'] }); break; } catch (e) {
        if (!e.needsConfirmation || gateOk) throw e;
        await confirm(`the project's gate asks before \`${e.command}\`${e.reason ? ` (${e.reason})` : ''}`); // the gate's ask is a person's
        gateOk = true;
      }
    }
    out.line(o['no-lead'] ? `taking ${id} — its worktree, for the lead of this session` : `taking ${id} — worktree, then the lead frames it`);
    return settle(id, 'once');
  }
  if (verb === 'lead') {
    mustTicket(id);
    if (!o.note) throw new UsageError('--note is the reply to the lead');
    flow.replyLead(p.id, id, o.note);
    return settle(id, 'once');
  }
  if (verb === 'checkpoint') {
    mustTicket(id);
    let action = pos.shift();
    const f = flow.mustFeature(p.id, id);
    if (!action) throw new UsageError('an action is required: approve, correct, continue, reframe or abandon');
    const cp = f.checkpoint?.kind || (f.sessionLead && ['framing', 'cp1'].includes(f.phase) ? 'cp1' : null);
    if (cp === 'cp1' && action === 'correct') action = 'reply'; // CP1's "correct" is a reply to the lead
    flow.checkpoint(p.id, id, { action, text: o.note, relayed });
    out.line(`${cp ? cp.toUpperCase() : f.phase} · ${action}${cp === 'cp1' && action === 'approve' ? ' — the lead freezes the spec, then the autopilot runs' : ''}`);
    // what hands over to the autopilot is followed as `cohorte autopilot` would; a lead conversation, to its turn's end
    return settle(id, ['reply', 'reframe', 'abandon'].includes(action) ? 'once' : 'autopilot');
  }
  if (verb === 'autopilot') {
    mustTicket(id);
    flow.mustFeature(p.id, id);
    return settle(id, 'autopilot');
  }
  if (verb === 'merge') {
    mustTicket(id);
    flow.merge(p.id, id);
    out.line(`merging ${id}`);
    // audit T02-merge-failure-path: the forge refused the merge (or the push before it failed again) — the feature is
    // back at its PR with the reason. That read "→ pr", exit 0, as a merge that had nothing left to do: a script went on
    return settle(id, 'once', {}, (rest, f) => (f && f.phase === 'pr' && f.error ? { ...rest, code: EXIT.error, reason: f.error } : rest));
  }
  throw new UsageError(`unknown verb: ${verb}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Detached drives: one background process per feature, its log, and the ways back to it

/** Starts the same verb as `--driven` in a background process; returns once it holds the feature (or ended). */
async function detach({ args, id, p, eng, out, drives, history, again = false }) {
  fs.mkdirSync(drives, { recursive: true });
  const log = path.join(drives, `${id}.log`);
  const info = path.join(drives, `${id}.json`);
  const prev = readJson(info);
  if (prev && history.alive(prev.pid, prev.start) && prev.pid !== process.pid) throw new Error(`a detached drive of ${id} is already running (pid ${prev.pid}) — cohorte autopilot ${id} --follow`);
  // `again`: a drive that hands its feature to a fresh one (cohorte was updated) — the log goes on, it is not started over
  const head = `# cohorte ${args.join(' ')} — ${new Date().toISOString()}\n`;
  if (again) fs.appendFileSync(log, head); else fs.writeFileSync(log, head);
  const fd = fs.openSync(log, 'a');
  const env = { ...process.env };
  const child = require('child_process').spawn(process.execPath, [path.join(__dirname, 'cli.js'), ...args, '--driven', '--project', p.root],
    { detached: true, stdio: ['ignore', fd, fd], env, cwd: p.root, windowsHide: true });
  fs.closeSync(fd);
  let exited = null;
  child.on('exit', (code) => { exited = code == null ? 1 : code; });
  child.unref();
  fs.writeFileSync(info, JSON.stringify({ pid: child.pid, start: history.startOf(child.pid), log, args, startedAt: new Date().toISOString() }, null, 2));
  // it is under way once it holds the lease; a verb with nothing to run (a checkpoint already open) just ends
  const end = Date.now() + 20000;
  while (exited === null && Date.now() < end && eng.flow.features.get(p.id, id)?.driver?.pid !== child.pid) await sleep(100);
  const rel = (s) => s.replace(os.homedir(), '~');
  if (exited !== null) {
    if (!again) out.line(fs.readFileSync(log, 'utf8').split('\n').slice(1).join('\n').trim());
    out.result('detached', { detached: null, exitCode: exited, log, feature: eng.flow.features.get(p.id, id) }, null);
    return exited;
  }
  out.result('detached', { detached: { pid: child.pid, log }, feature: eng.flow.features.get(p.id, id), next: `cohorte autopilot ${id} --follow` },
    `running in the background (pid ${child.pid}) — its log: ${rel(log)}\n  follow it here: cohorte autopilot ${id} --follow   (its questions are asked there)`);
  return EXIT.ok;
}

function readJson(f) { try { return JSON.parse(readShared(f)); } catch { return null; } }

/** The questions a run of the feature parked, in whichever process drives it (read from the run files). */
function parked(eng, p, id) {
  const outq = [];
  for (const r of eng.runs.forProject(p.id)) {
    if (r.meta.featureId !== id || r.status !== 'running') continue;
    for (const x of r.pending.values()) if (!x.deciding) outq.push([r, x]);
  }
  return outq;
}

function status({ id, p, eng, out, drives, history }) {
  const f = eng.flow.features.get(p.id, id);
  const t = eng.flow.tracker(eng.flow.project(p.id)).get(id);
  const info = readJson(path.join(drives, `${id}.json`));
  const live = info && history.alive(info.pid, info.start);
  const qs = parked(eng, p, id).map(([r, x]) => ({ run: r.id, stage: r.meta.stage || r.meta.role, requestId: x.requestId, kind: x.kind, what: whatOf(x), questions: x.questions || null }));
  // 1.5.4: the question a detached drive recorded it waits on, when its run's file does not show it
  if (f && f.waiting && !qs.some((q) => q.requestId === f.waiting.requestId)) qs.push({ run: f.waiting.runId, stage: f.waiting.stage, requestId: f.waiting.requestId, kind: 'question', what: f.waiting.what, questions: null });
  const tail = info ? (() => { try { return fs.readFileSync(info.log, 'utf8').trim().split('\n').slice(-15); } catch { return []; } })() : [];
  const lines = [ticketText(t, f)];
  if (qs.length) lines.push('', 'Waiting for an answer:', ...qs.map((q) => `  ? (${q.stage}) ${q.what}`), `  answer: cohorte autopilot ${id} --follow`);
  const rest = restOf(f, eng.flow);
  if (rest.waiting === 'lead') lines.push('', `→ lead · ${rest.reason}`, ...(rest.message ? ['', ...rest.message.split('\n').map((l) => (l ? `  ${l}` : ''))] : []));
  // 1.5.4: what the gate denied in the background — what the profile or the gate could learn
  const denied = eng.flow.deniedInBackground(p.id, id);
  if (denied.length) lines.push('', `Denied in the background (${denied.length}) — declare them in the profile, or the gate, if they are safe:`, ...denied.slice(-10).map((d) => `  ✗ ${String(d.command).replace(/\s+/g, ' ').slice(0, 160)}`));
  if (info) lines.push('', `Detached drive: ${live ? `running (pid ${info.pid})` : 'ended'} — ${info.log}`, ...tail.map((l) => `  | ${l}`));
  // a pause or cancel filed but not applied yet (the driver applies it): what a host shows as "pausing…"
  const control = eng.flow.controlRequest(p.id, id);
  if (control) lines.push('', `${control.action === 'pause' ? 'Pause' : 'Cancel'} requested ${control.at} — the driver applies it ${control.action === 'pause' ? 'when the stage in flight ends' : 'within a second'}`);
  out.result('autopilot-status', { ticket: t, feature: f, waiting: qs, denied, drive: info ? { ...info, running: !!live, tail } : null, rest, control }, lines.join('\n'));
  return EXIT.ok;
}

/** Attaches to a detached drive: prints its log as it grows and asks its parked questions here, until it ends. */
async function follow({ id, p, eng, out, ask, drives, history }) {
  let info = readJson(path.join(drives, `${id}.json`));
  // a drive that handed its feature to a fresh one (cohorte was updated under it) left that one's record: followed on
  const live = () => {
    if (info && history.alive(info.pid, info.start)) return true;
    const now = readJson(path.join(drives, `${id}.json`));
    if (!info || !now || now.pid === info.pid || now.log !== info.log || !history.alive(now.pid, now.start)) return false;
    info = now;
    return true;
  };
  let pos = 0;
  const flush = () => {
    if (!info) return;
    try {
      const buf = fs.readFileSync(info.log);
      if (buf.length > pos) { out.prompt(buf.subarray(pos).toString("utf8")); pos = buf.length; } // stderr under --json
    } catch { /* not yet */ }
  };
  if (!live()) {
    flush();
    out.line(info ? '(the detached drive has ended)' : `no detached drive of ${id} — start one with: cohorte autopilot ${id} --detach`);
    // COH-47: what a stage asked before its drive stopped or died is kept on the feature — answered here, applied
    // when the stage resumes (never dropped)
    const kept = ((eng.flow.features.get(p.id, id) || {}).questions || []).filter((k) => !k.answers);
    if (ask.interactive) await ask.kept(id, { lead: true });
    else for (const k of kept) out.line(`? kept from a stopped ${k.stage}: ${k.questions.map((q) => q.question).join(' / ')} — answer it at a terminal: cohorte autopilot ${id} --follow`);
  }
  const told = new Set();
  while (live()) {
    flush();
    const qs = parked(eng, p, id).filter(([, x]) => x.kind === 'question'); // a permission is never answered from here
    if (qs.length) {
      const [r, x] = qs[0];
      if (ask.interactive) {
        // 1.5.4: the answers given so far to this batch, kept on disk until the last one is sent
        const memoFile = path.join(drives, `${id}.answers.json`);
        const memo = {
          get: () => { const m = readJson(memoFile); return m && m.requestId === x.requestId ? m.answers : null; },
          set: (answers) => { try { fs.writeFileSync(memoFile, JSON.stringify({ requestId: x.requestId, answers })); } catch { /* best effort */ } },
        };
        const a = await ask.pending(r, x, until(() => !parked(eng, p, id).some(([, y]) => y.requestId === x.requestId)), memo);
        if (a && !a.cancelled && a !== null) { try { fs.rmSync(memoFile, { force: true }); } catch { /* gone */ } }
        if (a && a.cancelled) out.line('  (answered elsewhere)');
        else if (a === null) break;
        else eng.flow.answerRun(r, x.requestId, a.behavior, a.answers); // another process's run: through the store, recorded as remote
      } else if (!told.has(x.requestId)) { told.add(x.requestId); out.line(`? waiting for an answer: ${whatOf(x)}`); }
    }
    await sleep(300);
  }
  await sleep(200);
  flush();
  const f = eng.flow.features.get(p.id, id);
  const rest = restOf(f, eng.flow);
  const next = NEXT[rest.waiting] ? NEXT[rest.waiting](id, f && f.checkpoint) : null;
  out.result('flow-step', { rest, next, feature: f }, `\n→ ${rest.waiting}${rest.reason ? ` · ${rest.reason}` : ''}${next ? `\n  next: ${next}` : ''}`);
  return rest.code;
}

// ---------------------------------------------------------------------------------------------------------------
// Watch — what changes, as it changes, for a tool that would otherwise poll the verbs above (cohorte.watch-event/1)

/** What a watcher compares between two ticks: per project, its features, their stages, its tickets, what waits. */
function snapshotOf(flow, p, io = null) {
  const features = new Map(); const stages = new Map(); const tickets = new Map(); const waiting = new Map();
  for (const f of flow.features.list(p.id)) {
    const running = [...f.stages].reverse().find((x) => x.status === 'running');
    features.set(f.id, { id: f.id, ticketId: f.ticketId, title: f.title, phase: f.phase, checkpoint: f.checkpoint || null, stage: running ? running.stage : null,
      pr: f.pr ? { number: f.pr.number, url: f.pr.url, state: f.pr.state } : null, driver: f.driver && !flow.lostDriver(f) ? { pid: f.driver.pid, by: f.driver.by } : null,
      lost: !!flow.lostDriver(f),
      control: flow.controlRequest(p.id, f.id) });
    for (const st of f.stages) stages.set(`${f.id}/${st.runId}`, { feature: f.id, stage: st.stage, runId: st.runId, model: st.model, status: st.status, costUsd: st.costUsd ?? null });
  }
  try { for (const t of flow.tracker(p).list()) tickets.set(t.id, { id: t.id, title: t.title, type: t.type, status: t.status, key: t.key || null, parent: t.parent || null, priority: t.priority, dependsOn: t.dependsOn || [] }); } catch { /* no tracker yet */ }
  for (const w of flow.inbox()) {
    if (w.projectId !== p.id) continue;
    waiting.set(`${w.kind}:${w.ref}`, { kind: w.kind, ref: w.ref, feature: w.feature, title: w.title, detail: w.detail, at: w.at });
  }
  const runs = new Map();
  // the orchestrator's runs (cohorte run), from their files under the data dir
  if (io) for (const r of require('./flow-run.js').runsOf(io.eng, p, io.history)) runs.set(r.key, r);
  const talks = new Map(flow.talkViews(p.id).map((t) => [t.runId, t]));
  return { features, stages, tickets, waiting, runs, talks };
}

function* changes(prev, cur, project) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [id, f] of cur.features) {
    const b = prev.features.get(id);
    if (!b || b.phase !== f.phase || b.stage !== f.stage || !same(b.pr, f.pr) || !same(b.control, f.control) || b.lost !== f.lost) yield { type: 'feature', project, feature: f, previous: b ? { phase: b.phase, stage: b.stage } : null };
    const was = b && b.checkpoint; const now = f.checkpoint;
    if (now && (!was || was.kind !== now.kind || was.openedAt !== now.openedAt)) yield { type: 'checkpoint', project, feature: id, state: 'opened', checkpoint: now };
    if (was && (!now || was.kind !== now.kind || was.openedAt !== now.openedAt)) yield { type: 'checkpoint', project, feature: id, state: 'closed', checkpoint: was };
  }
  for (const [id, b] of prev.features) if (!cur.features.has(id)) yield { type: 'feature', project, feature: { ...b, phase: 'removed' }, previous: { phase: b.phase, stage: b.stage } };
  for (const [k, st] of cur.stages) { const b = prev.stages.get(k); if (!b || b.status !== st.status) yield { type: 'stage', project, ...st, previous: b ? b.status : null }; }
  for (const [id, t] of cur.tickets) { const b = prev.tickets.get(id); if (!b || !same(b, t)) yield { type: 'ticket', project, ticket: t, previous: b ? b.status : null }; }
  for (const [k, w] of cur.waiting) if (!prev.waiting.has(k)) yield { type: 'waiting', project, state: 'added', item: w };
  for (const [k, w] of prev.waiting) if (!cur.waiting.has(k)) yield { type: 'waiting', project, state: 'resolved', item: w };
  for (const [k, t] of cur.talks) { const b = prev.talks.get(k); if (!b || !same(b, t)) yield { type: 'talk', project, talk: t, previous: b ? b.state : null }; }
  for (const [k, b] of prev.talks) if (!cur.talks.has(k)) yield { type: 'talk', project, talk: { ...b, state: 'dropped' }, previous: b.state };
  for (const [k, r] of cur.runs || []) { const b = (prev.runs || new Map()).get(k); if (!b || JSON.stringify(b) !== JSON.stringify(r)) yield { type: 'run', project, run: r }; }
}

const EMPTY = { features: new Map(), stages: new Map(), tickets: new Map(), waiting: new Map(), runs: new Map(), talks: new Map() };

/** Emits `hello` (the whole state), then one event per change, every --interval ms (default 1000), until stopped. */
async function watch({ o, eng, out, projects, json }) {
  const interval = Math.max(200, Number(o.interval) || 1000);
  const { flow } = eng;
  const io = { eng, history: require(path.join(__dirname, '..', 'engine', 'dist', 'src', 'proc.js')) };
  const emit = (ev) => {
    const line = schemas.tag('watch-event', { type: ev.type, at: new Date().toISOString(), ...ev });
    if (json) process.stdout.write(JSON.stringify(line) + '\n');
    else {
      const where = ev.project ? `${path.basename(ev.project.root)} ` : '';
      const what = ev.type === 'feature' ? `${ev.feature.id} → ${ev.feature.phase}${ev.feature.stage ? ` · ${ev.feature.stage}` : ''}`
        : ev.type === 'checkpoint' ? `${ev.feature} ${ev.checkpoint.kind.toUpperCase()} ${ev.state} · ${ev.checkpoint.reason}`
          : ev.type === 'stage' ? `${ev.feature} ${ev.stage} ${ev.status} (${ev.model})`
            : ev.type === 'ticket' ? `ticket ${ev.ticket.id} ${ev.previous === ev.ticket.status ? 'changed' : `${ev.previous || 'new'} → ${ev.ticket.status}`}`
              : ev.type === 'run' ? `run ${ev.run.key} ${ev.run.state} · ${ev.run.tickets.map((t) => `${t.id} ${t.state || '-'}`).join(', ')}`
              : ev.type === 'talk' ? `product owner ${ev.talk.runId} ${ev.previous || 'new'} → ${ev.talk.state} · ${ev.talk.need.replace(/\s+/g, ' ').slice(0, 60)}`
              : ev.type === 'waiting' ? `${ev.state === 'added' ? 'waiting on you' : 'no longer waiting'}: ${ev.item.kind} ${ev.item.title} — ${ev.item.detail}`
                : ev.type === 'hello' ? `watching ${ev.projects.map((x) => x.root).join(', ') || 'no project'}`
                  : ev.message || ev.type;
      console.log(`${new Date().toLocaleTimeString()} ${where}${what}`);
    }
  };
  process.stdout.on('error', () => process.exit(0)); // the reader went away (a closed pipe): stop quietly
  const refs = projects.map((p) => ({ id: p.id, root: p.root }));
  const last = new Map();
  const tick = (first) => {
    for (const p of projects) {
      let cur;
      try { cur = snapshotOf(flow, p, io); } catch (e) { emit({ type: 'error', project: { id: p.id, root: p.root }, message: String(e && e.message || e) }); continue; }
      if (!first) for (const ev of changes(last.get(p.id) || EMPTY, cur, { id: p.id, root: p.root })) emit(ev);
      last.set(p.id, cur);
    }
  };
  tick(true);
  const all = (k) => [...last.entries()].flatMap(([pid, s]) => [...s[k].values()].map((v) => ({ project: refs.find((r) => r.id === pid), ...v })));
  emit({ type: 'hello', projects: refs, features: all('features'), tickets: all('tickets'), waiting: all('waiting'), runs: all('runs'), talks: all('talks'), interval });
  if (o.once) return EXIT.ok;
  let stop = false;
  const bye = () => { stop = true; };
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
  while (!stop) { await sleep(interval); if (!stop) tick(false); }
  return EXIT.ok;
}

async function main(argv, globalDir) {
  try {
    return await run(argv, globalDir);
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    process.stderr.write(`error: ${message}\n`);
    if (e instanceof UsageError) process.stderr.write('\n' + usage() + '\n');
    const kind = e instanceof PersonError ? 'person' : e instanceof UsageError ? 'usage' : e && e.code === 409 && /being driven by/.test(message) ? 'elsewhere' : 'error';
    const code = kind === 'person' ? EXIT.person : kind === 'elsewhere' ? EXIT.elsewhere : EXIT.error;
    // under --json the failure is JSON too, on stdout, so a consumer never has to parse stderr
    if (argv.includes('--json') || argv.includes('--json=true')) console.log(JSON.stringify(schemas.tag('error', { error: { kind, message }, exit: code }), null, 2));
    return code;
  }
}

// restOf, parked, whatOf: for the in-process run tests; loadEngine, repoOf, detach, otherProfiles, providerKind, useProfile: for the TUI (tui.js)
module.exports = { main, VERBS, usage, EXIT, restOf, parked, whatOf, cp2Actions, asker, loadEngine, repoOf, detach, otherProfiles, providerKind, useProfile };
