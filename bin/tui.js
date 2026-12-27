'use strict';
// The host of the TUI (engine/tui, bundled in engine/dist/tui.mjs): what it reads, and how a key becomes a step of the
// flow. It reads with an observer's engine, and acts by the same rules as the verbs (flow.js): a decision typed here is
// the developer's, recorded in this process; every stage it starts runs in a detached drive — so closing the screen
// stops nothing. What only the plain terminal can settle is handed back to it (`terminal`).

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { startProgram: spawn, startProgramSync: spawnSync } = require('../scripts/lib/proc.cjs');
const flowCli = require('./flow.js');
const registry = require('../lib/registry.js');
const trackerMirror = require('./tracker-mirror.js');
const { runsOf, pausedRun, reviveFor } = require('./flow-run.js');

const BUNDLE = path.join(__dirname, '..', 'engine', 'dist', 'tui.mjs');
const CLI = path.join(__dirname, 'cli.js');
const LOG_LINES = 80;

/**
 * How the developer is told outside the screen, or null (COHORTE_NOTIFY=off): herdr's own notifications inside herdr,
 * else what the terminal knows (OSC 9 in iTerm2, OSC 777 in Ghostty and WezTerm), else the macOS notification centre,
 * else the bell. The text is the model's, already cleaned; nothing it holds may end the sequence it travels in.
 */
function notifierOf(env = process.env, { run = spawn, write = (t) => process.stdout.write(t), platform = process.platform } = {}) {
  if (/^(0|off|false|no)$/i.test(env.COHORTE_NOTIFY || '')) return null;
  // eslint-disable-next-line no-control-regex
  const flat = (t, n) => String(t).replace(/[\x00-\x1f\x7f-\x9f;]/g, ' ').slice(0, n);
  const quiet = (cmd, args) => { try { const c = run(cmd, args, { stdio: 'ignore' }); c.on('error', () => {}); c.unref(); } catch { /* never stops the screen */ } };
  if (env.HERDR_ENV) return (a) => quiet(env.HERDR_BIN_PATH || 'herdr', ['notification', 'show', flat(a.title, 120), '--body', flat(a.body, 300), '--sound', a.sound]);
  const term = env.TERM_PROGRAM || '';
  if (term === 'iTerm.app') return (a) => write(`\x1b]9;${flat(a.title, 120)} — ${flat(a.body, 300)}\x07`);
  if (/^(ghostty|WezTerm)$/i.test(term)) return (a) => write(`\x1b]777;notify;${flat(a.title, 120)};${flat(a.body, 300)}\x07`);
  if (platform === 'darwin') {
    return (a) => quiet('osascript', ['-e', 'on run argv', '-e', `display notification (item 2 of argv) with title (item 1 of argv) sound name "${a.sound === 'done' ? 'Glass' : 'Ping'}"`, '-e', 'end run', flat(a.title, 120), flat(a.body, 300)]);
  }
  return () => write('\x07');
}

/** The project of the current folder, or null when it is not one. */
function here(globalDir) {
  try { return registry.resolve(globalDir, flowCli.repoOf(process.cwd())).project; } catch { return null; }
}

/** The cohorte projects under a folder that is not one itself: those known to the profile, and those found one or two
 * folders down. A feature's worktree (its .git is a file) is its project's, not one more. */
function under(globalDir, dir) {
  const real = (d) => { try { return fs.realpathSync(d); } catch { return d; } };
  const top = real(dir);
  const found = new Map(registry.load(globalDir).filter((p) => p.root.startsWith(top + path.sep) && fs.existsSync(p.root)).map((p) => [p.root, p]));
  const look = (d, depth) => {
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const sub = path.join(d, e.name);
      let git = null;
      try { git = fs.statSync(path.join(sub, '.git')); } catch { /* not a repo */ }
      if (git && !git.isDirectory()) continue;
      if (git && fs.existsSync(path.join(sub, '.claude', 'pipeline.json'))) {
        if (!found.has(sub)) { try { const { project } = registry.resolve(globalDir, sub); found.set(project.root, project); } catch { /* not one */ } }
      } else if (!git && depth > 1) look(sub, depth - 1);
    }
  };
  look(top, 2);
  return [...found.values()];
}

/** What the screen opens on: the project here, else the projects under this folder, else every one the profile knows. */
function scopeOf(globalDir) {
  const p = here(globalDir);
  if (p) return { name: null, projects: [p] };
  const below = under(globalDir, process.cwd());
  return below.length ? { name: path.basename(process.cwd()) || process.cwd(), projects: below } : { name: 'all projects', projects: registry.load(globalDir).filter((x) => fs.existsSync(x.root)) };
}

/** Why the screen cannot open here (a pipe, CI, an agent, nothing to show), or null. */
function unavailable(globalDir) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.TERM === 'dumb') return 'the TUI needs a terminal';
  if (process.env.CI) return 'the TUI does not run in CI';
  if ('COHORTE_RUN_ID' in process.env) return 'the TUI is the developer\'s — not available to an agent of a cohorte run';
  if (!scopeOf(globalDir).projects.length) return 'no cohorte project here or below — run /cohorte-setup in one first';
  return null;
}

/** One child `cohorte` verb, its output collected. */
function verb(args, root) {
  return new Promise((resolve) => {
    let text = '';
    const c = spawn(process.execPath, [CLI, ...args, '--project', root], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    c.stdout.on('data', (d) => { text += d; }); c.stderr.on('data', (d) => { text += d; });
    c.on('error', (e) => resolve({ code: 1, text: e.message }));
    c.on('close', (code) => resolve({ code: code == null ? 1 : code, text: text.trim() }));
  });
}

/** What Claude Code tells the agent when its run is cut, said for the person reading: it is no error of theirs. */
const CUT = [
  [/^The user doesn't want to proceed with this tool use|^The user declined to answer/, 'stopped here: nobody had answered'],
  [/^Tool permission request failed/, 'stopped here: it needed a permission nobody could give'],
  [/^Refused: this runs in the background/, 'refused: outside what this project allows — it goes on without it'],
];
function logOf(run, worktree) {
  const out = [];
  const home = require('os').homedir();
  // the paths every line repeats: the worktree's is dropped, cohorte's own scripts keep their name, home is ~
  // (Windows: an agent writes them with either separator, and a drive in front)
  const both = (dir) => [`${dir}/`, `${dir}\\`, `${dir.replace(/\\/g, '/')}/`];
  const cut = (t, dir, by) => both(dir).reduce((x, d) => x.split(d).join(by), t);
  const short = (s) => cut((worktree ? cut(s, worktree, '') : s).replace(/(?:~|[A-Za-z]:|\/)[^\s"']*[\\/]cohorte[\\/]pipeline[\\/]scripts[\\/]/g, ''), home, '~/');
  for (const e of (run ? run.events : []).slice(-LOG_LINES * 3)) {
    if (e.kind === 'text') out.push({ kind: 'text', text: String(e.text).trim() });
    else if (e.kind === 'tool') out.push({ kind: 'tool', text: short(`${e.name}${e.summary ? ` ${e.summary}` : ''}`).replace(/\s+/g, ' ').slice(0, 300) });
    else if (e.kind === 'tool_result' && e.error) {
      const said = String(e.text).trim(); const cut = CUT.find(([re]) => re.test(said));
      out.push(cut ? { kind: 'info', text: `  (${cut[1]})` } : { kind: 'error', text: said.slice(0, 400) });
    }
    else if (e.kind === 'reply') out.push({ kind: 'you', text: String(e.text).trim() });
    else if (e.kind === 'stderr') out.push({ kind: 'error', text: String(e.text).trim() });
    else if (e.kind === 'system') out.push({ kind: 'info', text: String(e.text).trim() });
  }
  return out.filter((l) => l.text).slice(-LOG_LINES);
}

function createHost({ globalDir, version, scope }) {
  const { engine, tracker, history, runsLib } = flowCli.loadEngine();
  const dist = path.join(__dirname, '..', 'engine', 'dist');
  const lib = (n) => require(path.join(dist, 'src', `${n}.js`));
  const { parseReviewReport } = lib('findings');
  const { decideFor, decideStamp } = lib('decide');
  const { redNext, redOfReport } = lib('prred');
  const { headSha } = lib('basesync');
  const { changesOf, fileDiff } = lib('changes');
  const { readProfile } = lib('ops');
  const { policyOf } = lib('settings');
  const eyes = engine.createEngine({ globalDir, by: 'cli', readOnly: true });
  const known = new Set(registry.load(globalDir).map((p) => p.id));
  for (const p of scope.projects) if (!known.has(p.id)) eyes.flow.remember(p);
  // the engine that writes: built at the first decision (like any verb, it then recovers what a dead driver left)
  let hands = null;
  const write = (p) => { hands = hands || engine.createEngine({ globalDir, by: 'cli' }); registry.add(globalDir, p.root); return hands; };
  const errors = [];

  const projectsOf = (all) => {
    if (!all) return scope.projects;
    const others = registry.load(globalDir).filter((p) => fs.existsSync(p.root) && !scope.projects.some((x) => x.id === p.id));
    return [...scope.projects, ...others];
  };
  const find = (pid) => projectsOf(true).find((p) => p.id === pid);
  const nameOf = (p) => { try { return JSON.parse(fs.readFileSync(path.join(p.root, '.claude', 'profile.json'), 'utf8')).name || path.basename(p.root); } catch { return path.basename(p.root); } };

  // ---- what a ticket that waits shows: what there is to decide, what failed on its PR, what it changed ----
  // the open PRs, looked at as often as an epic's run does; each failing log is read once (prwatch.ts)
  const watch = new (lib('prwatch').PrWatch)(lib('gitinfo'), Number(process.env.COHORTE_MERGE_POLL_MS) || 60000);
  const profileOf = (p) => { try { return readProfile(p.root) || {}; } catch { return {}; } };
  /** `make()` again only when `stamp` moved: the screen asks every second. */
  const kept = (cache, key, stamp, make) => { const was = cache.get(key); if (was && was.stamp === stamp) return was.value; const value = make(); cache.set(key, { stamp, value }); return value; };
  const decided = new Map(); const reports = new Map(); const changed = new Map(); const heads = new Map();
  /** The worktree's commit, asked again every three seconds. */
  const headOf = (wt) => kept(heads, wt, Math.floor(Date.now() / 3000), () => headSha(wt));
  const decideOf = (p, f) => (f.checkpoint && f.checkpoint.kind !== 'cp1'
    ? kept(decided, `${p.id}/${f.id}`, `${f.updatedAt}|${f.checkpoint.openedAt}|${decideStamp(f)}`, () => decideFor(f, profileOf(p), eyes.flow.constructor.dodOf)) : null);
  /** The PR as it is now (the record is only as recent as the last verb that looked), and what is red in it. */
  const pullOf = (p, f) => {
    const watched = () => { const seen = f.branch && f.pr ? watch.look(p.root, f.branch) : null; return seen && seen.pull.number === f.pr.number ? seen : null; };
    if (f.phase === 'cp2' && f.checkpoint && f.checkpoint.cause === 'pr-checks' && f.pr) {
      const at = watched();
      // green again (a job run again on the forge, a push by hand): the question no longer stands — the flow closes it at
      // its next look (flow.ts pollPRHeld), the screen already shows the PR it goes back to
      if (at && at.pull.checks === 'success') return { pr: { ...f.pr, checks: 'success' }, red: null, green: true };
      const again = !!at && (at.pull.checks === 'pending' || !!(at.pull.survey && at.pull.survey.pending));
      const file = path.join(f.worktree || '', 'specs', 'reports', `${f.id}.pr-checks.md`);
      let stamp = null;
      try { const s = fs.statSync(file); stamp = s.size < 2e6 ? `${s.mtimeMs}:${s.size}` : null; } catch { /* no report: the reason says it */ }
      const failed = stamp ? kept(reports, `${p.id}/${f.id}`, stamp, () => redOfReport(fs.readFileSync(file, 'utf8'))) : [];
      return { pr: f.pr, red: { pr: f.pr.number, failed, other: [], passed: null, reading: false, next: 'start', cap: 0, rounds: f.prFix ? f.prFix.rounds : 0, note: again ? 'Its checks are running again: if they turn green, this question closes by itself.' : '' } };
    }
    if (f.phase !== 'pr' || !f.pr || f.pr.state !== 'OPEN' || !f.branch) return { pr: f.pr || null, red: null };
    const seen = watched(); const pull = seen ? seen.pull : null;
    // a job failed and another still runs: the checks have not ended, and nothing starts before they have
    const checks = pull ? (pull.checks === 'failure' && pull.survey && pull.survey.pending ? 'pending' : pull.checks) : f.pr.checks;
    // no check at all, some minutes after the last stage: this repository runs none
    const last = f.stages[f.stages.length - 1];
    const noChecks = !!pull && !checks && Date.now() - Date.parse((last && last.endedAt) || f.updatedAt) > 300000;
    const pr = { ...f.pr, checks, ...(noChecks ? { noChecks } : {}) };
    if (checks !== 'failure') return { pr, red: null };
    const cap = policyOf(profileOf(p)).prFixRounds; const rounds = f.prFix ? f.prFix.rounds : 0; const set = eyes.flow.settings.get(p.id);
    const worktree = !!f.worktree && fs.existsSync(f.worktree);
    const next = redNext({ survey: pull ? pull.survey : null, cap, rounds, autonomy: set.autonomy, autopilot: set.autopilot, worktree, unpushed: eyes.flow.constructor.unpushed(f),
      head: worktree ? headOf(f.worktree) : null, pullHead: (pull && pull.head) || null, fixHead: (f.prFix && f.prFix.head) || null });
    return { pr, red: { pr: pr.number, failed: pull ? seen.failed : [], other: pull && pull.survey ? pull.survey.other : [], passed: pull && pull.passed !== undefined ? pull.passed : null, reading: !pull || seen.reading,
      next, cap, rounds, note: next === 'elsewhere' ? `These checks are of a commit this worktree does not have (${pull.head.slice(0, 8)}, pushed from elsewhere), and cohorte repairs only what it pushed. Pull it into ${f.worktree}, or fix it where it was pushed.` : '' } };
  };
  /** What the ticket changed: git is asked in the background, again when it is older than ten seconds. Null: not known yet. */
  const changesFor = (p, f) => {
    const key = `${p.id}/${f.id}`;
    const x = changed.get(key) || { at: 0, view: null, busy: null }; changed.set(key, x);
    if (!x.busy && Date.now() - x.at > 10000) {
      x.busy = changesOf(f.worktree, profileOf(p)).catch((e) => ({ base: '', groups: [], files: 0, more: 0, error: String((e && e.message) || e) }))
        .then((view) => { x.view = view; x.at = Date.now(); x.busy = null; return view; });
    }
    return x;
  };

  const featureOf = (p, f, runs) => {
    const { flow } = eyes;
    const lost = flow.lostDriver(f);
    // between two stages, a drive that hands the feature to a fresh one (cohorte was updated under it) leaves it with
    // no driver for a moment: it is still driven, not "nothing moves it any more"
    const handing = !!f.yielded && f.phase === 'autopilot' && Date.now() - new Date(f.yielded.at).getTime() < 120000;
    const driven = (!!f.driver && !lost) || handing;
    const stage = [...f.stages].reverse().find((x) => x.status === 'running');
    const asks = []; let permission = null;
    for (const r of runs) {
      if (r.meta.featureId !== f.id || r.status !== 'running') continue;
      for (const x of r.pending.values()) {
        if (x.deciding) continue;
        if (x.kind === 'permission') { permission = permission || flowCli.whatOf(x); continue; }
        asks.push({ runId: r.id, requestId: x.requestId, stage: r.meta.stage || r.meta.role, questions: x.questions || [], kept: false, here: runsLib.remoteAnswerable(r, x),
          ...(x.advice ? { advice: `The decider would pick: ${x.advice.choice || '(nothing)'} — handed to you: ${x.advice.escalated}` } : {}) });
      }
    }
    if (!driven) for (const k of f.questions || []) if (!k.answers) asks.push({ runId: k.runId, requestId: k.requestId, stage: k.stage, questions: k.questions, kept: true, here: true });
    const control = flow.controlRequest(p.id, f.id);
    const { pr, red, green } = pullOf(p, f);
    return { id: f.id, title: f.title, phase: green ? 'pr' : f.phase, checkpoint: green ? null : f.checkpoint || null, costUsd: f.costUsd || 0, error: f.error || null, warning: f.warning || null,
      lastStage: f.stages.length ? f.stages[f.stages.length - 1].stage : null, reviews: f.stages.filter((x) => x.stage === 'review' && x.status !== 'stopped').length,
      stage: stage ? stage.stage : null, model: stage ? stage.model : null, since: stage ? stage.startedAt : null, driven, lost: !!lost, pausing: control ? control.action : null,
      asks, permission, pr, red, decide: green ? null : decideOf(p, f), pendingStage: f.pending ? f.pending.stage : null, sessionLead: !!f.sessionLead, leadBusy: f.phase === 'framing' && driven };
  };

  /** The detached drive of a verb, as an outcome. */
  const drive = async (p, id, args, done) => {
    const eng = write(p);
    const lines = [];
    const out = { line: (s) => { if (s) lines.push(s); }, result: () => {} };
    const code = await flowCli.detach({ args, id, p, eng, out, drives: path.join(eng.dataDir, 'drives', p.id), history });
    const last = lines.join('\n').trim().split('\n').filter((l) => l.trim()).pop() || '';
    if (code === flowCli.EXIT.person) return { ok: false, message: last, terminal: args };
    // it ended at once, resting on a checkpoint: nothing failed
    return code === 0 || code === flowCli.EXIT.waiting ? { ok: true, message: done } : { ok: false, message: last || `cohorte ${args[0]} failed (exit ${code})` };
  };

  /**
   * A decision taken here moved a ticket of a `cohorte run`: when that run's orchestrator is gone and nobody asked for
   * that, it is started again in the background, as the verbs do (flow-run.js revive) — and the outcome says it; a run
   * the developer cancelled, paused or stopped is left as it is, and said.
   */
  const MOVES = new Set(['take', 'reply', 'reframe', 'approve', 'continue', 'correct', 'defer', 'answer', 'resume', 'merge']);
  const RUN_SAYS = { started: 'was started again', ended: 'has nothing it can start now', failed: 'could not be started again: cohorte run --status',
    cancelled: 'is cancelled: no other ticket starts', paused: 'is paused: no other ticket starts', interrupted: 'was stopped: no other ticket starts', rested: 'has no orchestrator: no other ticket starts' };
  const withRun = async (p, id, outcome) => {
    if (!outcome || !outcome.ok || outcome.terminal) return outcome;
    try {
      const eng = write(p);
      const said = await reviveFor({ eng, p, drives: path.join(eng.dataDir, 'drives', p.id), history, restOf: flowCli.restOf, parked: flowCli.parked, whatOf: flowCli.whatOf }, id);
      if (!said.length) return outcome;
      return { ...outcome, message: [outcome.message, ...said.map((r) => `the run of ${r.key} ${RUN_SAYS[r.kind] || r.kind}`)].filter(Boolean).join(' — ') };
    } catch { return outcome; }
  };

  const notify = notifierOf();
  const host = {
    version,
    ...(notify ? { notify } : {}),

    snapshot(all) {
      const ps = projectsOf(all);
      const rows = []; const errs = errors.slice(-1);
      for (const p of ps) {
        const name = nameOf(p);
        let tickets = [];
        try { tickets = eyes.flow.tracker(p).list(); } catch (e) { errs.push(`${name}: ${e.message}`); }
        const runs = eyes.runs.forProject(p.id);
        const features = new Map(eyes.flow.features.list(p.id).map((f) => [f.id, f]));
        const epics = new Map(runsOf(eyes, p, history).filter((r) => r.epic).map((r) => [r.epic.id, { state: r.state, running: r.running, paused: pausedRun(eyes, p, r.key), orchestrator: r.orchestrator, parallel: r.parallel }]));
        const add = (id, ticket) => { const f = features.get(id); features.delete(id); rows.push({ projectId: p.id, project: name, id, ticket, feature: f ? featureOf(p, f, runs) : null, run: epics.get(id) || null }); };
        for (const t of tickets) add(t.id, t);
        for (const id of [...features.keys()]) add(id, null);
        // COH-65: the conversations with the PO started here — until the tickets it wrote are rows of their own
        for (const t of eyes.flow.talks(p.id)) {
          if (t.dropped) continue;
          const r = eyes.runs.get(t.runId);
          if (!r) continue;
          const writing = r.status === 'running';
          const asks = writing ? [] : t.questions.map((q) => ({ runId: r.id, requestId: q.requestId, stage: 'po', questions: q.questions, kept: true, here: true }));
          if (!writing && !asks.length && Object.keys(r.tickets || {}).length) continue;
          const words = t.need.replace(/\s+/g, ' ').trim();
          rows.push({ projectId: p.id, project: name, id: `talk-${r.id}`, ticket: null, feature: null, run: null,
            talk: { runId: r.id, title: words.length > 48 ? `${words.slice(0, 47)}…` : words, need: t.need, writing, asks,
              error: r.status === 'failed' ? String((r.result && r.result.text) || 'its run failed').slice(0, 300) : null, costUsd: (r.result && r.result.costUsd) || 0 } });
        }
      }
      let notice = null;
      if (!rows.length && ps.length === 1) {
        const other = flowCli.otherProfiles(globalDir, ps[0].id);
        if (other.length) notice = `This project's tickets are in another Claude profile (${other.join(', ')}). Quit, then run: export CLAUDE_CONFIG_DIR=${other[0]}`;
      }
      return { rows, projects: ps.map((p) => ({ id: p.id, name: nameOf(p), root: p.root })), errors: errs, notice,
        scope: all ? 'all projects' : scope.name || (ps[0] ? nameOf(ps[0]) : '') };
    },

    detail(pid, id) {
      if (id.startsWith('talk-')) { // COH-65: a conversation with the PO: what was said
        const run = eyes.runs.get(id.slice(5));
        if (!run) return null;
        const said = [...run.events].reverse().find((e) => e.kind === 'text' && !e.sub);
        return { says: said ? String(said.text).trim() : '', log: logOf(run, null), plan: null, worktree: null, stages: [], findings: [], deferred: [], decided: [] };
      }
      const p = find(pid); const f = eyes.flow.features.get(pid, id);
      if (!f) return null;
      const lastStage = f.stages[f.stages.length - 1];
      const run = eyes.runs.get(f.currentRunId || '') || (lastStage && eyes.runs.get(lastStage.runId)) || (f.leadRunId && eyes.runs.get(f.leadRunId)) || null;
      let rr = null;
      try { rr = f.worktree ? parseReviewReport(fs.readFileSync(path.join(f.worktree, 'specs', 'reports', `${id}.md`), 'utf8')) : null; } catch { rr = null; }
      const list = (xs) => (xs || []).slice(0, 40).map((x) => ({ severity: x.severity, where: x.file ? `${x.file}${x.line ? `:${x.line}` : ''}` : '', problem: x.problem }));
      const said = run && run.status !== 'running' || (run && run.pending.size) ? [...run.events].reverse().find((e) => e.kind === 'text' && !e.sub) : null;
      return {
        says: said ? String(said.text).trim() : '',
        log: logOf(run, f.worktree), plan: f.plan || null, worktree: f.worktree || null,
        stages: f.stages.map((s) => ({ stage: s.stage, status: s.status, costUsd: s.costUsd == null ? null : s.costUsd, verdict: s.verdict || null, note: s.note || '', startedAt: s.startedAt, endedAt: s.endedAt || null })),
        findings: list(rr && rr.findings), deferred: list(rr && rr.deferred),
        decided: f.decisions.filter((d) => d.by !== 'human' && !d.contested).map((d) => ({ question: d.question, chosen: d.chosen })),
        ...(f.worktree && ((f.checkpoint && f.checkpoint.kind !== 'cp1') || (p && pullOf(p, f).red)) ? { changes: changesFor(p || { id: pid, root: f.worktree }, f).view } : {}),
      };
    },

    async fileDiff(pid, id, file) {
      const p = find(pid); const f = p && eyes.flow.features.get(pid, id);
      if (!f || !f.worktree) return { path: file, state: '', lines: [], note: 'Its worktree is gone.' };
      const x = changesFor(p, f);
      return fileDiff(f.worktree, x.view || await x.busy, file);
    },

    async act(pid, id, req) {
      const p = find(pid);
      const done = await host.decide(pid, id, req);
      return p && MOVES.has(req.name) && !id.startsWith('talk-') ? withRun(p, id, done) : done;
    },

    async decide(pid, id, req) {
      const p = find(pid);
      if (!p) throw new Error('this project is no longer registered');
      const text = (req.text || '').trim();
      const { flow, runs } = write(p);
      // COH-65: a conversation with the PO — each answer, reply or change is its next turn, in the background
      const toPO = async (runId, note, done) => {
        const r = await verb(['ticket', 'ask', '--to', runId, '--note', note, '--detach'], p.root);
        return r.code === 0 ? { ok: true, message: done } : { ok: false, message: r.text.split('\n').filter((l) => l.trim()).pop() || 'the product owner did not answer' };
      };
      if (id.startsWith('talk-')) {
        const runId = id.slice(5);
        if (req.name === 'drop') {
          const r = await verb(['ticket', 'ask', '--drop', runId], p.root);
          return r.code === 0 ? { ok: true, message: 'Dropped: no ticket is filed' } : { ok: false, message: r.text.split('\n').pop() || 'not dropped' };
        }
        if (req.name === 'reply') return toPO(runId, text, 'Sent to the product owner');
        if (req.name === 'answer') {
          const said = Object.entries(req.answers || {}).map(([q, v]) => `You asked: ${q}\nMy answer: ${Array.isArray(v) ? v.join(', ') : v}`).join('\n\n');
          return toPO(runId, said, 'Sent to the product owner');
        }
        throw new Error(`${req.name} is not for a conversation`);
      }
      if (req.name === 'change') {
        const t = flow.tracker(p).get(id);
        if (!t || !t.conversation) throw new Error('this ticket was not written with the product owner here');
        return toPO(t.conversation, `A change to the ticket "${t.title}" (${t.id}): ${text}`, 'Sent to the product owner: the ticket is written again');
      }
      const f = flow.features.get(p.id, id);
      const cp = f && f.checkpoint ? f.checkpoint.kind : null;
      const asked = f ? null : flow.tracker(p).get(id);
      if (asked && asked.type === 'epic') { // its orchestrator is a background process of its own: `cohorte run`
        const was = runsOf(eyes, p, history).find((r) => r.epic && r.epic.id === id);
        const going = !!was && was.running;
        // started again: the run it was (its --parallel), not a new one with the default
        const start = ['--detach', ...(was && was.parallel !== 2 ? ['--parallel', String(was.parallel)] : [])];
        const how = req.name === 'run' || (req.name === 'resume' && !going) ? start : { pause: ['--pause'], cancel: ['--cancel'], resume: ['--resume'] }[req.name];
        if (!how) throw new Error(`${req.name} is not for an epic`);
        const r = await verb(['run', id, ...how], p.root);
        if (r.code !== 0 && r.code !== flowCli.EXIT.waiting) return { ok: false, message: r.text.split('\n').filter((l) => l.trim()).pop() || 'the run did not answer' };
        return { ok: true, message: { run: 'The epic is running: what waits on you comes up here', resume: 'The run goes on', pause: 'Paused: no other ticket starts, the stages in flight end first', cancel: 'The run is stopping' }[req.name] };
      }
      // the decision is recorded here, as the person's; the stage it starts is left to the background drive
      const decide = async (action, done) => {
        flow.checkpoint(p.id, id, { action, text, defer: true });
        return drive(p, id, ['autopilot', id], done);
      };
      switch (req.name) {
        case 'validate': case 'reject': {
          const t = flow.decideTicket(p.id, id, req.name);
          await tracker.settleMoves();
          if (flow.provider(p.id).capabilities.remote) {
            void verb(['ticket', 'push', id], p.root).then((r) => { if (r.code !== 0) errors.push(`${id} is ${t.status} here, but your tracker was not updated: ${r.text.split('\n').pop()}`); });
            // COH-66: its epic, when this closed or reopened it
            const epic = t.parent ? flow.tracker(p).get(t.parent) : null;
            if (epic && trackerMirror.epicDue(write(p), p, epic)) void verb(['ticket', 'push', epic.id], p.root).then((r) => { if (r.code !== 0) errors.push(`${epic.id} is ${epic.status} here, but your tracker was not updated: ${r.text.split('\n').pop()}`); });
            return { ok: true, message: `${id} is now ${t.status} — your tracker follows in the background` };
          }
          return { ok: true, message: `${id} is now ${t.status}` };
        }
        case 'take': return drive(p, id, ['take', id], 'Taken: the lead frames it, its plan will wait for you here');
        case 'reply': return drive(p, id, ['lead', id, '--note', text], 'Sent to the lead');
        case 'reframe': return drive(p, id, ['lead', id, '--note',
          `The autopilot paused at CP2: ${f && f.checkpoint ? f.checkpoint.reason : ''}.\nThe developer asks you to re-frame: ${text}\nUpdate the spec (it may be frozen: edit it in place, keep it frozen) and post a new cohorte-plan block.`], 'Sent to the lead: a new plan will wait for you here');
        case 'approve':
          if (cp === 'cp1') return drive(p, id, ['checkpoint', id, 'approve', '--note', `approved in the TUI${text ? `: ${text}` : ''}`], 'Approved: the lead freezes the spec, then the autopilot runs');
          if (cp !== 'cp3') throw new Error('nothing to approve: the checkpoint has closed');
          return decide('approve', 'Shipping: the PR opens in the background');
        case 'continue':
          // a close-out (journal) starts where the decision is taken: let the drive take it
          if (f && flow.constructor.closingInterrupted(f)) return drive(p, id, ['checkpoint', id, 'continue', '--note', text || 'continue, typed in the TUI'], 'Resumed');
          return decide('continue', 'The autopilot goes on');
        case 'correct':
          // at "not ready" the correction goes to the lead, which answers in the process that asks it
          if (f && f.checkpoint && f.checkpoint.cause === 'not-ready') return drive(p, id, ['checkpoint', id, 'correct', '--note', text], 'Sent to the lead');
          return decide('correct', 'The correction is running');
        case 'defer': return decide('defer', f && f.checkpoint && f.checkpoint.cause === 'out-of-reach' ? 'Left open until CP3; the rest goes on' : 'The remaining findings are parked; verify comes next');
        case 'abandon': return { ok: true, message: '', terminal: ['checkpoint', id, 'abandon'] };
        case 'answer': {
          const { ask, answers } = req;
          if (ask.stage === 'lead') { // its turn is over: the answer is the next one
            const said = Object.entries(answers).map(([q, v]) => `You asked: ${q}\nMy answer: ${Array.isArray(v) ? v.join(', ') : v}`).join('\n\n');
            return drive(p, id, ['lead', id, '--note', said], 'Sent to the lead');
          }
          if (ask.kept) {
            flow.answerKept(p.id, id, ask.requestId, Object.fromEntries(Object.entries(answers).map(([q, v]) => [q, Array.isArray(v) ? v.join(', ') : String(v)])), 'typed in the TUI');
            return { ok: true, message: 'Recorded: applied when the stage resumes' };
          }
          const r = runs.get(ask.runId);
          if (r && flow.answerRun(r, ask.requestId, 'allow', answers)) return { ok: true, message: 'Answer sent' };
          return { ok: false, message: 'Not sent: it was answered elsewhere, or only the terminal that runs it may answer' };
        }
        case 'pause': case 'cancel':
          if (!flow.requestControl(p.id, id, req.name)) throw new Error('the autopilot is not running any more');
          return { ok: true, message: req.name === 'pause' ? 'It will stop when this stage ends' : 'Stopping' };
        case 'resume':
          if (f && f.phase === 'autopilot' && flow.clearControl(p.id, id)) return { ok: true, message: 'The pause is withdrawn' };
          if (f && f.phase === 'pr') return drive(p, id, ['autopilot', id], 'Reading what failed: the fix, or its question, comes up here');
          return drive(p, id, ['autopilot', id], 'Resumed');
        case 'merge':
          // the CP2 of red checks that are green again closes at a look (flow.ts pollPRHeld): then it merges
          if (cp === 'cp2' && f.checkpoint.cause === 'pr-checks') await flow.checkPR(p.id, id);
          flow.merge(p.id, id, { defer: true });
          return drive(p, id, ['autopilot', id], 'Merging');
        default: throw new Error(`unknown action ${req.name}`);
      }
    },

    /** COH-65: a need, in the developer's words: the PO writes the ticket with them, in the background. */
    async ask(pid, text) {
      const p = find(pid);
      if (!p) throw new Error('this project is no longer registered');
      const r = await verb(['ticket', 'ask', text, '--detach'], p.root);
      if (r.code !== 0) return { ok: false, message: r.text.split('\n').filter((l) => l.trim()).pop() || 'the product owner could not start' };
      const runId = (/conversation (\S+)/.exec(r.text) || [])[1];
      return { ok: true, message: 'The product owner is on it: its questions come up here', ...(runId ? { select: `talk-${runId}` } : {}) };
    },

    async pull(pid) {
      const p = find(pid);
      if (!p) throw new Error('this project is no longer registered');
      const r = await verb(['ticket', 'pull'], p.root);
      const lines = r.text.split('\n').filter(Boolean);
      if (r.code !== 0) return { ok: false, message: lines.pop() || 'the pull failed' };
      const warn = lines.filter((l) => l.startsWith('cohorte: '));
      const n = lines.filter((l) => !l.startsWith('cohorte: ') && !l.startsWith('nothing to pull')).length;
      return { ok: true, message: [`${n} ticket${n === 1 ? '' : 's'} pulled`, ...warn.map((l) => l.slice(9))].join(' — ') };
    },
  };
  return host;
}

async function main({ globalDir, version }) {
  const { start } = await import(pathToFileURL(BUNDLE).href);
  const host = createHost({ globalDir, version, scope: scopeOf(globalDir) });
  for (;;) {
    const left = await start(host);
    if (!left.handOff) return 0;
    // the plain terminal finishes it, then the screen comes back
    const p = registry.load(globalDir).find((x) => x.id === left.projectId) || here(globalDir);
    console.log(`$ cohorte ${left.handOff.join(' ')}\n`);
    spawnSync(process.execPath, [CLI, ...left.handOff, '--project', p.root], { stdio: 'inherit', cwd: p.root });
    // asked by a child: a reader on this process's stdin would leave the next screen without a keyboard
    const ask = "const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout }); let q = 1; rl.question('\\nEnter: back to the screen · q: quit ', (a) => { q = a.trim().toLowerCase() === 'q' ? 1 : 0; rl.close(); }); rl.on('close', () => process.exit(q));";
    const go = spawnSync(process.execPath, ['-e', ask], { stdio: 'inherit' }).status === 0;
    if (!go) return 0;
  }
}

module.exports = { main, unavailable, createHost, scopeOf, notifierOf };
