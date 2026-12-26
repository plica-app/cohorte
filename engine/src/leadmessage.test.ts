// 1.12.0: what the lead last said, for a host that shows the conversation: read from the run's file alone. No `claude`.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { Flow } from './flow';
import { Jobs } from './jobs';
import { registry } from './legacy';
import { RunStore } from './history';
import { Runs } from './runs';

const made: { base: string; flow: Flow }[] = [];
afterEach(() => { for (const m of made.splice(0)) { m.flow.stop(); fs.rmSync(m.base, { recursive: true, force: true }); } });

/** A feature being framed, and its lead's run file as the store writes it (`v`), or none. */
function framed(v: object | string | null, leadRunId: string | null = 'lead-1') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-leadmsg-'));
  const globalDir = path.join(base, 'claude'); const proj = path.join(base, 'proj'); const dir = path.join(base, 'data', 'runs');
  fs.mkdirSync(globalDir, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
  const { project } = registry.add(globalDir, proj);
  const runs = new Runs({ bin: '/nonexistent', store: new RunStore(dir) });
  const flow = new Flow({ globalDir, runs, jobs: new Jobs(), dataDir: path.join(base, 'data'), by: 'cli' });
  made.push({ base, flow });
  const f = flow.features.create(project.id, 'w', 'W');
  f.leadRunId = leadRunId;
  // written after the engine started: nothing of it is in memory
  const file = path.join(dir, project.id, 'lead-1.json');
  if (v !== null) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof v === 'string' ? v : JSON.stringify({ v: 1, id: 'lead-1', projectId: project.id, status: 'done', events: [], ...v })); }
  return { flow, f, runs, file };
}
const said = (text: string) => ({ result: { ok: true, text }, events: [{ kind: 'text', text }] });
const PLAN = '```cohorte-plan\n{"summary":"s","contract":"```ts\\ntype A = 1\\n```","questions":["Which one?"]}\n```';

describe('the lead\'s last message', () => {
  it('is the text of its last turn, trimmed, the plan block removed', () => {
    const { flow, f, runs } = framed(said(`\nTwo things to settle.\n\n${PLAN}\n\n1. Which currency?\n2. Who may export?\n`));
    expect(flow.leadMessage(f)).toBe('Two things to settle.\n\n1. Which currency?\n2. Who may export?');
    expect(runs.runs.size).toBe(0); // read, never loaded
  });

  it('nothing said: only a plan, blanks, no result yet (a turn at work), no result text', () => {
    for (const v of [said(PLAN), said(' \n '), { result: null, events: [{ kind: 'text', text: 'Reading the code…' }] }, { result: { ok: true } }, {}]) expect(framed(v).flow.leadMessage(framed(v).f)).toBeNull();
  });

  it('longer than 8,000 characters: the end is kept, after an ellipsis', () => {
    const { flow, f } = framed(said(`START ${'x'.repeat(9000)} Which currency?`));
    const m = flow.leadMessage(f)!;
    expect(m).toHaveLength(8000);
    expect(m.startsWith('…x')).toBe(true);
    expect(m.endsWith(' Which currency?')).toBe(true);
    const exact = framed(said('y'.repeat(8000)));
    expect(exact.flow.leadMessage(exact.f)).toBe('y'.repeat(8000));
    const pair = framed(said(`a${'😀'.repeat(4500)}`)); // never half a character
    expect(pair.flow.leadMessage(pair.f)).toMatch(/^…(😀)+$/u);
  });

  it('a result the store cut (it keeps its first 4,000 characters): the whole text is in the events', () => {
    const whole = `${'a'.repeat(4500)}\n\nWhich currency?`;
    const v = { result: { ok: true, text: `${whole.slice(0, 4000)}…` }, events: [{ kind: 'text', text: 'before' }, { kind: 'text', text: whole }, { kind: 'text', text: 'a helper said this', sub: true }, { kind: 'result' }] };
    const { flow, f } = framed(v);
    expect(flow.leadMessage(f)).toBe(whole);
    // …and a plan cut in its middle is not shown as text
    const cut = framed({ result: { ok: true, text: `Here it is.\n\`\`\`cohorte-plan\n{"summary":"${'b'.repeat(4000)}`.slice(0, 4000) + '…' }, events: [] });
    expect(cut.flow.leadMessage(cut.f)).toBe('Here it is.');
  });

  it('a run that is missing, unreadable, another project\'s, or never started ⇒ nothing, no failure', () => {
    for (const x of [framed(null), framed('{ not json'), framed('null'), framed('[]'), framed({ ...said('x'), projectId: 'other' }), framed({ ...said('x'), events: 'no', result: { text: 12 } }), framed(said('x'), null), framed(said('x'), '../lead-1')]) {
      expect(x.flow.leadMessage(x.f)).toBeNull();
    }
  });
});
