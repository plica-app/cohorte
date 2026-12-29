// The open PRs the screen shows, looked at while it is open: their checks as they are now, and — once they are red —
// the first errors of the failing jobs, each log read once. Nothing here writes: the record of the flow stays what
// `cohorte autopilot` (or the epic's run) reads by itself; this is only what is drawn.

import type { PullInfo } from '../shared/api';
import type { RedCheck } from '../shared/decide';
import { errorLines, jobName } from './prred';
import type { FailedCheck } from './prchecks';

export interface PullSeen { pull: PullInfo; failed: RedCheck[]; reading: boolean }
export interface PrReader {
  pullRead(root: string, branch: string): Promise<{ ok: true; pull: PullInfo | null } | { ok: false; error: string }>;
  failedLog(root: string, jobId: string): Promise<{ log: string | null; why: string }>;
}
/** How many failing jobs' logs are read. */
export const RED_LOGS = 5;

export class PrWatch {
  private seen = new Map<string, PullSeen & { logs: string }>();
  private at = new Map<string, number>();
  private busy = false;
  constructor(private gh: PrReader, private everyMs = 60_000, private now: () => number = Date.now) {}

  /** What is known of this branch's open PR (null: nothing yet, or no open PR). Starts a look when the last one is old: one at a time. */
  look(root: string, branch: string): PullSeen | null {
    const key = `${root}\n${branch}`;
    if (!this.busy && this.now() - (this.at.get(key) ?? -Infinity) >= this.everyMs) {
      this.busy = true; this.at.set(key, this.now());
      void this.read(key, root, branch).catch(() => { /* gh could not say: what was known stays */ }).finally(() => { this.busy = false; });
    }
    return this.seen.get(key) || null;
  }

  /** The same look, waited for: a verb that answers once and exits has no later one. */
  async once(root: string, branch: string): Promise<PullSeen | null> {
    const key = `${root}\n${branch}`;
    this.at.set(key, this.now());
    await this.read(key, root, branch).catch(() => { /* gh could not say: nothing is known */ });
    return this.seen.get(key) || null;
  }

  private async read(key: string, root: string, branch: string): Promise<void> {
    const r = await this.gh.pullRead(root, branch);
    if (!r.ok) return;
    if (!r.pull || r.pull.state !== 'OPEN') { this.seen.delete(key); return; }
    const pull = r.pull; const was = this.seen.get(key);
    const failed = pull.survey?.failed || [];
    // while a job still runs the picture is not whole: the logs are read once it is
    const red = pull.checks === 'failure' && !pull.survey?.pending && failed.length > 0;
    const logs = red ? [pull.head || '', ...failed.map((c) => c.jobId || c.url || c.name)].join('|') : '';
    if (!red || was?.logs === logs) { this.seen.set(key, { pull, failed: red && was ? was.failed : [], reading: false, logs }); return; }
    const row = (c: FailedCheck, errors: string[] = [], why = ''): RedCheck => ({ name: jobName(c.name), tookMs: pull.took?.[c.url] ?? null, errors, why });
    const rows = failed.map((c) => row(c));
    this.seen.set(key, { pull, failed: rows, reading: true, logs });
    for (const [i, c] of failed.entries()) {
      if (i >= RED_LOGS) { rows[i] = row(c, [], `only the first ${RED_LOGS} logs are read`); continue; }
      const g = c.jobId ? await this.gh.failedLog(root, c.jobId).catch(() => ({ log: null, why: 'its log could not be read' })) : { log: null, why: 'it is not a GitHub Actions job' };
      const errors = g.log ? errorLines(g.log) : [];
      rows[i] = row(c, errors, errors.length ? '' : g.log ? 'its log states no error' : g.why);
    }
    this.seen.set(key, { pull, failed: rows, reading: false, logs });
  }
}
