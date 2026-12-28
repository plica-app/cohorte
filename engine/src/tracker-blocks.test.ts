import { describe, expect, it } from 'vitest';
import { lastOf, proposalsOf, stripBlocks, ticketKeyOf, toPlan, toRemoteTicket, trackerFailureOf, trackerReplyOf, type RemoteTicket } from '../shared/blocks';

const remoteTicketsOf = (text: string): RemoteTicket[] | null => trackerReplyOf(text)?.entries.map(toRemoteTicket).filter((t): t is RemoteTicket => !!t) ?? null;
const fence = (kind: string, body: string): string => '```' + kind + '\n' + body + '\n```';

describe('the tracker agent blocks', () => {
  it('reads a cohorte-tickets array, normalising and dropping what is not a ticket', () => {
    const text = 'Read them.\n' + fence('cohorte-tickets', JSON.stringify([
      { key: 'coh-4', title: ' Send invoices ', type: 'story', status: 'In Progress', parent: 'COH-3', dependsOn: ['COH-5', 'nope', 'COH-4', 'COH-5'], criteria: ['a', '', 3] },
      { key: 'COH-3', title: 'Billing', type: 'epic', need: 'by hand', parent: 'COH-3' },
      { title: 'no key' }, { key: 'COH-6' }, 'junk', null,
    ]));
    const ts = remoteTicketsOf(text)!;
    expect(ts.map((t) => t.key)).toEqual(['COH-4', 'COH-3']);
    expect(ts[0]).toMatchObject({ title: 'Send invoices', type: 'feature', status: 'backlog', parent: 'COH-3', dependsOn: ['COH-5'], criteria: ['a'] });
    expect(ts[1].parent).toBeNull(); // not its own parent
  });
  it('is total: no block, broken JSON, a non-array → null; the last array wins', () => {
    expect(remoteTicketsOf('nothing here')).toBeNull();
    expect(remoteTicketsOf(fence('cohorte-tickets', '[{oops'))).toBeNull();
    expect(remoteTicketsOf(fence('cohorte-tickets', '{"key":"COH-1"}'))).toBeNull();
    expect(remoteTicketsOf(fence('cohorte-tickets', '[]'))).toEqual([]);
    expect(remoteTicketsOf(fence('cohorte-tickets', '[{"key":"A-1","title":"x"}]') + fence('cohorte-tickets', '[{"key":"B-2","title":"y"}]'))!.map((t) => t.key)).toEqual(['B-2']);
    expect(toRemoteTicket(undefined)).toBeNull();
    expect(remoteTicketsOf(undefined as unknown as string)).toBeNull();
  });
  it('reads the headings a reply names, with its tickets', () => {
    expect(trackerReplyOf(fence('cohorte-tickets', '{"sections":{"need":["Why"],"value":"Gain","x":3},"tickets":[{"key":"COH-1"},null]}'))).toEqual({ entries: [{ key: 'COH-1' }], sections: { need: ['Why'], value: ['Gain'], x: [] } });
    expect(trackerReplyOf(fence('cohorte-tickets', '[{"key":"COH-1"}]'))).toEqual({ entries: [{ key: 'COH-1' }], sections: {} });
  });
  it('reads the key of a push, the last valid one', () => {
    expect(ticketKeyOf(fence('cohorte-ticket-key', '{"key":"COH-12"}'))).toBe('COH-12');
    expect(ticketKeyOf(fence('cohorte-ticket-key', '{"key":"COH-12"}') + fence('cohorte-ticket-key', '{"key":"made up"}'))).toBe('COH-12');
    expect(ticketKeyOf(fence('cohorte-ticket-key', '{"key":12}'))).toBeNull();
    expect(ticketKeyOf('COH-12')).toBeNull();
  });
  it('reads a failure', () => {
    expect(trackerFailureOf(fence('cohorte-tracker-error', '{"error":"not-connected","message":"no tools"}'))).toEqual({ error: 'not-connected', message: 'no tools' });
    expect(trackerFailureOf(fence('cohorte-tracker-error', '{}'))).toEqual({ error: 'failed', message: '' });
    expect(trackerFailureOf(fence('cohorte-ticket-key', '{"key":"COH-1"}'))).toBeNull();
  });
});

// audit fenced-block-cut-at-inner-backticks: the JSON of a block may quote a code fence
describe('a block whose JSON holds a code fence', () => {
  const snippet = 'POST /export\n```ts\nexport const x = 1;\n```\nthen done';
  it('the revised plan is read whole — not the older one', () => {
    const v1 = fence('cohorte-plan', JSON.stringify({ summary: 'v1' }));
    const v2 = fence('cohorte-plan', JSON.stringify({ summary: 'v2', contract: snippet }));
    expect(lastOf([v1, v2], 'cohorte-plan', toPlan)).toMatchObject({ summary: 'v2', contract: snippet });
    expect(lastOf([fence('cohorte-plan', JSON.stringify({ summary: 'v2', contract: snippet }, null, 2))], 'cohorte-plan', toPlan)?.contract).toBe(snippet);
  });
  it('a pull is not lost to one issue that quotes a fence', () => {
    const ts = remoteTicketsOf(fence('cohorte-tickets', JSON.stringify([{ key: 'COH-1', title: 'a', need: 'see ```code``` here' }, { key: 'COH-2', title: 'b', notes: snippet }])));
    expect(ts?.map((t) => t.key)).toEqual(['COH-1', 'COH-2']);
    expect(ts?.[1].notes).toBe(snippet);
  });
  it('a PO ticket quoting a trace is filed, and the chat text keeps none of its JSON', () => {
    const text = 'Here it is.\n' + fence('cohorte-ticket', JSON.stringify({ title: 'Export fails', need: 'It says\n```\nerr\n```' })) + '\nOk?';
    expect(proposalsOf([text])).toMatchObject([{ title: 'Export fails', need: 'It says\n```\nerr\n```' }]);
    expect(stripBlocks(text)).toBe('Here it is.\n\nOk?');
  });
  it('a block that never parses still ends at its first fence, and the next one is read', () => {
    const text = fence('cohorte-plan', '{oops') + '\nbetween\n' + fence('cohorte-plan', '{"summary":"ok"}');
    expect(lastOf([text], 'cohorte-plan', toPlan)?.summary).toBe('ok');
    expect(stripBlocks(text)).toBe('between');
    expect(stripBlocks('before\n```cohorte-plan\n{"summary":"never closed"')).toContain('never closed');
  });
});
