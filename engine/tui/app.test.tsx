import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'ink-testing-library';
import { App, type ActionRequest, type Exit, type Host, type Outcome } from './app';
import type { Snapshot, TuiFeature, TuiRow } from './model';

const feature = (id: string, o: Partial<TuiFeature>): TuiFeature => ({ id, title: id, phase: 'autopilot', checkpoint: null, costUsd: 1.5, error: null, warning: null, stage: 'build', lastStage: 'build', reviews: 0, model: null, since: null,
  driven: true, lost: false, pausing: null, asks: [], permission: null, pr: null, pendingStage: null, sessionLead: false, leadBusy: false, ...o });
const row = (id: string, title: string, status: string, f: Partial<TuiFeature> | null): TuiRow => ({ projectId: 'p', project: 'app', id, feature: f && feature(id, f),
  ticket: { id, title, type: 'feature', status, requester: '', priority: 'medium', size: 'S', created: '', updated: '', parent: null, pr: null, conversation: null, need: `Need of ${id}`, value: '', criteria: ['it works'], outOfScope: [], notes: '', feedback: [], dependsOn: [] } as TuiRow['ticket'] });
const question = { question: 'Which library?', header: '', multiSelect: false, options: [{ label: 'zod', description: '' }, { label: 'yup', description: '' }] };

function screen(rows: TuiRow[], act: (id: string, r: ActionRequest) => Outcome = () => ({ ok: true, message: 'Done it' })) {
  const s: Snapshot = { rows, projects: [{ id: 'p', name: 'app', root: '/app' }], errors: [], notice: null, scope: 'app' };
  const acts: { id: string; req: ActionRequest }[] = [];
  const exits: Exit[] = [];
  const host: Host = {
    version: '9.9.9', snapshot: vi.fn(() => ({ ...s })),
    detail: () => ({ log: [{ kind: 'text', text: 'writing \x1b[2Jthe test' }], stages: [{ stage: 'build', status: 'running', costUsd: null, verdict: null, note: '', startedAt: '2026-01-01T00:00:00Z', endedAt: null }], says: 'I looked at the code first.', plan: null, findings: [], deferred: [], decided: [], worktree: '/wt' }),
    act: async (_p, id, req) => { acts.push({ id, req }); return act(id, req); },
    pull: async () => ({ ok: true, message: '3 tickets pulled' }),
  };
  const app = render(<App host={host} onExit={(e) => exits.push(e)} everyMs={30} />);
  // A fixed 60 ms was not enough on a loaded machine (the suite runs beside others): wait 60 ms, then until the
  // frame has stopped changing for three polls, 3 s at most.
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const tick = async () => {
    const t0 = Date.now(); let prev: string | undefined; let same = 0;
    await sleep(60);
    while (same < 3 && Date.now() - t0 < 3000) { await sleep(20); const f = app.lastFrame(); same = f === prev ? same + 1 : 0; prev = f; }
  };
  const press = async (...keys: string[]) => { for (const k of keys) { app.stdin.write(k); await tick(); } };
  return { app, acts, exits, host, press, tick, frame: () => app.lastFrame() || '' };
}
afterEach(() => cleanup());

const CP3 = { phase: 'cp3' as const, driven: false, stage: null, checkpoint: { kind: 'cp3' as const, reason: 'clean', openedAt: '' } };

describe('the screen', () => {
  it('shows what waits first, with its details, and draws no escape sequence of a log', async () => {
    const t = screen([row('run', 'Running one', 'building', {}), row('ship', 'Ready one', 'checkpoint', CP3)]);
    await t.tick();
    expect(t.frame()).toMatch(/Waiting on you[\s\S]*▌ Ready one[\s\S]*Ship · ready[\s\S]*Running[\s\S]*Running one/);
    expect(t.frame()).toContain('Ship it? clean');
    expect(t.frame()).toContain('1 waiting on you');
    expect(t.frame()).toContain('writing the test');
    expect(t.frame()).not.toContain('\x1b[2J');
  });

  it('tells, outside the screen, what starts waiting on you: once, and never what waited when it opened', async () => {
    const t = screen([row('run', 'Running one', 'building', {}), row('ship', 'Ready one', 'checkpoint', CP3)]);
    const told: string[] = []; t.host.notify = (a) => told.push(`${a.sound} ${a.title}: ${a.body}`);
    let rows = [row('run', 'Running one', 'building', {}), row('ship', 'Ready one', 'checkpoint', CP3)];
    vi.mocked(t.host.snapshot).mockImplementation(() => ({ rows, projects: [{ id: 'p', name: 'app', root: '/app' }], errors: [], notice: null, scope: 'app' }));
    await t.tick(); await t.tick();
    rows = [row('run', 'Running one', 'checkpoint', { phase: 'cp1', driven: false, stage: null, checkpoint: { kind: 'cp1', reason: 'the plan is ready', openedAt: 'x' } }), rows[1]];
    for (let i = 0; i < 5; i++) await t.tick();
    expect(told).toEqual(['request Running one: app — The plan is ready. Read it, then approve it or reply.']);
  });

  it('ships only after y', async () => {
    const t = screen([row('ship', 'Ready one', 'checkpoint', CP3)]);
    await t.tick(); await t.press('a');
    expect(t.frame()).toContain('Ship it? This pushes the branch and opens the PR.');
    await t.press('n'); expect(t.acts).toHaveLength(0);
    await t.press('\r'); expect(t.acts).toHaveLength(0); // Enter opens the question, never answers it
    await t.press('\r'); expect(t.acts).toHaveLength(0);
    await t.press('a', 'y');
    expect(t.acts).toEqual([{ id: 'ship', req: { name: 'approve', text: undefined } }]);
    expect(t.frame()).toContain('Done it');
  });

  it('a correction is typed, edited, and refused empty; letters typed are not shortcuts', async () => {
    const t = screen([row('ship', 'Ready one', 'checkpoint', CP3)]);
    await t.tick(); await t.press('c', '\r');
    expect(t.acts).toHaveLength(0);
    await t.press('quit q!', '\x7f', '\r');
    expect(t.acts[0].req).toEqual({ name: 'correct', text: 'quit q' });
    expect(t.exits).toHaveLength(0);
  });

  it('Esc cancels an input', async () => {
    const t = screen([row('ship', 'Ready one', 'checkpoint', CP3)]);
    await t.tick(); await t.press('c', 'abc', '\x1b');
    await t.tick();
    expect(t.acts).toHaveLength(0); expect(t.frame()).toContain('correct');
  });

  it('answers a batch of questions, then sends it once', async () => {
    const ask = { runId: 'r', requestId: 'q', stage: 'build', kept: false, here: true, questions: [question, { ...question, question: 'And why?', options: [] }] };
    const t = screen([row('q', 'Asking one', 'building', { asks: [ask] })]);
    await t.tick(); await t.press('a');
    expect(t.frame()).toContain('Question 1 of 2'); expect(t.frame()).toContain('Which library?'); expect(t.frame()).toContain('I looked at the code first.');
    await t.press('\x1b[B', '\r'); expect(t.acts).toHaveLength(0);
    expect(t.frame()).toContain('Question 2 of 2');
    await t.press('\r', 'because', '\r');
    expect(t.acts[0].req.answers).toEqual({ 'Which library?': 'yup', 'And why?': 'because' });
  });

  it('a failed action says so and the screen goes on', async () => {
    const t = screen([row('n', 'New one', 'backlog', null)], () => { throw new Error('being driven by another process'); });
    await t.tick(); await t.press('t', 'y');
    expect(t.frame()).toContain('being driven by another process');
    expect(t.frame()).toContain('Need of n');
  });

  it('rejects a backlog ticket after y; Enter never answers', async () => {
    const t = screen([row('dup', 'A duplicate', 'backlog', null)]);
    await t.tick(); await t.press('r');
    expect(t.frame()).toContain('Reject "A duplicate"? It leaves the backlog.');
    await t.press('\r'); expect(t.acts).toHaveLength(0);
    await t.press('n'); expect(t.acts).toHaveLength(0);
    await t.press('r', 'y');
    expect(t.acts).toEqual([{ id: 'dup', req: { name: 'reject', text: undefined } }]);
  });

  it('a confirmation or a text left open never applies to another ticket when its own leaves the list', async () => {
    // audit tui-confirm-wrong-row: the ticket asked about goes away (merged or rejected elsewhere), the selection
    // falls on the next one — y, or the text typed, went to that one
    const t = screen([row('dup', 'A duplicate', 'backlog', null), row('keep', 'To keep', 'backlog', null)]);
    let rows = [row('dup', 'A duplicate', 'backlog', null), row('keep', 'To keep', 'backlog', null)];
    vi.mocked(t.host.snapshot).mockImplementation(() => ({ rows, projects: [{ id: 'p', name: 'app', root: '/app' }], errors: [], notice: null, scope: 'app' }));
    await t.tick(); await t.press('r');
    expect(t.frame()).toContain('Reject "A duplicate"?');
    rows = [rows[1]];
    await t.tick(); await t.tick();
    expect(t.frame()).not.toContain('Reject "A duplicate"?');
    expect(t.frame()).toContain('The ticket changed meanwhile: nothing was done.');
    await t.press('y');
    expect(t.acts).toHaveLength(0);

    rows = [row('ship', 'Ready one', 'checkpoint', CP3)];
    await t.tick(); await t.tick();
    rows = [rows[0], row('other', 'Other one', 'checkpoint', CP3)]; // the selection stays on the first one
    await t.tick(); await t.press('c', 'for the first');
    expect(t.frame()).toContain('What must change?');
    rows = [rows[1]];
    await t.tick(); await t.tick();
    expect(t.frame()).not.toContain('What must change?');
    await t.press('\r'); // Enter no longer sends the text: on the ticket now selected, it asks before shipping
    expect(t.acts).toHaveLength(0);
  });

  it('hands over to the plain terminal what only it can settle', async () => {
    const t = screen([row('n', 'New one', 'backlog', null)], () => ({ ok: false, message: '', terminal: ['take', 'n'] }));
    await t.tick(); await t.press('t', 'y');
    expect(t.exits).toEqual([{ handOff: ['take', 'n'], projectId: 'p' }]);
  });

  it('moves, keeps the same ticket selected when it changes group, pulls, switches projects, quits', async () => {
    const a = row('a', 'Alpha', 'backlog', null); const b = row('b', 'Beta', 'backlog', null);
    const t = screen([a, b]);
    await t.tick(); await t.press('j');
    expect(t.frame()).toContain('▌ Beta');
    b.feature = feature('b', {}); await t.tick(); await t.tick();
    expect(t.frame()).toMatch(/Running[\s\S]*▌ Beta[\s\S]*Alpha/);
    await t.press('u'); expect(t.frame()).toContain('3 tickets pulled');
    await t.press('g'); expect(t.host.snapshot).toHaveBeenLastCalledWith(true); expect(t.frame()).toContain('back to these projects');
    await t.press('q'); expect(t.exits).toEqual([{}]);
  });

  it('n: the need goes to the product owner of the project in view (COH-65)', async () => {
    const t = screen([row('a', 'Alpha', 'backlog', null)]);
    const asked: string[] = []; t.host.ask = async (pid, text) => { asked.push(`${pid}: ${text}`); return { ok: true, message: 'The product owner is on it' }; };
    await t.tick(); await t.press('n');
    expect(t.frame()).toMatch(/New ticket[\s\S]*with the product owner[\s\S]*Your need/);
    expect(t.frame()).toContain('send to the product owner');
    await t.press('Export the clients', '\r');
    expect(asked).toEqual(['p: Export the clients']);
    expect(t.frame()).toContain('The product owner is on it');
  });

  it('the conversation started is selected, then the ticket it wrote (COH-65)', async () => {
    const a = row('a', 'Alpha', 'validate', null);
    const talk: TuiRow = { projectId: 'p', project: 'app', id: 'talk-r9', ticket: null, feature: null,
      talk: { runId: 'r9', title: 'Export the clients', need: 'Export the clients', writing: true, asks: [], error: null, costUsd: 0 } };
    let rows: TuiRow[] = [a];
    const t = screen([a]);
    vi.mocked(t.host.snapshot).mockImplementation(() => ({ rows, projects: [{ id: 'p', name: 'app', root: '/app' }], errors: [], notice: null, scope: 'app' }));
    t.host.ask = async () => ({ ok: true, message: 'on it', select: 'talk-r9' });
    await t.tick(); await t.press('n', 'Export the clients', '\r'); await t.tick();
    rows = [a, talk]; await t.tick(); await t.tick();
    expect(t.frame()).toContain('▌ Export the clients');
    const wrote = row('w', 'Export clients as CSV', 'validate', null); wrote.ticket!.conversation = 'r9';
    rows = [a, wrote]; await t.tick(); await t.tick();
    expect(t.frame()).toContain('▌ Export clients as CSV');
    expect(t.frame()).toContain('ask the PO for a change');
  });

  it('n with several projects asks which first; Esc cancels (COH-65)', async () => {
    const t = screen([row('a', 'Alpha', 'backlog', null)]);
    vi.mocked(t.host.snapshot).mockImplementation(() => ({ rows: [row('a', 'Alpha', 'backlog', null)], projects: [{ id: 'p', name: 'app', root: '/app' }, { id: 'q', name: 'other', root: '/o' }], errors: [], notice: null, scope: 'dev' }));
    const asked: string[] = []; t.host.ask = async (pid, text) => { asked.push(`${pid}: ${text}`); return { ok: true, message: 'ok' }; };
    await t.tick(); await t.press('n');
    expect(t.frame()).toContain('For which project?');
    await t.press('2'); expect(t.frame()).toMatch(/other · with the product owner/);
    await t.press('\x1b'); await t.tick(); expect(t.frame()).not.toContain('Your need');
    await t.press('n', '2', 'Export', '\r'); expect(asked).toEqual(['q: Export']);
  });

  it('g narrows to the selected ticket\'s project and back; Tab goes to the next one there (COH-65)', async () => {
    const other = { ...row('b', 'Beta', 'backlog', null), projectId: 'q', project: 'other' };
    const t = screen([row('a', 'Alpha', 'backlog', null)]);
    vi.mocked(t.host.snapshot).mockImplementation(() => ({ rows: [row('a', 'Alpha', 'backlog', null), other], projects: [{ id: 'p', name: 'app', root: '/app' }, { id: 'q', name: 'other', root: '/o' }], errors: [], notice: null, scope: 'dev' }));
    await t.tick(); await t.tick();
    expect(t.frame()).toMatch(/Alpha[\s\S]*Beta/);
    await t.press('g');
    expect(t.frame()).toMatch(/dev › app\s+g back to dev/);
    expect(t.frame()).not.toContain('Beta');
    expect(t.frame()).toContain('Tab next project (other)');
    await t.press('\t'); expect(t.frame()).toMatch(/dev › other/); expect(t.frame()).toContain('Beta'); expect(t.frame()).not.toContain('Alpha');
    await t.press('\x1b[Z'); expect(t.frame()).toMatch(/dev › app/);
    await t.press('g'); expect(t.frame()).toMatch(/Alpha[\s\S]*Beta/);
    await t.press('G'); expect(t.host.snapshot).toHaveBeenLastCalledWith(true);
  });

  it('a conversation: its question is answered here, its turns read as said (COH-65)', async () => {
    const q = { question: 'Who may export?', header: '', multiSelect: false, options: [{ label: 'The manager only', description: '' }, { label: 'Everyone', description: '' }] };
    const talk: TuiRow = { projectId: 'p', project: 'app', id: 'talk-r1', ticket: null, feature: null,
      talk: { runId: 'r1', title: 'Export the clients', need: 'Export the clients', writing: false, asks: [{ runId: 'r1', requestId: 'q1', stage: 'po', questions: [q], kept: true, here: true }], error: null, costUsd: 0.04 } };
    const t = screen([talk]);
    t.host.detail = () => ({ log: [{ kind: 'you', text: 'Export the clients' }, { kind: 'text', text: 'One point first.' }], stages: [], says: 'One point first.', plan: null, findings: [], deferred: [], decided: [], worktree: null });
    await t.tick();
    expect(t.frame()).toMatch(/Waiting on you[\s\S]*Export the clients[\s\S]*✎ Ticket · 1 question/);
    expect(t.frame()).toMatch(/The product owner needs your answers to write the[\s│]*ticket\./);
    expect(t.frame()).toContain('What the product owner said');
    await t.press('\r', '1');
    expect(t.acts).toEqual([{ id: 'talk-r1', req: { name: 'answer', ask: talk.talk!.asks[0], answers: { 'Who may export?': 'The manager only' } } }]);
  });

  it('is driven with the mouse: a ticket, a tab, an action, its confirmation; the wheel moves the list', async () => {
    const t = screen([row('a', 'Alpha', 'backlog', null), row('b', 'Beta', 'backlog', null), row('c', 'Gamma', 'backlog', null)]);
    await t.tick();
    /** Clicks on a text where the frame draws it (what a person does), 1-based like a terminal. */
    const clickOn = async (text: string) => {
      const ls = t.frame().replace(/\x1b\[[0-9;]*m/g, '').split('\n'); // eslint-disable-line no-control-regex
      const y = ls.findIndex((l) => l.includes(text));
      await t.press(`\x1b[<0;${ls[y].indexOf(text) + 1};${y + 1}M`, `\x1b[<0;${ls[y].indexOf(text) + 1};${y + 1}m`);
    };
    await clickOn('Beta'); expect(t.frame()).toContain('▌ Beta');
    await t.press('\x1b[<65;5;5M'); expect(t.frame()).toContain('▌ Gamma');
    await t.press('\x1b[<64;5;5M'); expect(t.frame()).toContain('▌ Beta');
    await clickOn('2 Plan'); expect(t.frame()).toContain('No plan yet');
    await clickOn('t take'); expect(t.frame()).toContain('Take "Beta"?');
    await clickOn('n no'); expect(t.acts).toHaveLength(0);
    await clickOn('t take'); await clickOn('y yes');
    expect(t.acts).toEqual([{ id: 'b', req: { name: 'take', text: undefined } }]);
  });

  it('a click answers a question, and never types into an input', async () => {
    const ask = { runId: 'r', requestId: 'q', stage: 'build', kept: false, here: true, questions: [question] };
    const t = screen([row('q', 'Asking one', 'building', { asks: [ask] }), row('ship', 'Ready one', 'checkpoint', CP3)]);
    await t.tick(); await t.press('a');
    const ls = t.frame().split('\n'); const y = ls.findIndex((l) => l.includes('2  yup'));
    await t.press(`\x1b[<0;${ls[y].indexOf('yup') + 1};${y + 1}M`);
    expect(t.acts[0].req.answers).toEqual({ 'Which library?': 'yup' });
    await t.press('\x1b[D', 'j', 'c', 'ab', '\x1b[<0;3;3M', '\r');
    expect(t.acts[1].req).toEqual({ name: 'correct', text: 'ab' });
  });

  it('a ticket nobody took shows itself, whole', async () => {
    const t = screen([row('n', 'New one', 'backlog', null)]); await t.tick();
    expect(t.frame()).toContain('Need of n'); expect(t.frame()).toContain('it works');
  });

  it('the details scroll once entered, and say where they are', async () => {
    const t = screen([row('n', 'New one', 'backlog', null), row('o', 'Other', 'backlog', null)]);
    (t.host.snapshot(false).rows[0].ticket as { need: string }).need = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n');
    await t.tick(); await t.tick(); expect(t.frame()).toMatch(/1–\d+ of \d+ ↓/); expect(t.frame()).toContain('line 1 ');
    await t.press('\x1b[C', '\x1b[B', '\x1b[B', '\x1b[B');
    expect(t.frame()).toContain('▌ New one'); expect(t.frame()).not.toMatch(/line 1 /); expect(t.frame()).toMatch(/4–\d+ of/);
    await t.press('\x1b[<64;80;10M'); expect(t.frame()).toMatch(/1–\d+ of/);
    await t.press('\x1b[D', '\x1b[B'); expect(t.frame()).toContain('▌ Other');
  });

  it('a question that arrives opens, whatever tab was read', async () => {
    const r = row('q', 'Asking one', 'framing', { phase: 'framing', leadBusy: true, stage: null, lastStage: null });
    const t = screen([r]); await t.tick(); await t.press('3'); expect(t.frame()).toContain('Need of q');
    r.feature = feature('q', { phase: 'framing', driven: false, stage: null, lastStage: null, asks: [{ runId: 'r', requestId: 'q', stage: 'lead', kept: true, here: true, questions: [question] }] });
    await t.tick(); await t.tick();
    expect(t.frame()).toContain('Which library?'); expect(t.frame()).toContain('The lead needs your answer');
  });

  it('what is decided while another decision is applied is not lost, and a doubled key counts once', async () => {
    const t = screen([row('ship', 'Ready one', 'checkpoint', CP3), row('n', 'New one', 'backlog', null)]);
    let free = () => {}; const gate = new Promise<void>((r) => { free = r; }); const seen: string[] = [];
    t.host.act = async (_p, id) => { seen.push(id); if (id === 'ship') await gate; return { ok: true, message: '' }; };
    await t.tick(); await t.press('a', 'y', 'a', 'y', 'j', 't', 'y');
    expect(seen).toEqual(['ship']); free(); await t.tick(); await t.tick();
    expect(seen).toEqual(['ship', 'n']);
  });

  it('shows the stage of every ticket under way in the list, from the first step', async () => {
    const t = screen([row('v', 'New idea', 'validate', null), row('b', 'Building one', 'building', {})]); await t.tick();
    expect(t.frame()).toMatch(/━━─{12} +Ticket · to validate/); expect(t.frame()).toMatch(/━{6}─{8} +Build/);
  });

  it('the activity opens on its end and stays there, running or waiting; scrolling up holds still', async () => {
    const r = row('f', 'Framed one', 'framing', { phase: 'framing', driven: false, stage: null, lastStage: null });
    const t = screen([r]); const log = Array.from({ length: 80 }, (_, i) => ({ kind: 'text' as const, text: `said ${i + 1}.` }));
    t.host.detail = () => ({ log: [...log], stages: [], says: '', plan: null, findings: [], deferred: [], decided: [], worktree: null });
    await t.tick(); await t.tick(); expect(t.frame()).toContain('said 80.');
    log.push({ kind: 'text', text: 'said 81.' }); await t.tick(); await t.tick(); expect(t.frame()).toContain('said 81.');
    await t.press('\x1b[C', '\x1b[A', '\x1b[A'); expect(t.frame()).not.toContain('said 81.');
    log.push({ kind: 'text', text: 'said 82.' }); await t.tick(); expect(t.frame()).not.toContain('said 82.');
    await t.press('\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B'); expect(t.frame()).toContain('said 82.');
    await t.press('\x1b[D'); r.feature = feature('f', {}); await t.tick(); await t.tick(); expect(t.frame()).toContain('said 82.');
  });

  it('what is to sign off ends the activity at a checkpoint; list items hang under their text', async () => {
    const t = screen([row('s', 'Ready one', 'checkpoint', CP3)]);
    t.host.detail = () => ({ log: [{ kind: 'text', text: `- **${'word '.repeat(20)}**` }], stages: [], says: '', plan: null, deferred: [], worktree: null,
      findings: [{ severity: 'LOW', where: 'x.ts:3', problem: 'a name' }], decided: [{ question: 'Which?', chosen: 'zod' }] });
    await t.tick(); await t.tick(); const s = t.frame().replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex
    expect(s).toMatch(/· word word[\s\S]*│   word[\s\S]*Findings[\s\S]*Decided on your behalf[\s\S]*Which\? → zod/); expect(s).not.toContain('**');
  });

  it('the ticket and its title are read as Markdown, in the list and in the details', async () => {
    const r = row('m', 'Spec `mcp-manager`', 'backlog', null);
    Object.assign(r.ticket!, { need: '**Mockup** : [Page 81](https://figma.com/x)\n\n## To do\n\n* Read `.mcp.json`', criteria: ['The **list** stays `short`'], notes: '## Later\n- From *Jira*', feedback: ['Say **why**'], requester: 'Ana', pr: '#7', created: '2026-12-25' });
    const t = screen([r]); await t.tick();
    const read = () => t.frame().replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex
    const s = read(); await t.press('\x1b[C', '\x1b[6~'); const end = read();
    expect(s.match(/Spec mcp-manager/g)!.length).toBeGreaterThan(1);
    expect(s).toMatch(/Need[\s\S]*Mockup : Page 81 \(https:\/\/figma\.com\/x\)[\s\S]*│ To do[\s\S]*· Read \.mcp\.json[\s\S]*1\.  The list stays short/);
    expect(end).toMatch(/Notes ─+ │[\s\S]*│ Later[\s\S]*· From Jira[\s\S]*Feedback ─+ │[\s\S]*·  Say why[\s\S]*asked by Ana[\s\S]*PR #7/); expect(end).not.toContain('size ?');
    expect(s + end).not.toMatch(/\*\*|`|## /);
  });

  it('an epic shows its tickets, opens them, and is run after y', async () => {
    const e = row('e', 'First pilot', 'backlog', null); e.ticket!.type = 'epic';
    const a = row('a', 'Planning', 'backlog', null); a.ticket!.parent = 'e'; a.ticket!.type = 'bug'; a.ticket!.key = 'T-7';
    const d = row('d', 'Customers', 'done', { phase: 'done', driven: false }); d.ticket!.parent = 'e';
    const t = screen([e, a, d, row('o', 'Orphan', 'backlog', null)]); await t.tick();
    const plain = () => t.frame().replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex
    expect(plain()).toMatch(/▌ First pilot +1\/2[\s\S]*    Planning +bug  T-7[\s\S]*No epic[\s\S]*Orphan/);
    expect(plain()).toMatch(/1 Tickets   2 Goal/); expect(plain()).toMatch(/✓ Customers +merged/); expect(plain()).toContain('1 of 2 tickets merged.');
    await t.press('\r'); expect(t.acts).toHaveLength(0); // Enter reads it, never runs it
    await t.press('r'); expect(t.frame()).toContain('Run "First pilot"?'); await t.press('y');
    expect(t.acts).toEqual([{ id: 'e', req: { name: 'run', text: undefined } }]);
    const ls = plain().split('\n'); const y = ls.findIndex((l) => l.includes('✓ Customers')); await t.press(`\x1b[<0;${ls[y].indexOf('Customers') + 1};${y + 1}M`);
    expect(plain()).toMatch(/▌ Customers/); expect(plain()).toMatch(/app · feature · First pilot/);
  });

  it('an epic\'s line says where its run stands — running, paused, stopped, stopped by you — and r starts a stopped one again', async () => {
    const plainOf = (t: { frame: () => string }) => t.frame().replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex
    const flat = (t: { frame: () => string }) => plainOf(t).replace(/[│\s]+/g, ' ');
    const epic = (run: TuiRow['run']) => {
      const e = row('e', 'First pilot', 'backlog', null); e.ticket!.type = 'epic'; e.run = run;
      const a = row('a', 'Planning', 'backlog', null); a.ticket!.parent = 'e';
      const d = row('d', 'Customers', 'done', { phase: 'done', driven: false }); d.ticket!.parent = 'e';
      return [e, a, d];
    };
    const going = screen(epic({ state: 'running', running: true, paused: false, orchestrator: 'running' })); await going.tick();
    expect(plainOf(going)).toMatch(/▌ First pilot +● running {2}1\/2/); expect(flat(going)).toContain('The epic is running · 1 of 2 tickets merged');
    expect(flat(going)).toMatch(/p pause the run +s stop the run/);
    const held = screen(epic({ state: 'waiting', running: true, paused: true, orchestrator: 'running' })); await held.tick();
    expect(plainOf(held)).toMatch(/▌ First pilot +paused {2}1\/2/); expect(flat(held)).toContain('Its run is paused · 1 of 2 tickets merged');
    const stopped = screen(epic({ state: 'stopped', running: false, paused: false, orchestrator: 'gone' })); await stopped.tick();
    expect(plainOf(stopped)).toMatch(/▌ First pilot +○ stopped {2}1\/2/);
    expect(flat(stopped)).toContain('▌ Its run has stopped: nothing drives it, 1 ticket will not start. Press r to start it again · 1 of 2 tickets merged');
    expect(flat(stopped)).toContain('r start the run again'); expect(flat(stopped)).not.toContain('run the epic');
    await stopped.press('\r'); expect(stopped.acts).toHaveLength(0); // Enter never starts a run
    await stopped.press('r'); expect(flat(stopped)).toContain('Start this run again? Its 1 ticket not started yet starts in order. y yes n no');
    await stopped.press('y'); expect(stopped.acts).toEqual([{ id: 'e', req: { name: 'run', text: undefined } }]);
    const cancelled = screen(epic({ state: 'stopped', running: false, paused: true, orchestrator: 'cancelled' })); await cancelled.tick();
    expect(plainOf(cancelled)).toMatch(/▌ First pilot +you stopped {2}1\/2/);
    expect(flat(cancelled)).toContain('You stopped its run: 1 ticket will not start. Press r to start it again · 1 of 2 tickets merged');
    expect(flat(cancelled)).toContain('r start the run again');
    const never = screen(epic(null)); await never.tick();
    expect(plainOf(never)).toMatch(/▌ First pilot +1\/2/); expect(flat(never)).toContain('r run the epic');
  });

  it('never hides the end of a reason: whole in the banner, or whole at the end of the activity', async () => {
    const stop = (reason: string) => row('s', 'Stopped one', 'building', { phase: 'cp2', driven: false, stage: null, checkpoint: { kind: 'cp2', reason, openedAt: '' } });
    const short = screen([stop(`${'one more reason '.repeat(12)}THE END`)]); await short.tick(); await short.tick();
    expect(short.frame()).toContain('THE END'); expect(short.frame()).not.toContain('Why it stopped');
    const long = screen([stop(`${'one more reason '.repeat(50)}THE END`)]); await long.tick(); await long.tick();
    expect(long.frame()).toContain('THE END'); expect(long.frame()).toContain('…');
  });

  it('several answers are picked, then sent together', async () => {
    const ask = { runId: 'r', requestId: 'q', stage: 'lead', kept: true, here: true, questions: [{ ...question, multiSelect: true }] };
    const t = screen([row('q', 'Asking one', 'framing', { phase: 'framing', driven: false, stage: null, lastStage: null, asks: [ask] })]);
    await t.tick(); expect(t.frame()).toContain('Plan · 1 question');
    await t.press('\r', ' ', '\x1b[B', ' '); expect(t.frame()).toContain('[x] yup');
    await t.press('\r'); expect(t.acts[0].req.answers).toEqual({ 'Which library?': ['zod', 'yup'] });
  });

  it('an empty project says how to start', async () => {
    const t = screen([]); await t.tick();
    expect(t.frame()).toContain('No tickets yet');
  });
});
