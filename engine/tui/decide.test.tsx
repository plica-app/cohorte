// The screens of a ticket that waits for a decision, at the two widths they were drawn for, on a dark and a light
// terminal: Decide, Changes, one file's diff, a red PR, and the counts of the header.
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, type ActionRequest, type Host } from './app';
import type { ChangesView, DecideView, FileDiff, RedView } from '../shared/decide';
import { paletteOf, widthOf, type Detail, type Rgb, type Snapshot, type TuiFeature, type TuiRow } from './model';

vi.hoisted(() => { process.env.FORCE_COLOR = '3'; }); // the colours too are checked: chalk reads it when it is loaded

vi.setConfig({ testTimeout: 60_000 }); // many frames each, on a machine that may be loaded
class Out extends EventEmitter { last = ''; isTTY = true; constructor(public columns: number, public rows: number) { super(); } write = (f: string) => { this.last = f; return true; }; }
class In extends EventEmitter { isTTY = true; data: string | null = null; write = (d: string) => { this.data = d; this.emit('readable'); this.emit('data', d); }; setEncoding() {} setRawMode() {} resume() {} pause() {} ref() {} unref() {} read = () => { const d = this.data; this.data = null; return d; }; }
const DARK: Rgb = [20, 24, 28]; const LIGHT: Rgb = [250, 250, 248];
const RIGHT = '\x1b[C'; const LEFT = '\x1b[D'; const DOWN = '\x1b[B';
const EVIL = '\x1b[2J\x1b]0;owned\x07\x9b31m\u202e'; // what an agent, a spec or a CI log must never get to the terminal
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

const feature = (id: string, o: Partial<TuiFeature>): TuiFeature => ({ id, title: id, phase: 'autopilot', checkpoint: null, costUsd: 15.44, error: null, warning: null, stage: null, lastStage: 'build', reviews: 0, model: null, since: null,
  driven: false, lost: false, pausing: null, asks: [], permission: null, pr: null, pendingStage: null, sessionLead: false, leadBusy: false, ...o });
const row = (id: string, title: string, f: Partial<TuiFeature> | null, t: object = {}): TuiRow => ({ projectId: 'p', project: 'app', id, feature: f && feature(id, f),
  ticket: { id, title, type: 'feature', status: 'backlog', requester: '', priority: 'medium', size: 'S', created: '', updated: '', parent: null, pr: null, conversation: null, need: '', value: '', criteria: [], outOfScope: [], notes: '', feedback: [], dependsOn: [], ...t } as TuiRow['ticket'] });
const view = (o: Partial<DecideView>): DecideView => ({ kind: 'stopped', points: [], items: [], criteria: { total: 0, open: 0, more: 0 }, unproven: [], proven: { n: 0, ids: [], by: [] }, findings: null, decided: { choices: [], steps: 0 }, time: null, ...o });
const file = (path: string, o = {}) => ({ path, status: 'M' as const, plus: 40, minus: 12, binary: false, untracked: false, ...o });
const CHANGES: ChangesView = { base: 'abc', files: 4, more: 0, error: '', groups: [
  { name: 'contract', plus: 70, minus: 0, files: [file(`contract/a${EVIL}.ts`, { status: 'A', plus: 70, minus: 0 })] },
  { name: 'frontend', plus: 80, minus: 24, files: [file('src/app/AppBar.tsx'), file('src/app/logo.png', { binary: true }), file(`src/${'deep/'.repeat(20)}Last.tsx`)] }] };
const DIFF: FileDiff = { path: 'src/app/AppBar.tsx', state: 'changed', note: '', lines: [{ hunk: `lines 37–47  function Bar${EVIL}()` }, { s: ' ', o: 37, n: 37, t: '\tkeep' }, { s: '-', o: 38, n: null, t: `gone${EVIL}` }, { s: '+', o: null, n: 38, t: 'x'.repeat(260) }, { hunk: 'lines 90–92  ' }, ...Array.from({ length: 60 }, (_, i) => ({ s: ' ' as const, o: 90 + i, n: 90 + i, t: `line ${i}` }))] };

const open: (() => void)[] = [];
afterEach(() => { for (const f of open.splice(0)) f(); });
async function screen(rows: TuiRow[], { cols = 120, lines = 44, bg = DARK, changes = CHANGES, diff, fast = false }: { fast?: boolean; cols?: number; lines?: number; bg?: Rgb; changes?: ChangesView | null; diff?: Host['fileDiff'] } = {}) {
  const s: Snapshot = { rows, projects: [{ id: 'p', name: 'app', root: '/app' }], errors: [], notice: null, scope: 'app' };
  const acts: ActionRequest[] = []; const out = new Out(cols, lines); const inp = new In();
  const detail: Detail = { log: [], stages: [], says: '', plan: null, findings: [], deferred: [], decided: [], worktree: '/wt', changes } as unknown as Detail;
  const host: Host = { version: '1.0.0', snapshot: () => ({ ...s }), detail: () => detail, act: async (_p, _i, r) => { acts.push(r); return { ok: true, message: '' }; }, pull: async () => ({ ok: true, message: '' }), fileDiff: diff || (async (_p, _i, path) => ({ ...DIFF, path })) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = render(<App host={host} onExit={() => { left = true; }} everyMs={25} bg={bg} />, { stdout: out as any, stderr: new Out(cols, lines) as any, stdin: inp as any, debug: true, exitOnCtrlC: false, patchConsole: false });
  let left = false; let error = ''; app.waitUntilExit().catch((e) => { error = String(e); }); // drawing threw: Ink ends the screen
  open.push(() => app.unmount());
  const settle = async () => { if (fast) { await new Promise((r) => setTimeout(r, 12)); return; } const t0 = Date.now(); let was = ''; let same = 0; await new Promise((r) => setTimeout(r, 60)); while (same < 3 && Date.now() - t0 < 3000) { await new Promise((r) => setTimeout(r, 25)); same = out.last === was ? same + 1 : 0; was = out.last; } };
  await settle();
  const t = { raw: () => out.last, error: () => error, 
    /** Whatever is open is closed, then q: it still reads its keys. */
    quits: async () => { for (let i = 0; i < 40 && !left; i++) for (const k of ['\x1b', 'q']) { inp.write(k); await new Promise((r) => setTimeout(r, 60)); } return left; }, size: async (c: number) => { out.columns = c; out.emit('resize'); await settle(); }, text: () => plain(out.last), acts,
    /** The details alone, as one sentence: what is said, wherever the lines break. */
    said: () => plain(out.last).split('\n').slice(1).map((l) => (cols >= 96 && l.startsWith(' ') === false ? l.slice(44) : l)).join(' ').replace(/[│▌\s]+/g, ' '), press: async (...keys: string[]) => { for (const k of keys) { inp.write(k); await settle(); } },
    /** Nothing of a text drives the terminal, and no line is wider than it. */
    sound: () => { expect(plain(out.last)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/); expect(plain(out.last)).not.toContain('owned'); for (const l of plain(out.last).split('\n')) expect(widthOf(l), l).toBeLessThanOrEqual(cols); expect(plain(out.last).split('\n').length).toBeLessThanOrEqual(lines); } };
  return t;
}
const at = (cols: number) => async (rows: TuiRow[], o: Parameters<typeof screen>[1] = {}) => { const t = await screen(rows, { cols, ...o }); if (cols < 96) await t.press(RIGHT); return t; };

const cp = (kind: 'cp2' | 'cp3', reason: string, cause?: string): Partial<TuiFeature> => ({ phase: kind, checkpoint: { kind, reason, openedAt: new Date().toISOString(), ...(cause ? { cause } : {}) } as TuiFeature['checkpoint'] });
const RESERVED = { ...cp('cp2', 'the spec had 3 reservations'), decide: view({ kind: 'reservations', points: [
  { kind: 'risk', where: 'core', what: `The shape of the hello line${EVIL} is not confirmed`, needs: 'the line a real run writes' },
  { kind: 'ambiguity', where: '', what: 'The value of an open checkpoint is not said', needs: 'your ok on what the build did, or a correction' },
  { kind: 'ambiguity', where: 'core', what: 'A phase is named nowhere', needs: 'a word for it' }] }) };
const OUT = { ...cp('cp2', 'no stage can do these 2 items', 'out-of-reach'), lastStage: 'review', reviews: 2, decide: view({ kind: 'out-of-reach', items: [
  { item: 'Compare the screen with the design', why: `no run can open it${EVIL}`, needs: 'the frames as pictures' }, { item: 'Try it on Windows', why: 'no Windows machine', needs: 'what you saw there' }],
  findings: { counts: [{ severity: 'HIGH', n: 1 }, { severity: 'LOW', n: 5 }], first: `a race${EVIL} in the reader` } }) };
const READY = { ...cp('cp3', 'review and verification are clean — ready to ship'), lastStage: 'verify', decide: view({ kind: 'ready', criteria: { total: 17, open: 2, more: 0 },
  unproven: [{ text: `C1 opens on Windows${EVIL}`, why: 'no Windows machine here', deferred: true }, { text: 'C9 looks like the design', why: 'no reason was recorded', deferred: false }],
  proven: { n: 15, ids: ['C2', 'C3', 'C4', 'C6'], by: ['tests', 'lint', 'review'] }, findings: { counts: [{ severity: 'LOW', n: 2 }], first: 'a name' }, time: { workMs: 57 * 60_000, waitedMs: 185 * 60_000 } }) };
const red = (o: Partial<RedView> = {}): RedView => ({ pr: 330, failed: [{ name: 'rust (windows)', tookMs: 206_000, errors: [`error: unused import${EVIL}`, 'src/main.rs:3'], why: '' }], other: [], passed: 15, reading: false, next: 'start', cap: 2, rounds: 0, note: '', ...o });
const PR = (checks: 'success' | 'failure' | 'pending', x: Partial<TuiFeature> = {}): Partial<TuiFeature> => ({ phase: 'pr', lastStage: 'ship', pr: { number: 330, url: '', state: 'OPEN', checks }, ...x });

describe.each([[120], [80]])('at %i columns', (cols) => {
  const shown = at(cols);

  it('CP2, reservations: each point, what it needs, what each key does', async () => {
    const t = await shown([row('a', 'Read tickets', RESERVED)]); t.sound();
    expect(t.text()).toContain('The build is done, but the spec left 3 points open for you.');
    expect(t.text()).toMatch(/1 Decide +2 Activity +3 Plan +4 Changes +5 Ticket/);
    expect(t.text()).toMatch(/1 {2}Risk {2}core[\s\S]*The shape of the hello line is not confirmed[\s\S]*Needs {2}the line a real run writes[\s\S]*2 {2}Ambiguity[\s\S]*3 {2}Ambiguity {2}core/);
    expect(t.text()).toMatch(/What each key does[\s\S]*o {2}continue +the review starts, the 3 points left as they were[\s\S]*c {2}correct[\s\S]*f {2}reframe[\s\S]*x {2}abandon/);
  });

  it('CP2, out of reach: never `continue`; the findings that wait too; d asks first', async () => {
    const t = await shown([row('a', 'Read tickets', OUT)]); t.sound();
    expect(t.text()).toContain('2 checks need you: no stage can do them from here.');
    expect(t.text()).toMatch(/1 {2}Compare the screen with the design[\s\S]*Why {4}no run can open it[\s\S]*Needs {2}the frames as pictures[\s\S]*2 {2}Try it on Windows/);
    expect(t.text()).toMatch(/Also open from the review +1 HIGH · 5 LOW/); expect(t.text()).toContain('a race in the reader');
    expect(t.text()).toMatch(/d defer to CP3 +c correct +f reframe +x abandon/); expect(t.text()).not.toMatch(/o +continue/);
    await t.press('o'); expect(t.acts).toEqual([]);
    await t.press('d'); expect(t.text()).toContain('Leave both open until CP3 and go on with the rest?');
    await t.press('y'); expect(t.acts).toEqual([{ name: 'defer', text: undefined }]);
  });

  it('CP3: what is not proven first, then what is, what changed, what it cost', async () => {
    const t = await shown([row('a', 'Read tickets', READY)]); t.sound();
    expect(t.text()).toContain('Ready to ship? Review clean, but 2 of 17 criteria are not proven.');
    expect(t.text()).toMatch(/Not proven +2 of 17 criteria[\s\S]*○ {2}C1 opens on Windows[\s\S]*no Windows machine here · you deferred it at CP2[\s\S]*○ {2}C9[\s\S]*no reason was recorded/);
    expect(t.text()).toMatch(/Proven +15 of 17 criteria[\s\S]*✓ {2}C2, C3, C4, C6 and 11 more: tests, lint and review/);
    expect(t.text()).toMatch(/Left aside by the review +2 LOW[\s\S]*Changes +4 reads them[\s\S]*contract +1 file +\+70 +−0[\s\S]*frontend +3 files +\+80 +−24[\s\S]*Cost and time +\$15\.44 · 57m of work · 3h 05m waiting on you/);
    expect(t.text()).not.toContain('What each key does');
    await t.press('a'); expect(t.said()).toContain('Ship it? This pushes the branch and opens the PR. The 2 criteria not proven are listed in it.');
  });

  it('the changes, then one file on the whole width: scrolled, wrapped with nothing lost, and no key decides there', async () => {
    const t = await shown([row('a', 'Read tickets', READY)]); await t.press('4', ...(cols < 96 ? [] : [RIGHT])); t.sound();
    expect(t.text()).toMatch(/contract {2}1 file +\+70 +−0[\s\S]*▌ A contract\/a\.ts +\+70 +−0[\s\S]*frontend {2}3 files[\s\S]*M src\/app\/AppBar\.tsx +\+40 +−12[\s\S]*logo\.png +binary[\s\S]*M ….*Last\.tsx/);
    expect(t.text()).toMatch(/Enter open the file +↑↓ choose/);
    await t.press(DOWN); expect(t.text()).toContain('▌ M src/app/AppBar.tsx');
    await t.press('\r'); t.sound();
    expect(t.text()).toMatch(/src\/app\/AppBar\.tsx +\+40 −12 {3}file 2 of 4/); expect(t.text()).toContain('Read tickets · frontend · changed');
    expect(t.text()).toMatch(/lines 37–47 {2}function Bar\(\)[\s\S]* 37 +37 +keep[\s\S]* 38 +− gone[\s\S]* 38 \+ x/);
    expect(t.text().split('x'.repeat(20)).length).toBeGreaterThan(8); expect((t.text().match(/x{4,}/g) || []).join('')).toHaveLength(260);
    expect(t.text()).not.toContain('Waiting on you'); // the list gave its columns
    await t.press('a', 'c', 'x'); expect(t.acts).toEqual([]); expect(t.text()).not.toMatch(/Ship it\?|What must change/);
    await t.press(' '); expect(t.text()).toMatch(/\d+–\d+ of \d+/); expect(t.text()).not.toContain('lines 37–47');
    await t.press(RIGHT); expect(t.text()).toContain('file 3 of 4');
    await t.press(LEFT); expect(t.text()).toMatch(/▌ M src\/app\/logo\.png/); // back on the file it was reading
    await t.press('a'); expect(t.text()).toContain('Ship it?');
  });

  it('a red PR: the job, its first errors, what waits for it, what o does', async () => {
    const e = row('e', 'The epic', null, { type: 'epic', key: 'T-1' });
    const t = await shown([e, row('a', 'See a ticket', PR('failure', { red: red() }), { parent: 'e', key: 'T-2' }), row('b', 'Say why', null, { parent: 'e', key: 'T-3', dependsOn: ['a'] }), row('c', 'Go on', null, { parent: 'e', key: 'T-4', dependsOn: ['b'] })]); t.sound();
    expect(t.said()).toContain('The checks of PR #330 are red: rust (windows) failed — error: unused import');
    expect(t.text()).toMatch(/✗ rust \(windows\) +failed after 3m 26s[\s\S]*error: unused import[\s\S]*src\/main\.rs:3[\s\S]*✓ 15 other checks passed[\s\S]*What waits for this PR +2 tickets/);
    expect(t.said()).toContain('The 2 tickets left to do in this epic start only once it is merged, T-3 first.');
    expect(t.text()).toMatch(/o {2}read +cohorte reads the whole log/); expect(t.text()).toMatch(/o read what failed/);
  });
});

describe('the header and the list', () => {
  const rows = [row('q', 'Asks', RESERVED), row('g', 'Green one', PR('success')), row('r', 'Red one', PR('failure', { red: red() })), row('c', 'Checked one', PR('pending')), row('w', 'Works', { stage: 'build', driven: true })];
  it('counts what waits: the red PRs first, those to merge, the rest', async () => {
    const t = await screen(rows); t.sound();
    expect(t.text()).toMatch(/3 waiting on you: 1 PR red, 1 to merge, 1 to answer · 1 running/);
    expect(t.text()).toMatch(/Red one[\s\S]*Merge · checks red[\s\S]*Green one[\s\S]*Merge · checks green[\s\S]*Asks[\s\S]*Merge · in checks/);
    expect((await screen(rows, { cols: 80 })).text()).toMatch(/ 3 waiting on you · 1 running/);
    expect((await screen(rows.slice(3))).text()).toMatch(/nothing waits on you · 1 PR in checks · 1 running/);
  });
  it('a PR closed without a merge is not an open one', async () => {
    const closed = row('x', 'Closed one', { phase: 'pr', pr: { number: 9, url: '', state: 'CLOSED', checks: 'success' } });
    expect((await screen([closed])).text().split('\n')[0]).toMatch(/nothing waits on you\s*$/);
    expect((await screen([closed, rows[3]])).text()).toMatch(/nothing waits on you · 1 PR in checks/);
  });
  it('an epic under way says what it waits for', async () => {
    const e = { ...row('e', 'The epic', null, { type: 'epic', key: 'T-1' }), run: { state: 'running', running: true, paused: false } } as TuiRow;
    const t = await screen([e, ...rows.slice(1, 3).map((r) => ({ ...r, ticket: { ...r.ticket!, parent: 'e' } }))], { cols: 120 });
    for (let i = 0; i < 4 && !t.text().includes('The epic waits on you'); i++) await t.press(DOWN);
    expect(t.text()).toContain('The epic waits on you: 1 PR red, 1 PR to merge · 0 of 2 merged');
  });
});

describe('both themes', () => {
  it.each([['dark', DARK], ['light', LIGHT]] as const)('%s: red is red, what is proven is green, the file under the cursor is marked', async (_n, bg) => {
    const pal = paletteOf(bg); const sgr = (hex: string) => `38;2;${hex.slice(1).match(/../g)!.map((x) => parseInt(x, 16)).join(';')}`;
    const t = await screen([row('a', 'See a ticket', PR('failure', { red: red() }))], { bg });
    expect(t.text()).toContain('✗ rust (windows)');
    const line = (x: string) => t.raw().split('\n').find((l) => plain(l).includes(x)) || '';
    expect(line('✗ rust')).toContain(sgr(pal.bad)); expect(line('✓ 15 other')).toContain(sgr(pal.ok));
    const c = await screen([row('b', 'Read tickets', READY)], { bg }); await c.press('4', RIGHT);
    expect(c.raw().split('\n').find((l) => plain(l).includes('▌ A contract/a.ts')) || '').toContain(sgr(pal.sel!).replace('38;', '48;'));
  });
});

describe('any width', () => {
  const e = { ...row('e', 'The epic', null, { type: 'epic', key: 'T-1' }), run: { state: 'stopped', running: false, paused: false, orchestrator: 'gone' } } as TuiRow;
  const ask = { runId: 'r', requestId: 'q', stage: 'fix', kept: true, here: true, questions: [{ question: '日本語 which library should it be?', header: '', multiSelect: false, options: [{ label: 'zod', description: 'the one in use' }, { label: 'yup', description: '' }] }] };
  const cases: [string, TuiRow[], number, string[]][] = [['CP3', [row('a', 'Read tickets', READY)], 5, ['a', 'c']], ['a red PR', [row('a', 'See a ticket', PR('failure', { red: red() })), row('b', 'Next', null, { dependsOn: ['a'] })], 5, []],
    ['out of reach', [row('a', 'Read tickets', OUT)], 5, ['d']], ['a question', [row('a', 'Asks', { phase: 'framing', asks: [ask] })], 4, ['a']], ['an epic', [e, row('b', 'Next', null, { parent: 'e' })], 2, ['r']]];
  it.each(cases)('%s: every tab, from 1 to 30 columns, is drawn and still answers', async (_n, rows, tabs, keys) => {
    for (let cols = 30; cols >= 1; cols--) {
      const t = await screen(rows, { cols, lines: 24, fast: true }); await t.press(RIGHT);
      for (let i = 1; i <= tabs; i++) await t.press(String(i));
      if (tabs === 5) await t.press('4', DOWN, '\r', ' ', LEFT);
      for (const k of [...keys, '?']) await t.press(k, '\x1b');
      expect([t.error(), await t.quits()], `${cols} columns`).toEqual(['', true]);
      open.splice(0).forEach((f) => f());
    }
  });
  it('a terminal made narrow while the changes are open', async () => {
    const t = await screen([row('a', 'Read tickets', READY)], { cols: 80 }); await t.press(RIGHT, '4');
    for (const cols of [30, 22, 21, 10, 4, 1, 80]) await t.size(cols);
    expect(t.text()).toContain('src/app/AppBar.tsx'); expect(t.error()).toBe('');
  });
});

describe('what was decided on your behalf', () => {
  const choice = (n: number, o = {}) => ({ question: `Which date${EVIL} for case ${n}?`, chosen: `the last${EVIL}`, why: 'the spec settles it', ...o });
  const ready = (decided: DecideView['decided']) => [row('a', 'Read tickets', { ...READY, decide: { ...READY.decide, decided } })];
  it.each([[120], [80]])('at %i columns: each choice with its reason, before what is proven, and the steps in one line', async (cols) => {
    const t = await at(cols)(ready({ choices: [choice(1), choice(2, { why: 'answered outside this screen' })], steps: 4 })); t.sound();
    expect(t.said()).toMatch(/Not proven .*Decided on your behalf shipping confirms them · Which date for case 1\? the last · the spec settles it · Which date for case 2\? the last · answered outside this screen 4 steps were also answered outside this screen: 2 lists them Proven/);
  });
  it('steps alone, one of them; nothing decided: no heading', async () => {
    expect((await screen(ready({ choices: [], steps: 1 }))).said()).toContain('shipping confirms them 1 step was answered outside this screen: 2 lists it Proven');
    expect((await screen(ready({ choices: [], steps: 0 }))).text()).not.toContain('on your behalf');
  });
  it('a question as long as a page takes two lines, its answer stays in sight; many of them scroll', async () => {
    const t = await screen(ready({ choices: Array.from({ length: 12 }, (_, i) => choice(i, { question: `case ${i}: ${'a long question '.repeat(40)}` })), steps: 0 })); t.sound();
    expect(t.said()).toMatch(/case 0: (?:a long question ){5,9}[a-z ]*… the last/); expect(t.error()).toBe('');
  });
});

describe('what may be missing', () => {
  it('CP3 with its worktree gone: nothing is called proven, nor "no criteria"', async () => {
    const t = await screen([row('a', 'Read tickets', { ...cp('cp3', 'review and verification are clean — ready to ship'), decide: view({ kind: 'ready', unread: 'its worktree is gone' }) })]);
    expect(t.said()).toContain('Ship it? What is proven is not known: its worktree is gone.'); expect(t.said()).toMatch(/Not proven not known ○ Nothing can be said of its criteria: its worktree is gone\./);
    expect(t.text()).not.toMatch(/no criteria|clean/);
  });
  it('a host that gives nothing to decide: the tabs and sentences of before', async () => {
    const t = await screen([row('a', 'Read tickets', cp('cp3', 'clean'))]);
    expect(t.text()).toMatch(/1 Activity +2 Plan +3 Ticket/); expect(t.text()).toContain('Ship it? clean');
  });
  it('a stop with a long reason: the whole of it is in Decide', async () => {
    const reason = `review: ${'the same finding came back again '.repeat(30)}at last`;
    const t = await screen([row('a', 'Read tickets', { ...cp('cp2', reason, 'not-converging'), decide: view({}) })], { cols: 80, lines: 30 }); await t.press(RIGHT);
    expect(t.text()).toContain('Why it stopped'); expect(t.text()).not.toContain('at last');
    for (let i = 0; i < 25 && !t.text().includes('at last'); i++) await t.press(DOWN);
    expect(t.text()).toContain('at last'); await t.press(' '); expect(t.text()).toMatch(/d {2}defer/);
  });
  it('changes not read yet, unreadable, none, cut short', async () => {
    const of = async (changes: ChangesView | null) => { const t = await screen([row('a', 'Read tickets', READY)], { changes }); await t.press('4'); return t.text(); };
    expect(await of(null)).toContain('Git is being asked what this ticket changed.');
    expect(await of({ base: '', groups: [], files: 0, more: 0, error: `not a repository${EVIL}` })).toContain('The changes could not be read: not a repository.');
    expect(await of({ base: '', groups: [], files: 0, more: 0, error: '' })).toContain('No file is changed');
    expect(await of({ ...CHANGES, more: 12 })).toContain('The list stops here: 12 more files changed.');
  });
  it('a file that cannot be shown says why; a diff still being read says so', async () => {
    let give: (d: FileDiff) => void = () => {};
    const t = await screen([row('a', 'Read tickets', READY)], { diff: () => new Promise((r) => { give = r; }) });
    await t.press('4', RIGHT, '\r'); expect(t.text()).toContain('Git is being asked.');
    give({ path: 'x', state: 'changed', lines: [], note: 'A binary file: nothing to read here.' }); await t.press('k'); expect(t.text()).toContain('A binary file: nothing to read here.');
    const bad = await screen([row('a', 'Read tickets', READY)], { diff: async () => { throw new Error('git is gone'); } }); await bad.press('4', RIGHT, '\r'); expect(bad.text()).toContain('It could not be read: git is gone.');
  });
  it('a red PR cohorte would not repair: no key, a sentence; its log being read; a log that says nothing', async () => {
    const of = async (o: Partial<RedView>) => (await screen([row('a', 'See a ticket', PR('failure', { red: red(o) }))])).said();
    const off = await of({ next: 'off' }); expect(off).toContain('autopilot.pr_fix_rounds is 0'); expect(off).not.toContain('read what failed');
    expect(await of({ next: 'elsewhere', note: `the branch has other commits${EVIL}` })).toContain('the branch has other commits');
    expect(await of({ next: 'gone' })).toContain('Its worktree is gone'); expect(await of({ next: 'unpushed' })).toContain('could not be pushed'); expect(await of({ next: 'late' })).toContain('before the last push');
    expect(await of({ reading: true, failed: [{ name: 'rust', tookMs: null, errors: [], why: '' }] })).toContain('Its log is being read.');
    expect(await of({ failed: [{ name: 'rust', tookMs: null, errors: [], why: 'the log expired' }] })).toContain('No error to show: the log expired.');
    expect(await of({ failed: [], reading: true })).toContain('What failed is being read from the forge.');
  });
  it('the CP2 of a red PR whose report cannot be read: its reason, whole', async () => {
    const t = await screen([row('a', 'See a ticket', { ...cp('cp2', 'the checks of PR #330 are red: rust failed, its report is gone', 'pr-checks'), pr: PR('failure').pr, red: red({ failed: [], passed: null }), decide: view({}) })]); t.sound();
    expect(t.said()).toContain('The checks of PR #330 are red.'); expect(t.said()).toMatch(/Why it stopped the checks of PR #330 are red: rust failed, its report is gone.*o continue a fix round/);
  });
  it('a click opens a file', async () => {
    const t = await screen([row('a', 'Read tickets', READY)]); await t.press('4');
    const y = t.text().split('\n').findIndex((l) => l.includes('src/app/logo.png')) + 1;
    await t.press(`\x1b[<0;60;${y}M`, `\x1b[<0;60;${y}m`); expect(t.text()).toMatch(/logo\.png +file 3 of 4/);
  });
  it('a small terminal keeps the banner, the tabs and the keys', async () => {
    const t = await screen([row('a', 'Read tickets', RESERVED)], { cols: 80, lines: 24 }); await t.press(RIGHT); t.sound();
    expect(t.text()).toMatch(/left 3 points open[\s\S]*1 Decide[\s\S]*Risk[\s\S]*o continue/);
  });
});
