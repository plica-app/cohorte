// The TUI: one screen over the flow. It reads snapshots and asks its host (bin/tui.js) to act; it never drives a stage
// itself, so closing it stops nothing. Every pane is a list of Rows — coloured segments that know what a click on them
// does — so what is drawn, what scrolls and what is clickable are the same data.
// The design: https://www.figma.com/design/R1VmidsthmmKM2xkXYjUfo

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import {
  STEPS, actionsOf, answerOf, backgroundOf, blockedBy, childrenOf, chop, clean, codeLine, cut, cutStart, doneIn, epicOf, expected, groupOf, heldBy, isEpic, keysOf, lasted, listOf, mouseOf, paletteOf, prOf, runOf, scrollTo, settledAlerts, shortOf, spanOf, stepOf, waitsOf, whyOf, widthOf, wrap, focusOn, nextProject, titleOf,
  type Action, type ActionName, type Alert, type Detail, type Palette, type QuestionAsk, type Rgb, type Snapshot, type TuiRow,
} from './model';
import { inline, unmarked, type Mark, type Span } from './inline';
import { markdown, wrapSpans } from './markdown';
import type { ChangedFile, ChangesView, DecideFindings, FileDiff } from '../shared/decide';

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
  /** One of the files `detail().changes` lists: what changed in it. Absent: the files are listed, not opened. */
  fileDiff?(projectId: string, id: string, path: string): Promise<FileDiff>;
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

const MARKS: Record<Exclude<Mark, 'plain'>, { c: Tone; b?: boolean }> = { strong: { c: 'strong', b: true }, code: { c: 'accent' }, link: { c: 'accent' }, quiet: { c: 'muted' }, line: { c: 'line' } };
const drawn = (l: Span[], c: Tone, b = false): Seg[] => l.map((x) => (x.m === 'plain' ? seg(x.t, c, b) : seg(x.t, MARKS[x.m].c, b || MARKS[x.m].b)));
/** What a person or an agent wrote, its Markdown drawn. */
const prose = (text: unknown, width: number, c: Tone = 'text'): Row[] => markdown(String(text ?? ''), width).map((l) => ({ l: drawn(l, c) }));
/** `para` of a sentence someone wrote: its bold, code and links drawn. */
const said = (text: unknown, width: number, c: Tone = 'text', o: { b?: boolean; indent?: Seg; bg?: Row['bg']; run?: () => void } = {}): Row[] => {
  const pad = o.indent ? widthOf(o.indent.t) : 0;
  return wrapSpans(inline(clean(text)), width - pad).map((l, i) => ({ l: [...(o.indent ? [i ? seg(' '.repeat(pad)) : o.indent] : []), ...drawn(l, c, o.b)], bg: o.bg, run: o.run }));
};

// a confirmation, a typed text, an answer in one's own words: each remembers the ticket (`on`) it was opened for
type Mode = { kind: 'list' } | { kind: 'confirm'; action: Action; on: string } | { kind: 'input'; action: Action; on: string } | { kind: 'words'; on: string } | { kind: 'help' } | { kind: 'pick' } | { kind: 'need'; projectId: string };
type Tab = 'Tickets' | 'Question' | 'Decide' | 'Activity' | 'Plan' | 'Changes' | 'Ticket';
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

const isRed = (r: TuiRow): boolean => prOf(r) === 'red';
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
  const out = prose(p.summary, w);
  if (p.coherence && !p.coherence.length) out.push(BLANK, ...para('Consistency checked: every criterion has a task, nothing outside the scope, no clash with the conventions or the product map.', w, 'muted'));
  const list = (t: string, xs: string[]) => { if (xs.length) { out.push(BLANK, { l: [seg(clean(t, true), 'strong', true)] }); for (const x of xs) out.push(...said(x, w, 'text', { indent: seg('·  ', 'muted') })); } };
  if (p.criteria.length) { out.push(BLANK, { l: [seg('Criteria', 'strong', true)] }); for (const c of p.criteria) out.push(...said(c.text, w, 'text', { indent: seg(`${clean(c.id, true)}  `, 'muted') })); }
  list('To look at before approving', p.coherence || []); list('Open questions', p.questions); list('Risks', p.risks); list('Assumed without asking', p.assumptions);
  for (const x of p.surfaces) list(x.key, x.tasks);
  if (p.contract) out.push(BLANK, { l: [seg('Contract', 'strong', true)] }, ...prose(p.contract, w));
  return out;
}

function ticketRows(r: TuiRow, d: Detail | null, s: Snapshot, w: number): Row[] {
  const t = r.ticket;
  if (r.talk) return [{ l: [seg('Your need', 'strong', true)] }, ...para(r.talk.need, w), BLANK, ...para('The product owner writes the ticket from it. Once written, it waits here for your validation.', w, 'muted')];
  if (!t) return para('This feature has no ticket.', w, 'muted');
  const out: Row[] = [];
  // ruled (the first is under the tabs' own line): the text of a section has headings of its own
  const title = (x: string) => { if (!out.length) out.push({ l: [seg(x, 'strong', true)] }); else out.push(BLANK, { l: [seg(`${x} `, 'strong', true), seg('─'.repeat(Math.max(0, w - widthOf(x) - 1)), 'line')] }); };
  const waits = blockedBy(r, s);
  if (waits.length) out.push(...para(`Waits for ${waits.join(', ')}`, w, 'warn'));
  if (t.need) { title('Need'); out.push(...prose(t.need, w)); }
  if (t.value) { title('Value'); out.push(...prose(t.value, w)); }
  if (t.criteria.length) { title('Acceptance criteria'); t.criteria.forEach((c, i) => out.push(...said(c, w, 'text', { indent: seg(`${i + 1}. `.padEnd(4), 'muted') }))); }
  if (t.outOfScope.length) { title('Out of scope'); for (const x of t.outOfScope) out.push(...said(x, w, 'text', { indent: seg('·  ', 'muted') })); }
  if (t.notes) { title('Notes'); out.push(...prose(t.notes, w)); }
  if (t.feedback.length) { title('Feedback'); for (const x of t.feedback) out.push(...said(x, w, 'text', { indent: seg('·  ', 'muted') })); }
  title('Record');
  const day = (x: string) => /^\d{4}-\d\d-\d\d/.exec(x)?.[0];
  out.push(...para([`priority ${t.priority}`, t.size !== '?' && `size ${t.size}`, t.status, t.requester && `asked by ${clean(t.requester, true)}`, t.pr && `PR ${clean(t.pr, true)}`, day(t.created) && `written ${day(t.created)}`].filter(Boolean).join(' · '), w, 'muted'));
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
    const [mark, c]: [string, Tone] = isRed(x) ? ['◆', 'bad'] : g === 'done' ? ['✓', 'ok'] : g === 'you' ? ['◆', 'warn'] : g === 'pr' ? ['◆', 'strong'] : g === 'running' ? ['●', 'accent'] : ['○', 'muted'];
    const state = g === 'done' ? 'merged' : g === 'todo' ? (waits.length ? `waits for ${waits.length}` : 'to do') : `${label}${short ? ` · ${short}` : ''}`;
    return { l: [seg(`${mark} `, c, true), seg(titleOf(x), g === 'done' ? 'muted' : 'text')], r: [seg(state, c), seg(`  ${clean(x.ticket?.key || '', true)}`, 'muted')], run: () => go(x) };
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
    const each = (xs: Detail['findings']) => { for (const x of xs) results.push(...said(`${x.where ? `${x.where} · ` : ''}${x.problem}`, w, 'text', { indent: seg(`·  ${clean(x.severity, true)} `.padEnd(12), x.severity === 'CRITICAL' || x.severity === 'HIGH' ? 'warn' : 'muted') })); };
    if (d.deferred.length) { title(results, 'Deferred by the review', String(d.deferred.length)); each(d.deferred); }
    if (d.findings.length) { title(results, 'Findings', String(d.findings.length)); each(d.findings); }
    if (f.checkpoint.kind === 'cp3' && d.decided.length) { title(results, 'Decided on your behalf', 'shipping confirms them'); for (const x of d.decided) results.push(...said(`${x.question} → ${x.chosen}`, w, 'text', { indent: seg('·  ', 'muted') })); }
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

const heading = (t: string, right = '', c: Tone = 'muted'): Row => ({ l: [seg(t, 'strong', true)], r: right ? [seg(right, c)] : [] });
const counted = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;
const listed = (xs: string[]): string => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
/** `+40`, `−12`: a zero says nothing, so it is quiet. */
const delta = (n: number, sign: '+' | '−', w = 7): Seg => seg(`${sign}${n}`.padStart(w), !n ? 'muted' : sign === '+' ? 'ok' : 'bad');

/** The findings of the review: how many of each, and the first. All of them are in the activity. */
function findingRows(t: string, x: DecideFindings, w: number): Row[] {
  return [heading(t, x.counts.map((c) => `${c.n} ${c.severity}`).join(' · '), x.counts.some((c) => c.severity !== 'LOW') ? 'warn' : 'muted'), ...said(clean(x.first, true), w, 'text', { indent: seg('·  ', 'muted') })];
}
/** What a red PR's checks say: the jobs that failed and their first errors, what else is red, what passed. */
function redRows(r: TuiRow, s: Snapshot, w: number): Row[] {
  const x = r.feature?.red; const out: Row[] = [];
  if (!x) return out;
  if (x.reading && !x.failed.length) out.push(...para('What failed is being read from the forge.', w, 'muted'));
  for (const c of x.failed) {
    out.push({ l: [seg('✗ ', 'bad', true), seg(clean(c.name, true), 'strong', true)], r: [seg(c.tookMs === null ? 'failed' : `failed after ${lasted(new Date(0).toISOString(), new Date(c.tookMs).toISOString())}`, 'muted')] });
    for (const e of c.errors) out.push(...para(clean(e, true), w, 'bad', { indent: seg('    ') }));
    if (!c.errors.length) out.push(...para(c.why ? `No error to show: ${clean(c.why, true)}.` : x.reading ? 'Its log is being read.' : 'Its log states no error.', w, 'muted', { indent: seg('    ') }));
  }
  for (const c of x.other.slice(0, 5)) out.push({ l: [seg('○ ', 'muted', true), seg(clean(c.name, true))], r: [seg(clean(c.conclusion, true), 'muted')] });
  if (x.other.length > 5) out.push({ l: [seg(`  and ${x.other.length - 5} more`, 'muted')] });
  if (x.passed) out.push({ l: [seg('✓ ', 'ok', true), seg(`${counted(x.passed, 'other check')} passed`)] });
  const held = heldBy(r, s);
  if (held.rows.length) {
    const n = held.rows.length; const first = clean(held.rows[0].ticket?.key || held.rows[0].id, true); const one = n === 1;
    out.push(BLANK, heading('What waits for this PR', counted(n, 'ticket'), 'warn'),
      ...para(held.all ? (one ? `The last ticket left to do in this epic starts only once it is merged: ${first}.` : `The ${n} tickets left to do in this epic start only once it is merged, ${first} first.`)
        : one ? `${first} starts only once it is merged.` : `${n} tickets start only once it is merged, ${first} first.`, w));
  }
  const why = { off: 'This project lets cohorte start no fix round (autopilot.pr_fix_rounds is 0): repair the branch and push, the checks run again.', other: 'There is nothing in the code for cohorte to repair: run them again on the forge.', elsewhere: '', start: '', ask: '',
    gone: 'Its worktree is gone: cohorte has nowhere to repair it. Fix it on its branch and push, the checks run again.',
    unpushed: 'The last commit of its worktree could not be pushed to this PR, so these checks are of an older one. Push the branch from the worktree.',
    late: 'The forge still shows the commit before the last push: the checks of the new one come up here by themselves.' }[x.next];
  for (const t of [why, x.note]) if (t) out.push(BLANK, ...para(clean(t, true), w, 'muted'));
  return out;
}
/** The changes in sizes, by part of the project. */
function sizeRows(ch: ChangesView | null | undefined, tabNo: number, w: number): Row[] {
  if (ch === undefined) return [];
  const out = [heading('Changes', ch && ch.files ? `${tabNo} reads them` : '')];
  if (!ch || ch.error || !ch.files) return [...out, ...para(!ch ? 'Git is being asked.' : ch.error ? `They could not be read: ${ch.error}.` : 'No file is changed against the default branch.', w, 'muted')];
  const names = ch.groups.map((g) => cut(clean(g.name, true), 24)); const wide = Math.max(12, ...names.map((n) => widthOf(n) + 1));
  ch.groups.forEach((g, i) => out.push({ l: [seg(names[i] + ' '.repeat(wide - widthOf(names[i]))), seg(counted(g.files.length, 'file').padStart(9), 'muted'), delta(g.plus, '+'), delta(g.minus, '−')] }));
  return out;
}
/** What is to be decided, and all it takes: the points, what is proven and what is not, what each key does. */
function decideRows(r: TuiRow, d: Detail | null, s: Snapshot, w: number, tabNo: number, activityNo: number, whole: string, press: (key: string) => void): Row[] {
  const f = r.feature; const x = f?.decide; const out: Row[] = [];
  if (!f) return out;
  const gap = () => { if (out.length) out.push(BLANK); };
  const labelled = (k: string, t: string) => said(clean(t, true), w, 'text', { indent: seg(`   ${k.padEnd(7)}`, 'muted') });
  if (whole) out.push(heading('Why it stopped'), ...prose(whole, w, 'text'));
  if (isRed(r)) { gap(); out.push(...redRows(r, s, w)); }
  x?.points.forEach((p, i) => {
    gap();
    const kind = clean(p.kind, true);
    out.push({ l: [seg(`${i + 1}  `, 'accent', true), seg(kind.charAt(0).toUpperCase() + kind.slice(1), 'warn', true), ...(p.where ? [seg(`  ${clean(p.where, true)}`, 'muted')] : [])] }, ...said(clean(p.what, true), w, 'strong', { indent: seg('   ') }), ...labelled('Needs', p.needs));
  });
  x?.items.forEach((p, i) => { gap(); out.push(...said(clean(p.item, true), w, 'strong', { indent: seg(`${i + 1}  `, 'accent', true) }), ...labelled('Why', p.why), ...labelled('Needs', p.needs)); });
  if (f.checkpoint?.kind === 'cp3' && x) {
    const { total, open, more } = x.criteria; const all = counted(total, 'criterion', 'criteria');
    if (x.unproven.length) {
      gap(); out.push(heading('Not proven', open ? `${open} of ${all}${more ? ` + ${more} more` : ''}` : counted(more, 'point'), 'warn'));
      for (const u of x.unproven) out.push(...said(clean(u.text, true), w, 'strong', { indent: seg('○  ', 'warn', true) }), ...para(`${clean(u.why, true)}${u.deferred ? ' · you deferred it at CP2' : ''}`, w, 'text', { indent: seg('   ') }));
    }
    // a ship signs these off: read before what is proven, so that they are seen without scrolling
    const { choices, steps } = x.decided;
    if (choices.length || steps) {
      gap(); out.push(heading('Decided on your behalf', 'shipping confirms them'));
      for (const c of choices) out.push(...para(cut(unmarked(clean(c.question, true)), w * 2 - 8), w, 'strong', { indent: seg('·  ', 'muted') }), ...said(`${clean(c.chosen, true)} · ${clean(c.why, true)}`, w, 'text', { indent: seg('   ') }));
      if (steps) out.push(...para(`${counted(steps, 'step')} ${steps === 1 ? 'was' : 'were'} ${choices.length ? 'also ' : ''}answered outside this screen: ${activityNo} lists ${steps === 1 ? 'it' : 'them'}`, w, 'muted'));
    }
    const { n, ids, by } = x.proven;
    if (n) {
      gap(); out.push(heading('Proven', `${n} of ${all}`, 'ok'));
      const rest = n - ids.length;
      const which = !ids.length ? all.replace(/^\d+/, String(n)) : rest ? `${ids.join(', ')} and ${rest} more` : listed(ids);
      out.push(...para(`${clean(which, true)}: ${by.length ? listed(by) : 'ticked in the spec'}`, w, 'text', { indent: seg('✓  ', 'ok', true) }));
    }
    if (x.unread) { gap(); out.push(heading('Not proven', 'not known', 'warn'), ...para(`Nothing can be said of its criteria: ${clean(x.unread, true)}.`, w, 'strong', { indent: seg('○  ', 'warn', true) })); }
    else if (!total && !x.unproven.length) { gap(); out.push(...para('The spec lists no criteria to prove.', w, 'muted')); }
  }
  if (x?.findings) { gap(); out.push(...findingRows(f.checkpoint?.kind === 'cp3' ? 'Left aside by the review' : x.items.length ? 'Also open from the review' : 'Open from the review', x.findings, w)); }
  if (f.checkpoint?.kind === 'cp3') {
    const sizes = sizeRows(d?.changes, tabNo, w);
    if (sizes.length) { gap(); out.push(...sizes); }
    if (x?.time) {
      const waited = x.time.waitedMs + Math.max(0, Date.now() - Date.parse(f.checkpoint.openedAt) || 0);
      gap(); out.push(heading('Cost and time', [f.costUsd ? `$${f.costUsd.toFixed(2)}` : '', `${spanOf(x.time.workMs)} of work`, `${spanOf(waited)} waiting on you`].filter(Boolean).join(' · ')));
    }
  }
  const keys = keysOf(r, s);
  if (keys.length) {
    gap(); out.push(heading('What each key does'));
    for (const k of keys) {
      const rows = para(k.what, w, 'text', { indent: seg(`${k.key}  ${k.name.padEnd(9)}  `), run: () => press(k.key) });
      rows[0] = { ...rows[0], l: [seg(k.key, 'accent', true), seg(`  ${k.name.padEnd(9)}  `, 'strong', true), ...rows[0].l.slice(1)] };
      out.push(...rows);
    }
  }
  return out;
}

const filesIn = (ch: ChangesView | null | undefined): ChangedFile[] => (ch?.groups || []).flatMap((g) => g.files);
/** The files the ticket changed, by part of the project, one of them under the cursor. `marks[i]`: the line of the i-th. */
function changesRows(ch: ChangesView | null | undefined, at: number, w: number, open: (i: number) => void): { rows: Row[]; marks: number[] } {
  if (!ch || ch.error || !ch.files) return { rows: para(!ch ? 'Git is being asked what this ticket changed.' : ch.error ? `The changes could not be read: ${clean(ch.error, true)}.` : 'No file is changed against the default branch.', w, 'muted'), marks: [] };
  const rows: Row[] = []; const marks: number[] = []; const room = Math.max(1, w - 4 - 14);
  for (const g of ch.groups) {
    if (rows.length) rows.push(BLANK);
    rows.push({ l: [seg(clean(g.name, true), 'strong', true), seg(`  ${counted(g.files.length, 'file')}`, 'muted')], r: [delta(g.plus, '+', 6), delta(g.minus, '−')] });
    for (const f of g.files) {
      const i = marks.length; const on = i === at; const name = clean(f.path, true);
      marks.push(rows.length);
      rows.push({ bg: on ? 'sel' : undefined, run: () => open(i), l: [seg(on ? '▌ ' : '  ', 'accent', true), seg(`${f.status} `, f.status === 'A' ? 'ok' : f.status === 'D' ? 'bad' : 'warn'), seg(cutStart(name, room), on ? 'strong' : 'text', on)],
        r: f.binary ? [seg('binary', 'muted')] : f.uncounted ? [seg('large', 'muted')] : [delta(f.plus, '+', 6), delta(f.minus, '−')] });
    }
  }
  if (ch.more) rows.push(BLANK, ...para(`The list stops here: ${counted(ch.more, 'more file')} changed.`, w, 'muted'));
  return { rows, marks };
}
/** One file's diff: the numbers before and after, each line whole. */
function diffRows(d: FileDiff, w: number): Row[] {
  const out: Row[] = [];
  const digits = Math.max(4, ...d.lines.map((x) => ('s' in x ? String(Math.max(x.o || 0, x.n || 0)).length : 0)));
  const num = (v: number | null) => String(v ?? '').padStart(digits); const pad = 2 * digits + 4;
  for (const x of d.lines) {
    if ('hunk' in x) { if (out.length) out.push(BLANK); out.push({ l: [seg(codeLine(x.hunk), 'accent')] }); continue; }
    if ('note' in x) { out.push({ l: [seg(`${' '.repeat(pad)}${clean(x.note, true)}`, 'muted')] }); continue; }
    const c: Tone = x.s === '+' ? 'ok' : x.s === '-' ? 'bad' : 'text';
    chop(codeLine(x.t), w - pad).forEach((t, i) => out.push({ l: [seg(i ? ' '.repeat(2 * digits + 1) : `${num(x.o)} ${num(x.n)}`, 'muted'), seg(i ? '   ' : ` ${x.s === '-' ? '−' : x.s} `, c, true), seg(t, c)] }));
  }
  if (d.note) { if (out.length) out.push(BLANK); out.push(...para(clean(d.note, true), w, 'muted')); }
  return out;
}

/** The question, whole: every choice with what it means. `marks[i]`: the line the i-th choice starts on. */
function questionRows(ask: QuestionAsk, form: Form, d: Detail | null, w: number, pick: (i: number) => void): { rows: Row[]; marks: number[] } {
  const q = ask.questions[form.at];
  const rows: Row[] = []; const marks: number[] = [];
  if (!q) return { rows, marks };
  rows.push(...said(q.question, w, 'strong', { b: true }), BLANK);
  [...q.options, { label: 'Your own words…', description: '' }].forEach((o, i) => {
    const on = form.cursor === i; const own = i === q.options.length;
    const label = unmarked(clean(o.label, true)); const best = / \(Recommended\)$/i.test(label);
    const bg = on ? 'sel' as const : undefined; const run = () => pick(i);
    marks.push(rows.length);
    rows.push({ l: [seg(on ? '▸ ' : '  ', 'accent', true), seg(`${i + 1}  `, 'accent', on), ...(q.multiSelect && !own ? [seg(form.picked.includes(i) ? '[x] ' : '[ ] ', 'accent')] : []), seg(label.replace(/ \(Recommended\)$/i, ''), on ? 'strong' : 'text', on), ...(best ? [seg('  recommended', 'ok')] : [])], bg, run });
    if (o.description) rows.push(...said(o.description, w, on ? 'text' : 'muted', { indent: seg('     '), bg, run }));
    rows.push(BLANK);
  });
  if (ask.advice) rows.push(...said(ask.advice, w, 'muted'), BLANK);
  if (d?.says) rows.push({ l: [seg('─'.repeat(w), 'line')] }, { l: [seg(ask.stage === 'lead' ? 'What the lead found' : ask.stage === 'po' ? 'What the product owner said' : 'What it said before asking', 'muted')] }, ...prose(unblock(d.says), w, 'text'));
  return { rows, marks };
}

const HELP: [string, string][] = [
  ['↑ ↓', 'choose a ticket; in the details, scroll, or choose an answer or a file'], ['→  ←', 'go into the details, back to the list'], ['Enter', 'the answer the flow waits for; in Changes, opens the file'],
  ['1 2 3 …', 'a tab of the details; Tab does too, outside one project'], ['PgUp PgDn', 'scroll the details a page; Space does too'], ['mouse', 'click a ticket, a tab, an answer or an action; the wheel scrolls'],
  ['n', 'a new ticket: the product owner writes it with you'], ['g', 'the project of the selected ticket, or back to them all'], ['Tab', 'in one project: the next one (Shift-Tab: the one before)'],
  ['G', 'every project of the profile, or back to what you opened'], ['h', 'show or hide the done tickets'], ['u', 'pull the tickets from your tracker'],
  ['?', 'this help'], ['q', 'quit: what runs goes on in the background'],
];

/** What waits on you, counted: the red PRs first, those to merge, then what asks for an answer. */
function waitingSegs(s: Snapshot, wide: boolean): Seg[] {
  const w = waitsOf(s.rows); const n = w.red + w.merge + w.answer;
  if (!n) {
    const prs = s.rows.filter((r) => !isEpic(r) && groupOf(r) === 'pr' && prOf(r) !== 'closed');
    return [seg('nothing waits on you', 'muted'), ...(prs.length ? [seg(` · ${counted(prs.length, 'PR')} ${prs.every((r) => prOf(r) === 'checks') ? 'in checks' : 'open'}`, 'muted')] : [])];
  }
  const parts = [...(w.red ? [seg(`${counted(w.red, 'PR')} red`, 'bad', true)] : []), ...(w.merge ? [seg(`${w.merge} to merge`, 'warn')] : []), ...(w.answer && (w.red || w.merge) ? [seg(`${w.answer} to answer`, 'warn')] : [])];
  return [seg(`${n} waiting on you`, 'warn', true), ...(wide && parts.length ? [seg(': ', 'muted'), ...parts.flatMap((x, i) => (i ? [seg(', ', 'muted'), x] : [x]))] : [])];
}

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
  const [file, setFile] = useState<string | null>(null); // the file under the cursor in Changes
  const [reading, setReading] = useState<{ on: string; path: string; diff: FileDiff | null } | null>(null); // the one that is open
  const listFrom = useRef(0); const filesFrom = useRef(0);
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
  // a ticket that waits for a decision opens on what there is to decide, and shows what it changed
  const deciding = !!row?.feature && !row.feature.lost && ((isRed(row) && !!row.feature.red) || (['cp2', 'cp3'].includes(row.feature.checkpoint?.kind || '') && !!row.feature.decide));
  const tabs: Tab[] = epic ? ['Tickets', 'Ticket'] : [...(ask ? ['Question' as const] : []), ...(deciding ? ['Decide' as const] : []), 'Activity', ...(row?.talk ? [] : ['Plan' as const]), ...(deciding ? ['Changes' as const] : []), 'Ticket'];
  const nameOfTab = (t: Tab) => (epic && t === 'Ticket' ? 'Goal' : t);
  const natural: Tab = epic ? 'Tickets' : ask ? 'Question' : deciding ? 'Decide' : row?.talk ? 'Activity' : !row?.feature || row.feature.phase === 'abandoned' ? 'Ticket' : row.feature.checkpoint?.kind === 'cp1' ? 'Plan' : 'Activity';
  const tab = picked && tabs.includes(picked) ? picked : natural;
  const askKey = ask ? `${ask.runId}/${ask.requestId}` : '';
  const now: Form = form && form.key === askKey ? form : { key: askKey, at: 0, cursor: 0, picked: [], answers: {} };
  // something new waits on the developer: the details go to it, whatever tab was open
  const waitsFor = row && groupOf(row) === 'you' ? `${rowKey}|${askKey}|${row.feature?.phase || ''}|${row.feature?.checkpoint?.openedAt || ''}|${prOf(row) || ''}` : '';
  useEffect(() => { if (waitsFor && rowKey === sel) { setPicked(null); setScroll(null); } }, [waitsFor]); // eslint-disable-line react-hooks/exhaustive-deps
  const openTab = (t: Tab) => { setScroll(null); setPicked(t); setReading(null); };
  const files = filesIn(detail?.changes); const fileAt = Math.max(0, files.findIndex((x) => x.path === file));
  const inFiles = focus === 'detail' && tab === 'Changes' && files.length > 0;
  // a diff is of the ticket it was opened on, while that ticket waits: anything else closes it
  const diff = reading && reading.on === rowKey && tab === 'Changes' && mode.kind === 'list' ? reading : null;
  const closeDiff = () => { setReading(null); setScroll(null); };
  useEffect(() => { if (reading && (reading.on !== rowKey || tab !== 'Changes')) setReading(null); }, [reading, rowKey, tab]);
  useEffect(() => { setFile(null); filesFrom.current = 0; }, [rowKey]);
  const openFile = (i: number) => {
    const x = files[i];
    if (!x || !row || !rowKey) return;
    setFile(x.path); setFocus('detail');
    if (!host.fileDiff) return;
    setScroll(null); setMsg(null); setReading({ on: rowKey, path: x.path, diff: null });
    const got = (d: FileDiff) => setReading((was) => (was && was.on === rowKey && was.path === x.path ? { ...was, diff: d } : was));
    host.fileDiff(row.projectId, row.id, x.path).then(got, (e) => got({ path: x.path, state: '', lines: [], note: `It could not be read: ${errorText(e)}.` }));
  };
  const moveFile = (k: number) => { const x = files[Math.max(0, Math.min(files.length - 1, fileAt + k))]; if (x) { setFile(x.path); setScroll(null); } };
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
  const roomy = size.cols >= 96;
  const wide = roomy && !diff; // a file is read on the whole width
  const inner = (cols: number) => Math.max(1, cols - 4); // borders and one column of padding each side
  const listCols = wide ? Math.max(42, Math.min(48, Math.floor(size.cols * 0.36))) : size.cols;
  const detailCols = wide ? size.cols - listCols - 1 : size.cols;
  const LW = inner(listCols); const DW = inner(detailCols);
  // a confirmation says all it confirms: on a narrow terminal it takes a second line, never an ellipsis
  const confirming = mode.kind === 'confirm' ? para(mode.action.confirm, size.cols - 2, 'warn').slice(0, 3) : [];
  const footH = confirming.length ? 1 + confirming.length : mode.kind === 'input' || mode.kind === 'words' || mode.kind === 'need' ? 3 : 2;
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
      listRows.push({ row: { ...base, l: [mark, ...(r.talk ? [seg('✎ ', c)] : [...bar(r, isRed(r) ? 'bad' : c), seg('  ')]), seg(`${label}${short ? ` · ${short}` : ''}`, isRed(r) ? 'bad' : c)] } });
    }
  }
  const selAt = Math.max(0, listRows.findIndex((x) => x.at === index));
  listFrom.current = index === 0 ? 0 : scrollTo(Math.min(listRows.length - 1, selAt + 1), scrollTo(selAt, listFrom.current, bodyH, listRows.length), bodyH, listRows.length);
  const listShown = listRows.length ? listRows.slice(listFrom.current, listFrom.current + bodyH).map((x) => x.row)
    : para(snap.notice || 'No tickets yet. Press u to pull them from your tracker, or run /cohorte-ticket in Claude Code.', LW, 'muted');

  // ---- the details ----
  const head: Row[] = []; let whyCut = false;
  let body: Row[] = []; let marks: number[] = [];
  const read = useMemo(() => (diff?.diff ? diffRows(diff.diff, DW) : null), [diff?.diff, DW]);
  if (row && diff) {
    const at = files.findIndex((x) => x.path === diff.path); const x = files[at];
    const group = detail?.changes?.groups.find((g) => g.files.some((y) => y.path === diff.path));
    head.push({ l: [seg(clean(diff.path, true), 'strong', true)], r: x ? [...(x.binary || x.uncounted ? [] : [seg(`+${x.plus}`, x.plus ? 'ok' : 'muted'), seg(` −${x.minus}`, x.minus ? 'bad' : 'muted')]), seg(`   file ${at + 1} of ${files.length}`, 'muted')] : [] },
      { l: [seg([titleOf(row), clean(group?.name || '', true), clean(diff.diff?.state || '', true)].filter(Boolean).join(' · '), 'muted')] });
    body = read || para('Git is being asked.', DW, 'muted');
  } else if (row) {
    const t = row.ticket;
    const why = whyOf(row, snap);
    const cost = row.feature?.costUsd || row.talk?.costUsd || 0;
    head.push({ l: [seg(titleOf(row), 'strong', true)], r: cost ? [seg(`$${cost.toFixed(2)}`, 'muted')] : [] });
    const of = epicOf(row, snap);
    head.push({ l: [seg((row.talk ? [row.project, 'new ticket', 'with the product owner'] : [row.project, t?.key, t?.type]).filter(Boolean).map((x) => clean(x, true)).join(' · '), 'muted'), ...(of ? [seg(' · ', 'muted'), seg(clean(of.ticket?.title || of.id, true), 'accent', false, () => goTo(of))] : [])] });
    if (!tight) head.push(BLANK);
    if (epic) { // how far it is, in as many columns as fit
      const kids = childrenOf(row, snap); const full = Math.max(0, Math.min(DW - 8, 42)); const n_ = doneIn(kids); const filled = kids.length ? Math.round((n_ / kids.length) * full) : 0;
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
    else if (tab === 'Decide') body = decideRows(row, detail, snap, DW, tabs.indexOf('Changes') + 1, tabs.indexOf('Activity') + 1, (isRed(row) ? row.feature?.checkpoint && !row.feature.red?.failed.length : whyCut) ? row.feature?.checkpoint?.reason || why.text : '', (k) => { const a = actions.find((y) => y.key === k); if (a) start(a); });
    else if (tab === 'Changes') ({ rows: body, marks } = changesRows(detail?.changes, fileAt, DW, openFile));
    else body = tab === 'Plan' ? planRows(detail, DW) : tab === 'Ticket' ? ticketRows(row, detail, snap, DW) : activityRows(row, detail, DW);
    if (whyCut && tab === 'Activity') body = [...body, BLANK, { l: [seg('Why it stopped', 'strong', true)] }, ...prose(why.text, DW, 'warn')];
  }
  const contentH = Math.max(1, bodyH - head.length - 2);
  const last = Math.max(0, body.length - contentH);
  const follows = tab === 'Activity'; // always read from its end
  const live = follows && !!row && groupOf(row) === 'running';
  // a choice and what it means stay in view under the cursor
  const kept = tab === 'Question' && marks.length ? scrollTo(Math.min(body.length - 1, (marks[now.cursor + 1] ?? marks[now.cursor] + 2) - 1), scrollTo(marks[now.cursor], 0, contentH, body.length), contentH, body.length) : 0;
  const inList = tab === 'Changes' && !diff && marks.length > 0;
  const onFile = inList ? scrollTo(marks[fileAt], scrollTo(fileAt ? marks[fileAt] - 1 : 0, filesFrom.current, contentH, body.length), contentH, body.length) : 0;
  const top = Math.min(scroll ?? (follows ? last : tab === 'Question' ? kept : onFile), last);
  if (inList) filesFrom.current = top;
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
      { l: diff ? [seg(`${tabs.indexOf('Changes') + 1} Changes › one file`, 'muted', false, closeDiff)] : tabs.flatMap((t, i) => [seg(`${i + 1} ${nameOfTab(t)}`, t === tab ? 'strong' : 'muted', t === tab, () => openTab(t)), seg('   ')]), r: place ? [seg(place, 'muted')] : [] },
      { l: [seg('─'.repeat(DW), 'line')] }, ...body.slice(top, top + contentH)] : [];

  // ---- the foot ----
  const key = (k: string, t: string, f?: () => void): Seg[] => [seg(k, 'accent', true, f), seg(` ${t}   `, 'text', false, f)];
  const inQuestion = focus === 'detail' && tab === 'Question' && !!ask;
  const multi = !!ask?.questions[now.at]?.multiSelect;
  const sendPicked = () => { const q = ask?.questions[now.at]; if (q && now.picked.length) settle(now.picked.map((i) => q.options[i].label)); };
  const yes = () => { if (mode.kind === 'confirm' && holds) run({ name: mode.action.name }, mode.action.label); };
  const no = () => setMode({ kind: 'list' });
  const enter = () => {
    if (diff) return;
    if (inFiles) { openFile(fileAt); return; }
    if (inQuestion) { if (multi && now.picked.length && now.cursor < (ask?.questions[now.at].options.length || 0)) sendPicked(); else choose(now.cursor); return; }
    if (ask) { openQuestion(); return; }
    // a plan is read before it is approved: from the list, Enter opens it
    if (focus === 'list' && row?.feature?.checkpoint?.kind === 'cp1') { openTab('Plan'); setFocus('detail'); return; }
    const a = expected(actions);
    if (a) start(a); else if (row) setFocus('detail');
  };
  const note = msg || (snap.errors[0] ? { ok: false, text: clean(snap.errors[0], true) } : null);
  const foot: Row[] = [];
  if (mode.kind === 'confirm') foot.push(...confirming, { l: [...key('y', 'yes', yes), ...key('n', 'no', no)] });
  else if (mode.kind === 'input') foot.push({ l: [seg(mode.action.input?.prompt || '', 'warn')] });
  else if (mode.kind === 'words') foot.push({ l: [seg('Your answer, in your own words', 'warn')] });
  else if (mode.kind === 'need') foot.push({ l: [...key('Enter', 'send to the product owner'), ...key('Esc', 'cancel', no)] });
  else if (mode.kind === 'pick') foot.push({ l: [seg('A new ticket — for which project?', 'warn')] }, { l: [...raw.projects.slice(0, 9).flatMap((x, i) => key(String(i + 1), clean(x.name, true), () => setMode({ kind: 'need', projectId: x.id }))), ...key('Esc', 'cancel', no)] });
  else {
    const others = actions.filter((a) => a.name !== 'answer');
    const back = roomy ? 'back to the list' : 'the list'; const nextOne = files.findIndex((x) => x.path === diff?.path) + 1;
    foot.push({ l: diff ? [...key('↑↓', 'scroll'), ...key('Space', 'a page'), ...(files[nextOne] ? key('→', 'next file', () => openFile(nextOne)) : []), ...key('←', 'back to the files', closeDiff)] : inQuestion
      ? [...key('↑↓', 'choose'), ...(multi ? key('Space', 'pick') : []), ...key('Enter', multi ? 'send what is picked' : ask && ask.questions.length > now.at + 1 ? 'answer and go on' : 'answer', enter), ...key('←', 'back to the list', () => setFocus('list')), ...others.filter((a) => a.name === 'reply').flatMap((a) => key(a.key, 'reply in your own words', () => start(a)))]
      : [...(ask ? key('Enter', 'answer', enter) : []), ...others.flatMap((a) => key(a.key, a.label, () => start(a))), ...(inFiles && host.fileDiff ? key('Enter', 'open the file', enter) : []), ...(focus === 'detail' ? [...key('↑↓', inFiles ? 'choose' : 'scroll'), ...key('←', back, () => setFocus('list'))] : row ? key('→', 'read the details', () => setFocus('detail')) : [])] });
    foot.push(busy ? { l: [seg(busy, 'accent')] } : note ? { l: [seg(note.text, note.ok ? 'ok' : 'bad')] }
      : { l: focusP
        ? [...key('g', `back to ${clean(raw.scope, true)}`, () => setFocusP(null)), ...(raw.projects.length > 1 ? key('Tab', `next project (${clean(raw.projects.find((x) => x.id === nextProject(raw, focusP, 1))?.name || '', true)})`, () => setFocusP(nextProject(raw, focusP, 1))) : []), ...(host.ask ? key('n', `new ticket in ${clean(snap.focus || '', true)}`, newTicket) : []), ...key('u', 'pull tickets'), ...key('?', 'help'), ...key('q', 'quit')]
        : [...(raw.projects.length > 1 ? key('g', 'project', () => { if (row) setFocusP(row.projectId); }) : key('g', all ? 'back to these projects' : 'all projects', () => setAll((x) => !x))), ...(host.ask ? key('n', 'new ticket', newTicket) : []), ...key('u', 'pull tickets'), ...key('?', 'help'), ...key('q', 'quit')] });
  }
  const running = groups.find((g) => g.group === 'running')?.total || 0;
  const header: Row = { l: [seg('cohorte', 'strong', true), seg(` ${host.version}   `, 'muted'), ...(snap.focus
    ? [seg(clean(raw.scope, true), 'muted'), seg(' › ', 'muted'), seg(clean(snap.focus, true), 'accent', true), seg(`   g back to ${clean(raw.scope, true)}`, 'muted')]
    : [seg(clean(snap.scope, true)), ...(many ? [seg(`  ${snap.projects.length} projects`, 'muted')] : [])])],
    r: [...waitingSegs(snap, roomy), ...(running ? [seg(' · ', 'muted'), seg(`${running} running`, 'accent')] : [])] };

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
    if (diff) { // a file is being read: its keys are to read it, never to decide
      const at = files.findIndex((x) => x.path === diff.path);
      if (k.rightArrow) return files[at + 1] ? openFile(at + 1) : undefined;
      if (k.leftArrow || k.escape) return closeDiff();
      if (k.upArrow || ch === 'k') return scrollBy(-1);
      if (k.downArrow || ch === 'j') return scrollBy(1);
      if (k.pageUp || ch === '[') return scrollBy(-page);
      if (k.pageDown || ch === ']' || ch === ' ') return scrollBy(page);
      if (!/^[1-9qgGnu?]$/.test(ch)) return undefined;
    }
    if (k.rightArrow) return row ? setFocus('detail') : undefined;
    if (k.leftArrow || k.escape) return setFocus('list');
    const step = k.upArrow || ch === 'k' ? -1 : k.downArrow || ch === 'j' ? 1 : 0;
    if (step && inQuestion) { setScroll(null); return setForm({ ...now, cursor: Math.max(0, Math.min(ask.questions[now.at].options.length, now.cursor + step)) }); }
    if (inFiles && step) return moveFile(step);
    if (inFiles && (k.pageUp || ch === '[')) return moveFile(-page);
    if (inFiles && (k.pageDown || ch === ']' || ch === ' ')) return moveFile(page);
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
  const restore = () => {
    // Windows' console tells its terminal about the mouse only while the input is raw, and Ink has just ended that: the
    // terminal would go on reporting every click to the shell
    const relayed = mouse && process.platform === 'win32' && process.stdin.isTTY;
    if (relayed) process.stdin.setRawMode(true);
    out.write(`${mouse ? '\x1b[?1006l\x1b[?1000l' : ''}\x1b[?1049l\x1b[?25h`);
    if (relayed) process.stdin.setRawMode(false);
  };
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
