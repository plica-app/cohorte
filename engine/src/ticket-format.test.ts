import { describe, expect, it } from 'vitest';
import { dependencyLoop, dependencyOrder, ticketProblems } from '../shared/ticket-format';
import { parse, serialize } from './tracker';
import type { Ticket } from '../shared/api';

describe('the canonical ticket format', () => {
  it('a developer may file a terse ticket; a proposal for CP0 must be complete', () => {
    expect(ticketProblems({ title: 'Upgrade', type: 'feature' })).toEqual([]);
    expect(ticketProblems({ title: 'Export', type: 'feature' }, { strict: true })).toEqual(expect.arrayContaining([expect.stringMatching(/criterion/), expect.stringMatching(/need/)]));
    expect(ticketProblems({ title: 'Export', type: 'feature', need: 'by hand today', criteria: ['a CSV downloads'] }, { strict: true })).toEqual([]);
    expect(ticketProblems({ title: 'Crash', type: 'bug', criteria: ['no crash'] }, { strict: true })).toEqual([expect.stringMatching(/symptom/)]);
  });
  it('an epic needs its context and no parent; tech needs no criteria', () => {
    expect(ticketProblems({ title: 'Billing', type: 'epic' })).toEqual([expect.stringMatching(/context/)]);
    expect(ticketProblems({ title: 'Billing', type: 'epic', need: 'invoices', parent: 'x' })).toEqual([expect.stringMatching(/no parent/)]);
    expect(ticketProblems({ title: 'Bump node', type: 'tech' }, { strict: true })).toEqual([]);
  });
  it('rejects bad ids, a dependency on itself, an unknown type', () => {
    expect(ticketProblems({ id: 'a', title: 't', dependsOn: ['a', 'Bad Id'] })).toHaveLength(2);
    expect(ticketProblems({ title: 't', type: 'story' as never })).toEqual([expect.stringMatching(/type must be/)]);
  });
  it('orders tickets after what they depend on, and sees a loop', () => {
    expect(dependencyOrder([{ id: 'c', dependsOn: ['b'] }, { id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }])).toEqual(['a', 'b', 'c']);
    expect(dependencyOrder([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }])).toBeNull();
  });
  it('round-trips an epic and dependencies through the note format', () => {
    const t: Ticket = { id: 'csv', title: 'CSV', type: 'feature', status: 'backlog', requester: '', priority: 'medium', size: '?', created: '2026-12-11', updated: '2026-12-11T10:00:00.000Z',
      parent: 'billing', pr: null, conversation: null, need: 'n', value: '', criteria: ['c'], outOfScope: [], notes: '', feedback: [], dependsOn: ['auth', 'export-base'] };
    expect(parse(serialize(t), 'x')).toEqual(t);
    const e: Ticket = { ...t, id: 'billing', type: 'epic', parent: null, criteria: [], dependsOn: [] };
    expect(parse(serialize(e), 'x')).toEqual(e);
  });
  // audit obsidian-block-tags-hide-ticket
  it('reads frontmatter lists written in YAML block style: the note is still a ticket, with its dependencies', () => {
    const t: Ticket = { id: 'csv', title: 'CSV', type: 'feature', status: 'backlog', requester: '', priority: 'medium', size: '?', created: '2026-12-11', updated: '2026-12-11T10:00:00.000Z',
      parent: null, pr: null, conversation: null, need: 'n', value: '', criteria: [], outOfScope: [], notes: '', feedback: [], dependsOn: ['auth-setup', 'export-base'] };
    const block = serialize(t).replace('tags: [cohorte-ticket]', 'tags:\n  - cohorte-ticket').replace('depends_on: [auth-setup, export-base]', 'depends_on:\n  - auth-setup\n  - "export-base"');
    expect(block).toContain('tags:\n  - cohorte-ticket');
    expect(parse(block, 'x')).toEqual(t);
    expect(parse(block.replace(/\n/g, '\r\n'), 'x')?.dependsOn).toEqual(['auth-setup', 'export-base']);
    // a note tagged as something else is still not a ticket, and an empty list is empty
    expect(parse(block.replace('  - cohorte-ticket', '  - meeting'), 'x')).toBeNull();
    expect(parse(serialize({ ...t, dependsOn: [] }).replace('depends_on: []', 'depends_on:'), 'x')?.dependsOn).toEqual([]);
  });
  // audit ticket-note-format-markers-in-content
  it('content holding the note format\'s own markers comes back as it was written', () => {
    const t: Ticket = { id: 'export', title: 'Export fails', type: 'bug', status: 'backlog', requester: '', priority: 'medium', size: '?', created: '2026-12-11', updated: '2026-12-11T10:00:00.000Z',
      parent: null, pr: null, conversation: null, dependsOn: [],
      need: 'The export fails.\n\n## Steps to reproduce\n1. go\n\n## Need\nreal need', value: 'v',
      criteria: ['line1\nline2', 'a list:\n- one\n- two', 'plain'], outOfScope: ['not this\n\nnor that'],
      notes: 'some\n## Value\nnot the value\n\\## already escaped', feedback: ['f1\nf2', 'f3'] };
    const note = serialize(t);
    expect(parse(note, 'x')).toEqual(t);
    expect(note.match(/^## .*$/gm)).toEqual(['## Need', '## Value', '## Acceptance criteria', '## Out of scope', '## Notes', '## Feedback']);
    expect(parse(serialize(parse(note, 'x')!), 'x')).toEqual(t);
  });
  it('a hand-edited note still reads: an unknown section goes to notes, a repeated heading continues, indented bullets are items', () => {
    const note = ['---', 'id: a', 'title: "A"', 'tags: [cohorte-ticket]', '---', '# A', '', '## Need', 'first', '', '## Ideas', 'later', '', '## Need', 'second', '',
      '## Acceptance criteria', '  - C1 — one', '  - two', '    more of two', '  3. three', 'stray text', '  not an item', ''].join('\n');
    const t = parse(note, 'x')!;
    expect(t.need).toBe('first\n\nsecond');
    expect(t.notes).toBe('### ideas\nlater');
    expect(t.criteria).toEqual(['one', 'two\nmore of two', 'three']);
  });
  it('names a dependency loop, from a ticket back to itself', () => {
    expect(dependencyLoop([{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }])).toBeNull();
    expect(dependencyLoop([{ id: 'a', dependsOn: ['c'] }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['b'] }])).toEqual(['a', 'c', 'b', 'a']);
  });
});
