// The TUI's model: what the screen shows and which keys act, computed from a snapshot — no terminal, no I/O.
// Everything a project or an agent wrote (titles, questions, log lines) goes through clean() before it is drawn:
// an escape sequence in it would otherwise drive the developer's terminal.

import stringWidth from 'string-width';
import type { Checkpoint, FeatureView, KeptQuestion, PendingQuestion, Ticket } from '../shared/api';

export interface QuestionAsk { runId: string; requestId: string; stage: string; questions: PendingQuestion[]; /** Its run has stopped: the answer is kept for the next stage. */ kept: boolean; /** May be answered from here (a security or cost question of a live run is answered where it runs). */ here: boolean; advice?: string }
export interface TuiFeature extends Pick<FeatureView, 'id' | 'title' | 'phase' | 'checkpoint' | 'costUsd' | 'error' | 'warning'> {
  stage: string | null; /** The last stage that ran, running or not; how many reviews there were. */ lastStage: string | null; reviews: number; model: string | null; since: string | null; driven: boolean; lost: boolean;
  pausing: 'pause' | 'cancel' | null; asks: QuestionAsk[]; permission: string | null;
  pr: FeatureView['pr']; pendingStage: string | null; sessionLead: boolean; leadBusy: boolean;
}
/** An epic driven by `cohorte run`: its orchestrator's state, as the run's file says. `orchestrator`: who drives it —
 *  `running`, or why nobody does (`gone`, `rested`: nobody asked · `cancelled`, `interrupted`: the developer did). */
export interface EpicRun { state: string; running: boolean; paused: boolean; orchestrator?: string }
/** COH-65: a conversation with the product owner, started from the screen: the ticket it is writing with you. */
export interface TuiTalk { runId: string; title: string; need: string; writing: boolean; asks: QuestionAsk[]; error: string | null; costUsd: number }
export interface TuiRow { projectId: string; project: string; id: string; ticket: Ticket | null; feature: TuiFeature | null; run?: EpicRun | null; talk?: TuiTalk | null }
/** What a row is called. */
export const titleOf = (r: TuiRow): string => clean(r.ticket?.title || r.feature?.title || r.talk?.title || r.id, true);
export interface Snapshot { rows: TuiRow[]; projects: { id: string; name: string; root: string }[]; errors: string[]; notice: string | null; /** What the screen looks at: a project's name, or a folder's. */ scope: string; /** The one project the screen is narrowed to (COH-65). */ focus?: string | null }

export type LogKind = 'text' | 'tool' | 'error' | 'you' | 'info';
export interface LogLine { kind: LogKind; text: string }
export interface Detail {
  log: LogLine[]; stages: { stage: string; status: string; costUsd: number | null; verdict: string | null; note: string; startedAt: string; endedAt: string | null }[];
  /** The last words of the run that waits (the lead's, as a rule). */
  says: string;
  plan: FeatureView['plan']; findings: { severity: string; where: string; problem: string }[]; deferred: { severity: string; where: string; problem: string }[];
  decided: { question: string; chosen: string }[]; worktree: string | null;
}

export type Group = 'you' | 'running' | 'pr' | 'todo' | 'done';
export const GROUPS: { key: Group; label: string }[] = [
  { key: 'you', label: 'Waiting on you' }, { key: 'running', label: 'Running' }, { key: 'pr', label: 'Pull requests' },
  { key: 'todo', label: 'To do' }, { key: 'done', label: 'Done' },
];

/** Text safe to draw: no escape sequence, no control character; a tab is a space. Newlines stay unless `line`. */
export function clean(s: unknown, line = false): string {
  const t = String(s ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  return line ? t.replace(/\s+/g, ' ').trim() : t;
}

const OVER = ['done', 'abandoned'];
const live = (f: TuiFeature): boolean => !OVER.includes(f.phase) && f.phase !== 'failed';

export function groupOf(r: TuiRow): Group {
  if (r.talk) return r.talk.writing ? 'running' : 'you';
  const f = r.feature;
  if (f && f.phase === 'done') return 'done';
  if (f && live(f)) {
    if (f.checkpoint || f.lost || f.permission || f.asks.length) return 'you';
    if (f.phase === 'framing' && !f.leadBusy) return 'you';
    if (f.pendingStage && !f.driven) return 'you';
    if (f.phase === 'autopilot' && !f.driven) return 'you'; // nothing moves it any more
    if (f.phase === 'pr') return 'pr';
    return 'running';
  }
  if (f && f.phase === 'failed') return 'you';
  const s = r.ticket?.status;
  if (s === 'validate') return 'you';
  return s === 'done' || s === 'rejected' ? 'done' : 'todo';
}

const RANK = { high: 0, medium: 1, low: 2 } as const;
/** The order a tracker gave its keys in: COH-9 before COH-12; a ticket with no key goes last. */
const keyNo = (t: Ticket | null | undefined): number => Number(/-(\d+)$/.exec(t?.key || '')?.[1] ?? Infinity);
/** What to take next: priority, then what nothing holds back, then the epics in their order, then the tickets in theirs. */
function nextUp(a: TuiRow, b: TuiRow, s: Snapshot): number {
  const epic = (r: TuiRow) => keyNo(s.rows.find((x) => x.projectId === r.projectId && x.id === r.ticket?.parent)?.ticket);
  const cmp = (x: number, y: number) => (x === y ? 0 : x < y ? -1 : 1);
  return RANK[a.ticket?.priority || 'medium'] - RANK[b.ticket?.priority || 'medium']
    || cmp(blockedBy(a, s).length ? 1 : 0, blockedBy(b, s).length ? 1 : 0) || cmp(epic(a), epic(b)) || cmp(keyNo(a.ticket), keyNo(b.ticket));
}
export const isEpic = (r: TuiRow): boolean => r.ticket?.type === 'epic' && !r.feature;
/** An epic's tickets in their order, the rejected ones left out. */
export const childrenOf = (r: TuiRow, s: Snapshot): TuiRow[] => s.rows.filter((x) => x.projectId === r.projectId && x.ticket?.parent === r.id && !isEpic(x) && x.ticket.status !== 'rejected')
  .sort((a, b) => Number(groupOf(b) === 'done') - Number(groupOf(a) === 'done') || nextUp(a, b, s));
/** An epic's tickets nobody has started yet: what its run still has to start. */
export const unstartedOf = (r: TuiRow, s: Snapshot): TuiRow[] => childrenOf(r, s).filter((x) => !x.feature && groupOf(x) !== 'done');
/**
 * Where an epic's run stands, for its line: `running`, `paused` (held, its orchestrator there), `stopped` (no
 * orchestrator, and the developer did not ask for that: the tickets left will not start), `cancelled` (the developer
 * stopped it). Null: never run, or nothing is left for a run to start.
 */
export function runOf(r: TuiRow, s: Snapshot): 'running' | 'paused' | 'stopped' | 'cancelled' | null {
  const run = r.run;
  if (!run) return null;
  if (run.running) return run.paused ? 'paused' : 'running';
  if (!unstartedOf(r, s).length) return null;
  if (run.orchestrator === 'gone' || run.orchestrator === 'rested') return 'stopped';
  return run.orchestrator === 'cancelled' || run.orchestrator === 'interrupted' ? 'cancelled' : null;
}
export const epicOf = (r: TuiRow, s: Snapshot): TuiRow | undefined => (r.ticket?.parent ? s.rows.find((x) => x.projectId === r.projectId && x.id === r.ticket?.parent && isEpic(x)) : undefined);
export const doneIn = (rows: TuiRow[]): number => rows.filter((x) => groupOf(x) === 'done').length;
const epicIsDone = (r: TuiRow, s: Snapshot): boolean => { const c = childrenOf(r, s); return c.length ? doneIn(c) === c.length : groupOf(r) === 'done'; };

/**
 * The list, grouped. What is left to do is under its epic — every epic that has work left, so the tickets no epic holds
 * come last; the done tickets are only counted unless `allDone`. `total` counts tickets, never epics.
 */
export function listOf(s: Snapshot, o: { allDone: boolean }): { group: Group; label: string; rows: TuiRow[]; total: number }[] {
  const rows = s.rows.filter((r) => !isEpic(r));
  const many = s.projects.length > 1;
  return GROUPS.map(({ key, label }) => {
    const all = rows.filter((r) => groupOf(r) === key);
    all.sort((a, b) => (key === 'todo' ? (many ? a.project.localeCompare(b.project) : 0) || nextUp(a, b, s) : 0)
      || (b.ticket?.updated || '').localeCompare(a.ticket?.updated || '') || a.id.localeCompare(b.id));
    if (key !== 'todo') return { group: key, label, rows: key === 'done' && !o.allDone ? [] : all, total: all.length };
    const epics = s.rows.filter((r) => isEpic(r) && !epicIsDone(r, s)).sort((a, b) => (many ? a.project.localeCompare(b.project) : 0) || keyNo(a.ticket) - keyNo(b.ticket) || a.id.localeCompare(b.id));
    const held = new Set<TuiRow>();
    const placed = epics.flatMap((e) => { const mine = all.filter((r) => epicOf(r, s) === e); for (const r of mine) held.add(r); return [e, ...mine]; });
    return { group: key, label, rows: [...placed, ...all.filter((r) => !held.has(r))], total: all.length };
  }).filter((g) => g.total || g.rows.length);
}

export const STEPS = ['Ticket', 'Plan', 'Build', 'Review', 'Verify', 'Ship', 'Merge'] as const;
/** Where the ticket is on its way: the step, how it stands there, and its name (a fix and a later review say so). `at` past the last step: merged. */
export function stepOf(r: TuiRow): { at: number; state: 'you' | 'run' | 'todo' | 'done'; label: string } {
  if (r.talk) return { at: 0, state: r.talk.writing ? 'run' : 'you', label: STEPS[0] };
  const f = r.feature;
  const g = groupOf(r);
  const state = g === 'running' ? 'run' : g === 'todo' ? 'todo' : g === 'done' ? 'done' : 'you';
  if (g === 'done') return { at: r.ticket?.status === 'rejected' ? 0 : STEPS.length, state, label: r.ticket?.status === 'rejected' ? 'Rejected' : 'Merged' };
  if (!f || f.phase === 'abandoned') return { at: r.ticket?.status === 'backlog' ? 1 : 0, state, label: STEPS[r.ticket?.status === 'backlog' ? 1 : 0] };
  const at = (n: number, label: string = STEPS[n]) => ({ at: n, state, label }) as const;
  if (['provisioning', 'framing', 'cp1', 'freezing'].includes(f.phase)) return at(1);
  if (['cp3', 'shipping'].includes(f.phase)) return at(5);
  if (['pr', 'merging'].includes(f.phase)) return at(6);
  if (f.phase === 'closing') return at(6, 'Journal');
  const last = f.stage || f.lastStage;
  const round = f.reviews > 1 ? ` ${f.reviews}` : '';
  if (last === 'review') return at(3, `Review${round}`);
  if (last === 'fix') return at(3, `Fix${round}`);
  if (last === 'verify') return at(4);
  if (last === 'ship') return at(5);
  if (!last && f.phase === 'failed') return at(1);
  return at(2);
}

/** `2m 14s`, `1h 05m`. */
export function lasted(from: string | null | undefined, to: string | null | undefined, now = Date.now()): string {
  const ms = (to ? Date.parse(to) : now) - Date.parse(from || '');
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;
}

/** What is said beside the stage in the list. */
export function shortOf(r: TuiRow, now = Date.now()): string {
  if (r.talk) {
    const n = r.talk.asks.reduce((k, a) => k + a.questions.length, 0);
    return n ? `${n} question${n > 1 ? 's' : ''}` : r.talk.writing ? 'the PO is writing' : 'waits for you';
  }
  const f = r.feature;
  if (!f || f.phase === 'abandoned') return r.ticket?.status === 'validate' ? 'to validate' : '';
  if (f.phase === 'failed') return 'failed';
  if (f.lost || (f.pendingStage && !f.driven)) return 'stopped';
  const n = f.asks.reduce((k, a) => k + a.questions.length, 0);
  if (n) return `${n} question${n > 1 ? 's' : ''}`;
  if (f.permission) return 'asks a permission';
  if (f.checkpoint) return { cp1: 'to approve', cp2: 'needs you', cp3: 'ready' }[f.checkpoint.kind];
  if (f.phase === 'framing' && !f.leadBusy) return 'waits for you';
  if (f.phase === 'pr') return f.pr?.checks ? `checks ${f.pr.checks}` : `PR #${f.pr?.number ?? '?'}`;
  if (f.pausing) return f.pausing === 'pause' ? 'pausing' : 'stopping';
  if (f.phase === 'autopilot' && !f.driven) return 'idle';
  return lasted(f.since, null, now);
}

/** Why it stands where it stands, in a sentence: what the details open on. */
export function whyOf(r: TuiRow, s: Snapshot, now = Date.now()): { text: string; tone: 'warn' | 'accent' | 'bad' | 'ok' | 'muted' } {
  if (r.talk) {
    if (r.talk.writing) return { text: 'The product owner is writing the ticket.', tone: 'accent' };
    if (r.talk.asks.length) return { text: 'The product owner needs your answers to write the ticket.', tone: 'warn' };
    return { text: r.talk.error ? `The product owner stopped: ${r.talk.error}. Reply to go on.` : 'The product owner waits for your reply.', tone: 'warn' };
  }
  const f = r.feature;
  if (isEpic(r)) {
    const kids = childrenOf(r, s); const done = doneIn(kids);
    const you = kids.filter((x) => groupOf(x) === 'you').length;
    if (!kids.length) return { text: 'This epic has no ticket yet.', tone: 'muted' };
    if (done === kids.length) return { text: 'Every ticket of this epic is merged.', tone: 'ok' };
    const where = `${done} of ${kids.length} tickets merged${you ? `, ${you} waiting on you` : ''}`;
    if (r.run?.running) return r.run.paused ? { text: `Its run is paused · ${where}`, tone: 'warn' } : { text: `The epic is running · ${where}`, tone: you ? 'warn' : 'accent' };
    const left = unstartedOf(r, s).length; const wont = `${left} ticket${left > 1 ? 's' : ''} will not start`;
    const run = runOf(r, s);
    if (run === 'stopped') return { text: `Its run has stopped: nothing drives it, ${wont}. Press r to start it again · ${where}`, tone: 'bad' };
    if (run === 'cancelled') return { text: `You stopped its run: ${wont}. Press r to start it again · ${where}`, tone: you ? 'warn' : 'muted' };
    return { text: `${where}.`, tone: you ? 'warn' : 'muted' };
  }
  const warn = (text: string) => ({ text, tone: 'warn' }) as const;
  if (f && f.phase !== 'abandoned') {
    if (f.phase === 'done') return { text: f.pr ? `Merged with PR #${f.pr.number}.` : 'Done.', tone: 'ok' };
    if (f.phase === 'failed') return { text: `It failed: ${f.error || 'no reason recorded'}`, tone: 'bad' };
    if (f.lost || (f.pendingStage && !f.driven)) return warn('The process driving it has stopped. Resume it to go on.');
    const ask = f.asks[0];
    if (ask?.here) return warn(ask.stage === 'lead' ? 'The lead needs your answer to write the plan.' : `The ${ask.stage} stage needs your answer to go on.`);
    if (ask) return warn(`The ${ask.stage} stage asks a question. Only the terminal that runs it may answer.`);
    if (f.permission) return warn(`It asks a permission: ${f.permission}. Answer it in the terminal that runs it.`);
    if (f.checkpoint?.kind === 'cp1') return warn(f.checkpoint.reason === 'the plan is ready' ? 'The plan is ready. Read it, then approve it or reply.' : `About the plan: ${f.checkpoint.reason}`);
    if (f.checkpoint?.kind === 'cp2') return warn(`It stopped: ${f.checkpoint.reason}`);
    if (f.checkpoint) return warn(`Ship it? ${f.checkpoint.reason}`);
    if (f.phase === 'framing' && !f.leadBusy) {
      if (f.sessionLead) return warn('You frame it in your Claude Code session.');
      return warn(f.error ? `${f.error === 'the lead run stopped' ? 'The lead was stopped before it finished.' : `The lead stopped: ${f.error}.`} Reply to it to go on.` : 'The lead has finished its turn and waits for your reply.');
    }
    if (f.phase === 'pr') return f.pr?.checks === 'failure' ? { text: `PR #${f.pr.number} is open and its checks are red. Resume it: cohorte reads what failed and opens the fix.`, tone: 'bad' } : warn(`PR #${f.pr?.number ?? '?'} is open, checks ${f.pr?.checks || 'unknown'}. Merge it?`);
    if (f.phase === 'autopilot' && !f.driven) return warn('Nothing drives it any more. Resume it to go on.');
    const what = f.phase === 'framing' ? 'The lead is framing the ticket' : f.phase === 'provisioning' ? 'Its worktree is being created' : f.phase === 'freezing' ? 'The lead is freezing the spec' : `${stepOf(r).label} is running`;
    const more = [f.model, lasted(f.since, null, now), f.pausing === 'pause' ? 'it stops when this stage ends' : f.pausing ? 'stopping' : ''].filter(Boolean).join(' · ');
    return { text: `${what}${more ? ` · ${more}` : ''}`, tone: 'accent' };
  }
  const t = r.ticket?.status;
  if (t === 'validate' || t === 'discussion') return warn('This ticket waits for your validation.');
  if (t === 'done') return { text: 'Done.', tone: 'ok' };
  if (t === 'rejected') return { text: 'Rejected.', tone: 'muted' };
  const waits = blockedBy(r, s);
  return { text: waits.length ? `It waits for ${waits.join(', ')}.` : 'Ready to take.', tone: 'muted' };
}

/** The tickets this one waits for, by id (a dependency the project does not know is ignored). */
export function blockedBy(r: TuiRow, s: Snapshot): string[] {
  return (r.ticket?.dependsOn || []).filter((d) => {
    const x = s.rows.find((y) => y.projectId === r.projectId && y.id === d);
    return !!x && groupOf(x) !== 'done';
  });
}

export type ActionName = 'validate' | 'reject' | 'take' | 'reply' | 'approve' | 'continue' | 'defer' | 'correct' | 'reframe' | 'abandon' | 'answer' | 'pause' | 'cancel' | 'resume' | 'merge' | 'run' | 'drop' | 'change';
export interface Action {
  key: string; name: ActionName; label: string;
  /** Asked before it runs: a person's decision that is hard to take back. */
  confirm?: string;
  /** Opens an input first: `required` (a correction) or optional (a note). */
  input?: { prompt: string; required: boolean };
}

/** CP2's actions, by why it opened — the same rules as the CLI (bin/flow.js cp2Actions). */
function cp2(cp: Checkpoint): ActionName[] {
  if (cp.cause === 'security') return ['correct', 'reframe', 'abandon'];
  if (cp.cause === 'not-converging') return ['defer', 'continue', 'correct', 'reframe', 'abandon'];
  if (cp.cause === 'out-of-reach') return ['correct', 'defer', 'continue', 'reframe', 'abandon'];
  return ['continue', 'correct', 'reframe', 'abandon'];
}

/** What the developer may do on this row now. The first one is the expected answer (Enter). */
export function actionsOf(r: TuiRow, s: Snapshot): Action[] {
  const f = r.feature;
  const name = `"${titleOf(r)}"`;
  const A: Record<string, Action> = {
    abandon: { key: 'x', name: 'abandon', label: 'abandon', confirm: `Abandon ${name}? You will type yes in the terminal.` },
    correct: { key: 'c', name: 'correct', label: 'correct', input: { prompt: 'What must change?', required: true } },
    reframe: { key: 'f', name: 'reframe', label: 'reframe', input: { prompt: 'What should the lead change in the plan?', required: true } },
    continue: { key: 'o', name: 'continue', label: 'continue', input: { prompt: 'A note for the next stage (Enter: none)', required: false } },
    defer: f?.checkpoint?.cause === 'out-of-reach' ? { key: 'd', name: 'defer', label: 'defer to CP3', confirm: 'Leave it open until CP3 and go on with the rest?' }
      : { key: 'd', name: 'defer', label: 'defer the rest', confirm: 'Park the remaining findings and go on to verify?' },
    reply: { key: 'c', name: 'reply', label: 'reply to the lead', input: { prompt: 'Your reply to the lead', required: true } },
    resume: { key: 'o', name: 'resume', label: 'resume' },
  };
  if (r.talk) {
    const drop: Action = { key: 'x', name: 'drop', label: 'drop it', confirm: `Drop this conversation with the product owner? No ticket is filed.` };
    if (r.talk.writing) return [drop];
    const toPO: Action = { key: 'c', name: 'reply', label: 'reply to the PO', input: { prompt: 'Your reply to the product owner', required: true } };
    return [...(r.talk.asks.length ? [{ key: 'a', name: 'answer' as const, label: 'answer' }] : []), toPO, drop];
  }
  if (isEpic(r)) {
    const left = childrenOf(r, s).filter((x) => groupOf(x) !== 'done');
    if (!left.length) return [];
    if (r.run?.running) return [r.run.paused ? A.resume : { key: 'p', name: 'pause', label: 'pause the run' }, { key: 's', name: 'cancel', label: 'stop the run', confirm: `Stop this run? The stages in flight stop too; r starts it again.` }];
    const raw = left.filter((x) => ['validate', 'discussion'].includes(x.ticket?.status || '')).length;
    if (runOf(r, s) === 'stopped' || runOf(r, s) === 'cancelled') {
      const n = unstartedOf(r, s).length;
      return [{ key: 'r', name: 'run', label: 'start the run again', confirm: `Start this run again? Its ${n} ticket${n > 1 ? 's' : ''} not started yet start${n > 1 ? '' : 's'} in order.${raw ? ` ${raw} must be validated first.` : ''}` }];
    }
    return [{ key: 'r', name: 'run', label: 'run the epic', confirm: `Run ${name}? Its ${left.length} open ticket${left.length > 1 ? 's start' : ' starts'} in order, two at a time.${raw ? ` ${raw} must be validated first.` : ' Plans, shipping and merges still wait for you.'}` }];
  }
  if (f && live(f)) {
    const answer: Action[] = f.asks.some((a) => a.here) ? [{ key: 'a', name: 'answer', label: 'answer' }] : [];
    if (f.lost || (f.pendingStage && !f.driven)) return [A.resume];
    if (f.checkpoint?.kind === 'cp1') return f.sessionLead ? [A.abandon]
      : [{ key: 'a', name: 'approve', label: 'approve the plan', input: { prompt: 'Approve the plan. Anything to add? (Enter: nothing)', required: false } }, A.reply, A.abandon];
    if (f.checkpoint?.kind === 'cp2') return [...answer, ...cp2(f.checkpoint).map((n) => A[n])];
    if (f.checkpoint?.kind === 'cp3') return [{ key: 'a', name: 'approve', label: 'ship', confirm: `Ship ${name}? This pushes the branch and opens the PR.` }, A.correct, A.abandon];
    if (answer.length) return f.phase === 'framing' && !f.leadBusy ? [...answer, A.reply] : answer;
    if (f.phase === 'framing') return f.leadBusy || f.sessionLead ? [] : [A.reply];
    if (f.phase === 'autopilot') {
      if (!f.driven) return [A.resume];
      if (f.pausing === 'pause') return [{ ...A.resume, label: 'withdraw the pause' }];
      if (f.pausing) return [];
      return [{ key: 'p', name: 'pause', label: 'pause after this stage' }, { key: 's', name: 'cancel', label: 'stop now', confirm: `Stop the stage in flight on ${name}?` }];
    }
    // red checks: the existing resume (a drive of `cohorte autopilot`) reads what failed — the fix round, or its CP2 here
    if (f.phase === 'pr') return f.pr?.checks === 'failure' ? [{ ...A.resume, label: 'read what failed' }] : [{ key: 'm', name: 'merge', label: 'merge', confirm: `Merge PR #${f.pr?.number ?? '?'} (${clean(f.pr?.state || '', true).toLowerCase()}${f.pr?.checks ? `, checks ${f.pr.checks}` : ', checks unknown'})?` }];
    return [];
  }
  if (f && f.phase === 'done') return [];
  const status = r.ticket?.status;
  if (status === 'validate' || status === 'discussion') {
    return [{ key: 'v', name: 'validate', label: 'validate', confirm: `Validate ${name}? A developer can then take it.` },
      { key: 'r', name: 'reject', label: 'reject', confirm: `Reject ${name}?` },
      // COH-65: written with the product owner: it changes it, in the same conversation
      ...(r.ticket?.conversation ? [{ key: 'c', name: 'change' as const, label: 'ask the PO for a change', input: { prompt: 'What should the product owner change?', required: true } }] : [])];
  }
  if ((status === 'backlog' || f?.phase === 'failed') && r.ticket?.type !== 'epic') {
    const waits = blockedBy(r, s);
    return [{ key: 't', name: 'take', label: 'take', confirm: waits.length ? `${name} waits for ${waits.join(', ')}. Take it anyway?` : `Take ${name}? The lead starts framing it.` },
      // COH-66: a duplicate or a ticket no longer wanted leaves the backlog from here (nobody works on it)
      ...(status === 'backlog' && (!f || f.phase === 'abandoned') ? [{ key: 'r', name: 'reject' as const, label: 'reject', confirm: `Reject ${name}? It leaves the backlog.` }] : [])];
  }
  return [];
}

/** What Enter does: the answer the flow waits for. Never a pause, a stop or an epic's run — nothing is expected of you there. */
export const expected = (actions: Action[]): Action | undefined => (actions[0] && !['pause', 'cancel', 'run', 'drop'].includes(actions[0].name) ? actions[0] : undefined);

/** The unanswered questions a stopped stage left on the feature. */
export const keptAsks = (qs: KeptQuestion[] | undefined): QuestionAsk[] =>
  (qs || []).filter((k) => !k.answers).map((k) => ({ runId: k.runId, requestId: k.requestId, stage: k.stage, questions: k.questions, kept: true, here: true }));

/** What was typed for a question → its answer: option numbers become their labels, anything else is taken as written. Null: nothing typed. */
export function answerOf(q: PendingQuestion, typed: string): string | string[] | null {
  const parts = (q.multiSelect ? typed.split(',') : [typed]).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const picks = parts.map((x) => (/^\d+$/.test(x) && q.options[Number(x) - 1] ? q.options[Number(x) - 1].label : x));
  return q.multiSelect ? picks : picks[0];
}

/** Wraps on words to `width` columns (a longer word is cut). Plain text only. */
export const widthOf = (s: string): number => stringWidth(s);
/** The first `w` columns of `s`, with an ellipsis when something is left out. */
export function cut(s: string, w: number): string {
  if (widthOf(s) <= w) return s;
  let out = '';
  for (const ch of s) { if (widthOf(out + ch) > w - 1) break; out += ch; }
  return `${out}…`;
}
export function wrap(text: string, width: number): string[] {
  const w = Math.max(8, width);
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (let word of para.split(' ')) {
      while (widthOf(word) > w) { if (line) { out.push(line); line = ''; } let k = word.length; while (k > 1 && widthOf(word.slice(0, k)) > w) k--; out.push(word.slice(0, k)); word = word.slice(k); }
      if (!line) line = word;
      else if (widthOf(line) + 1 + widthOf(word) <= w) line += ` ${word}`;
      else { out.push(line); line = word; }
    }
    out.push(line);
  }
  return out;
}

/** A mouse event (SGR encoding, as Ink hands it over: without its escape), 1-based; null when it is something else. */
export function mouseOf(input: string): { kind: 'click' | 'up' | 'down' | 'other'; x: number; y: number } | null {
  const m = /^\x1b?\[<(\d+);(\d+);(\d+)([Mm])$/.exec(input); // eslint-disable-line no-control-regex
  if (!m) return null;
  const b = Number(m[1]);
  return { kind: b === 64 ? 'up' : b === 65 ? 'down' : b === 0 && m[4] === 'M' ? 'click' : 'other', x: Number(m[2]), y: Number(m[3]) };
}

export type Rgb = [number, number, number];
/** A terminal's background, from its OSC 11 answer (`rgb:fdfd/f6f6/e3e3`); null: no readable answer. */
export function backgroundOf(answer: string): Rgb | null {
  const m = /\]11;rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(answer);
  return m ? m.slice(1, 4).map((h) => Math.round((parseInt(h, 16) / (16 ** h.length - 1)) * 255)) as Rgb : null;
}

export interface Palette { text?: string; strong?: string; muted?: string; line?: string; accent: string; warn: string; ok: string; bad: string; /** Backgrounds; none: the selection is drawn inverted. */ sel?: string; call?: string }
const hex = (c: Rgb): string => `#${c.map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}`;
const rgb = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
const mix = (a: Rgb, b: Rgb, part: number): string => hex(a.map((x, i) => x + (b[i] - x) * part) as Rgb);
/** The colours, made for the terminal's own background. Unknown background: the terminal's own sixteen colours, its own text. */
export function paletteOf(bg: Rgb | null): Palette {
  if (!bg) return { accent: 'cyan', warn: 'yellow', ok: 'green', bad: 'red' };
  const light = 0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2] > 127;
  const p = light ? { text: '#43565e', strong: '#073642', accent: '#1b74ab', warn: '#8a5d00', ok: '#547200', bad: '#c4302b' }
    : { text: '#c5ccd3', strong: '#ffffff', accent: '#5cc2e8', warn: '#e5b84b', ok: '#8cc265', bad: '#f07178' };
  return { ...p, muted: mix(bg, rgb(p.text), 0.72), line: mix(bg, rgb(p.text), 0.26), sel: mix(bg, rgb(p.strong), 0.1), call: mix(bg, rgb(p.warn), 0.16) };
}

/** The first visible index so that `at` stays in a window of `size` over `total` lines. */
export function scrollTo(at: number, from: number, size: number, total: number): number {
  let f = from;
  if (at < f) f = at;
  if (at >= f + size) f = at - size + 1;
  return Math.max(0, Math.min(f, Math.max(0, total - size)));
}

/** A notification: what the developer is told outside the screen (herdr, the terminal, the desktop). */
export interface Alert { title: string; body: string; sound: 'request' | 'done'; /** What it is about (a row, or several at once): its words may change within a refresh. */ key: string }

/** What waits on the developer in a row, as a comparable shape: a new question, a new stop, a new checkpoint is a new wait. */
function waitOf(r: TuiRow): { kind: string; at: string; asks: string[] } | null {
  const g = groupOf(r);
  const f = r.feature;
  if (g === 'pr') return f?.pr?.checks === 'success' || f?.pr?.checks === 'failure' ? { kind: `pr ${f.pr.checks}`, at: String(f.pr.number), asks: [] } : null;
  if (g !== 'you') return null;
  const asks = (f?.asks || r.talk?.asks || []).map((a) => a.requestId);
  return { kind: asks.length ? 'questions' : shortOf(r), at: f?.checkpoint?.openedAt || f?.error || '', asks };
}

/**
 * What to tell the developer between two snapshots of the same scope: a ticket that starts waiting on them, or waits for
 * something new (a question, a stop, a PR whose checks ended); a ticket merged; an epic whose last ticket is merged.
 * Nothing on the first snapshot (what already waited is on the screen), nothing while it runs, nothing for an answer
 * they gave. More than three at once (a pull) make one.
 */
export function alertsOf(before: Snapshot | null, after: Snapshot): Alert[] {
  if (!before) return [];
  const old = new Map(before.rows.map((r) => [`${r.projectId}/${r.id}`, r]));
  const name = titleOf;
  const where = (r: TuiRow) => [r.project, r.ticket?.key].filter(Boolean).map((x) => clean(x, true)).join(' · ');
  const out: Alert[] = [];
  for (const r of after.rows) {
    const was = old.get(`${r.projectId}/${r.id}`);
    if (isEpic(r)) {
      const kids = childrenOf(r, after);
      if (was && kids.length && doneIn(kids) === kids.length && doneIn(childrenOf(was, before)) !== childrenOf(was, before).length) out.push({ title: name(r), body: `${where(r)} — every ticket of this epic is merged`, sound: 'done', key: `${r.projectId}/${r.id}` });
      continue;
    }
    if (was && groupOf(was) !== 'done' && groupOf(r) === 'done' && r.feature?.phase === 'done') { out.push({ title: name(r), body: `${where(r)} — ${whyOf(r, after).text}`, sound: 'done', key: `${r.projectId}/${r.id}` }); continue; }
    const now = waitOf(r);
    if (!now) continue;
    const then = was ? waitOf(was) : null;
    const fresh = !then || then.kind !== now.kind || then.at !== now.at || now.asks.some((a) => !then.asks.includes(a));
    if (fresh) out.push({ title: name(r), body: `${where(r)} — ${whyOf(r, after).text}`, sound: 'request', key: `${r.projectId}/${r.id}` });
  }
  const asks = out.filter((a) => a.sound === 'request');
  if (asks.length <= 3) return out;
  return [{ title: `${asks.length} tickets wait on you`, body: asks.map((a) => a.title).join(', '), sound: 'request', key: 'many' }, ...out.filter((a) => a.sound === 'done')];
}

/**
 * The alerts of the latest snapshot that held for a refresh: what changed between `older` and `last` and still stands in
 * `now`. A state that lasts less than a refresh (a drive between two steps) is never announced, and none twice.
 */
export function settledAlerts(older: Snapshot | null, last: Snapshot | null, now: Snapshot): Alert[] {
  if (!older || !last) return [];
  // by what it is about, not its words: a question asked live, then kept for you a moment later, is told once, as it now reads
  const seen = new Set(alertsOf(older, last).map((a) => a.key));
  return alertsOf(older, now).filter((a) => seen.has(a.key));
}

/** COH-65: the screen narrowed to one project of what it looks at (null, or a project it does not show: all of it). */
export function focusOn(s: Snapshot, projectId: string | null): Snapshot {
  const p = projectId ? s.projects.find((x) => x.id === projectId) : null;
  if (!p || s.projects.length < 2) return { ...s, focus: null };
  return { ...s, rows: s.rows.filter((r) => r.projectId === p.id), projects: [p], focus: p.name };
}

/** COH-65: the project after (`step` 1) or before (-1) this one, round the projects of the scope. */
export function nextProject(s: Snapshot, projectId: string, step: 1 | -1): string {
  const i = s.projects.findIndex((x) => x.id === projectId);
  if (!s.projects.length) return projectId;
  return s.projects[((i < 0 ? 0 : i + step) + s.projects.length) % s.projects.length].id;
}
