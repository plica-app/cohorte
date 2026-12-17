// The TUI's model: what the screen shows and which keys act, computed from a snapshot — no terminal, no I/O.
// Everything a project or an agent wrote (titles, questions, log lines) goes through clean() before it is drawn:
// an escape sequence in it would otherwise drive the developer's terminal.

import type { Checkpoint, FeatureView, KeptQuestion, PendingQuestion, Ticket } from '../shared/api';

export interface QuestionAsk { runId: string; requestId: string; stage: string; questions: PendingQuestion[]; /** Its run has stopped: the answer is kept for the next stage. */ kept: boolean; /** May be answered from here (a security or cost question of a live run is answered where it runs). */ here: boolean; advice?: string }
export interface TuiFeature extends Pick<FeatureView, 'id' | 'title' | 'phase' | 'checkpoint' | 'costUsd' | 'error' | 'warning'> {
  stage: string | null; model: string | null; since: string | null; driven: boolean; lost: boolean;
  pausing: 'pause' | 'cancel' | null; asks: QuestionAsk[]; permission: string | null;
  pr: FeatureView['pr']; pendingStage: string | null; sessionLead: boolean; leadBusy: boolean;
}
export interface TuiRow { projectId: string; project: string; id: string; ticket: Ticket | null; feature: TuiFeature | null }
export interface Snapshot { rows: TuiRow[]; projects: { id: string; name: string; root: string }[]; errors: string[]; notice: string | null }

export type LogKind = 'text' | 'tool' | 'error' | 'you' | 'info';
export interface LogLine { kind: LogKind; text: string }
export interface Detail {
  log: LogLine[]; stages: { stage: string; status: string; costUsd: number | null; verdict: string | null; note: string }[];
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

/** One short phrase: where it stands. */
export function stateOf(r: TuiRow): string {
  const f = r.feature;
  if (f && f.phase !== 'abandoned') {
    if (f.lost) return 'stopped — resume it';
    if (f.asks.length) return `asks a question (${f.asks[0].stage})`;
    if (f.permission) return 'asks a permission';
    if (f.checkpoint) return { cp1: 'plan to approve', cp2: 'needs you', cp3: 'ready to ship' }[f.checkpoint.kind];
    if (f.phase === 'framing') return f.leadBusy ? 'the lead is framing' : f.sessionLead ? 'framed in your session' : 'the lead waits for you';
    if (f.phase === 'autopilot') return f.pausing === 'pause' ? `${f.stage || 'autopilot'} · pausing` : f.pausing ? 'stopping' : f.driven ? f.stage || 'autopilot' : 'idle — resume it';
    if (f.phase === 'pr') return `PR #${f.pr?.number ?? '?'}${f.pr?.checks ? ` · checks ${f.pr.checks}` : ''}`;
    if (f.phase === 'provisioning') return 'creating its worktree';
    return f.phase;
  }
  return r.ticket?.status === 'validate' ? 'to validate' : r.ticket?.status || f?.phase || '';
}

const RANK = { high: 0, medium: 1, low: 2 } as const;
/** The list, grouped; epics are left out (they are followed through their tickets). `allDone`: every done ticket, else the last 5. */
export function listOf(s: Snapshot, o: { allDone: boolean }): { group: Group; label: string; rows: TuiRow[]; hidden: number }[] {
  const rows = s.rows.filter((r) => r.feature || r.ticket?.type !== 'epic');
  return GROUPS.map(({ key, label }) => {
    const all = rows.filter((r) => groupOf(r) === key);
    all.sort((a, b) => (key === 'todo' ? RANK[a.ticket?.priority || 'medium'] - RANK[b.ticket?.priority || 'medium'] : 0)
      || (b.ticket?.updated || '').localeCompare(a.ticket?.updated || '') || a.id.localeCompare(b.id));
    const shown = key === 'done' && !o.allDone ? all.slice(0, 5) : all;
    return { group: key, label, rows: shown, hidden: all.length - shown.length };
  }).filter((g) => g.rows.length);
}

/** The tickets this one waits for, by id (a dependency the project does not know is ignored). */
export function blockedBy(r: TuiRow, s: Snapshot): string[] {
  return (r.ticket?.dependsOn || []).filter((d) => {
    const x = s.rows.find((y) => y.projectId === r.projectId && y.id === d);
    return !!x && groupOf(x) !== 'done';
  });
}

export type ActionName = 'validate' | 'reject' | 'take' | 'reply' | 'approve' | 'continue' | 'defer' | 'correct' | 'reframe' | 'abandon' | 'answer' | 'pause' | 'cancel' | 'resume' | 'merge';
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
  return ['continue', 'correct', 'reframe', 'abandon'];
}

/** What the developer may do on this row now. The first one is the expected answer (Enter). */
export function actionsOf(r: TuiRow, s: Snapshot): Action[] {
  const f = r.feature;
  const name = `"${clean(r.ticket?.title || f?.title || r.id, true)}"`;
  const A: Record<string, Action> = {
    abandon: { key: 'x', name: 'abandon', label: 'abandon', confirm: `Abandon ${name}? You will type yes in the terminal.` },
    correct: { key: 'c', name: 'correct', label: 'correct', input: { prompt: 'What must change?', required: true } },
    reframe: { key: 'f', name: 'reframe', label: 'reframe', input: { prompt: 'What should the lead change in the plan?', required: true } },
    continue: { key: 'o', name: 'continue', label: 'continue', input: { prompt: 'A note for the next stage (Enter: none)', required: false } },
    defer: { key: 'd', name: 'defer', label: 'defer the rest', confirm: 'Park the remaining findings and go on to verify?' },
    reply: { key: 'c', name: 'reply', label: 'reply to the lead', input: { prompt: 'Your reply to the lead', required: true } },
    resume: { key: 'o', name: 'resume', label: 'resume' },
  };
  if (f && live(f)) {
    const answer: Action[] = f.asks.some((a) => a.here) ? [{ key: 'a', name: 'answer', label: 'answer' }] : [];
    if (f.lost || (f.pendingStage && !f.driven)) return [A.resume];
    if (f.checkpoint?.kind === 'cp1') return f.sessionLead ? [A.abandon]
      : [{ key: 'a', name: 'approve', label: 'approve the plan', input: { prompt: 'Approve the plan. Anything to add? (Enter: nothing)', required: false } }, A.reply, A.abandon];
    if (f.checkpoint?.kind === 'cp2') return [...answer, ...cp2(f.checkpoint).map((n) => A[n])];
    if (f.checkpoint?.kind === 'cp3') return [{ key: 'a', name: 'approve', label: 'ship', confirm: `Ship ${name}? This pushes the branch and opens the PR.` }, A.correct, A.abandon];
    if (answer.length) return answer;
    if (f.phase === 'framing') return f.leadBusy || f.sessionLead ? [] : [A.reply];
    if (f.phase === 'autopilot') {
      if (!f.driven) return [A.resume];
      if (f.pausing === 'pause') return [{ ...A.resume, label: 'withdraw the pause' }];
      if (f.pausing) return [];
      return [{ key: 'p', name: 'pause', label: 'pause after this stage' }, { key: 's', name: 'cancel', label: 'stop now', confirm: `Stop the stage in flight on ${name}?` }];
    }
    if (f.phase === 'pr') return f.pr?.checks === 'failure' ? [] : [{ key: 'm', name: 'merge', label: 'merge', confirm: `Merge PR #${f.pr?.number ?? '?'} (${clean(f.pr?.state || '', true).toLowerCase()}${f.pr?.checks ? `, checks ${f.pr.checks}` : ', checks unknown'})?` }];
    return [];
  }
  if (f && f.phase === 'done') return [];
  const status = r.ticket?.status;
  if (status === 'validate' || status === 'discussion') {
    return [{ key: 'v', name: 'validate', label: 'validate', confirm: `Validate ${name}? A developer can then take it.` },
      { key: 'r', name: 'reject', label: 'reject', confirm: `Reject ${name}?` }];
  }
  if ((status === 'backlog' || f?.phase === 'failed') && r.ticket?.type !== 'epic') {
    const waits = blockedBy(r, s);
    return [{ key: 't', name: 'take', label: 'take', confirm: waits.length ? `${name} waits for ${waits.join(', ')}. Take it anyway?` : `Take ${name}? The lead starts framing it.` }];
  }
  return [];
}

/** What Enter does: the answer the flow waits for. Never a pause or a stop — nothing is expected of you while a stage runs. */
export const expected = (actions: Action[]): Action | undefined => (actions[0] && !['pause', 'cancel'].includes(actions[0].name) ? actions[0] : undefined);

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
export function wrap(text: string, width: number): string[] {
  const w = Math.max(8, width);
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (let word of para.split(' ')) {
      while (word.length > w) { if (line) { out.push(line); line = ''; } out.push(word.slice(0, w)); word = word.slice(w); }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= w) line += ` ${word}`;
      else { out.push(line); line = word; }
    }
    out.push(line);
  }
  return out;
}

/** The first visible index so that `at` stays in a window of `size` over `total` lines. */
export function scrollTo(at: number, from: number, size: number, total: number): number {
  let f = from;
  if (at < f) f = at;
  if (at >= f + size) f = at - size + 1;
  return Math.max(0, Math.min(f, Math.max(0, total - size)));
}
