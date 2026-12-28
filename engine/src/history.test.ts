// What the run store deletes with age, and what it never does: a conversation someone may still go back to.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, expect, it } from 'vitest';
import { Runs, type Run } from './runs';
import { RunStore } from './history';
import { Flow } from './flow';
import { Jobs } from './jobs';
import { registry } from './legacy';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-history-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it('120 runs are kept per project, plus the ones still needed', () => {
  const [globalDir, dataDir, proj] = ['claude', 'data', 'proj'].map((d) => path.join(dir, d));
  fs.mkdirSync(globalDir); fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
  spawnSync('git', ['init', '-q', proj]);
  const { project } = registry.add(globalDir, proj);
  const runsDir = path.join(dataDir, 'runs', project.id);
  const put = (sub: string, id: string, body: unknown) => { fs.mkdirSync(path.join(dataDir, sub, project.id), { recursive: true }); fs.writeFileSync(path.join(dataDir, sub, project.id, `${id}.json`), JSON.stringify(body)); };
  const store = new RunStore(path.join(dataDir, 'runs'));
  const flow = new Flow({ globalDir, runs: new Runs({ store }), jobs: new Jobs(), dataDir, by: 'cli', readOnly: true });
  const tracker = (flow as unknown as { tracker: (p: unknown) => { create: (f: unknown, o: unknown) => { id: string } } }).tracker(project);
  const ticket = (title: string, status: string, conversation: string) => tracker.create({ title, type: 'feature', need: 'n', criteria: ['c'] }, { status, conversation });

  const old = ['talk-open', 'talk-cp0', 'talk-done', 'talk-dropped', 'lead-open', 'lead-done', 'plain'];
  old.forEach((id, i) => { put('runs', id, { id }); const t = new Date(Date.now() - 1e8 + i * 1000); fs.utimesSync(path.join(runsDir, `${id}.json`), t, t); });
  for (const id of old.slice(0, 4)) put('talks', id, { runId: id, projectId: project.id, need: 'n', at: new Date().toISOString(), questions: [], dropped: id === 'talk-dropped' });
  ticket('To validate', 'validate', 'talk-cp0'); const done = ticket('Delivered', 'done', 'talk-done');
  for (const [id, phase] of [['lead-open', 'cp1'], ['lead-done', 'done']]) { const f = flow.features.create(project.id, id, id); f.leadRunId = id; f.phase = phase as typeof f.phase; flow.features.save(f); }
  for (let i = 0; i < 119; i++) put('runs', `new-${i}`, { id: `new-${i}` });

  const run = { id: 'one-more', projectId: project.id, events: [], dropped: 0, pending: new Map(), meta: {}, tickets: {} } as unknown as Run;
  store.schedule(run, true);
  const left = () => old.filter((id) => fs.existsSync(path.join(runsDir, `${id}.json`)));
  expect(left()).toEqual(['talk-open', 'talk-cp0', 'lead-open']);
  expect(fs.existsSync(path.join(runsDir, 'one-more.json'))).toBe(true);

  // the deleted run took nothing away: the ticket names its conversation
  const views = new Map(flow.talkViews(project.id).map((t) => [t.runId, t]));
  expect(views.get('talk-done')).toMatchObject({ state: 'filed', tickets: [done.id] });

  // what is still needed cannot be told: nothing is deleted
  store.keep = () => { throw new Error('unreadable'); };
  fs.utimesSync(path.join(runsDir, 'talk-open.json'), new Date(0), new Date(0));
  store.schedule({ ...run, id: 'another' } as Run, true);
  expect(left()).toEqual(['talk-open', 'talk-cp0', 'lead-open']);
});
