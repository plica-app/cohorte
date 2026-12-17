// The TUI: one screen over the flow. It reads snapshots and asks its host (bin/tui.js) to act; it never drives a stage
// itself, so closing it stops nothing.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import {
  actionsOf, answerOf, blockedBy, clean, expected, groupOf, listOf, scrollTo, stateOf, wrap,
  type Action, type ActionName, type Detail, type QuestionAsk, type Snapshot, type TuiRow,
} from './model';

export interface ActionRequest { name: ActionName; text?: string; ask?: QuestionAsk; answers?: Record<string, string | string[]> }
export interface Outcome {
  ok: boolean; message: string;
  /** Only the plain terminal can go on (a confirmation the gate asks, a lead that talks here): the command to hand over to. */
  terminal?: string[];
}
export interface Host {
  version: string;
  snapshot(all: boolean): Snapshot;
  detail(projectId: string, id: string): Detail | null;
  act(projectId: string, id: string, req: ActionRequest): Promise<Outcome>;
  pull(projectId: string): Promise<Outcome>;
}
export type Exit = { handOff?: string[]; projectId?: string };

type Mode =
  | { kind: 'list' }
  | { kind: 'confirm'; action: Action; text?: string }
  | { kind: 'input'; action: Action }
  | { kind: 'question'; ask: QuestionAsk; at: number; answers: Record<string, string | string[]> }
  | { kind: 'help' };
const TABS = ['Activity', 'Plan', 'Ticket'] as const;
type Line = { text: string; color?: string; dim?: boolean; bold?: boolean };
const errorText = (e: unknown): string => clean(e instanceof Error ? e.message : e, true);

/** A one-line editor. Pasted line breaks become spaces; nothing is sent before Enter. */
function Input({ width, onSubmit, onCancel }: { width: number; onSubmit: (s: string) => void; onCancel: () => void }) {
  const [v, setV] = useState({ text: '', at: 0 });
  const cur = useRef(v); // two keys may arrive before a render
  const set = (text: string, at: number) => { cur.current = { text, at }; setV(cur.current); };
  useInput((ch, key) => {
    const { text, at } = cur.current;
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
  return <Text wrap="truncate">{'› '}{shown.slice(0, c)}<Text inverse>{shown[c] || ' '}</Text>{shown.slice(c + 1)}</Text>;
}

function detailLines(tab: number, r: TuiRow, d: Detail | null, s: Snapshot, width: number): Line[] {
  const out: Line[] = [];
  const add = (text: unknown, o: Omit<Line, 'text'> = {}, indent = '') => {
    for (const [i, l] of wrap(clean(text), width - indent.length).entries()) out.push({ text: (i ? ' '.repeat(indent.length) : indent) + l, ...o });
  };
  const title = (t: string) => { if (out.length) out.push({ text: '' }); out.push({ text: t, bold: true }); };
  const f = r.feature;
  if (tab === 0) {
    if (f?.checkpoint) add(`${f.checkpoint.kind.toUpperCase()} · ${f.checkpoint.reason}`, { color: 'yellow' });
    if (f?.error) add(f.error, { color: 'red' });
    if (f?.warning) add(f.warning, { color: 'yellow' });
    if (f?.permission) add(`Asks a permission: ${f.permission} — answer it in the terminal that runs it`, { color: 'yellow' });
    for (const a of f?.asks || []) {
      for (const q of a.questions) add(q.question, { color: 'yellow' }, '? ');
      if (!a.here) add('Answer it in the terminal that runs it.', { dim: true }, '  ');
    }
    if (d?.stages.length) {
      title('Stages');
      for (const x of d.stages.slice(-8)) add(`${x.stage}${x.verdict ? ` · ${x.verdict}` : ''}${x.costUsd != null ? ` · $${x.costUsd.toFixed(2)}` : ''}${x.status === 'failed' && x.note ? ` · ${x.note}` : ''}`,
        { color: x.status === 'failed' ? 'red' : x.status === 'running' ? 'cyan' : undefined }, x.status === 'done' ? '✓ ' : x.status === 'running' ? '▶ ' : '✗ ');
    }
    for (const [label, list] of [['Findings', d?.findings], ['Deferred by the review', d?.deferred]] as const) {
      if (!list?.length || !f?.checkpoint || f.checkpoint.kind === 'cp1') continue;
      title(`${label} (${list.length})`);
      for (const x of list) add(`${x.severity} ${x.where ? `${x.where} ` : ''}${x.problem}`, {}, '· ');
    }
    if (f?.checkpoint?.kind === 'cp3' && d?.decided.length) {
      title('Decided on your behalf (shipping confirms them)');
      for (const x of d.decided) add(`${x.question} → ${x.chosen}`, {}, '· ');
    }
    if (d?.log.length) {
      title('Log');
      for (const l of d.log) add(l.kind === 'tool' ? clean(l.text, true).slice(0, Math.max(8, width - 2)) : l.text, { dim: l.kind === 'tool' || l.kind === 'info', color: l.kind === 'error' ? 'red' : l.kind === 'you' ? 'cyan' : undefined }, l.kind === 'tool' ? '  ' : l.kind === 'you' ? '› ' : '');
    }
    if (!out.length) add(r.ticket?.need || 'Nothing has run on this ticket yet.', { dim: true });
  } else if (tab === 1) {
    const p = d?.plan;
    if (!p) { add('No plan yet: the lead writes it once the ticket is taken.', { dim: true }); return out; }
    add(p.summary);
    const list = (t: string, xs: string[]) => { if (xs.length) { title(t); for (const x of xs) add(x, {}, '· '); } };
    list('Criteria', p.criteria.map((c) => `${c.id} ${c.text}`));
    if (p.contract) { title('Contract'); add(p.contract); }
    for (const x of p.surfaces) list(`Surface: ${clean(x.key, true)}`, x.tasks);
    list('Risks', p.risks); list('Assumptions', p.assumptions); list('Open questions', p.questions);
  } else {
    const t = r.ticket;
    if (!t) { add('This feature has no ticket.', { dim: true }); return out; }
    add([t.key, t.type, `priority ${t.priority}`, `size ${t.size}`, t.status].filter(Boolean).join(' · '), { dim: true });
    const waits = blockedBy(r, s);
    if (waits.length) add(`Waits for: ${waits.join(', ')}`, { color: 'yellow' });
    if (d?.worktree) add(d.worktree, { dim: true });
    if (t.need) { title('Need'); add(t.need); }
    if (t.value) { title('Value'); add(t.value); }
    if (t.criteria.length) { title('Acceptance criteria'); t.criteria.forEach((c, i) => add(c, {}, `${i + 1}. `)); }
    if (t.outOfScope.length) { title('Out of scope'); for (const x of t.outOfScope) add(x, {}, '· '); }
  }
  return out;
}

const HELP: [string, string][] = [
  ['↑ ↓  j k', 'choose a ticket'], ['Enter', 'the expected action on it'], ['Tab  1 2 3', 'activity, plan, ticket'],
  ['PgUp PgDn  [ ]', 'scroll the details'], ['g', 'this project or all of them'], ['h', 'show or hide the older done tickets'],
  ['u', 'pull the tickets from your tracker'], ['?', 'this help'], ['q', 'quit: what runs goes on in the background'],
];

export function App({ host, onExit, everyMs = 1000 }: { host: Host; onExit: (e: Exit) => void; everyMs?: number }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  const [all, setAll] = useState(false);
  const [snap, setSnap] = useState<Snapshot>(() => host.snapshot(false));
  const [allDone, setAllDone] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [tab, setTab] = useState(0);
  const [scroll, setScroll] = useState<number | null>(null); // null: the log's end, else from the top
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const listFrom = useRef(0);
  const working = useRef(false);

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

  const refresh = useCallback(() => {
    try { setSnap(host.snapshot(all)); } catch (e) { setMsg({ ok: false, text: errorText(e) }); }
    if (row) { try { setDetail(host.detail(row.projectId, row.id)); } catch { setDetail(null); } } else setDetail(null);
  }, [host, all, rowKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { refresh(); const t = setInterval(refresh, everyMs); return () => clearInterval(t); }, [refresh, everyMs]);
  // the selection follows the ticket, not its place: a ticket that changes group stays selected
  useEffect(() => { if (row && sel !== rowKey) setSel(rowKey); }, [rowKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const leave = (e: Exit) => { onExit(e); exit(); };
  const work = async (label: string, projectId: string, f: () => Promise<Outcome>) => {
    if (working.current) return;
    working.current = true;
    setBusy(label); setMsg(null); setMode({ kind: 'list' });
    try {
      const r = await f();
      if (r.terminal) { leave({ handOff: r.terminal, projectId }); return; }
      setMsg({ ok: r.ok, text: clean(r.message, true) });
    } catch (e) { setMsg({ ok: false, text: errorText(e) }); } finally { working.current = false; setBusy(null); refresh(); }
  };
  const run = (req: ActionRequest, label: string) => { if (row) void work(`${label}…`, row.projectId, () => host.act(row.projectId, row.id, req)); };
  const start = (a: Action) => {
    if (working.current || !row) return;
    setMsg(null);
    if (a.name === 'answer') {
      const ask = row.feature?.asks.find((x) => x.here);
      if (ask) setMode({ kind: 'question', ask, at: 0, answers: {} });
    } else if (a.input) setMode({ kind: 'input', action: a });
    else if (a.confirm) setMode({ kind: 'confirm', action: a });
    else run({ name: a.name }, a.label);
  };
  const actions = row ? actionsOf(row, snap) : [];

  // ---- layout ----
  const wide = size.cols >= 90;
  const listW = wide ? Math.min(52, Math.floor(size.cols * 0.4)) : size.cols;
  const detailW = wide ? size.cols - listW - 1 : size.cols;
  const bodyH = Math.max(8, size.rows - 8);
  const listH = wide ? bodyH : Math.max(3, Math.floor(bodyH * 0.4));
  const detailH = (wide ? bodyH : bodyH - listH) - 2;
  const lines = row ? detailLines(tab, row, detail, snap, detailW - 4) : [];
  const last = Math.max(0, lines.length - detailH);
  const followsEnd = tab === 0 && !!row?.feature && groupOf(row) === 'running';
  const top = Math.min(scroll ?? (followsEnd ? last : 0), last);

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') return leave({});
    if (mode.kind === 'help') return setMode({ kind: 'list' });
    if (mode.kind === 'confirm') {
      if (ch === 'y' || ch === 'Y') return run({ name: mode.action.name, text: mode.text }, mode.action.label);
      return setMode({ kind: 'list' });
    }
    if (mode.kind !== 'list') return undefined;
    const move = (n: number) => { const r = rows[Math.max(0, Math.min(rows.length - 1, index + n))]; if (r) { setSel(keyOf(r)); setScroll(null); setDetail(null); } };
    if (key.upArrow || ch === 'k') return move(-1);
    if (key.downArrow || ch === 'j') return move(1);
    if (key.pageUp || ch === '[') return setScroll(Math.max(0, top - Math.max(1, detailH - 2)));
    if (key.pageDown || ch === ']') return setScroll(top + detailH - 2 >= last ? (followsEnd ? null : last) : top + Math.max(1, detailH - 2));
    if (key.tab) { setScroll(null); return setTab((t) => (t + 1) % TABS.length); }
    if (['1', '2', '3'].includes(ch)) { setScroll(null); return setTab(Number(ch) - 1); }
    if (key.return) { const a = expected(actions); return a ? start(a) : undefined; }
    if (ch === 'q') return leave({});
    if (ch === '?') return setMode({ kind: 'help' });
    if (ch === 'g') { setMsg(null); return setAll((x) => !x); }
    if (ch === 'h') return setAllDone((x) => !x);
    if (ch === 'u') { const p = row?.projectId || snap.projects[0]?.id; return p ? void work('Pulling the tickets…', p, () => host.pull(p)) : undefined; }
    const a = actions.find((x) => x.key === ch);
    return a ? start(a) : undefined;
  });

  // the list as drawn lines, so it scrolls with its headings
  const listLines: { key: string; node: React.ReactNode; at?: number }[] = [];
  let n = 0;
  for (const g of groups) {
    listLines.push({ key: g.group, node: <Text bold color={g.group === 'you' ? 'yellow' : undefined}>{g.label}{g.hidden ? <Text dimColor>{` (+${g.hidden})`}</Text> : null}</Text> });
    for (const r of g.rows) {
      const at = n++;
      const on = at === index;
      const name = clean(r.ticket?.title || r.feature?.title || r.id, true);
      const st = stateOf(r);
      const room = listW - 6;
      const right = g.group === 'done' || g.group === 'todo' ? clean(r.ticket?.key || '', true) : st;
      const left = `${all ? `${r.project}/` : ''}${name}`;
      const w = Math.max(8, room - right.length - 1);
      listLines.push({ key: keyOf(r), at, node: <Text inverse={on} wrap="truncate">{on ? '› ' : '  '}{(left.length > w ? `${left.slice(0, w - 1)}…` : left).padEnd(w)} <Text dimColor={!on} color={on ? undefined : g.group === 'you' ? 'yellow' : g.group === 'running' ? 'cyan' : undefined}>{right}</Text></Text> });
    }
  }
  const listRoom = Math.max(1, listH - 2);
  listFrom.current = scrollTo(Math.max(0, listLines.findIndex((l) => l.at === index)), listFrom.current, listRoom, listLines.length);
  if (index === 0) listFrom.current = 0;

  const waiting = groups.find((g) => g.group === 'you')?.rows.length || 0;
  const running = groups.find((g) => g.group === 'running')?.rows.length || 0;
  const where = all ? `all projects (${snap.projects.length})` : clean(snap.projects[0]?.name || '', true);

  return (
    <Box flexDirection="column" width={size.cols} height={size.rows - 1}>
      <Box paddingX={1} justifyContent="space-between">
        <Text wrap="truncate"><Text bold>cohorte</Text> <Text dimColor>{host.version}</Text> · {where}</Text>
        <Text>{waiting ? <Text color="yellow">{waiting} waiting on you</Text> : <Text dimColor>nothing waits on you</Text>}{running ? <Text color="cyan"> · {running} running</Text> : null}</Text>
      </Box>
      <Box flexDirection={wide ? 'row' : 'column'} height={bodyH}>
        <Box flexDirection="column" width={listW} height={listH} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden" flexShrink={0}>
          {listLines.length ? listLines.slice(listFrom.current, listFrom.current + listRoom).map((l) => <Box key={l.key} height={1} flexShrink={0}>{l.node}</Box>) : <Text dimColor wrap="wrap">{clean(snap.notice || 'No tickets yet. Press u to pull them from your tracker, or run /cohorte-ticket in Claude Code.')}</Text>}
        </Box>
        <Box flexDirection="column" width={detailW} height={detailH + 2} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden" marginLeft={wide ? 1 : 0}>
          {mode.kind === 'help'
            ? HELP.slice(0, detailH).map(([k, t]) => <Text key={k} wrap="truncate"><Text bold>{k.padEnd(16)}</Text>{t}</Text>)
            : lines.slice(top, top + detailH).map((l, i) => <Text key={i} wrap="truncate" color={l.color} dimColor={l.dim} bold={l.bold}>{l.text || ' '}</Text>)}
        </Box>
      </Box>
      <Box paddingX={1} justifyContent="space-between">
        <Text>{TABS.map((t, i) => <Text key={t} bold={i === tab} dimColor={i !== tab} underline={i === tab}>{`${i + 1} ${t}`}{i < 2 ? '   ' : ''}</Text>)}</Text>
        <Text dimColor>{row?.feature ? `$${row.feature.costUsd.toFixed(2)}` : ''}{lines.length > detailH ? `  ${Math.min(100, Math.round(((top + detailH) / lines.length) * 100))}%` : ''}</Text>
      </Box>
      <Box flexDirection="column" paddingX={1} height={5} overflow="hidden">
        <Footer mode={mode} actions={actions} busy={busy} msg={msg || (snap.errors[0] ? { ok: false, text: clean(snap.errors[0], true) } : null)} width={size.cols - 2}
          onCancel={() => setMode({ kind: 'list' })}
          onInput={(text) => {
            if (mode.kind !== 'input') return;
            if (!text && mode.action.input?.required) return;
            run({ name: mode.action.name, text }, mode.action.label);
          }}
          onAnswer={(typed) => {
            if (mode.kind !== 'question') return;
            const q = mode.ask.questions[mode.at];
            const a = answerOf(q, typed);
            if (a === null) return;
            const answers = { ...mode.answers, [q.question]: a };
            if (mode.at + 1 < mode.ask.questions.length) setMode({ ...mode, at: mode.at + 1, answers });
            else run({ name: 'answer', ask: mode.ask, answers }, 'Sending your answer');
          }} />
      </Box>
    </Box>
  );
}

function Footer({ mode, actions, busy, msg, width, onInput, onAnswer, onCancel }: {
  mode: Mode; actions: Action[]; busy: string | null; msg: { ok: boolean; text: string } | null; width: number;
  onInput: (s: string) => void; onAnswer: (s: string) => void; onCancel: () => void;
}) {
  if (mode.kind === 'confirm') return <Text><Text color="yellow">{mode.action.confirm}</Text> <Text bold>y</Text> yes · any other key: no</Text>;
  if (mode.kind === 'input') return <><Text color="yellow">{mode.action.input?.prompt}</Text><Input width={width} onSubmit={onInput} onCancel={onCancel} /><Text dimColor>Enter sends · Esc cancels</Text></>;
  if (mode.kind === 'question') {
    const q = mode.ask.questions[mode.at];
    const n = mode.ask.questions.length;
    return <>
      <Text color="yellow" wrap="truncate">{n > 1 ? `${mode.at + 1}/${n} ` : ''}{clean(q.question, true)}</Text>
      <Text wrap="truncate">{q.options.map((o, i) => `${i + 1}) ${clean(o.label, true)}`).join('   ')}</Text>
      {mode.ask.advice ? <Text dimColor wrap="truncate">{clean(mode.ask.advice, true)}</Text> : null}
      <Input key={mode.at} width={width} onSubmit={onAnswer} onCancel={onCancel} />
      <Text dimColor>{q.multiSelect ? 'Numbers separated by commas' : 'A number'}, or your own words · Enter sends · Esc cancels</Text>
    </>;
  }
  return <>
    <Text wrap="truncate">{actions.length ? actions.map((a, i) => <Text key={a.key}>{i ? '   ' : ''}<Text bold color="green">{a.key}</Text> {a.label}{a === expected(actions) ? <Text dimColor> (Enter)</Text> : null}</Text>) : <Text dimColor>Nothing to do on this ticket.</Text>}</Text>
    <Text dimColor wrap="truncate">↑↓ choose · Tab details · g projects · u pull · ? help · q quit</Text>
    {busy ? <Text color="cyan">{busy}</Text> : msg ? <Text color={msg.ok ? 'green' : 'red'} wrap="truncate-end">{msg.text}</Text> : null}
  </>;
}

/** Runs the screen until the person leaves it; what they left for (a command to hand the terminal to) comes back. */
export async function start(host: Host): Promise<Exit> {
  let left: Exit = {};
  const out = process.stdout;
  out.write('\x1b[?1049h\x1b[H');
  const restore = () => { out.write('\x1b[?1049l\x1b[?25h'); };
  process.once('exit', restore); // a crash must not leave the terminal on the other screen
  try {
    const app = render(<App host={host} onExit={(e) => { left = e; }} />, { exitOnCtrlC: false });
    const bye = () => app.unmount();
    process.once('SIGTERM', bye); process.once('SIGHUP', bye);
    await app.waitUntilExit();
    process.off('SIGTERM', bye); process.off('SIGHUP', bye);
  } finally { process.off('exit', restore); restore(); }
  return left;
}
