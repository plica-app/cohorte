import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'ink-testing-library';
import { App, type ActionRequest, type Exit, type Host, type Outcome } from './app';
import type { Snapshot, TuiFeature, TuiRow } from './model';

const feature = (id: string, o: Partial<TuiFeature>): TuiFeature => ({ id, title: id, phase: 'autopilot', checkpoint: null, costUsd: 1.5, error: null, warning: null, stage: 'build', model: null, since: null,
  driven: true, lost: false, pausing: null, asks: [], permission: null, pr: null, pendingStage: null, sessionLead: false, leadBusy: false, ...o });
const row = (id: string, title: string, status: string, f: Partial<TuiFeature> | null): TuiRow => ({ projectId: 'p', project: 'app', id, feature: f && feature(id, f),
  ticket: { id, title, type: 'feature', status, requester: '', priority: 'medium', size: 'S', created: '', updated: '', parent: null, pr: null, conversation: null, need: `Need of ${id}`, value: '', criteria: ['it works'], outOfScope: [], notes: '', feedback: [], dependsOn: [] } as TuiRow['ticket'] });
const question = { question: 'Which library?', header: '', multiSelect: false, options: [{ label: 'zod', description: '' }, { label: 'yup', description: '' }] };

function screen(rows: TuiRow[], act: (id: string, r: ActionRequest) => Outcome = () => ({ ok: true, message: 'Done it' })) {
  const s: Snapshot = { rows, projects: [{ id: 'p', name: 'app', root: '/app' }], errors: [], notice: null };
  const acts: { id: string; req: ActionRequest }[] = [];
  const exits: Exit[] = [];
  const host: Host = {
    version: '9.9.9', snapshot: vi.fn(() => ({ ...s })),
    detail: () => ({ log: [{ kind: 'text', text: 'writing \x1b[2Jthe test' }], stages: [{ stage: 'build', status: 'running', costUsd: null, verdict: null, note: '' }], plan: null, findings: [], deferred: [], decided: [], worktree: '/wt' }),
    act: async (_p, id, req) => { acts.push({ id, req }); return act(id, req); },
    pull: async () => ({ ok: true, message: '3 tickets pulled' }),
  };
  const app = render(<App host={host} onExit={(e) => exits.push(e)} everyMs={30} />);
  const tick = () => new Promise((r) => setTimeout(r, 60));
  const press = async (...keys: string[]) => { for (const k of keys) { app.stdin.write(k); await tick(); } };
  return { app, acts, exits, host, press, tick, frame: () => app.lastFrame() || '' };
}
afterEach(() => cleanup());

const CP3 = { phase: 'cp3' as const, driven: false, stage: null, checkpoint: { kind: 'cp3' as const, reason: 'clean', openedAt: '' } };

describe('the screen', () => {
  it('shows what waits first, with its details, and draws no escape sequence of a log', async () => {
    const t = screen([row('run', 'Running one', 'building', {}), row('ship', 'Ready one', 'checkpoint', CP3)]);
    await t.tick();
    expect(t.frame()).toMatch(/Waiting on you[\s\S]*› Ready one[\s\S]*Running[\s\S]*Running one/);
    expect(t.frame()).toContain('CP3 · clean');
    expect(t.frame()).toContain('1 waiting on you');
    expect(t.frame()).toContain('writing the test');
    expect(t.frame()).not.toContain('\x1b[2J');
  });

  it('ships only after y', async () => {
    const t = screen([row('ship', 'Ready one', 'checkpoint', CP3)]);
    await t.tick(); await t.press('a');
    expect(t.frame()).toContain('Ship "Ready one"?');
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
    expect(t.frame()).toContain('1/2 Which library?');
    await t.press('2', '\r'); expect(t.acts).toHaveLength(0);
    await t.press('because', '\r');
    expect(t.acts[0].req.answers).toEqual({ 'Which library?': 'yup', 'And why?': 'because' });
  });

  it('a failed action says so and the screen goes on', async () => {
    const t = screen([row('n', 'New one', 'backlog', null)], () => { throw new Error('being driven by another process'); });
    await t.tick(); await t.press('t', 'y');
    expect(t.frame()).toContain('being driven by another process');
    await t.press('3'); expect(t.frame()).toContain('Need of n');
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
    expect(t.frame()).toContain('› Beta');
    b.feature = feature('b', {}); await t.tick(); await t.tick();
    expect(t.frame()).toMatch(/Running[\s\S]*› Beta[\s\S]*Alpha/);
    await t.press('u'); expect(t.frame()).toContain('3 tickets pulled');
    await t.press('g'); expect(t.host.snapshot).toHaveBeenLastCalledWith(true); expect(t.frame()).toContain('all projects');
    await t.press('q'); expect(t.exits).toEqual([{}]);
  });

  it('an empty project says how to start', async () => {
    const t = screen([]); await t.tick();
    expect(t.frame()).toContain('No tickets yet');
  });
});
