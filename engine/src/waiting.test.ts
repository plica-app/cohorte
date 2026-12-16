// 1.5.4: a question a DETACHED drive waits on is surfaced like a checkpoint — the inbox (watch, hosts), the autonomy
// metrics' waiting time — and cleared once answered or its run ends. In process, no `claude`.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Runs, deniedLog } from './runs';
import { Jobs } from './jobs';
import { registry } from './legacy';

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-waiting-'));
  const globalDir = path.join(base, 'claude'); const proj = path.join(base, 'proj');
  fs.mkdirSync(globalDir, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
  const { project } = registry.add(globalDir, proj);
  const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(base, 'data'), by: 'cli' });
  return { base, project, flow };
}

describe('1.5.4 — a detached drive\'s question waits on the developer, visibly', () => {
  it('in the inbox (what watch and hosts read), counted as waiting time, cleared when answered', () => {
    const { base, project, flow } = setup();
    try {
      const f = flow.features.create(project.id, 'w', 'W');
      flow.features.phase(f, 'autopilot');
      const at = new Date(Date.now() - 3600_000).toISOString();
      flow.noteWaiting(project.id, 'w', { runId: 'run-1', requestId: 'req-1', stage: 'build', what: 'Which validation library?', at });
      const item = flow.inbox().find((i) => i.feature === 'w');
      expect(item).toMatchObject({ kind: 'question', ref: 'run-1', detail: 'Which validation library?' });
      const a = flow.autonomy(project.id, 'w')!;
      expect(a.duration.waitingOnHumanMs).toBeGreaterThanOrEqual(3600_000 - 1000);
      // answered (the drive's run took the answer): no longer waiting
      (flow as unknown as { onAnswered: (...x: unknown[]) => void }).onAnswered({ projectId: project.id, meta: { featureId: 'w' } }, { requestId: 'req-1', kind: 'question' }, 'allow', {}, 'remote');
      expect(flow.features.get(project.id, 'w')!.waiting).toBeNull();
      expect(flow.inbox().some((i) => i.feature === 'w')).toBe(false);
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('a checkpoint takes over: no duplicate question item', () => {
    const { base, project, flow } = setup();
    try {
      const f = flow.features.create(project.id, 'c', 'C');
      flow.noteWaiting(project.id, 'c', { runId: 'run-2', requestId: 'req-2', stage: 'fix', what: 'Admin role?', at: new Date().toISOString() });
      flow.features.phase(f, 'cp2', { kind: 'cp2', reason: 'parked', openedAt: new Date().toISOString() });
      expect(flow.inbox().filter((i) => i.feature === 'c').map((i) => i.kind)).toEqual(['cp2']);
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('1.5.4: what the gate denied in a detached drive is counted and listed', () => {
    const { base, project, flow } = setup();
    try {
      flow.features.create(project.id, 'd', 'D');
      const log = deniedLog(path.join(base, 'data', 'denied'), project.id, 'd');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(log, JSON.stringify({ at: 'x', command: 'python3 -c "print(1)"' }) + '\nnot json\n' + JSON.stringify({ at: 'y', command: 'make x' }) + '\n');
      expect(flow.deniedInBackground(project.id, 'd').map((x) => x.command)).toEqual(['python3 -c "print(1)"', 'make x']);
      expect(flow.autonomy(project.id, 'd')!.permissions.deniedInBackground).toBe(2);
    } finally { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); }
  });
});
