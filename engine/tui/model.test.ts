import { describe, expect, it } from 'vitest';
import type { Checkpoint, Ticket } from '../shared/api';
import { actionsOf, answerOf, clean, expected, groupOf, keptAsks, listOf, scrollTo, stateOf, wrap, type Snapshot, type TuiFeature, type TuiRow } from './model';

const ticket = (id: string, o: Partial<Ticket> = {}): Ticket => ({ id, title: id, type: 'feature', status: 'backlog', requester: '', priority: 'medium', size: 'S', created: '', updated: '', parent: null, pr: null,
  conversation: null, need: '', value: '', criteria: [], outOfScope: [], notes: '', feedback: [], dependsOn: [], ...o });
const feature = (o: Partial<TuiFeature> = {}): TuiFeature => ({ id: 'a', title: 'a', phase: 'autopilot', checkpoint: null, costUsd: 0, error: null, warning: null, stage: 'build', model: 'sonnet', since: null,
  driven: true, lost: false, pausing: null, asks: [], permission: null, pr: null, pendingStage: null, sessionLead: false, leadBusy: false, ...o });
const row = (f: TuiFeature | null, t: Partial<Ticket> = {}, id = 'a'): TuiRow => ({ projectId: 'p', project: 'app', id, ticket: ticket(id, t), feature: f });
const snap = (...rows: TuiRow[]): Snapshot => ({ rows, projects: [], errors: [], notice: null });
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
    ['cp1', row(feature(cp('cp1'))), 'you', 'plan to approve'],
    ['cp3', row(feature(cp('cp3'))), 'you', 'ready to ship'],
    ['a running stage', row(feature()), 'running', 'build'],
    ['a pause on its way', row(feature({ pausing: 'pause' })), 'running', 'build · pausing'],
    ['the autopilot with no driver', row(feature({ driven: false })), 'you', 'idle — resume it'],
    ['a dead driver', row(feature({ driven: false, lost: true })), 'you', 'stopped — resume it'],
    ['the lead at work', row(feature({ phase: 'framing', leadBusy: true })), 'running', 'the lead is framing'],
    ['the lead waiting', row(feature({ phase: 'framing', driven: false })), 'you', 'the lead waits for you'],
    ['an open PR', row(feature({ phase: 'pr', driven: false, pr: { number: 7, url: '', state: 'OPEN', checks: 'success' } })), 'pr', 'PR #7 · checks success'],
    ['done', row(feature({ phase: 'done', driven: false })), 'done', 'done'],
    ['abandoned: back to its ticket', row(feature({ phase: 'abandoned', driven: false })), 'todo', 'backlog'],
    ['CP0', row(null, { status: 'validate' }), 'you', 'to validate'],
    ['backlog', row(null), 'todo', 'backlog'],
  ])('%s', (_n, r, group, state) => { expect(groupOf(r)).toBe(group); expect(stateOf(r)).toBe(state); });

  it('lists what waits on the person first, leaves epics out, folds the older done tickets', () => {
    const done = Array.from({ length: 8 }, (_, i) => row(feature({ phase: 'done', driven: false }), { updated: `2026-01-0${i + 1}` }, `d${i}`));
    const s = snap(row(null, { priority: 'low' }, 'low'), row(null, { priority: 'high' }, 'high'), row(null, { type: 'epic' }, 'epic'), ...done, row(feature(cp('cp2')), {}, 'w'));
    const g = listOf(s, { allDone: false });
    expect(g.map((x) => [x.group, x.rows.length, x.hidden])).toEqual([['you', 1, 0], ['todo', 2, 0], ['done', 5, 3]]);
    expect(g[1].rows.map((r) => r.id)).toEqual(['high', 'low']);
    expect(g[2].rows[0].id).toBe('d7');
    expect(listOf(s, { allDone: true })[2].rows).toHaveLength(8);
  });
});

describe('actions', () => {
  it('each state offers what the CLI accepts there', () => {
    expect(names(row(null, { status: 'validate' }))).toEqual(['validate', 'reject']);
    expect(names(row(null))).toEqual(['take']);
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
  });
  it('ship, merge, validate and stop are confirmed; a correction needs words', () => {
    const of = (r: TuiRow, n: string) => actionsOf(r, snap(r)).find((a) => a.name === n)!;
    const pr = (checks: 'success' | 'failure' | null) => row(feature({ phase: 'pr', driven: false, pr: { number: 7, url: '', state: 'OPEN', checks } }));
    expect(of(row(feature(cp('cp3'))), 'approve').confirm).toMatch(/opens the PR/);
    expect(of(pr('success'), 'merge').confirm).toMatch(/#7/);
    expect(of(pr(null), 'merge').confirm).toMatch(/checks unknown/);
    expect(names(pr('failure'))).toEqual([]);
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
  it('keeps the selection in view', () => {
    expect(scrollTo(0, 5, 10, 30)).toBe(0); expect(scrollTo(12, 0, 10, 30)).toBe(3); expect(scrollTo(29, 0, 10, 30)).toBe(20); expect(scrollTo(2, 0, 10, 3)).toBe(0);
  });
});
