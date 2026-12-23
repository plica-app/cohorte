// The TUI: one screen over the flow. It reads snapshots and asks its host (bin/tui.js) to act; it never drives a stage
// itself, so closing it stops nothing. Every pane is a list of Rows — coloured segments that know what a click on them
// does — so what is drawn, what scrolls and what is clickable are the same data.
// The design: https://www.figma.com/design/R1VmidsthmmKM2xkXYjUfo

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import {
  STEPS, actionsOf, answerOf, backgroundOf, blockedBy, childrenOf, clean, cut, doneIn, epicOf, expected, groupOf, isEpic, lasted, listOf, mouseOf, paletteOf, runOf, scrollTo, settledAlerts, shortOf, stepOf, whyOf, widthOf, wrap, focusOn, nextProject, titleOf,
  type Action, type ActionName, type Alert, type Detail, type Palette, type QuestionAsk, type Rgb, type Snapshot, type TuiRow,
} from './model';

export interface ActionRequest { name: ActionName; text?: string; ask?: QuestionAsk; answers?: Record<string, string | string[]> }
export interface Outcome {
  ok: boolean; message: string;
  /** Only the plain terminal can go on (a confirmation the gate asks): the command to hand over to. */
  terminal?: string[];
  /** The row to go to now (a conversation just started). */
  select?: string;
}
export interface Host {
  version: string;
  /** `all`: every project of the profile, else those the screen was opened on. */
  snapshot(all: boolean): Snapshot;
  detail(projectId: string, id: string): Detail | null;
  act(projectId: string, id: string, req: ActionRequest): Promise<Outcome>;
  pull(projectId: string): Promise<Outcome>;
  /** COH-65: a need, in the developer's words: the product owner writes the ticket with them. */
  ask?(projectId: string, text: string): Promise<Outcome>;
  /** Tells the developer outside the screen (herdr, the terminal, the desktop); absent: nothing is sent. */
  notify?(alert: Alert): void;
}
export type Exit = { handOff?: string[]; projectId?: string };

type Tone = keyof Omit<Palette, 'sel' | 'call'>;
interface Seg { t: string; c?: Tone; b?: boolean; run?: () => void }
interface Row { l: Seg[]; r?: Seg[]; bg?: 'sel' | 'call'; run?: () => void }
const seg = (t: string, c: Tone = 'text', b = false, run?: () => void): Seg => ({ t, c, b, run });
const BLANK: Row = { l: [] };
const segsWidth = (xs: Seg[]): number => xs.reduce((n, x) => n + widthOf(x.t), 0);
/** A text wrapped to the pane, `indent` before its first line (its other lines align under it). */
const para = (text: unknown, width: number, c: Tone = 'text', o: { b?: boolean; indent?: Seg; bg?: Row['bg']; run?: () => void } = {}): Row[] => {
  const pad = o.indent ? widthOf(o.indent.t) : 0;
  return wrap(clean(text), width - pad).map((t, i) => ({ l: [...(o.indent ? [i ? seg(' '.repeat(pad)) : o.indent] : []), seg(t, c, o.b)], bg: o.bg, run: o.run }));
};

// a confirmation, a typed text, an answer in one's own words: each remembers the ticket (`on`) it was opened for
type Mode = { kind: 'list' } | { kind: 'confirm'; action: Action; on: string } | { kind: 'input'; action: Action; on: string } | { kind: 'words'; on: string } | { kind: 'help' } | { kind: 'pick' } | { kind: 'need'; projectId: string };
type Tab = 'Tickets' | 'Question' | 'Activity' | 'Plan' | 'Ticket';
/** The question being answered: which of the batch, the choice under the cursor, what is picked (several), the answers so far. */
interface Form { key: string; at: number; cursor: number; picked: number[]; answers: Record<string, string | string[]> }
const errorText = (e: unknown): string => clean(e instanceof Error ? e.message : e, true);

function Line({ row, width, p }: { row: Row; width: number; p: Palette }) {
  const r = row.r || [];
  const room = width - segsWidth(r) - (r.length ? 1 : 0);
  const l: Seg[] = [];
  let left = room;
  for (const x of row.l) { if (!x.t) continue; if (left <= 0) break; const t = cut(x.t, left); l.push({ ...x, t }); left -= widthOf(t); if (t !== x.t) break; }
  const gap = Math.max(0, width - segsWidth(l) - segsWidth(r));
  const bg = row.bg && p[row.bg];
  const draw = (x: Seg, i: number) => <Text key={i} color={p[x.c || 'text']} bold={x.b}>{x.t}</Text>;
  return <Text wrap="truncate" backgroundColor={bg} inverse={row.bg === 'sel' && !bg}>{l.map(draw)}{' '.repeat(gap)}{r.map((x, i) => draw(x, 1000 + i))}</Text>;
}

/** What a click at column `x` (0-based, in the row) does. */
function hit(row: Row | undefined, x: number, width: number): (() => void) | undefined {
  if (!row) return undefined;
  let at = 0;
  for (const s of row.l) { const w = widthOf(s.t); if (x >= at && x < at + w && s.run) return s.run; at += w; }
  at = width - segsWidth(row.r || []);
  for (const s of row.r || []) { const w = widthOf(s.t); if (x >= at && x < at + w && s.run) return s.run; at += w; }
  return row.run;
}

/** A one-line editor. Pasted line breaks become spaces; nothing is sent before Enter. */
function Input({ width, p, onSubmit, onCancel }: { width: number; p: Palette; onSubmit: (s: string) => void; onCancel: () => void }) {
  const [v, setV] = useState({ text: '', at: 0 });
  const cur = useRef(v); // two keys may arrive before a render
  const set = (text: string, at: number) => { cur.current = { text, at }; setV(cur.current); };
  useInput((ch, key) => {
    const { text, at } = cur.current;
    if (mouseOf(ch)) return undefined;
    if (key.escape) return onCancel();
    if (key.return) return onSubmit(text.trim());
    if (key.leftArrow) return set(text, Math.max(0, at - 1));
    if (key.rightArrow) return set(text, Math.min(text.length, at + 1));
    if (key.backspace || key.delete) return at ? set(text.slice(0, at - 1) + text.slice(at), at - 1) : undefined;
    if (key.ctrl && ch === 'a') return set(text, 0);
    if (key.ctrl && ch === 'e') return set(text, text.length);
    if (key.ctrl && ch === 'u') return set(text.slice(at), 0);
    if (key.ctrl || key.meta || key.tab || key.upArrow || key.downArrow) return undefined;
    const add = clean(ch).replace(/\n/g, ' ');
    return add ? set(text.slice(0, at) + add + text.slice(at), at + add.length) : undefined;
  });
  const room = Math.max(10, width - 4);
  const from = Math.max(0, v.at - room + 1);
  const shown = v.text.slice(from, from + room);
  const c = v.at - from;
  return <Text wrap="truncate" color={p.strong}><Text color={p.accent}>{'› '}</Text>{shown.slice(0, c)}<Text inverse>{shown[c] || ' '}</Text>{shown.slice(c + 1)}</Text>;
}

/** The stage bar of the list: seven segments, done, here, to come. */
function bar(r: TuiRow, here: Tone): Seg[] {
  const { at } = stepOf(r);
  return [seg('━━'.repeat(Math.min(at, STEPS.length)), 'ok'), ...(at < STEPS.length ? [seg('━━', here, true), seg('──'.repeat(STEPS.length - at - 1), 'line')] : [])];
}

/** The stepper of the details, shortened to its names' initials where the pane is narrow. */
function stepper(r: TuiRow, width: number): Row {
  const { at, state, label } = stepOf(r);
  const make = (full: boolean): Seg[] => STEPS.flatMap((s, i) => {
    const sep = i ? [seg('  ')] : [];
    if (i < at) return [...sep, seg('✓', 'ok'), ...(full ? [seg(` ${s}`)] : [])];
    if (i > at || state === 'todo') return [...sep, seg('○', 'muted'), ...(full || i === at ? [seg(` ${s}`, 'muted')] : [])];
    return [...sep, seg(`${state === 'you' ? '◆' : '●'} ${label}`, state === 'you' ? 'warn' : 'accent', true)];
  });
  const whole = make(true);
  return { l: segsWidth(whole) <= width ? whole : make(false) };
}

function planRows(d: Detail | null, w: number): Row[] {
  const p = d?.plan;
  if (!p) return para('No plan yet: the lead writes it once the ticket is taken.', w, 'muted');
  const out = para(p.summary, w);
  if (p.coherence && !p.coherence.length) out.push(BLANK, ...para('Consistency checked: every criterion has a task, nothing outside the scope, no clash with the conventions or the product map.', w, 'muted'));
  const list = (t: string, xs: string[]) => { if (xs.length) { out.push(BLANK, { l: [seg(clean(t, true), 'strong', true)] }); for (const x of xs) out.push(...para(x, w, 'text', { indent: seg('·  ', 'muted') })); } };
  if (p.criteria.length) { out.push(BLANK, { l: [seg('Criteria', 'strong', true)] }); for (const c of p.criteria) out.push(...para(c.text, w, 'text', { indent: seg(`${clean(c.id, true)}  `, 'muted') })); }
  list('To look at before approving', p.coherence || []); list('Open questions', p.questions); list('Risks', p.risks); list('Assumed without asking', p.assumptions);
  for (const x of p.surfaces) list(x.key, x.tasks);
  if (p.contract) out.push(BLANK, { l: [seg('Contract', 'strong', true)] }, ...para(p.contract, w));
  return out;
}

function ticketRows(r: TuiRow, d: Detail | null, s: Snapshot, w: number): Row[] {
  const t = r.ticket;
  if (r.talk) return [{ l: [seg('Your need', 'strong', true)] }, ...para(r.talk.need, w), BLANK, ...para('The product owner writes the ticket from it. Once written, it waits here for your validation.', w, 'muted')];
  if (!t) return para('This feature has no ticket.', w, 'muted');
  const out: Row[] = [];
  const title = (x: string) => { if (out.length) out.push(BLANK); out.push({ l: [seg(x, 'strong', true)] }); };
  const waits = blockedBy(r, s);
  if (waits.length) out.push(...para(`Waits for ${waits.join(', ')}`, w, 'warn'));
  if (t.need) { title('Need'); out.push(...para(t.need, w)); }
  if (t.value) { title('Value'); out.push(...para(t.value, w)); }
  if (t.criteria.length) { title('Acceptance criteria'); t.criteria.forEach((c, i) => out.push(...para(c, w, 'text', { indent: seg(`${i + 1}. `.padEnd(4), 'muted') }))); }
  if (t.outOfScope.length) { title('Out of scope'); for (const x of t.outOfScope) out.push(...para(x, w, 'text', { indent: seg('·  ', 'muted') })); }
  title('Record');
  out.push(...para([`priority ${t.priority}`, `size ${t.size}`, t.status].join(' · '), w, 'muted'));
  if (d?.worktree) out.push(...para(d.worktree, w, 'muted'));
  return out;
}

/** An epic's tickets, each where it stands; a click goes to it. */
function epicRows(r: TuiRow, s: Snapshot, w: number, go: (r: TuiRow) => void): Row[] {
  const kids = childrenOf(r, s);
  if (!kids.length) return para('No ticket yet: /cohorte-ticket in Claude Code writes them with you.', w, 'muted');
  return kids.map((x) => {
    const g = groupOf(x); const { label } = stepOf(x); const short = shortOf(x);
    const waits = g === 'todo' ? blockedBy(x, s) : [];
    const [mark, c]: [string, Tone] = g === 'done' ? ['✓', 'ok'] : g === 'you' || g === 'pr' ? ['◆', 'warn'] : g === 'running' ? ['●', 'accent'] : ['○', 'muted'];
    const state = g === 'done' ? 'merged' : g === 'todo' ? (waits.length ? `waits for ${waits.length}` : 'to do') : `${label}${short ? ` · ${short}` : ''}`;
    return { l: [seg(`${mark} `, c, true), seg(clean(x.ticket?.title || x.id, true), g === 'done' ? 'muted' : 'text')], r: [seg(state, c), seg(`  ${clean(x.ticket?.key || '', true)}`, 'muted')], run: () => go(x) };
  });
}

/** What an agent wrote, its list items aligned under their text, its bold marks dropped. */
function prose(text: string, w: number, c: Tone): Row[] {
  return clean(text).split('\n').flatMap((line) => {
    const item = /^(\s*(?:[-*•]|\d+[.)])\s+)(.*)$/.exec(line);
    const plain = (x: string) => x.replace(/\*\*(.+?)\*\*/g, '$1');
    const head = /^#{1,6}\s+(.*)$/.exec(line);
    if (head) return para(plain(head[1]), w, 'strong', { b: true });
    return item ? para(plain(item[2]), w, c, { indent: seg(item[1], 'muted') }) : para(plain(line), w, c);
  });
}

/** Read from its end, like a log: the latest is last. While it runs, that is the log; once it waits, what the stages gave. */
function activityRows(r: TuiRow, d: Detail | null, w: number): Row[] {
  if (r.talk) return talkRows(d, w);
  const f = r.feature;
  if (!f || !d) return para('Nothing has run on this ticket yet.', w, 'muted');
  const title = (out: Row[], x: string, more = '') => { if (out.length) out.push(BLANK); out.push({ l: [seg(x, 'strong', true), ...(more ? [seg(`  ${more}`, 'muted')] : [])] }); };

  const log: Row[] = [];
  for (const l of d.log) {
    if (l.kind === 'tool') { const [name, ...rest] = clean(l.text, true).split(' '); log.push({ l: [seg(`  ${name.padEnd(6)} `, 'muted'), seg(rest.join(' '), 'muted')] }); }
    else if (l.kind === 'you') log.push(...para(l.text, w, 'accent', { indent: seg('› ', 'accent') }));
    else if (l.kind === 'error') log.push(...para(l.text, w, 'bad', { indent: seg('  ✗ ', 'bad') }).slice(0, 3));
    else log.push(...prose(l.text, w, l.kind === 'info' ? 'muted' : 'text'));
  }

  const stages: Row[] = [];
  for (const x of d.stages.slice(-10)) {
    const c: Tone = x.status === 'done' ? 'ok' : x.status === 'running' ? 'accent' : 'bad';
    stages.push({ l: [seg(x.status === 'done' ? '✓ ' : x.status === 'running' ? '● ' : '✗ ', c, true), seg(x.stage.padEnd(10)), seg(lasted(x.startedAt, x.endedAt).padStart(8), 'muted'), seg((x.costUsd != null ? `$${x.costUsd.toFixed(2)}` : '').padStart(9), 'muted'),
      ...(x.verdict ? [seg(`   ${clean(x.verdict, true)}`, x.verdict === 'SHIP' ? 'ok' : 'warn')] : [])] });
    if (x.status === 'failed' && x.note) stages.push(...para(x.note, w, 'bad', { indent: seg('  ') }));
  }

  const results: Row[] = [];
  if (f.checkpoint && f.checkpoint.kind !== 'cp1') {
    const each = (xs: Detail['findings']) => { for (const x of xs) results.push(...para(`${x.where ? `${x.where} · ` : ''}${x.problem}`, w, 'text', { indent: seg(`·  ${clean(x.severity, true)} `.padEnd(12), x.severity === 'CRITICAL' || x.severity === 'HIGH' ? 'warn' : 'muted') })); };
    if (d.deferred.length) { title(results, 'Deferred by the review', String(d.deferred.length)); each(d.deferred); }
    if (d.findings.length) { title(results, 'Findings', String(d.findings.length)); each(d.findings); }
    if (f.checkpoint.kind === 'cp3' && d.decided.length) { title(results, 'Decided on your behalf', 'shipping confirms them'); for (const x of d.decided) results.push(...para(`${x.question} → ${x.chosen}`, w, 'text', { indent: seg('·  ', 'muted') })); }
  }
  const parts = [f.warning ? para(f.warning, w, 'muted') : [], ...(groupOf(r) === 'running' || f.phase === 'framing' ? [stages, log] : [log, stages, results])].filter((x) => x.length);
  const out = parts.flatMap((x, k) => (k ? [BLANK, ...x] : x));
  return out.length ? out : para('Nothing has run on this ticket yet.', w, 'muted');
}

/** The ticket blocks an agent wrote are what the Ticket tab shows: in the conversation, a line says it. */
const unblock = (text: string): string => text.replace(/```cohorte-[a-z-]+[\s\S]*?(```|$)/g, '(the ticket is written: see it once filed)').trim();

/** COH-65: a conversation with the product owner, turn by turn. */
function talkRows(d: Detail | null, w: number): Row[] {
  const out: Row[] = [];
  for (const l of d?.log || []) {
    if (l.kind === 'tool' || l.kind === 'info') continue;
    if (out.length) out.push(BLANK);
    if (l.kind === 'you') out.push(...para(l.text, w, 'text', { indent: seg('You: ', 'accent', true) }));
    else if (l.kind === 'error') out.push(...para(l.text, w, 'bad', { indent: seg('  ✗ ', 'bad') }).slice(0, 3));
    else { out.push({ l: [seg('Product owner', 'strong', true)] }); out.push(...prose(unblock(l.text), w, 'text')); }
  }
  return out.length ? out : para('The product owner has not said anything yet.', w, 'muted');
}

/** The question, whole: every choice with what it means. `marks[i]`: the line the i-th choice starts on. */
function questionRows(ask: QuestionAsk, form: Form, d: Detail | null, w: number, pick: (i: number) => void): { rows: Row[]; marks: number[] } {
  const q = ask.questions[form.at];
  const rows: Row[] = []; const marks: number[] = [];
  if (!q) return { rows, marks };
  rows.push(...para(q.question, w, 'strong', { b: true }), BLANK);
  [...q.options, { label: 'Your own words…', description: '' }].forEach((o, i) => {
    const on = form.cursor === i; const own = i === q.options.length;
    const label = clean(o.label, true); const best = / \(Recommended\)$/i.test(label);
    const bg = on ? 'sel' as const : undefined; const run = () => pick(i);
    marks.push(rows.length);
    rows.push({ l: [seg(on ? '▸ ' : '  ', 'accent', true), seg(`${i + 1}  `, 'accent', on), ...(q.multiSelect && !own ? [seg(form.picked.includes(i) ? '[x] ' : '[ ] ', 'accent')] : []), seg(label.replace(/ \(Recommended\)$/i, ''), on ? 'strong' : 'text', on), ...(best ? [seg('  recommended', 'ok')] : [])], bg, run });
    if (o.description) rows.push(...para(o.description, w, on ? 'text' : 'muted', { indent: seg('     '), bg, run }));
    rows.push(BLANK);
  });
  if (ask.advice) rows.push(...para(ask.advice, w, 'muted'), BLANK);
  if (d?.says) rows.push({ l: [seg('─'.repeat(w), 'line')] }, { l: [seg(ask.stage === 'lead' ? 'What the lead found' : ask.stage === 'po' ? 'What the product owner said' : 'What it said before asking', 'muted')] }, ...prose(unblock(d.says), w, 'text'));
  return { rows, marks };
}

const HELP: [string, string][] = [
  ['↑ ↓', 'choose a ticket; in the details, scroll or choose an answer'], ['→  ←', 'go into the details, back to the list'], ['Enter', 'the answer the flow waits for'],
  ['1 2 3', 'a tab of the details; Tab does too, outside one project'], ['PgUp PgDn', 'scroll the details a page; Space does too'], ['mouse', 'click a ticket, a tab, an answer or an action; the wheel scrolls'],
  ['n', 'a new ticket: the product owner writes it with you'], ['g', 'the project of the selected ticket, or back to them all'], ['Tab', 'in one project: the next one (Shift-Tab: the one before)'],
  ['G', 'every project of the profile, or back to what you opened'], ['h', 'show or hide the done tickets'], ['u', 'pull the tickets from your tracker'],
  ['?', 'this help'], ['q', 'quit: what runs goes on in the background'],
];

export function App({ host, onExit, everyMs = 1000, bg = null }: { host: Host; onExit: (e: Exit) => void; everyMs?: number; bg?: Rgb | null }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const p = useMemo(() => paletteOf(bg), [bg]);
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  const [all, setAll] = useState(false);
  const [raw, setSnap] = useState<Snapshot>(() => host.snapshot(false));
  const [focusP, setFocusP] = useState<string | null>(null); // COH-65: the one project the screen is narrowed to
  const snap = useMemo(() => focusOn(raw, focusP), [raw, focusP]);
  const [allDone, setAllDone] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [focus, setFocus] = useState<'list' | 'detail'>('list');
  const [picked, setPicked] = useState<Tab | null>(null); // the tab chosen by hand, for this ticket
  const [scroll, setScroll] = useState<number | null>(null); // null: where it belongs (the activity's end, else the top)
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [form, setForm] = useState<Form | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const listFrom = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const asked = useRef<string[]>([]);
  const awaited = useRef<string | null>(null); // a row asked for that the next snapshots will bring (COH-65)

  useEffect(() => {
    const f = () => setSize({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
    stdout.on('resize', f);
    return () => { stdout.off('resize', f); };
  }, [stdout]);

  const groups = useMemo(() => listOf(snap, { allDone }), [snap, allDone]);
  const rows = groups.flatMap((g) => g.rows);
  const keyOf = (r: TuiRow) => `${r.projectId}/${r.id}`;
  const index = Math.max(0, rows.findIndex((r) => keyOf(r) === sel));
  const row: TuiRow | undefined = rows[index];
  const rowKey = row ? keyOf(row) : null;
  if (awaited.current && rows.some((r) => keyOf(r) === awaited.current)) awaited.current = null;

  const ticks = useRef<{ all: boolean; older: Snapshot | null; last: Snapshot | null }>({ all, older: null, last: null });
  const refresh = useCallback(() => {
    try {
      const next = host.snapshot(all);
      setSnap(next);
      // what starts waiting on you is told outside the screen too; the scope switched: nothing to compare with
      const t = ticks.current.all === all ? ticks.current : { all, older: null, last: null };
      if (host.notify) for (const a of settledAlerts(t.older, t.last, next)) { try { host.notify(a); } catch { /* a notification never stops the screen */ } }
      ticks.current = { all, older: t.last, last: next };
    } catch (e) { setMsg({ ok: false, text: errorText(e) }); }
    if (row) { try { setDetail(host.detail(row.projectId, row.id)); } catch { setDetail(null); } } else setDetail(null);
  }, [host, all, rowKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { refresh(); const t = setInterval(refresh, everyMs); return () => clearInterval(t); }, [refresh, everyMs]);
  // the selection follows the ticket, not its place: a ticket that changes group stays selected
  useEffect(() => { if (row && sel !== rowKey && (!awaited.current || sel !== awaited.current)) setSel(rowKey); }, [rowKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // …and a conversation with the PO that ends, to the ticket it wrote (COH-65)
  const talkGone = !!sel && /\/talk-/.test(sel) && !raw.rows.some((r) => keyOf(r) === sel);
  useEffect(() => {
    if (!talkGone || !sel) return;
    const runId = sel.slice(sel.indexOf('/talk-') + 6);
    const wrote = raw.rows.find((r) => r.ticket?.conversation === runId);
    if (wrote) setSel(keyOf(wrote));
  }, [talkGone, raw]); // eslint-disable-line react-hooks/exhaustive-deps

  const leave = (e: Exit) => { onExit(e); exit(); };
  const work = async (label: string, projectId: string, f: () => Promise<Outcome>) => {
    setMode({ kind: 'list' });
    if (asked.current.includes(label)) return; // the same key twice
    // one at a time, and none lost: what is decided while another decision is being applied comes after it
    asked.current.push(label);
    const before = queue.current;
    let done: () => void = () => {};
    queue.current = new Promise((r) => { done = r; });
    await before;
    setBusy(label); setMsg(null);
    try {
      const r = await f();
      if (r.terminal) { leave({ handOff: r.terminal, projectId }); return; }
      setMsg({ ok: r.ok, text: clean(r.message, true) });
      if (r.select) { awaited.current = `${projectId}/${r.select}`; setSel(awaited.current); setPicked(null); setScroll(null); }
    } catch (e) { setMsg({ ok: false, text: errorText(e) }); } finally { asked.current = asked.current.filter((x) => x !== label); setBusy(null); done(); refresh(); }
  };
  const run = (req: ActionRequest, label: string) => { if (row) void work(`${label} · ${titleOf(row)}…`, row.projectId, () => host.act(row.projectId, row.id, req)); };

  // ---- the details: what they are on ----
  const ask = (row?.feature?.asks || row?.talk?.asks || []).find((a) => a.here && a.questions.length);
  const epic = !!row && isEpic(row);
  const tabs: Tab[] = epic ? ['Tickets', 'Ticket'] : [...(ask ? ['Question' as const] : []), 'Activity', ...(row?.talk ? [] : ['Plan' as const]), 'Ticket'];
  const nameOfTab = (t: Tab) => (epic && t === 'Ticket' ? 'Goal' : t);
  const natural: Tab = epic ? 'Tickets' : ask ? 'Question' : row?.talk ? 'Activity' : !row?.feature || row.feature.phase === 'abandoned' ? 'Ticket' : row.feature.checkpoint?.kind === 'cp1' ? 'Plan' : 'Activity';
  const tab = picked && tabs.includes(picked) ? picked : natural;
  const askKey = ask ? `${ask.runId}/${ask.requestId}` : '';
  const now: Form = form && form.key === askKey ? form : { key: askKey, at: 0, cursor: 0, picked: [], answers: {} };
  // something new waits on the developer: the details go to it, whatever tab was open
  const waitsFor = row && groupOf(row) === 'you' ? `${rowKey}|${askKey}|${row.feature?.phase || ''}|${row.feature?.checkpoint?.openedAt || ''}` : '';
  useEffect(() => { if (waitsFor && rowKey === sel) { setPicked(null); setScroll(null); } }, [waitsFor]); // eslint-disable-line react-hooks/exhaustive-deps
  const openTab = (t: Tab) => { setScroll(null); setPicked(t); };
  const openQuestion = () => { openTab('Question'); setFocus('detail'); };

  const start = (a: Action) => {
    if (!row) return;
    setMsg(null);
    if (a.name === 'answer') openQuestion();
    else if (a.input) setMode({ kind: 'input', action: a, on: keyOf(row) });
    else if (a.confirm) setMode({ kind: 'confirm', action: a, on: keyOf(row) });
    else run({ name: a.name }, a.label);
  };
  const actions = row ? actionsOf(row, snap) : [];
  // What is asked (`Merge PR #12?`, a correction being typed, an answer in one's own words) is for the ticket it
  // was opened on, as it then was. That ticket can leave the list meanwhile (its PR merged elsewhere: done tickets
  // are hidden) and the selection falls on another one — y must never apply to that one (audit tui-confirm-wrong-row).
  const held = mode.kind === 'words' ? `${rowKey}|${askKey}|${now.at}` : `${rowKey}`;
  const holds = mode.kind === 'words' ? mode.on === held
    : mode.kind === 'confirm' || mode.kind === 'input' ? mode.on === held && actions.some((a) => a.name === mode.action.name) : true;
  useEffect(() => { if (!holds) { setMode({ kind: 'list' }); setMsg({ ok: false, text: 'The ticket changed meanwhile: nothing was done.' }); } }, [holds]);

  const settle = (value: string | string[]) => {
    if (!ask) return;
    const answers = { ...now.answers, [ask.questions[now.at].question]: value };
    setMode({ kind: 'list' }); setScroll(null);
    if (now.at + 1 < ask.questions.length) setForm({ ...now, at: now.at + 1, cursor: 0, picked: [], answers });
    else { setForm(null); setPicked(null); setFocus('list'); run({ name: 'answer', ask, answers }, 'Sending your answer'); }
  };
  /** Enter on a choice, or a click on it. */
  const choose = (i: number) => {
    const q = ask?.questions[now.at];
    if (!q) return;
    if (i >= q.options.length) { setForm({ ...now, cursor: i }); setFocus('detail'); setMode({ kind: 'words', on: `${rowKey}|${askKey}|${now.at}` }); return; }
    if (!q.multiSelect) { settle(q.options[i].label); return; }
    setForm({ ...now, cursor: i, picked: now.picked.includes(i) ? now.picked.filter((x) => x !== i) : [...now.picked, i].sort((a, b) => a - b) });
  };

  /** COH-65: the project a new ticket goes to — the one in view, else the one asked. */
  const newTicket = () => {
    const one = focusP || (raw.projects.length === 1 ? raw.projects[0].id : null);
    setFocus('detail');
    setMode(one ? { kind: 'need', projectId: one } : { kind: 'pick' });
  };
  const sendNeed = (projectId: string, text: string) => {
    if (!text || !host.ask) return;
    const ask_ = host.ask.bind(host);
    void work('Sending your need to the product owner…', projectId, () => ask_(projectId, text));
  };

  // ---- layout ----
  const wide = size.cols >= 96;
  const inner = (cols: number) => cols - 4; // borders and one column of padding each side
  const listCols = wide ? Math.max(42, Math.min(48, Math.floor(size.cols * 0.36))) : size.cols;
  const detailCols = wide ? size.cols - listCols - 1 : size.cols;
  const LW = inner(listCols); const DW = inner(detailCols);
  const footH = mode.kind === 'input' || mode.kind === 'words' || mode.kind === 'need' ? 3 : 2;
  const paneH = Math.max(6, size.rows - 1 - 1 - footH); // the last terminal line stays free: drawing on it scrolls
  const bodyH = paneH - 2;
  const tight = size.rows < 26;

  // ---- the list ----
  const move = (n: number) => { const r = rows[Math.max(0, Math.min(rows.length - 1, index + n))]; if (r && keyOf(r) !== rowKey) { setSel(keyOf(r)); setScroll(null); setPicked(null); setDetail(null); setMsg(null); } };
  /** Goes to a ticket from elsewhere than the list: a done one is made to show. */
  const goTo = (r: TuiRow) => { if (groupOf(r) === 'done') setAllDone(true); setSel(keyOf(r)); setScroll(null); setPicked(null); setDetail(null); setMsg(null); };
  const many = snap.projects.length > 1;
  const listRows: { row: Row; at?: number }[] = [];
  let n = 0;
  for (const g of groups) {
    if (listRows.length && !tight) listRows.push({ row: BLANK });
    const c: Tone = g.group === 'you' ? 'warn' : g.group === 'running' ? 'accent' : 'strong';
    const done = g.group === 'done';
    listRows.push({ row: { l: [seg(g.label, c, true)], r: [seg(done ? `${g.total} · h to ${allDone ? 'hide' : 'show'}` : String(g.total), done || g.group === 'todo' ? 'muted' : c)], run: done ? () => setAllDone((x) => !x) : undefined } });
    let project = ''; let inEpic = '';
    for (const r of g.rows) {
      const at = n++;
      const on = at === index;
      const choice = () => { if (mode.kind === 'list') { move(at - index); setFocus('list'); } };
      const title = titleOf(r);
      const mark = seg(on ? '▌ ' : '  ', c === 'strong' ? 'accent' : c);
      const base = { bg: on ? 'sel' as const : undefined, run: choice };
      const name = clean(r.project, true);
      const kind: Seg[] = r.ticket?.type === 'bug' ? [seg('bug  ', 'bad')] : r.ticket?.type === 'tech' ? [seg('tech  ', 'muted')] : [];
      if (isEpic(r)) {
        const kids = childrenOf(r, snap);
        // its run: going, held, stopped with nobody having asked (r starts it again), or stopped by the developer
        const ran = runOf(r, snap);
        const run = ran === 'running' ? [seg('● running  ', 'accent')] : ran === 'paused' ? [seg('paused  ', 'warn')] : ran === 'stopped' ? [seg('○ stopped  ', 'bad')] : ran === 'cancelled' ? [seg('you stopped  ')] : [];
        listRows.push({ at, row: { ...base, l: [mark, seg(title, 'strong', true)], r: [...run, seg(`${doneIn(kids)}/${kids.length}`, 'muted'), ...(many ? [seg(` ${cut(name, 14)}`, 'muted')] : [])] } });
        inEpic = r.id; project = name;
        continue;
      }
      if (g.group === 'todo' || done) {
        const under = g.group === 'todo' && !!r.ticket?.parent && r.ticket.parent === inEpic && name === project;
        if (g.group === 'todo' && !under && inEpic) { inEpic = ''; project = name; listRows.push({ row: { l: [seg(`  No epic${many ? ` · ${name}` : ''}`, 'muted')] } }); }
        else if (!under && many && name !== project) { project = name; listRows.push({ row: { l: [seg(`  ${name}`, 'muted')] } }); }
        listRows.push({ at, row: { ...base, l: [mark, ...(under ? [seg('  ')] : []), seg(title, on ? 'strong' : 'text', on)], r: [...kind, seg(clean(r.ticket?.key || '', true), 'muted')] } });
        continue;
      }
      const { label } = stepOf(r); const short = shortOf(r);
      listRows.push({ at, row: { ...base, l: [mark, seg(title, 'strong', true)], r: [...kind, many ? seg(cut(name, 16), 'muted') : seg(clean(r.ticket?.key || '', true), 'muted')] } });
      listRows.push({ row: { ...base, l: [mark, ...(r.talk ? [seg('✎ ', c)] : [...bar(r, c), seg('  ')]), seg(`${label}${short ? ` · ${short}` : ''}`, c)] } });
    }
  }
  const selAt = Math.max(0, listRows.findIndex((x) => x.at === index));
  listFrom.current = index === 0 ? 0 : scrollTo(Math.min(listRows.length - 1, selAt + 1), scrollTo(selAt, listFrom.current, bodyH, listRows.length), bodyH, listRows.length);
  const listShown = listRows.length ? listRows.slice(listFrom.current, listFrom.current + bodyH).map((x) => x.row)
    : para(snap.notice || 'No tickets yet. Press u to pull them from your tracker, or run /cohorte-ticket in Claude Code.', LW, 'muted');

  // ---- the details ----
  const head: Row[] = []; let whyCut = false;
  let body: Row[] = []; let marks: number[] = [];
  if (row) {
    const t = row.ticket;
    const why = whyOf(row, snap);
    const cost = row.feature?.costUsd || row.talk?.costUsd || 0;
    head.push({ l: [seg(titleOf(row), 'strong', true)], r: cost ? [seg(`$${cost.toFixed(2)}`, 'muted')] : [] });
    const of = epicOf(row, snap);
    head.push({ l: [seg((row.talk ? [row.project, 'new ticket', 'with the product owner'] : [row.project, t?.key, t?.type]).filter(Boolean).map((x) => clean(x, true)).join(' · '), 'muted'), ...(of ? [seg(' · ', 'muted'), seg(clean(of.ticket?.title || of.id, true), 'accent', false, () => goTo(of))] : [])] });
    if (!tight) head.push(BLANK);
    if (epic) { // how far it is, in as many columns as fit
      const kids = childrenOf(row, snap); const full = Math.min(DW - 8, 42); const n_ = doneIn(kids); const filled = kids.length ? Math.round((n_ / kids.length) * full) : 0;
      head.push({ l: [seg('━'.repeat(filled), 'ok'), seg('─'.repeat(full - filled), 'line'), seg(`  ${n_}/${kids.length}`, 'muted')] });
    } else head.push(stepper(row, DW));
    if (!tight) head.push(BLANK);
    const many_ = ask && ask.questions.length > 1 ? `Question ${now.at + 1} of ${ask.questions.length}` : '';
    const said = para(why.text, DW - (many_ ? many_.length + 2 : 0), why.tone, { b: why.tone !== 'muted', indent: why.tone === 'warn' || why.tone === 'bad' ? seg('▌ ', why.tone) : why.tone === 'accent' ? seg('● ', why.tone) : undefined, bg: why.tone === 'warn' ? 'call' : undefined });
    // whole, up to a third of the pane; a longer one says so, and is whole at the end of the activity
    const most = Math.max(2, Math.floor(bodyH / 3));
    if (said.length > most) { said.length = most; const end = said[most - 1]; said[most - 1] = { ...end, l: end.l.map((x, i) => (i === end.l.length - 1 ? { ...x, t: `${cut(x.t, DW - 4).replace(/…$/, '')}…` } : x)) }; whyCut = true; }
    head.push(...said.map((x, i) => (i === 0 && many_ ? { ...x, r: [seg(many_, 'warn')] } : x)));
    if (!tight) head.push(BLANK);
    if (tab === 'Tickets') body = epicRows(row, snap, DW, goTo);
    else if (tab === 'Question' && ask) ({ rows: body, marks } = questionRows(ask, now, detail, DW, choose));
    else body = tab === 'Plan' ? planRows(detail, DW) : tab === 'Ticket' ? ticketRows(row, detail, snap, DW) : activityRows(row, detail, DW);
    if (whyCut && tab === 'Activity') body = [...body, BLANK, { l: [seg('Why it stopped', 'strong', true)] }, ...prose(why.text, DW, 'warn')];
  }
  const contentH = Math.max(1, bodyH - head.length - 2);
  const last = Math.max(0, body.length - contentH);
  const follows = tab === 'Activity'; // always read from its end
  const live = follows && !!row && groupOf(row) === 'running';
  // a choice and what it means stay in view under the cursor
  const kept = marks.length ? scrollTo(Math.min(body.length - 1, (marks[now.cursor + 1] ?? marks[now.cursor] + 2) - 1), scrollTo(marks[now.cursor], 0, contentH, body.length), contentH, body.length) : 0;
  const top = Math.min(scroll ?? (follows ? last : tab === 'Question' ? kept : 0), last);
  const scrollBy = (k: number) => { const to = Math.max(0, top + k); setScroll(to >= last ? (follows ? null : last) : to); };
  const place = body.length > contentH ? (live && scroll === null ? 'live' : `${top + 1}–${Math.min(body.length, top + contentH)} of ${body.length}${top < last ? ' ↓' : ''}`) : '';
  const needIn = mode.kind === 'need' ? raw.projects.find((x) => x.id === mode.projectId) : undefined;
  const needRows: Row[] = [{ l: [seg('New ticket', 'strong', true)] }, { l: [seg(`${clean(needIn?.name || '', true)} · with the product owner`, 'muted')] }, BLANK,
    ...para('Say what you need, in your words. The product owner asks what it must know, then writes the ticket for you to validate. It never talks about code.', DW, 'text', { indent: seg('▌ ', 'accent') }),
    BLANK, { l: [seg('Your need', 'strong', true)] }];
  const pickRows: Row[] = [{ l: [seg('New ticket', 'strong', true)] }, BLANK, { l: [seg('For which project?', 'warn', true)] }, BLANK,
    ...raw.projects.map((x, i) => ({ l: [seg(`  ${i + 1}  `, 'accent', true), seg(clean(x.name, true))], run: () => setMode({ kind: 'need', projectId: x.id }) }))];
  const detailShown: Row[] = mode.kind === 'need' ? needRows : mode.kind === 'pick' ? pickRows : mode.kind === 'help'
    ? [{ l: [seg('Keys', 'strong', true)] }, BLANK, ...HELP.flatMap(([k, t]) => para(t, DW, 'text', { indent: seg(k.padEnd(12), 'accent', true) }))].slice(0, bodyH)
    : row ? [...head,
      { l: tabs.flatMap((t, i) => [seg(`${i + 1} ${nameOfTab(t)}`, t === tab ? 'strong' : 'muted', t === tab, () => openTab(t)), seg('   ')]), r: place ? [seg(place, 'muted')] : [] },
      { l: [seg('─'.repeat(DW), 'line')] }, ...body.slice(top, top + contentH)] : [];

  // ---- the foot ----
  const key = (k: string, t: string, f?: () => void): Seg[] => [seg(k, 'accent', true, f), seg(` ${t}   `, 'text', false, f)];
  const inQuestion = focus === 'detail' && tab === 'Question' && !!ask;
  const multi = !!ask?.questions[now.at]?.multiSelect;
  const sendPicked = () => { const q = ask?.questions[now.at]; if (q && now.picked.length) settle(now.picked.map((i) => q.options[i].label)); };
  const yes = () => { if (mode.kind === 'confirm' && holds) run({ name: mode.action.name }, mode.action.label); };
  const no = () => setMode({ kind: 'list' });
  const enter = () => {
    if (inQuestion) { if (multi && now.picked.length && now.cursor < (ask?.questions[now.at].options.length || 0)) sendPicked(); else choose(now.cursor); return; }
    if (ask) { openQuestion(); return; }
    // a plan is read before it is approved: from the list, Enter opens it
    if (focus === 'list' && row?.feature?.checkpoint?.kind === 'cp1') { openTab('Plan'); setFocus('detail'); return; }
    const a = expected(actions);
    if (a) start(a); else if (row) setFocus('detail');
  };
  const note = msg || (snap.errors[0] ? { ok: false, text: clean(snap.errors[0], true) } : null);
  const foot: Row[] = [];
  if (mode.kind === 'confirm') foot.push({ l: [seg(mode.action.confirm || '', 'warn')] }, { l: [...key('y', 'yes', yes), ...key('n', 'no', no)] });
  else if (mode.kind === 'input') foot.push({ l: [seg(mode.action.input?.prompt || '', 'warn')] });
  else if (mode.kind === 'words') foot.push({ l: [seg('Your answer, in your own words', 'warn')] });
  else if (mode.kind === 'need') foot.push({ l: [...key('Enter', 'send to the product owner'), ...key('Esc', 'cancel', no)] });
  else if (mode.kind === 'pick') foot.push({ l: [seg('A new ticket — for which project?', 'warn')] }, { l: [...raw.projects.slice(0, 9).flatMap((x, i) => key(String(i + 1), clean(x.name, true), () => setMode({ kind: 'need', projectId: x.id }))), ...key('Esc', 'cancel', no)] });
  else {
    const others = actions.filter((a) => a.name !== 'answer');
    foot.push({ l: inQuestion
      ? [...key('↑↓', 'choose'), ...(multi ? key('Space', 'pick') : []), ...key('Enter', multi ? 'send what is picked' : ask && ask.questions.length > now.at + 1 ? 'answer and go on' : 'answer', enter), ...key('←', 'back to the list', () => setFocus('list')), ...others.filter((a) => a.name === 'reply').flatMap((a) => key(a.key, 'reply in your own words', () => start(a)))]
      : [...(ask ? key('Enter', 'answer', enter) : []), ...others.flatMap((a) => key(a.key, a.label, () => start(a))), ...(focus === 'detail' ? [...key('↑↓', 'scroll'), ...key('←', 'back to the list', () => setFocus('list'))] : row ? key('→', 'read the details', () => setFocus('detail')) : [])] });
    foot.push(busy ? { l: [seg(busy, 'accent')] } : note ? { l: [seg(note.text, note.ok ? 'ok' : 'bad')] }
      : { l: focusP
        ? [...key('g', `back to ${clean(raw.scope, true)}`, () => setFocusP(null)), ...(raw.projects.length > 1 ? key('Tab', `next project (${clean(raw.projects.find((x) => x.id === nextProject(raw, focusP, 1))?.name || '', true)})`, () => setFocusP(nextProject(raw, focusP, 1))) : []), ...(host.ask ? key('n', `new ticket in ${clean(snap.focus || '', true)}`, newTicket) : []), ...key('u', 'pull tickets'), ...key('?', 'help'), ...key('q', 'quit')]
        : [...(raw.projects.length > 1 ? key('g', 'project', () => { if (row) setFocusP(row.projectId); }) : key('g', all ? 'back to these projects' : 'all projects', () => setAll((x) => !x))), ...(host.ask ? key('n', 'new ticket', newTicket) : []), ...key('u', 'pull tickets'), ...key('?', 'help'), ...key('q', 'quit')] });
  }
  const waiting = groups.find((g) => g.group === 'you')?.total || 0;
  const running = groups.find((g) => g.group === 'running')?.total || 0;
  const header: Row = { l: [seg('cohorte', 'strong', true), seg(` ${host.version}   `, 'muted'), ...(snap.focus
    ? [seg(clean(raw.scope, true), 'muted'), seg(' › ', 'muted'), seg(clean(snap.focus, true), 'accent', true), seg(`   g back to ${clean(raw.scope, true)}`, 'muted')]
    : [seg(clean(snap.scope, true)), ...(many ? [seg(`  ${snap.projects.length} projects`, 'muted')] : [])])],
    r: [waiting ? seg(`${waiting} waiting on you`, 'warn') : seg('nothing waits on you', 'muted'), ...(running ? [seg(' · ', 'muted'), seg(`${running} running`, 'accent')] : [])] };

  const showList = wide || focus === 'list'; const showDetail = wide || focus === 'detail' || ['help', 'need', 'pick'].includes(mode.kind);
  const detailX = wide ? listCols + 1 : 0;

  const click = (x: number, y: number) => { // 1-based, as the terminal says it
    if (mode.kind === 'help') { no(); return; }
    const paneRow = y - 3; // the header, then the pane's border
    if (y > 1 + paneH) { hit(foot[y - 2 - paneH], x - 2, size.cols - 2)?.(); return; }
    if (mode.kind !== 'list' || paneRow < 0) return;
    if (showDetail && x > detailX) { setFocus('detail'); hit(detailShown[paneRow], x - detailX - 3, DW)?.(); return; }
    if (showList) hit(listShown[paneRow], x - 3, LW)?.();
  };

  useInput((ch, k) => {
    const m = mouseOf(ch);
    if (m) {
      if (m.kind === 'click') return click(m.x, m.y);
      if (m.kind === 'other') return undefined;
      const step = m.kind === 'up' ? -1 : 1;
      if (showDetail && m.x > detailX) return scrollBy(step * 3);
      return mode.kind === 'list' ? move(step) : undefined;
    }
    if (k.ctrl && ch === 'c') return leave({});
    if (mode.kind === 'help') return no();
    if (mode.kind === 'confirm') return ch === 'y' || ch === 'Y' ? yes() : no();
    if (mode.kind === 'pick') {
      if (k.escape) return no();
      const pr = /^[1-9]$/.test(ch) ? raw.projects[Number(ch) - 1] : undefined;
      return pr ? setMode({ kind: 'need', projectId: pr.id }) : undefined;
    }
    if (mode.kind !== 'list') return undefined;
    const page = Math.max(1, contentH - 2);
    if (k.rightArrow) return row ? setFocus('detail') : undefined;
    if (k.leftArrow || k.escape) return setFocus('list');
    const step = k.upArrow || ch === 'k' ? -1 : k.downArrow || ch === 'j' ? 1 : 0;
    if (step && inQuestion) { setScroll(null); return setForm({ ...now, cursor: Math.max(0, Math.min(ask.questions[now.at].options.length, now.cursor + step)) }); }
    if (step) return focus === 'detail' ? scrollBy(step) : move(step);
    if (k.pageUp || ch === '[') return scrollBy(-page);
    if (ch === ' ' && inQuestion && multi) return choose(now.cursor);
    if (k.pageDown || ch === ']' || ch === ' ') return scrollBy(page);
    if (k.tab && focusP) { setMsg(null); setSel(null); return setFocusP(nextProject(raw, focusP, k.shift ? -1 : 1)); }
    if (k.tab) return openTab(tabs[(tabs.indexOf(tab) + 1) % tabs.length]);
    if (/^[1-9]$/.test(ch)) {
      if (inQuestion) return Number(ch) <= ask.questions[now.at].options.length + 1 ? choose(Number(ch) - 1) : undefined;
      return tabs[Number(ch) - 1] ? openTab(tabs[Number(ch) - 1]) : undefined;
    }
    if (k.return) return enter();
    if (ch === 'q') return leave({});
    if (ch === '?') return setMode({ kind: 'help' });
    if (ch === 'G') { setMsg(null); setFocusP(null); return setAll((x) => !x); }
    if (ch === 'g') { // COH-65: one project ⇄ them all; with one project only, every project of the profile
      setMsg(null);
      if (focusP) return setFocusP(null);
      if (raw.projects.length > 1) return row ? setFocusP(row.projectId) : setFocusP(raw.projects[0].id);
      return setAll((x) => !x);
    }
    if (ch === 'n' && host.ask) { setMsg(null); return newTicket(); }
    if (ch === 'h') return setAllDone((x) => !x);
    if (ch === 'u') { const id = row?.projectId || snap.projects[0]?.id; return id ? void work('Pulling the tickets…', id, () => host.pull(id)) : undefined; }
    const a = actions.find((x) => x.key === ch);
    return a ? start(a) : undefined;
  });

  const pane = (shown: Row[], cols: number, on: boolean, extra: React.ReactNode = null) => (
    <Box flexDirection="column" width={cols} height={paneH} borderStyle="round" borderColor={on ? p.accent : p.line} paddingX={1} overflow="hidden" flexShrink={0}>
      {shown.slice(0, bodyH).map((r, i) => <Box key={i} height={1} flexShrink={0}><Line row={r} width={inner(cols)} p={p} /></Box>)}
      {extra}
    </Box>
  );
  return (
    <Box flexDirection="column" width={size.cols} height={size.rows - 1}>
      <Box paddingX={1} height={1}><Line row={header} width={size.cols - 2} p={p} /></Box>
      <Box height={paneH} columnGap={1}>
        {showList && !(mode.kind === 'help' && !wide) ? pane(listShown, listCols, focus === 'list') : null}
        {showDetail ? pane(detailShown, detailCols, focus === 'detail', mode.kind === 'need'
          ? <Box height={1} flexShrink={0}><Input width={DW} p={p} onCancel={no} onSubmit={(text) => { if (text) sendNeed(mode.projectId, text); }} /></Box> : null) : null}
      </Box>
      <Box flexDirection="column" paddingX={1} height={footH} overflow="hidden">
        {foot.map((r, i) => <Line key={i} row={r} width={size.cols - 2} p={p} />)}
        {mode.kind === 'input' ? <Input width={size.cols - 2} p={p} onCancel={no} onSubmit={(text) => { if (holds && (text || !mode.action.input?.required)) run({ name: mode.action.name, text }, mode.action.label); }} /> : null}
        {mode.kind === 'words' ? <Input width={size.cols - 2} p={p} onCancel={no} onSubmit={(text) => { const q = holds ? ask?.questions[now.at] : undefined; const a = q ? answerOf({ ...q, options: [] }, text) : null; if (a !== null) settle(a); }} /> : null}
        {mode.kind === 'input' || mode.kind === 'words' ? <Text color={p.muted}>Enter sends · Esc cancels</Text> : null}
      </Box>
    </Box>
  );
}

/**
 * The terminal's background (OSC 11), asked behind a question every terminal answers (DA1), so a terminal that ignores
 * the first one is not waited for. Null when it does not say. Keys typed meanwhile are lost.
 */
async function background(ms = 250): Promise<Rgb | null> {
  const { stdin, stdout } = process;
  let got = '';
  // read as Ink reads (`readable`, never `data`): a stream once put in flowing mode then paused leaves Ink without a keyboard
  const on = () => { for (let d = stdin.read(); d !== null; d = stdin.read()) got += d; };
  stdin.setRawMode?.(true); stdin.ref(); stdin.on('readable', on);
  stdout.write('\x1b]11;?\x07\x1b[c');
  const end = Date.now() + ms;
  while (Date.now() < end && !/\x1b\[\?[\d;]*c/.test(got)) await new Promise((r) => setTimeout(r, 10)); // eslint-disable-line no-control-regex
  stdin.off('readable', on); // raw mode stays on until Ink takes over: a key typed in between would be lost
  return backgroundOf(got);
}

/** Runs the screen until the person leaves it; what they left for (a command to hand the terminal to) comes back. */
export async function start(host: Host): Promise<Exit> {
  let left: Exit = {};
  const out = process.stdout;
  const bg = await background();
  // clicks and the wheel, in the encoding that has no column limit; most terminals still select text with Shift or Option held
  const mouse = process.env.COHORTE_MOUSE !== '0';
  out.write(`\x1b[?1049h\x1b[H${mouse ? '\x1b[?1000h\x1b[?1006h' : ''}`);
  const restore = () => { out.write(`${mouse ? '\x1b[?1006l\x1b[?1000l' : ''}\x1b[?1049l\x1b[?25h`); };
  process.once('exit', restore); // a crash must not leave the terminal on the other screen
  try {
    const app = render(<App host={host} bg={bg} onExit={(e) => { left = e; }} />, { exitOnCtrlC: false });
    const bye = () => app.unmount();
    process.once('SIGTERM', bye); process.once('SIGHUP', bye);
    await app.waitUntilExit();
    process.off('SIGTERM', bye); process.off('SIGHUP', bye);
  } finally { process.off('exit', restore); process.stdin.setRawMode?.(false); restore(); }
  return left;
}
