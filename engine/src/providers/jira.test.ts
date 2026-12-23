import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toRemoteTicket, type RemoteTicket } from '../../shared/blocks';
import { STATUSES, Tracker } from '../tracker';
import { JIRA_AGENT, JiraProvider, pushTask, upsert, type JiraConfig, type TrackerRunner } from './jira';

const dirs: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-jira-unit-')); dirs.push(d); return d; };
const store = (): Tracker => new Tracker({ kind: 'local', dir: path.join(tmp(), 'tickets'), board: null, reason: '', projectName: null });
const remote = (v: Record<string, unknown>): RemoteTicket => toRemoteTicket(v)!;
/** What the engine said on stderr while `fn` ran. */
function saying<T>(fn: () => T): { out: T; said: string } {
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try { const out = fn(); return { out, said: spy.mock.calls.map((c) => String(c[0])).join('') }; } finally { spy.mockRestore(); }
}
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('a pull into the local store', () => {
  // audit pull-reverts-local-done
  it('a ticket the flow merged stays done when Jira still shows it open, and says so', () => {
    const tr = store();
    const t = tr.create({ title: 'Export CSV' }, { status: 'done', pr: '#12', key: 'COH-1' });
    const moved = tr.create({ title: 'Closed by hand' }, { status: 'done', key: 'COH-2' });
    const { said } = saying(() => upsert(tr, [remote({ key: 'COH-1', title: 'Export CSV', status: 'pr' }), remote({ key: 'COH-2', title: 'Closed by hand', status: 'backlog' })]));
    expect(tr.get(t.id)).toMatchObject({ status: 'done', pr: '#12' });
    expect(said).toMatch(new RegExp(`COH-1 .*merged.*ticket push ${t.id}`));
    // done with no merged PR behind it: the tracker's status is still the one a pull takes
    expect(tr.get(moved.id)?.status).toBe('backlog');
    expect(said).not.toMatch(/COH-2/);
    // and Jira may still reject what was merged
    upsert(tr, [remote({ key: 'COH-1', title: 'Export CSV', status: 'rejected' })]);
    expect(tr.get(t.id)?.status).toBe('rejected');
  });
  // audit pull-duplicates-keyless-ticket
  it('an issue labelled cohorte-<id> is the keyless local ticket of that id — no second note', () => {
    const tr = store();
    const t = tr.create({ title: 'Archive old invoices', need: 'local need' }, { status: 'validate' });
    const other = tr.create({ title: 'Something else' });
    expect(t.key).toBeUndefined();
    const pulled = upsert(tr, [
      remote({ key: 'COH-50', title: 'Archive old invoices', status: 'backlog', labels: ['team-a', 'cohorte-archive-old-invoices'] }),
      remote({ key: 'COH-51', title: 'Archive old invoices', status: 'backlog', labels: ['cohorte-archive-old-invoices'] }), // a label copied onto another issue
      remote({ key: 'COH-52', title: 'Unrelated', labels: ['cohorte-no-such-ticket'] }),
    ]);
    expect(tr.list().map((x) => x.id).sort()).toEqual(['archive-old-invoices', 'archive-old-invoices-2', 'something-else', 'unrelated']);
    expect(tr.get(t.id)).toMatchObject({ key: 'COH-50', status: 'validate' });
    expect(tr.get('archive-old-invoices-2')?.key).toBe('COH-51');
    expect(tr.get(other.id)?.key).toBeUndefined();
    expect(pulled.map((x) => x.key)).toEqual(['COH-50', 'COH-51', 'COH-52']);
  });
  // audit pull-drops-local-links
  it('local links to tickets Jira does not know yet survive; the links Jira holds replace the others', () => {
    const tr = store();
    const epic = tr.create({ title: 'Epic E', type: 'epic', need: 'goal' });
    const b = tr.create({ title: 'B' });
    const c = tr.create({ title: 'C' }, { key: 'COH-11' });
    const d = tr.create({ title: 'D' }, { key: 'COH-12' });
    const a = tr.create({ title: 'A', parent: epic.id, dependsOn: [b.id, c.id, 'gone'] }, { key: 'COH-10' });
    upsert(tr, [remote({ key: 'COH-10', title: 'A', parent: null, dependsOn: ['COH-12'] })]);
    // b has no key (never sent): kept. c has one and Jira no longer links it: dropped. d: what Jira links.
    expect(tr.get(a.id)).toMatchObject({ parent: epic.id, dependsOn: [d.id, b.id] });
    // once the epic is in Jira, what Jira says of the parent is the truth again
    tr.update(epic.id, { key: 'COH-9' });
    upsert(tr, [remote({ key: 'COH-10', title: 'A', parent: null, dependsOn: [] })]);
    expect(tr.get(a.id)).toMatchObject({ parent: null, dependsOn: [b.id] });
  });
  // audit JIRA-EPIC-NEEDS-NEED
  it('an epic with no description is pulled, and its tickets are under it; a ticket the format refuses is still skipped', () => {
    const tr = store();
    const { out, said } = saying(() => upsert(tr, [
      remote({ key: 'COH-4', title: 'Send invoices', parent: 'COH-3' }),
      remote({ key: 'COH-3', title: 'Billing', type: 'epic', need: '' }),
      { ...remote({ key: 'COH-5', title: 'x' }), title: 'y'.repeat(201) },
    ]));
    expect(said).toMatch(/COH-5 skipped — the title is longer/);
    expect(said).not.toMatch(/COH-3/);
    expect(out.map((t) => t.key)).toEqual(['COH-3', 'COH-4']);
    expect(tr.get('billing')).toMatchObject({ type: 'epic', key: 'COH-3', need: '' });
    expect(tr.get('send-invoices')?.parent).toBe('billing');
    expect(tr.list()).toHaveLength(2);
  });
});

/** A provider on a temp store and a temp Claude profile holding the agent sheet; `run` stands for the session. */
function provider(cfg: JiraConfig, run?: TrackerRunner, timeoutMs?: number): { pv: JiraProvider; tr: Tracker } {
  const globalDir = tmp();
  fs.mkdirSync(path.join(globalDir, 'agents'));
  fs.writeFileSync(path.join(globalDir, 'agents', `${JIRA_AGENT}.md`), '---\nname: x\n---\nthe sheet');
  const tr = store();
  return { pv: new JiraProvider(tr, cfg, { globalDir, cwd: globalDir, run, timeoutMs }), tr };
}

describe('a push to Jira', () => {
  // audit JIRA-PUSH-STATUS-ENUM
  it('only asks for a status the agent sheet has a transition for', () => {
    const tr = store();
    const t = tr.create({ title: 'Export CSV' });
    const sent = (status: (typeof STATUSES)[number]): string => JSON.parse(pushTask({ project: 'COH' }, { ...t, status }, { parent: null, blockedBy: [] }).split('```json\n')[1].split('\n```')[0]).status;
    expect(STATUSES.map(sent)).toEqual(['backlog', 'backlog', 'backlog', 'building', 'building', 'building', 'pr', 'done', 'rejected']);
    // the sheet's own list: every status sent is one it names a transition for
    const sheet = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'core', 'agents', `${JIRA_AGENT}.md`), 'utf8');
    for (const s of new Set(STATUSES.map(sent))) expect(sheet).toMatch(new RegExp(`\\b${s} → `));
  });
  // audit JIRA-MCP-SCALAR-CRASH
  it('tickets.jira.mcp written as one name, a list, or left out: the session is allowed that server', async () => {
    const allowedWith = async (mcp: unknown): Promise<string[]> => {
      let allowed: string[] = [];
      const { pv, tr } = provider({ project: 'COH', mcp: mcp as string[] }, async (_task, _system, o) => { allowed = o.allowed; return { text: '```cohorte-ticket-key\n{"key":"COH-1"}\n```' }; });
      expect(await pv.push(tr.create({ title: 'T' }))).toEqual({ key: 'COH-1' });
      return allowed;
    };
    expect(await allowedWith('atlassian-eu')).toEqual(['mcp__atlassian-eu']);
    expect(await allowedWith(['a', ' b ', '', 3])).toEqual(['mcp__a', 'mcp__b']);
    for (const none of [undefined, null, '', [], {}]) expect(await allowedWith(none)).toEqual(['mcp__atlassian', 'mcp__claude_ai_Atlassian', 'mcp__atlassian-remote']);
  });
});
