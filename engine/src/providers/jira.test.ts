import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toRemoteTicket, type RemoteTicket } from '../../shared/blocks';
import { STATUSES, Tracker } from '../tracker';
import { JIRA_AGENT, JiraProvider, pushTask, upsert, type JiraConfig, type TrackerRunner } from './jira';

const { standIn } = require('../../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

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
  it('a ticket the flow never took follows Jira; one it works on, or that waits for a person, keeps its status', () => {
    const tr = store();
    const at = (title: string, status: (typeof STATUSES)[number], key: string) => tr.create({ title }, { status, key }).id;
    const [never, taken, waits] = [at('Never taken', 'building', 'COH-1'), at('Taken', 'building', 'COH-2'), at('Waits', 'validate', 'COH-3')];
    const inJira = (status: string) => [['COH-1', 'Never taken'], ['COH-2', 'Taken'], ['COH-3', 'Waits']].map(([key, title]) => remote({ key, title, status }));
    const now = () => [never, taken, waits].map((id) => tr.get(id)?.status);
    upsert(tr, inJira('backlog'), (id) => id === taken);
    expect(now()).toEqual(['backlog', 'building', 'validate']);
    upsert(tr, inJira('done'), (id) => id === taken);
    expect(now()).toEqual(['done', 'done', 'done']);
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

describe('a pull of the whole project', () => {
  const block = (tickets: unknown[]) => '```cohorte-tickets\n' + JSON.stringify({ tickets }) + '\n```';
  // seven tickets closed in Jira by hand stayed "building" here for good: "not Done" never lists them
  it('asks for the tickets still open here among the closed ones, and closes them', async () => {
    let asked = '';
    const { pv, tr } = provider({ project: 'COH' }, async (task) => { asked = task; return { text: block([{ key: 'COH-9', title: 'Nine', need: '', status: 'done' }, { key: 'COH-10', title: 'Ten', need: '' }]) }; });
    const nine = tr.create({ title: 'Nine' }, { status: 'building', key: 'COH-9' });
    tr.create({ title: 'Ten' }, { status: 'backlog', key: 'COH-10' });
    tr.create({ title: 'Merged' }, { status: 'done', key: 'COH-1' });
    tr.create({ title: 'Refused' }, { status: 'rejected', key: 'COH-2' });
    tr.create({ title: 'No key yet' });
    tr.create({ title: 'Of another project' }, { key: 'ORB-4' });
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try { await pv.pull({}); expect(said).not.toHaveBeenCalled(); } finally { said.mockRestore(); }
    expect(asked).toMatch(/statusCategory = Done AND key in \(COH-9, COH-10\)\./);
    expect(tr.get(nine.id)?.status).toBe('done');
    await pv.pull({ epic: 'COH-3' });
    expect(asked).not.toMatch(/key in/); // an epic's pull reads its closed tickets already
  });
  it('a key found neither open nor closed is named, its ticket left as it is; nothing open here, nothing more is asked', async () => {
    let asked = '';
    const { pv, tr } = provider({ project: 'COH' }, async (task) => { asked = task; return { text: block([]) }; });
    await pv.pull({});
    expect(asked).not.toMatch(/key in/);
    const t = tr.create({ title: 'Deleted there' }, { status: 'building', key: 'COH-9' });
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try { await pv.pull({}); expect(said.mock.calls.join('')).toMatch(/neither open nor closed in Jira — left as they are: COH-9\n/); } finally { said.mockRestore(); }
    expect(tr.get(t.id)?.status).toBe('building');
  });
});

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

// audit T10-jira-session-failures: "a mirror never silently succeeds" — the real runner against a stand-in `claude`
// that fails the ways a session does. Each time the store must be as it was.
describe('a Jira session that fails', () => {
  const tickets = '```cohorte-tickets\n' + JSON.stringify([{ key: 'COH-1', title: 'Overwritten', need: '', status: 'done' }, { key: 'COH-2', title: 'New', need: '' }]) + '\n```';
  /** A `claude` that prints `result` as its JSON result (or `raw` as-is), then exits with `code` — or never answers. */
  function session(mode: { result?: string; raw?: string; before?: unknown[]; isError?: boolean; code?: number; hang?: boolean; stderr?: string }, timeoutMs?: number): { pv: JiraProvider; tr: Tracker; before: string } {
    const bin = standIn(tmp(), 'claude', `const m = ${JSON.stringify(mode)};
process.stdin.resume();
process.stdin.on('end', () => {
  if (m.hang) { setTimeout(() => {}, 60000); return; }
  if (m.stderr) process.stderr.write(m.stderr);
  process.stdout.write(m.raw !== undefined ? m.raw : (m.before || []).map((x) => JSON.stringify(x) + '\\n').join('') + JSON.stringify({ type: 'result', is_error: !!m.isError, result: m.result }), () => process.exit(m.code || 0));
});
`);
    vi.stubEnv('COHORTE_CLAUDE_BIN', bin);
    const { pv, tr } = provider({ project: 'COH' }, undefined, timeoutMs);
    tr.create({ title: 'Kept as it is' }, { key: 'COH-1', status: 'backlog' });
    return { pv, tr, before: JSON.stringify(tr.list()) };
  }
  afterEach(() => { vi.unstubAllEnvs(); });

  it('the stand-in answers like a session: a healthy pull is written', async () => {
    const { pv, tr } = session({ result: tickets });
    expect((await pv.pull({})).pulled.map((t) => t.key)).toEqual(['COH-1', 'COH-2']);
    expect(tr.list()).toHaveLength(2);
  });
  it('a session that crashed after printing a tickets block is not a pull', async () => {
    const { pv, tr, before } = session({ result: tickets, code: 1, stderr: 'warming up\nAPI Error: overloaded\n' });
    await expect(pv.pull({})).rejects.toThrow(/the Jira session failed \(exit 1\): API Error: overloaded/);
    expect(JSON.stringify(tr.list())).toBe(before);
    // the same with plain text on stdout (a session killed before its JSON result)
    const plain = session({ raw: tickets, code: 137 });
    await expect(plain.pv.pull({})).rejects.toThrow(/the Jira session failed \(exit 137\)/);
    expect(JSON.stringify(plain.tr.list())).toBe(plain.before);
  });
  it('is_error with exit 0 (a usage limit) is a failure too, for a pull and for a push', async () => {
    const { pv, tr, before } = session({ result: tickets, isError: true });
    await expect(pv.pull({})).rejects.toThrow(/the Jira session failed \(exit 0\)/);
    expect(JSON.stringify(tr.list())).toBe(before);
    const push = session({ result: '```cohorte-ticket-key\n{"key":"COH-9"}\n```', isError: true });
    await expect(push.pv.push(push.tr.list()[0])).rejects.toThrow(/the Jira session failed/);
  });
  it('a session that never answers is killed at the timeout, and says nothing changed', async () => {
    const { pv, tr, before } = session({ hang: true }, 1000);
    const at = Date.now();
    await expect(pv.pull({})).rejects.toThrow(/took longer than 1s — nothing was changed locally/);
    expect(Date.now() - at).toBeLessThan(20000);
    expect(JSON.stringify(tr.list())).toBe(before);
  });
  it('COHORTE_TRACKER_TIMEOUT_MS sets that timeout', async () => {
    vi.stubEnv('COHORTE_TRACKER_TIMEOUT_MS', '2000');
    const { pv } = session({ hang: true });
    await expect(pv.pull({})).rejects.toThrow(/took longer than 2s/);
  });
  it('a failed session that says why (an error block) keeps its reason, whatever its exit code', async () => {
    const { pv, tr, before } = session({ result: '```cohorte-tracker-error\n{"error":"not-connected","message":"no tools"}\n```', code: 1, isError: true });
    await expect(pv.pull({})).rejects.toThrow(/Atlassian MCP server is not connected.*\(no tools\)/);
    const other = session({ result: '```cohorte-tracker-error\n{"error":"forbidden","message":"no access to COH"}\n```' });
    await expect(other.pv.pull({})).rejects.toThrow(/^Jira: forbidden — no access to COH$/);
    expect(JSON.stringify(tr.list())).toBe(before);
  });
  it('a session that ends well with no block is said, for a pull and for a push', async () => {
    const { pv, tr, before } = session({ result: 'I read 3 issues.' });
    await expect(pv.pull({})).rejects.toThrow(/gave no ```cohorte-tickets``` block — nothing was pulled/);
    await expect(pv.push(tr.list()[0])).rejects.toThrow(/gave no ```cohorte-ticket-key``` block — COH-1 may not be updated/);
    expect(JSON.stringify(tr.list())).toBe(before);
  });
  it('a claude that cannot be started is said', async () => {
    const { pv } = session({ result: tickets });
    vi.stubEnv('COHORTE_CLAUDE_BIN', path.join(tmp(), 'no-such-claude'));
    await expect(pv.pull({})).rejects.toThrow(/could not start .*no-such-claude/);
  });
  it('one entry that is no ticket among three: the two others are pulled, that one is absent', async () => {
    // (a ticket the canonical format refuses once read is upsert's skip, pinned above with JIRA-EPIC-NEEDS-NEED)
    const three = '```cohorte-tickets\n' + JSON.stringify([{ key: 'COH-2', title: 'Two', need: '' }, { key: 'COH-4', title: '', need: '' }, { key: 'COH-3', title: 'Three', type: 'epic', need: 'goal' }]) + '\n```';
    const { pv, tr } = session({ result: three });
    expect((await pv.pull({})).pulled.map((t) => t.key)).toEqual(['COH-3', 'COH-2']);
    expect(tr.list().map((t) => t.key).sort()).toEqual(['COH-1', 'COH-2', 'COH-3']);
  });

  // PLIC, 68 open issues: copying their texts took the session more than its five minutes
  const answer = (issues: unknown[]) => ({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: JSON.stringify({ data: { issues } }) }] }] } });
  const entries = (tickets: unknown[]) => '```cohorte-tickets\n' + JSON.stringify({ tickets }) + '\n```';
  it("the texts come from Jira's answers, whole and exact; the reply only classifies", async () => {
    const need = `Écrit « à la main » ${'é'.repeat(9000)} fin`;
    const { pv, tr } = session({
      before: [{ type: 'system', subtype: 'init' }, answer([{ key: 'COH-1', fields: { summary: 'Un', description: `## Besoin\n\n${need}\n\n## Critères d'acceptation\n\n1. un\n2. deux`, labels: ['x'] } }]), answer([{ key: 'COH-2', fields: { summary: 'Deux', description: null } }])],
      result: entries([{ key: 'COH-1', type: 'tech', dependsOn: ['COH-2'] }, { key: 'COH-2' }]),
    });
    await pv.pull({});
    const [one, two] = ['COH-1', 'COH-2'].map((k) => tr.list().find((t) => t.key === k)!);
    expect(one).toMatchObject({ title: 'Un', type: 'tech', need, criteria: ['un', 'deux'], dependsOn: [two.id] });
    expect(two).toMatchObject({ title: 'Deux', need: '' });
  });
  it('an issue whose text did not come through is left as it is and named; none at all is a failure', async () => {
    const said: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((x) => { said.push(String(x)); return true; });
    try {
      const { pv, tr } = session({ before: [answer([{ key: 'COH-2', fields: { summary: 'Deux', description: 'text' } }, { key: 'COH-7', fields: { summary: 'Sept', description: 'text' } }])], result: entries([{ key: 'COH-1' }, { key: 'COH-2' }]) });
      const kept = JSON.stringify(tr.list()[0]);
      expect((await pv.pull({})).pulled.map((t) => t.key)).toEqual(['COH-2']);
      expect(JSON.stringify(tr.list().find((t) => t.key === 'COH-1'))).toBe(kept);
      expect(said.join('')).toMatch(/not pulled, their text did not come through — pull again: COH-1\n/);
      expect(said.join('')).toMatch(/left out by the session.*: COH-7\n/);
    } finally { spy.mockRestore(); }
    const none = session({ result: entries([{ key: 'COH-1' }]) });
    await expect(none.pv.pull({})).rejects.toThrow(/read none of the 1 issue\(s\)/);
    expect(JSON.stringify(none.tr.list())).toBe(none.before);
  });
});
