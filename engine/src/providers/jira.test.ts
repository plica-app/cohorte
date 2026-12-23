import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toRemoteTicket, type RemoteTicket } from '../../shared/blocks';
import { Tracker } from '../tracker';
import { upsert } from './jira';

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
});
