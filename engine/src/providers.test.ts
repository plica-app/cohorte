// Which ticket provider a project uses: its profile's `tickets` block, wherever the profile is read from.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { providerConfig } from './providers';

const dirs: string[] = [];
const project = (files: Record<string, string>): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-provider-')); dirs.push(d);
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), text); }
  return d;
};
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const PIPELINE = '# Pipeline\n\n```yaml pipeline-profile\nname: shop\ntickets:\n  provider: jira\n  jira:\n    project: COH\n    site: acme.atlassian.net\n```\n\n## Conventions\n';

describe('providerConfig', () => {
  it('reads tickets from .claude/profile.json', () => {
    expect(providerConfig(project({ '.claude/profile.json': JSON.stringify({ tickets: { provider: 'jira', jira: { project: 'ABC' } } }) }))).toEqual({ provider: 'jira', jira: { project: 'ABC' } });
    expect(providerConfig(project({ '.claude/profile.json': JSON.stringify({ name: 'x' }) }))).toEqual({ provider: 'markdown', jira: undefined });
  });
  // audit TICKETS-PROVIDER-NO-PIPELINE-FALLBACK
  it('a Jira project with no profile.json yet is still a Jira project: PIPELINE.md is read, like the rest of the profile', () => {
    expect(providerConfig(project({ 'PIPELINE.md': PIPELINE }))).toEqual({ provider: 'jira', jira: { project: 'COH', site: 'acme.atlassian.net' } });
    // an unreadable cache is no cache
    expect(providerConfig(project({ 'PIPELINE.md': PIPELINE, '.claude/profile.json': '{ "tickets": ' })).provider).toBe('jira');
    // the cache, when there, is what is read (sync wrote it from PIPELINE.md)
    expect(providerConfig(project({ 'PIPELINE.md': PIPELINE, '.claude/profile.json': JSON.stringify({ tickets: { provider: 'markdown' } }) })).provider).toBe('markdown');
  });
  it('no profile at all: Markdown, the local store is the tracker', () => {
    expect(providerConfig(project({}))).toEqual({ provider: 'markdown', jira: undefined });
    expect(providerConfig(project({ 'PIPELINE.md': '# no block\n' }))).toEqual({ provider: 'markdown', jira: undefined });
  });
});
