'use strict';
// What there is to see of a ticket beyond its record: what it waits on the developer to decide, what failed on its PR, what
// it changed, what its stages did and say. Read by the screen (tui.js) and by the reads of the CLI (flow.js: ticket show
// --detail, ticket log, ticket diff) — one reading, so a tool over the CLI shows what the screen shows. Nothing here writes.

const fs = require('fs');
const path = require('path');

const LOG_LINES = 80;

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

/** `eyes`: an engine that only reads; `lib`: a module of engine/dist/src; `runsLib`: its runs.js; `whatOf`: flow.js's words for what is asked. */
function createView({ eyes, lib, runsLib, whatOf }) {
  const { parseReviewReport } = lib('findings');
  const { decideFor, decideStamp, toSignOff } = lib('decide');
  const { redNext, redOfReport } = lib('prred');
  const { headSha } = lib('basesync');
  const { changesOf, fileDiff } = lib('changes');
  const { readProfile } = lib('ops');
  const { policyOf } = lib('settings');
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

  /** What waits for an answer of the developer's: asked by a run that goes on, or `kept` from one that stopped. */
  const asksOf = (f, runs, driven) => {
    const asks = []; let permission = null;
    for (const r of runs) {
      if (r.meta.featureId !== f.id || r.status !== 'running') continue;
      for (const x of r.pending.values()) {
        if (x.deciding) continue;
        if (x.kind === 'permission') { permission = permission || whatOf(x); continue; }
        asks.push({ runId: r.id, requestId: x.requestId, stage: r.meta.stage || r.meta.role, questions: x.questions || [], kept: false, here: runsLib.remoteAnswerable(r, x),
          ...(x.advice ? { advice: `The decider would pick: ${x.advice.choice || '(nothing)'} — handed to you: ${x.advice.escalated}` } : {}) });
      }
    }
    if (!driven) for (const k of f.questions || []) if (!k.answers) asks.push({ runId: k.runId, requestId: k.requestId, stage: k.stage, questions: k.questions, kept: true, here: true });
    return { asks, permission };
  };
  /** The run that says what the ticket does now, or did last. */
  const runOf = (f) => {
    const lastStage = f.stages[f.stages.length - 1];
    return eyes.runs.get(f.currentRunId || '') || (lastStage && eyes.runs.get(lastStage.runId)) || (f.leadRunId && eyes.runs.get(f.leadRunId)) || null;
  };
  /** The last words of a run that ended or waits; nothing while it still writes. */
  const saysOf = (run) => {
    const said = run && (run.status !== 'running' || run.pending.size) ? [...run.events].reverse().find((e) => e.kind === 'text' && !e.sub) : null;
    return said ? String(said.text).trim() : '';
  };
  const detailOf = (f) => {
    let rr = null;
    try { rr = f.worktree ? parseReviewReport(fs.readFileSync(path.join(f.worktree, 'specs', 'reports', `${f.id}.md`), 'utf8')) : null; } catch { rr = null; }
    const list = (xs) => (xs || []).slice(0, 40).map((x) => ({ severity: x.severity, where: x.file ? `${x.file}${x.line ? `:${x.line}` : ''}` : '', problem: x.problem }));
    return {
      run: runOf(f),
      stages: f.stages.map((s) => ({ stage: s.stage, status: s.status, costUsd: s.costUsd == null ? null : s.costUsd, verdict: s.verdict || null, note: s.note || '', startedAt: s.startedAt, endedAt: s.endedAt || null })),
      findings: list(rr && rr.findings), deferred: list(rr && rr.deferred),
      decided: toSignOff(f.decisions).map((d) => ({ question: d.question, chosen: d.chosen })),
    };
  };
  const diffOf = async (p, f, file) => {
    if (!f.worktree) return { path: file, state: '', lines: [], note: 'Its worktree is gone.' };
    const x = changesFor(p, f);
    return fileDiff(f.worktree, x.view || await x.busy, file);
  };
  /**
   * All of it at once, for a verb that answers and exits: the forge and git are waited for, not looked at again later.
   * `questions[].answer`: where an answer is taken — `here` (cohorte ticket answer, from a tool too), `terminal` (the same,
   * typed at one), `lead` (a reply to the lead), `run` (only the process that runs it).
   */
  const wholeOf = async (p, f, runs) => {
    const { run, decided: _, ...seen } = detailOf(f);
    if (f.pr && f.branch && (f.phase === 'pr' || (f.checkpoint && f.checkpoint.cause === 'pr-checks'))) await watch.once(p.root, f.branch);
    const { pr, red, green } = pullOf(p, f);
    if (red && red.reading) Object.assign(red, { reading: false, note: red.note || 'GitHub could not be read: what failed is not known.' });
    const { asks } = asksOf(f, runs, !!f.driver && !eyes.flow.lostDriver(f));
    const where = (a) => (a.stage === 'lead' ? 'lead' : a.kept ? ((f.questions || []).some((k) => k.requestId === a.requestId && k.remote) ? 'here' : 'terminal') : a.here ? 'here' : 'run');
    return { ...seen, says: saysOf(run), pr, red, decide: green ? null : decideOf(p, f), changes: f.worktree ? await changesOf(f.worktree, profileOf(p)).catch((e) => ({ base: '', groups: [], files: 0, more: 0, error: String((e && e.message) || e) })) : null,
      questions: asks.map(({ here: _h, ...a }) => ({ ...a, answer: where({ ...a, here: _h }) })) };
  };
  return { decideOf, pullOf, changesFor, asksOf, runOf, saysOf, detailOf, diffOf, wholeOf };
}

module.exports = { createView, logOf, LOG_LINES };
