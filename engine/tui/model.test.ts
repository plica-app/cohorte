import { describe, expect, it } from 'vitest';
import type { Checkpoint, Ticket } from '../shared/api';
import { actionsOf, alertsOf, answerOf, settledAlerts, focusOn, nextProject, titleOf, clean, backgroundOf, childrenOf, cut, epicOf, expected, groupOf, keptAsks, lasted, listOf, mouseOf, paletteOf, runOf, scrollTo, shortOf, stepOf, whyOf, widthOf, wrap, type Snapshot, type TuiFeature, type TuiRow } from './model';

const ticket = (id: string, o: Partial<Ticket> = {}): Ticket => ({ id, title: id, type: 'feature', status: 'backlog', requester: '', priority: 'medium', size: 'S', created: '', updated: '', parent: null, pr: null,
  conversation: null, need: '', value: '', criteria: [], outOfScope: [], notes: '', feedback: [], dependsOn: [], ...o });
const feature = (o: Partial<TuiFeature> = {}): TuiFeature => ({ id: 'a', title: 'a', phase: 'autopilot', checkpoint: null, costUsd: 0, error: null, warning: null, stage: 'build', lastStage: 'build', reviews: 0, model: 'sonnet', since: null,
  driven: true, lost: false, pausing: null, asks: [], permission: null, pr: null, pendingStage: null, sessionLead: false, leadBusy: false, ...o });
const row = (f: TuiFeature | null, t: Partial<Ticket> = {}, id = 'a'): TuiRow => ({ projectId: 'p', project: 'app', id, ticket: ticket(id, t), feature: f });
const snap = (...rows: TuiRow[]): Snapshot => ({ rows, projects: [], errors: [], notice: null, scope: 'app' });
const cp = (kind: Checkpoint['kind'], cause?: Checkpoint['cause']): Partial<TuiFeature> => ({ phase: kind, driven: false, stage: null, checkpoint: { kind, reason: 'why', openedAt: '', cause } });
const names = (r: TuiRow, s = snap(r)) => actionsOf(r, s).map((a) => a.name);

describe('clean', () => {
  it('drops escape sequences and control characters: an agent never drives the terminal', () => {
    expect(clean('a\x1b[31mred\x1b[0m\x1b]0;title\x07b\x1b[2Jc\x08\x00')).toBe('aredbc');
    expect(clean('x\x1b]52;c;ZXZpbA==\x1b\\y\x9b31mz\u202e')).toBe('xyz');
    expect(clean('a\r\nb\tc')).toBe('a\nb c');
    expect(clean(' a\n  b ', true)).toBe('a b');
    expect(clean(null)).toBe('');
  });
});

describe('groups and states', () => {
  it.each([
    ['cp1', row(feature(cp('cp1'))), 'you', 'Plan · to approve'],
    ['cp3', row(feature(cp('cp3'))), 'you', 'Ship · ready'],
    ['a running stage', row(feature()), 'running', 'Build'],
    ['a pause on its way', row(feature({ pausing: 'pause' })), 'running', 'Build · pausing'],
    ['the autopilot with no driver', row(feature({ driven: false })), 'you', 'Build · idle'],
    ['a dead driver', row(feature({ driven: false, lost: true })), 'you', 'Build · stopped'],
    ['the lead at work', row(feature({ phase: 'framing', leadBusy: true })), 'running', 'Plan'],
    ['the lead waiting', row(feature({ phase: 'framing', driven: false })), 'you', 'Plan · waits for you'],
    ['an open PR', row(feature({ phase: 'pr', driven: false, pr: { number: 7, url: '', state: 'OPEN', checks: 'success' } })), 'pr', 'Merge · checks success'],
    ['done', row(feature({ phase: 'done', driven: false })), 'done', 'Merged'],
    ['abandoned: back to its ticket', row(feature({ phase: 'abandoned', driven: false })), 'todo', 'Plan'],
    ['CP0', row(null, { status: 'validate' }), 'you', 'Ticket · to validate'],
    ['backlog', row(null), 'todo', 'Plan'],
  ])('%s', (_n, r, group, state) => { expect(groupOf(r)).toBe(group); const { label } = stepOf(r); expect([label, shortOf(r)].filter(Boolean).join(' · ')).toBe(state); });

  it('places each state on the stepper', () => {
    const at = (r: TuiRow) => { const s = stepOf(r); return [s.at, s.state, s.label]; };
    expect(at(row(null, { status: 'validate' }))).toEqual([0, 'you', 'Ticket']);
    expect(at(row(feature({ stage: null, lastStage: 'fix', reviews: 2, driven: false, phase: 'cp2', checkpoint: { kind: 'cp2', reason: '', openedAt: '' } })))).toEqual([3, 'you', 'Fix 2']);
    expect(at(row(feature({ stage: 'review', reviews: 1 })))).toEqual([3, 'run', 'Review']);
    expect(at(row(feature({ stage: 'verify' })))).toEqual([4, 'run', 'Verify']);
    expect(at(row(feature({ phase: 'done', driven: false })))).toEqual([7, 'done', 'Merged']);
  });
  it('says why it waits, whatever stopped it', () => {
    const why = (f: Partial<TuiFeature>, t: Partial<Ticket> = {}) => { const r = row(feature(f), t); return whyOf(r, snap(r)).text; };
    const ask = { runId: 'r', requestId: 'q', stage: 'lead', questions: [], kept: true, here: true };
    expect(why({ phase: 'framing', driven: false, asks: [ask] })).toMatch(/lead needs your answer/);
    expect(why({ phase: 'framing', driven: false, error: 'the lead run stopped' })).toBe('The lead was stopped before it finished. Reply to it to go on.');
    expect(why({ phase: 'framing', driven: false })).toMatch(/waits for your reply/);
    expect(why(cp('cp2'))).toBe('It stopped: why');
    expect(why({ permission: 'Read /x' })).toMatch(/Read \/x.*terminal that runs it/);
    expect(why({ since: new Date(Date.now() - 134_000).toISOString() })).toMatch(/^Build is running · sonnet · 2m 1[45]s$/);
  });

  it('lists what waits on the person first, leaves epics out, only counts the done tickets', () => {
    const done = Array.from({ length: 8 }, (_, i) => row(feature({ phase: 'done', driven: false }), { updated: `2026-01-0${i + 1}` }, `d${i}`));
    const s = snap(row(null, { priority: 'low' }, 'low'), row(null, { priority: 'high' }, 'high'), row(null, { type: 'epic' }, 'epic'), ...done, row(feature(cp('cp2')), {}, 'w'));
    const g = listOf(s, { allDone: false });
    expect(g.map((x) => [x.group, x.rows.length, x.total])).toEqual([['you', 1, 1], ['todo', 3, 2], ['done', 0, 8]]);
    expect(g[1].rows.map((r) => r.id)).toEqual(['epic', 'high', 'low']);
    expect(listOf(s, { allDone: true })[2].rows[0].id).toBe('d7');
    expect(listOf(s, { allDone: true })[2].rows).toHaveLength(8);
  });
});

describe('actions', () => {
  it('what to take next, under its epic: priority, then unblocked, then the tracker order', () => {
    const e = (id: string, key: string) => row(null, { type: 'epic', key }, id);
    const t = (id: string, key: string, parent: string, o: Partial<Ticket> = {}) => row(null, { key, parent, ...o }, id);
    const s = snap(e('later', 'T-3'), e('pilot', 'T-2'), t('sub', 'T-13', 'later'), t('imp', 'T-14', 'later', { updated: '2026-12-17' }), t('plan', 'T-17', 'pilot'), t('wait', 'T-4', 'pilot', { dependsOn: ['plan'] }), t('hot', 'T-99', 'later', { priority: 'high' }));
    expect(listOf(s, { allDone: false })[0].rows.map((r) => r.id)).toEqual(['pilot', 'plan', 'wait', 'later', 'hot', 'sub', 'imp']);
  });
  it('an epic stays listed while it has work left, with its progress; its run is started, paused, stopped', () => {
    const e = row(null, { type: 'epic', key: 'T-1' }, 'e');
    const done = row(feature({ phase: 'done', driven: false }), { parent: 'e' }, 'd'); const doing = row(feature(), { parent: 'e' }, 'w'); const idea = row(null, { parent: 'e', status: 'validate' }, 'i'); const no = row(null, { parent: 'e', status: 'rejected' }, 'x');
    const s = snap(e, done, doing, idea, no);
    expect(listOf(s, { allDone: false }).find((g) => g.group === 'todo')).toMatchObject({ total: 0, rows: [{ id: 'e' }] });
    expect(childrenOf(e, s).map((r) => r.id)).toEqual(['d', 'w', 'i']); expect(epicOf(done, s)).toBe(e);
    expect(whyOf(e, s).text).toBe('1 of 3 tickets merged, 1 waiting on you.');
    expect(actionsOf(e, s).map((a) => a.name)).toEqual(['run']); expect(actionsOf(e, s)[0].confirm).toMatch(/2 open tickets.*1 must be validated/); expect(expected(actionsOf(e, s))).toBeUndefined();
    e.run = { state: 'running', running: true, paused: false }; expect(actionsOf(e, s).map((a) => a.name)).toEqual(['pause', 'cancel']); expect(whyOf(e, s).text).toMatch(/^The epic is running/);
    e.run.paused = true; expect(actionsOf(e, s).map((a) => a.name)).toEqual(['resume', 'cancel']); expect(runOf(e, s)).toBe('paused');
    // nobody drives it any more, and the developer did not ask for that: stopped — r starts it again (one ticket is not started yet)
    for (const orchestrator of ['gone', 'rested']) {
      e.run = { state: 'stopped', running: false, paused: false, orchestrator };
      expect(runOf(e, s)).toBe('stopped');
      expect(whyOf(e, s)).toEqual({ text: 'Its run has stopped: nothing drives it, 1 ticket will not start. Press r to start it again · 1 of 3 tickets merged, 1 waiting on you', tone: 'bad' });
      expect(actionsOf(e, s)).toMatchObject([{ key: 'r', name: 'run', label: 'start the run again' }]); expect(actionsOf(e, s)[0].confirm).toMatch(/^Start this run again\? Its 1 ticket not started yet starts in order\. 1 must be validated first\.$/);
      expect(expected(actionsOf(e, s))).toBeUndefined(); // Enter never starts a run
    }
    e.run = { state: 'stopped', running: false, paused: true, orchestrator: 'gone' }; expect(runOf(e, s)).toBe('stopped'); // paused, and its process gone: starting it again lifts the pause
    // the developer stopped it (--cancel, Ctrl-C): said as theirs, the same key starts it again
    for (const orchestrator of ['cancelled', 'interrupted']) {
      e.run = { state: 'stopped', running: false, paused: orchestrator === 'cancelled', orchestrator };
      expect(runOf(e, s)).toBe('cancelled');
      expect(whyOf(e, s)).toEqual({ text: 'You stopped its run: 1 ticket will not start. Press r to start it again · 1 of 3 tickets merged, 1 waiting on you', tone: 'warn' });
      expect(actionsOf(e, s).map((a) => a.label)).toEqual(['start the run again']);
    }
    // every ticket left is already started: a run has nothing to start, the line says nothing of it
    const started = snap(e, done, doing); e.run = { state: 'stopped', running: false, paused: false, orchestrator: 'gone' };
    expect(runOf(e, started)).toBeNull(); expect(whyOf(e, started).text).toBe('1 of 2 tickets merged.'); expect(actionsOf(e, started).map((a) => a.label)).toEqual(['run the epic']);
    e.run = { state: 'stopped', running: false, paused: false }; expect(runOf(e, s)).toBeNull(); // a host that does not say who drives it: as before
    const all = snap(e, done); expect(listOf(all, { allDone: false }).map((g) => g.group)).toEqual(['done']); expect(actionsOf(e, all)).toEqual([]);
  });
  it('a question the stopped lead asked is answered, or replied to in words', () => {
    const ask = { runId: 'r', requestId: 'q', stage: 'lead', questions: [], kept: true, here: true };
    expect(names(row(feature({ phase: 'framing', driven: false, asks: [ask] })))).toEqual(['answer', 'reply']);
  });
  it('each state offers what the CLI accepts there', () => {
    expect(names(row(null, { status: 'validate' }))).toEqual(['validate', 'reject']);
    expect(names(row(null))).toEqual(['take', 'reject']); // COH-66: a duplicate leaves the backlog from the screen
    expect(actionsOf(row(null), snap(row(null))).find((x) => x.name === 'reject')?.confirm).toBe('Reject "a"? It leaves the backlog.');
    expect(names(row(feature({ phase: 'framing', leadBusy: true, driven: true }), { status: 'framing' }))).not.toContain('reject');
    expect(names(row(feature(cp('cp1'))))).toEqual(['approve', 'reply', 'abandon']);
    expect(names(row(feature(cp('cp2'))))).toEqual(['continue', 'correct', 'reframe', 'abandon']);
    expect(names(row(feature(cp('cp3'))))).toEqual(['approve', 'correct', 'abandon']);
    expect(names(row(feature()))).toEqual(['pause', 'cancel']);
    expect(names(row(feature({ driven: false, lost: true })))).toEqual(['resume']);
    expect(names(row(feature({ phase: 'shipping', driven: false, pendingStage: 'ship' })))).toEqual(['resume']);
    expect(names(row(feature({ phase: 'done', driven: false })))).toEqual([]);
  });
  it('a security finding is never continued; a review that does not converge may be deferred', () => {
    expect(names(row(feature(cp('cp2', 'security'))))).toEqual(['correct', 'reframe', 'abandon']);
    expect(names(row(feature(cp('cp2', 'not-converging'))))[0]).toBe('defer');
    // an item no stage can do: correct first (once what is missing is given), or defer it to CP3
    const r = row(feature(cp('cp2', 'out-of-reach')));
    expect(names(r)).toEqual(['correct', 'defer', 'continue', 'reframe', 'abandon']);
    expect(actionsOf(r, snap(r)).find((a) => a.name === 'defer')).toMatchObject({ label: 'defer to CP3', confirm: 'Leave it open until CP3 and go on with the rest?' });
  });
  it('ship, merge, validate and stop are confirmed; a correction needs words', () => {
    const of = (r: TuiRow, n: string) => actionsOf(r, snap(r)).find((a) => a.name === n)!;
    const pr = (checks: 'success' | 'failure' | null) => row(feature({ phase: 'pr', driven: false, pr: { number: 7, url: '', state: 'OPEN', checks } }));
    expect(of(row(feature(cp('cp3'))), 'approve').confirm).toMatch(/opens the PR/);
    expect(of(pr('success'), 'merge').confirm).toMatch(/#7/);
    expect(of(pr(null), 'merge').confirm).toMatch(/checks unknown/);
    expect(names(pr('failure'))).toEqual(['resume']); // red checks: a drive reads what failed (the fix round, or its CP2)
    expect(of(row(null, { status: 'validate' }), 'validate').confirm).toBeTruthy();
    expect(of(row(feature()), 'cancel').confirm).toBeTruthy();
    expect(of(row(feature(cp('cp2'))), 'correct').input?.required).toBe(true);
  });
  it('taking a ticket whose dependency is open asks first', () => {
    const a = row(null, { dependsOn: ['b', 'gone'] }); const b = row(null, {}, 'b');
    expect(actionsOf(a, snap(a, b))[0].confirm).toMatch(/waits for b\./);
    expect(actionsOf(a, snap(a, row(null, { status: 'done' }, 'b')))[0].confirm).toMatch(/^Take/);
  });
  it('a question is answered here only when it may be', () => {
    const ask = { runId: 'r', requestId: 'q', stage: 'build', questions: [], kept: false };
    expect(names(row(feature({ asks: [{ ...ask, here: true }] })))).toEqual(['answer']);
    expect(names(row(feature({ asks: [{ ...ask, here: false }] })))).toEqual(['pause', 'cancel']);
    expect(names(row(feature({ ...cp('cp2'), asks: [{ ...ask, kept: true, here: true }] })))[0]).toBe('answer');
  });
  it('Enter never pauses or stops a running stage', () => {
    const r = row(feature()); expect(expected(actionsOf(r, snap(r)))).toBeUndefined();
    const c = row(feature(cp('cp3'))); expect(expected(actionsOf(c, snap(c)))?.name).toBe('approve');
  });
  it('no two actions share a key, and none hides a key of the screen', () => {
    const rows = [row(null), row(null, { status: 'validate' }), row(feature()), ...(['cp1', 'cp2', 'cp3'] as const).map((k) => row(feature(cp(k)))), row(feature(cp('cp2', 'not-converging')))];
    for (const r of rows) {
      const keys = actionsOf(r, snap(r)).map((a) => a.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const k of keys) expect('jkghuq?[]123').not.toContain(k);
    }
  });
});

describe('answers and layout', () => {
  const q = { question: 'Which?', header: '', multiSelect: false, options: [{ label: 'zod', description: '' }, { label: 'yup', description: '' }] };
  it('a number is an option, anything else is taken as written', () => {
    expect(answerOf(q, '2')).toBe('yup'); expect(answerOf(q, '9')).toBe('9'); expect(answerOf(q, ' my own, words ')).toBe('my own, words'); expect(answerOf(q, '  ')).toBeNull();
    expect(answerOf({ ...q, multiSelect: true }, '1, 2, other')).toEqual(['zod', 'yup', 'other']);
  });
  it('keeps only the unanswered questions', () => {
    const k = { runId: 'r', requestId: 'x', stage: 'build', at: '', questions: [q] };
    expect(keptAsks([k, { ...k, requestId: 'y', answers: { 'Which?': 'zod' } }]).map((a) => a.requestId)).toEqual(['x']);
  });
  it('wraps on words and cuts a word wider than the column', () => {
    expect(wrap('one two three', 8)).toEqual(['one two', 'three']); expect(wrap('abcdefghijkl', 8)).toEqual(['abcdefgh', 'ijkl']); expect(wrap('a\n\nb', 8)).toEqual(['a', '', 'b']);
  });
  it('reads a mouse event, and nothing else as one', () => {
    expect(mouseOf('[<0;12;5M')).toEqual({ kind: 'click', x: 12, y: 5 }); expect(mouseOf('[<0;12;5m')?.kind).toBe('other');
    expect(mouseOf('[<64;1;1M')?.kind).toBe('up'); expect(mouseOf('[<65;300;1M')).toEqual({ kind: 'down', x: 300, y: 1 }); expect(mouseOf('[<2;1;1M')?.kind).toBe('other');
    expect(mouseOf('[')).toBeNull(); expect(mouseOf('see [<0;1;1M')).toBeNull();
  });
  it('makes its colours for the background the terminal says it has', () => {
    const bg = backgroundOf('\x1b]11;rgb:fdfd/f6f6/e3e3\x07')!; expect(bg).toEqual([253, 246, 227]);
    expect(backgroundOf('\x1b[?1;2c')).toBeNull();
    const lum = (h: string) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((n, c, k) => n + c * [0.2126, 0.7152, 0.0722][k], 0);
    const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    for (const b of [bg, [20, 24, 28], [255, 255, 255], [0, 0, 0], [0, 43, 54]] as [number, number, number][]) {
      const p = paletteOf(b); const on = `#${b.map((x) => x.toString(16).padStart(2, '0')).join('')}`;
      for (const k of ['text', 'strong', 'accent', 'warn', 'ok', 'bad'] as const) expect(contrast(p[k]!, on), `${k} on ${on}`).toBeGreaterThan(4.4);
      expect(contrast(p.muted!, on), `muted on ${on}`).toBeGreaterThan(3); expect(contrast(p.text!, on)).toBeGreaterThan(contrast(p.muted!, on));
    }
    expect(paletteOf(null).text).toBeUndefined();
  });
  it('counts columns, not characters', () => {
    expect(widthOf('日本')).toBe(4); expect(cut('日本語', 5)).toBe('日本…'); expect(cut('abc', 3)).toBe('abc'); expect(wrap('日本語日本語', 8)).toEqual(['日本語日', '本語']);
  });
  it('tells durations short', () => {
    const at = (s: number) => new Date(s * 1000).toISOString();
    expect(lasted(at(0), at(9))).toBe('9s'); expect(lasted(at(0), at(134))).toBe('2m 14s'); expect(lasted(at(0), at(3900))).toBe('1h 05m'); expect(lasted(null, null)).toBe('');
  });
  it('keeps the selection in view', () => {
    expect(scrollTo(0, 5, 10, 30)).toBe(0); expect(scrollTo(12, 0, 10, 30)).toBe(3); expect(scrollTo(29, 0, 10, 30)).toBe(20); expect(scrollTo(2, 0, 10, 3)).toBe(0);
  });
});

describe('alerts', () => {
  const ask = (requestId: string) => ({ runId: 'r', requestId, stage: 'lead', questions: [{ question: 'q?', header: '', options: [], multiSelect: false }], kept: false, here: true });
  const at = (f: Partial<TuiFeature> | null, t: Partial<Ticket> = {}, id = 'a') => row(f ? feature(f) : null, { key: 'TEP-1', ...t }, id);
  it('nothing on the first snapshot, nothing while it runs', () => {
    expect(alertsOf(null, snap(at(cp('cp1'))))).toEqual([]);
    expect(alertsOf(snap(at(null)), snap(at({})))).toEqual([]);
  });
  it('a plan to approve, a new question, a stop: each once, with the sound of a request', () => {
    const [a] = alertsOf(snap(at({ phase: 'framing', leadBusy: true, driven: true })), snap(at(cp('cp1'))));
    expect(a).toEqual({ title: 'a', body: 'app · TEP-1 — About the plan: why', sound: 'request', key: 'p/a' });
    expect(alertsOf(snap(at(cp('cp1'))), snap(at(cp('cp1'))))).toEqual([]);
    expect(alertsOf(snap(at({ asks: [ask('1')] })), snap(at({ asks: [ask('1'), ask('2')] })))).toHaveLength(1);
    expect(alertsOf(snap(at({ asks: [ask('1'), ask('2')] })), snap(at({ asks: [ask('2')] })))).toEqual([]); // the one you answered
  });
  it('a PR whose checks ended, a merge, an epic finished', () => {
    const pr = (checks: string | null) => at({ phase: 'pr', driven: true, pr: { number: 11, url: '', state: 'OPEN', checks } as TuiFeature['pr'] });
    expect(alertsOf(snap(pr('pending')), snap(pr('success')))[0].body).toContain('PR #11');
    const kid = (f: Partial<TuiFeature>) => at(f, { parent: 'e' });
    const epic = at(null, { type: 'epic', title: 'Pilot' }, 'e');
    const out = alertsOf(snap(epic, kid({ phase: 'pr', driven: true })), snap(epic, kid({ phase: 'done' })));
    expect(out.map((x) => [x.title, x.sound])).toEqual([['Pilot', 'done'], ['a', 'done']]);
  });
  it('a pull of many tickets to validate makes one alert', () => {
    const many = ['a', 'b', 'c', 'd'].map((id) => at(null, { status: 'validate' }, id));
    expect(alertsOf(snap(), snap(...many))).toEqual([{ title: '4 tickets wait on you', body: 'a, b, c, d', sound: 'request', key: 'many' }]);
  });
  it('a state that lasts less than a refresh is never told, a lasting one once', () => {
    const run = snap(at({})); const stop = snap(at({ driven: false, pendingStage: 'build' }));
    expect(settledAlerts(run, stop, run)).toEqual([]);
    expect(settledAlerts(run, stop, stop)).toHaveLength(1);
    expect(settledAlerts(stop, stop, stop)).toEqual([]);
    // its words changed within a refresh (a question asked live, then kept for you): told once, as it now reads
    const live = snap(at({ asks: [{ ...ask('1'), here: false }] })); const kept = snap(at({ asks: [ask('1')] }));
    expect(settledAlerts(run, live, kept).map((x) => x.body)).toEqual(['app · TEP-1 — The lead needs your answer to write the plan.']);
    expect(settledAlerts(live, kept, kept)).toEqual([]);
  });
});

describe('a conversation with the product owner (COH-65)', () => {
  const q = { runId: 'r1', requestId: 'q1', stage: 'po', questions: [{ question: 'Who may export?', header: '', options: [], multiSelect: false }], kept: true, here: true };
  const talk = (o: Partial<NonNullable<TuiRow['talk']>> = {}): TuiRow => ({ projectId: 'p', project: 'app', id: 'talk-r1', ticket: null, feature: null,
    talk: { runId: 'r1', title: 'Export the clients', need: 'Export the clients', writing: false, asks: [], error: null, costUsd: 0, ...o } });
  it('writing: running, nothing expected of you but dropping it', () => {
    const r = talk({ writing: true });
    expect([groupOf(r), shortOf(r), whyOf(r, snap(r)).text, titleOf(r)]).toEqual(['running', 'the PO is writing', 'The product owner is writing the ticket.', 'Export the clients']);
    expect(names(r)).toEqual(['drop']);
    expect(expected(actionsOf(r, snap(r)))).toBeUndefined();
  });
  it('its questions wait on you: answer first, reply or drop', () => {
    const r = talk({ asks: [q] });
    expect([groupOf(r), stepOf(r).label, shortOf(r)]).toEqual(['you', 'Ticket', '1 question']);
    expect(names(r)).toEqual(['answer', 'reply', 'drop']);
    expect(whyOf(r, snap(r)).text).toBe('The product owner needs your answers to write the ticket.');
  });
  it('it waits for your reply', () => {
    const r = talk();
    expect(names(r)).toEqual(['reply', 'drop']);
    expect(expected(actionsOf(r, snap(r)))?.name).toBe('reply');
  });
  it('a ticket it wrote, to validate: the PO changes it on request', () => {
    expect(names(row(null, { status: 'validate', conversation: 'r1' }))).toEqual(['validate', 'reject', 'change']);
    expect(names(row(null, { status: 'validate' }))).toEqual(['validate', 'reject']);
  });
  it('a question it asks is told outside the screen', () => {
    expect(alertsOf(snap(talk({ writing: true })), snap(talk({ asks: [q] })))[0]).toMatchObject({ title: 'Export the clients', sound: 'request' });
  });
});

describe('one project at a time (COH-65)', () => {
  const three: Snapshot = { ...snap(row(null, {}, 'a'), { ...row(null, {}, 'b'), projectId: 'q', project: 'other' }), projects: [{ id: 'p', name: 'app', root: '/a' }, { id: 'q', name: 'other', root: '/b' }, { id: 'z', name: 'zed', root: '/z' }], scope: 'dev' };
  it('narrows to one project, and says which', () => {
    const v = focusOn(three, 'q');
    expect([v.rows.map((r) => r.id), v.projects.map((x) => x.name), v.focus, v.scope]).toEqual([['b'], ['other'], 'other', 'dev']);
    expect(focusOn(three, null).rows).toHaveLength(2);
    expect(focusOn(three, 'gone').focus).toBeNull();
  });
  it('Tab and Shift-Tab go round the projects', () => {
    expect([nextProject(three, 'p', 1), nextProject(three, 'z', 1), nextProject(three, 'p', -1)]).toEqual(['q', 'p', 'z']);
  });
});
