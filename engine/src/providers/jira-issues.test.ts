import { describe, expect, it } from 'vitest';
import { parse, serialize } from '../tracker';
import { issuesIn, itemsOf, sectionsOf, ticketsOf } from './jira-issues';

const result = (text: string, whole?: unknown) => ({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text }] }] }, ...(whole === undefined ? {} : { tool_use_result: whole }) });

describe('the issues in a session\'s stream', () => {
  const issue = { key: 'coh-4', fields: { summary: ' Send ', description: 'd', labels: ['a', 3], comment: { total: 2 }, parent: { key: 'COH-3', fields: { summary: 'Billing' } }, issuelinks: [{ inwardIssue: { key: 'COH-5', fields: { summary: 'PDF' } } }] } };
  const read = { key: 'COH-4', title: 'Send', description: 'd', labels: ['a'], comments: 2 };
  it('reads a search and a single issue; a parent or a link is not an issue that was read', () => {
    expect(issuesIn(result(JSON.stringify({ data: { issues: [issue] } })))).toEqual([read]);
    expect(issuesIn(result(JSON.stringify(issue)))).toEqual([read]);
    expect(issuesIn(result(JSON.stringify({ issues: [{ key: 'COH-4', summary: 'Send', description: null }] })))).toEqual([{ key: 'COH-4', title: 'Send', description: '' }]);
  });
  it('takes the whole answer when the model only saw a preview of it', () => {
    const whole = { content: [{ type: 'text', text: JSON.stringify({ issues: [issue] }) }] };
    expect(issuesIn(result('<persisted-output>\nOutput too large', whole))).toEqual([read]);
  });
  it('is total: an error, a cut answer, another event → nothing', () => {
    for (const e of [null, 3, {}, { type: 'assistant' }, { type: 'user' }, result('Error: exceeds'), result('{"issues":[{"key":"COH-4"'), result('[1,null]', 'text')]) expect(issuesIn(e)).toEqual([]);
  });
});

describe('a description cut at its headings', () => {
  it('French or English headings, bold ones too; sub-headings stay in their section', () => {
    expect(sectionsOf("## Besoin\n\nUn.\n\n### Détail\nplus\n\n## Valeur\n\nV\n\n## Critères d’acceptation\n\n1. a\n2. b\n\n## Hors périmètre\n\n* c\n\n## Notes\n\n### Sources\ns"))
      .toEqual({ need: 'Un.\n\n### Détail\nplus', value: 'V', criteria: ['a', 'b'], outOfScope: ['c'], notes: '### Sources\ns' });
    expect(sectionsOf('**Need**\nn\n\n**Acceptance criteria:**\n1. a\n\n**Out of scope**\n- b')).toMatchObject({ need: 'n', criteria: ['a'], outOfScope: ['b'], notes: '' });
  });
  it('headings the session names, in any alphabet', () => {
    expect(sectionsOf('## 背景\n\nn\n\n## Why it pays\n\nv', { need: ['背景'], value: ['why it pays'] })).toMatchObject({ need: 'n', value: 'v' });
  });
  it('no Need: the text above the first section is the need', () => {
    expect(sectionsOf('Just a line.\n\n**bold** start')).toMatchObject({ need: 'Just a line.\n\n**bold** start', notes: '' });
    expect(sectionsOf('# Title\nIntro\n\n## Notes\nn')).toMatchObject({ need: '# Title\nIntro', notes: 'n' });
    expect(sectionsOf('')).toEqual({ need: '', value: '', criteria: [], outOfScope: [], notes: '' });
  });
  it('nothing is dropped: an unknown section and a lead go to the notes; a heading in a code fence is text', () => {
    expect(sectionsOf('Lead\n\n## Need\nn\n```\n## Value\n```\n\n## Risks\nr\n\n## Value\nv')).toMatchObject({ need: 'n\n```\n## Value\n```', value: 'v', notes: 'Lead\n\n## Risks\nr' });
    expect(sectionsOf('# Title\n\n## Need\nn').notes).toBe('');
  });
  it('list items keep what is under them, through the local note and back', () => {
    const items = itemsOf('1. one\n   more\n   * sub\n2. two\n\n   para\n- [ ] three');
    expect(items).toEqual(['one\nmore\n* sub', 'two\npara', 'three']);
    expect(itemsOf('First.\nstill\n\nSecond.')).toEqual(['First.\nstill', 'Second.']);
    // a box typed as text comes escaped from Jira
    expect(itemsOf('* \\[ \\] The page lists the servers.\n* \\[x\\] `config` is filtered.\n* \\[draft\\] kept')).toEqual(['The page lists the servers.', '`config` is filtered.', '\\[draft\\] kept']);
    const t = { ...parse('---\nid: a\ntitle: A\n---\n', 'a')!, criteria: items, outOfScope: items };
    expect(parse(serialize(t), 'a')).toMatchObject({ criteria: items, outOfScope: items });
  });
});

describe('a reply completed with what was read', () => {
  const of = (entries: Record<string, unknown>[], issues: Parameters<typeof ticketsOf>[1]) => ticketsOf({ entries, sections: {} }, issues);
  it('two answers for one issue complete each other', () => {
    expect(of([{ key: 'COH-1', comments: 9 }], [{ key: 'COH-1', title: 'a', description: 'n', comments: 1 }, { key: 'COH-1' }]).tickets).toMatchObject([{ title: 'a', need: 'n', comments: 1 }]);
  });
  it('an issue read without its description is unread, unless the session says it has none or writes its text', () => {
    const half = [{ key: 'COH-1', title: 'a' }];
    expect(of([{ key: 'COH-1' }], half)).toEqual({ tickets: [], unread: ['COH-1'], unlisted: [] });
    expect(of([{ key: 'COH-1', noDescription: true }], half).tickets).toMatchObject([{ title: 'a', need: '' }]);
    expect(of([{ key: 'COH-1', title: 'b', need: 'n' }], half).tickets).toMatchObject([{ title: 'b', need: 'n' }]);
  });
  it('the cohorte-rejected label counts as read in Jira', () => {
    expect(of([{ key: 'COH-1', status: 'done' }], [{ key: 'COH-1', title: 'a', description: '', labels: ['cohorte-rejected'] }]).tickets[0].status).toBe('rejected');
  });
});
