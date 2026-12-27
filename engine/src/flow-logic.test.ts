import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { blocksOf, proposalsOf, slug, stripBlocks, toPlan } from '../shared/blocks';
import { Decider, headerCategory, parseVote, promptFor, refusal, reversibleDefault, tally, conventionsOf, quoted, writtenTexts, type Vote } from './decider';
import { nextStep, type Memory, type Signals } from './next';
import { productUpdatesLine } from './agents';
import { DEFAULTS, escalate, normalize } from './settings';
import { Tracker, parse, serialize } from './tracker';
import type { PipelineInfo, Ticket } from '../shared/api';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };

describe('product updates queue', () => {
  it('tells the product owner how many shipped features wait for the map, and nothing when none do', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-'));
    try {
      expect(productUpdatesLine(root)).toEqual([]);
      fs.mkdirSync(path.join(root, '.claude'));
      fs.writeFileSync(path.join(root, '.claude', 'product-updates.md'), '# Pending product and profile updates\n');
      expect(productUpdatesLine(root)).toEqual([]);
      fs.appendFileSync(path.join(root, '.claude', 'product-updates.md'), '\n## A-1 — Export (2026-12-01)\n- x\n\n## A-2 — Import (2026-12-02)\n- y\n');
      const [line] = productUpdatesLine(root);
      expect(line).toMatch(/^Pending product-map updates: .*product-updates\.md — 2 shipped feature/);
      // COH-45: the new place, out of .claude/, counts with the old one
      fs.mkdirSync(path.join(root, 'specs'));
      fs.writeFileSync(path.join(root, 'specs', '_product-updates.md'), '# Pending product and profile updates\n\n## A-3 — Sync (2026-12-16)\n- z\n');
      expect(productUpdatesLine(root)[0]).toMatch(/_product-updates\.md and .* — 3 shipped feature/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('blocks', () => {
  const text = 'Here is the ticket.\n```cohorte-ticket\n{"ref":"csv","title":"Export CSV","criteria":["a","b"],"priority":"high"}\n```\nand a bad one\n```cohorte-ticket\n{nope}\n```';
  it('parses fenced blocks and skips malformed ones', () => {
    expect(blocksOf(text, 'cohorte-ticket')).toHaveLength(1);
    expect(stripBlocks(text)).toBe('Here is the ticket.\n\nand a bad one');
  });
  it('keeps the last revision of a ref', () => {
    const v2 = '```cohorte-ticket\n{"ref":"csv","title":"Export CSV v2","size":"S"}\n```';
    const ps = proposalsOf([text, v2]);
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ ref: 'csv', title: 'Export CSV v2', size: 'S', priority: 'medium', type: 'feature' });
  });
  it('normalises a plan, numbering bare criteria', () => {
    const p = toPlan({ summary: 'do it', criteria: ['one', { id: 'C9', text: 'nine' }], surfaces: [{ key: 'api', tasks: ['x'] }], size: 'XL' });
    expect(p?.criteria).toEqual([{ id: 'C1', text: 'one' }, { id: 'C9', text: 'nine' }]);
    expect(p?.size).toBe('?');
    expect(toPlan({ criteria: [] })).toBeNull();
  });
  it('keeps the lead\'s consistency check: [] checked, points listed, absent when not reported (COH-69)', () => {
    expect(toPlan({ summary: 's', coherence: [] })?.coherence).toEqual([]);
    expect(toPlan({ summary: 's', coherence: ['C3 has no task', ''] })?.coherence).toEqual(['C3 has no task']);
    expect(toPlan({ summary: 's' })).not.toHaveProperty('coherence');
  });
  it('slugs titles into ids', () => { expect(slug('Exporter les rendez-vous en CSV !')).toBe('exporter-les-rendez-vous-en-csv'); expect(slug('***')).toBe('ticket'); });
});

describe('decider', () => {
  const opts = ['zod (Recommended)', 'yup'];
  const v = (choice: string | null, category: Vote['category'] = 'reversible', kind: Vote['source']['kind'] = 'spec'): Vote => ({ choice, category, source: { kind, ref: '§5', quote: 'q' }, rationale: 'r' });
  it('parses a vote leniently and maps the choice to an exact option', () => {
    const x = parseVote('sure: {"choice":"YUP","category":"visible","source":{"kind":"decision","ref":"d1"}}', opts);
    expect(x.choice).toBe('yup'); expect(x.category).toBe('visible'); expect(x.source.kind).toBe('decision');
    expect(parseVote('no json', opts).choice).toBeNull();
    expect(parseVote('{"choice":"zod (Recommended)","category":"weird"}', opts).category).toBe('behavior'); // unknown ⇒ cautious
  });
  it('tallies agreement and keeps the most severe category', () => {
    const t = tally([v('yup'), v('yup', 'visible'), v('zod (Recommended)')]);
    expect(t.choice).toBe('yup'); expect(t.agreement).toBeCloseTo(2 / 3); expect(t.category).toBe('visible');
  });
  it('refuses what is not settled, per autonomy', () => {
    const unanimous = tally([v('yup'), v('yup'), v('yup')]);
    expect(refusal(unanimous, 'balanced')).toBeNull();
    expect(refusal(tally([v('yup', 'contract'), v('yup'), v('yup')]), 'autonomous')).toMatch(/contract/);
    expect(refusal(tally([v('yup', 'reversible', 'none'), v('yup', 'reversible', 'none')]), 'autonomous')).toMatch(/no source/);
    expect(refusal(tally([v('yup'), v('yup'), v('zod (Recommended)')]), 'balanced')).toMatch(/split/);
    expect(refusal(tally([v('yup'), v('yup'), v('zod (Recommended)')]), 'autonomous')).toBeNull();
    expect(refusal(tally([v('yup', 'visible'), v('yup', 'visible')]), 'prudent')).toMatch(/prudent/);
    expect(refusal(tally([v('yup', 'visible', 'code'), v('yup', 'visible', 'code')]), 'balanced')).toMatch(/precedent/);
  });
  it('takes the agent\'s recommendation on a reversible choice nothing settles — except when prudent', () => {
    const q = { question: 'name?', header: '', multiSelect: false, options: [{ label: 'toCsvRow (Recommended)', description: '' }, { label: 'formatRow', description: '' }] };
    const t = tally([v(null, 'reversible', 'none'), v(null, 'reversible', 'none'), v(null, 'reversible', 'none')]);
    expect(reversibleDefault(t, q, 'balanced')).toMatchObject({ decided: true, choice: 'toCsvRow (Recommended)', tally: { source: { kind: 'recommendation' } } });
    expect(reversibleDefault(t, q, 'prudent')).toBeNull();
    expect(reversibleDefault(tally([v(null, 'reversible', 'none'), v(null, 'visible', 'none')]), q, 'autonomous')).toBeNull();
  });
  // audit decider-failed-votes-take-recommendation: "the model did not answer" is not "nothing written settles it"
  const NAME = { question: 'name?', header: 'visible', multiSelect: false, options: [{ label: 'zod (Recommended)', description: '' }, { label: 'yup', description: '' }] };
  it('a vote that never happened is marked, and the recommendation is not taken on its silence', () => {
    for (const reply of ['', 'API Error: rate limit {foo}', '{"choice":"yup","category":"reversible"} note {x}']) expect(parseVote(reply, opts).failed, reply).toBe(true);
    const nothing = parseVote('{"choice":null,"category":"reversible","source":{"kind":"none"}}', opts);
    expect(nothing.failed).toBeUndefined(); // a real "nothing settles it" vote
    const dead = tally([parseVote('', opts), parseVote('', opts), parseVote('', opts)]);
    expect(dead).toMatchObject({ choice: null, votes: 3, failed: 3 });
    expect(refusal(dead, 'balanced')).toMatch(/no option was picked \(3\/3 votes got no answer/);
    expect(reversibleDefault(dead, NAME, 'balanced')).toBeNull();
    expect(reversibleDefault(dead, NAME, 'autonomous')).toBeNull();
    expect(reversibleDefault(tally([nothing, nothing, parseVote('', opts)]), NAME, 'balanced')).toBeNull(); // one is enough
    expect(reversibleDefault(tally([nothing, nothing, nothing]), NAME, 'balanced')).toMatchObject({ decided: true, choice: 'zod (Recommended)' });
  });
  it('a session that errors, exits badly or cannot start did not vote — the question goes to the developer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decider-'));
    try {
      const good = JSON.stringify({ choice: 'yup', category: 'reversible', source: { kind: 'none' } });
      /** A `claude` that prints `out` and exits with `code`. */
      const bin = (name: string, out: string, code: number): string => {
        return standIn(dir, name, `process.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write(${JSON.stringify(out)}, () => process.exit(${code})));\n`);
      };
      const vote = (b: string) => new Decider({ bin: b }).vote('p', 'haiku', dir, opts);
      expect(await vote(bin('ok', JSON.stringify({ type: 'result', is_error: false, result: good }), 0))).toMatchObject({ choice: 'yup' });
      expect((await vote(bin('ok', JSON.stringify({ type: 'result', is_error: false, result: good }), 0))).failed).toBeUndefined();
      expect(await vote(bin('limit', JSON.stringify({ type: 'result', is_error: true, result: `usage limit reached ${good}` }), 0))).toMatchObject({ choice: null, failed: true });
      expect(await vote(bin('crash', JSON.stringify({ type: 'result', is_error: false, result: good }), 1))).toMatchObject({ choice: null, failed: true });
      expect(await vote(bin('garbage', 'Unknown model: hiaku', 0))).toMatchObject({ choice: null, failed: true });
      expect(await vote(path.join(dir, 'absent'))).toMatchObject({ choice: null, failed: true });
      // the whole decision: every vote fails on both models ⇒ not decided, and the reason says no vote was cast
      const ctx = { plan: null, spec: '', decisions: '', conventions: '', preferences: [], stage: 'build', feature: 'f1' };
      for (const autonomy of ['balanced', 'autonomous'] as const) {
        const o = await new Decider({ bin: bin('limit', JSON.stringify({ type: 'result', is_error: true, result: 'usage limit reached' }), 0) }).decide(NAME, ctx, { autonomy, votes: 3, model: 'haiku', escalation: 'sonnet' }, dir);
        expect(o, autonomy).toMatchObject({ decided: false, advice: { choice: null, agreement: 0, escalated: expect.stringMatching(/3\/3 votes got no answer/) } });
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  // audit T07-decider-decide-orchestration: decide() itself — which round runs, on which model, and when it stops
  describe('decide', () => {
    const ctx = { plan: null, spec: '', decisions: '', conventions: '', preferences: [], stage: 'build', feature: 'f1' };
    const split = [v('yup'), v('yup'), v('zod (Recommended)')];
    const agreed = [v('yup'), v('yup'), v('yup')];
    const nothing = [v(null, 'reversible', 'none'), v(null, 'reversible', 'none'), v(null, 'reversible', 'none')];
    /** A decider whose rounds are scripted, one list of votes per round; `models` records which model each ran on. */
    const scripted = (...rounds: Vote[][]) => {
      const models: string[] = [];
      const d = new (class extends Decider {
        async round(_p: string, model: string) { models.push(model); return tally(rounds[models.length - 1] || []); }
      })();
      return { models, decide: (header: string, autonomy: 'prudent' | 'balanced' | 'autonomous' = 'balanced', escalation = 'sonnet', q: Partial<typeof NAME> = {}) =>
        d.decide({ ...NAME, header, ...q }, ctx, { autonomy, votes: 3, model: 'haiku', escalation }, '.') };
    };
    it('unanimous on the light model: settled there, one round', async () => {
      const d = scripted(agreed);
      expect(await d.decide('reversible')).toMatchObject({ decided: true, choice: 'yup', model: 'haiku' });
      expect(d.models).toEqual(['haiku']);
    });
    it('a split goes to the next model up, and what that one agrees on is the answer', async () => {
      const d = scripted(split, agreed);
      expect(await d.decide('reversible')).toMatchObject({ decided: true, choice: 'yup', model: 'sonnet', tally: { agreement: 1 } });
      expect(d.models).toEqual(['haiku', 'sonnet']);
    });
    it('a refusal on the category is not escalated: a bigger model would say the same', async () => {
      const d = scripted([v('yup', 'security'), v('yup'), v('yup')], agreed);
      expect(await d.decide('visible')).toMatchObject({ decided: false, advice: { choice: 'yup', category: 'security', escalated: 'a security decision is yours' } });
      expect(d.models).toEqual(['haiku']);
    });
    it('a split with no model above stays split: one round, the developer gets the majority as advice', async () => {
      const d = scripted(split, agreed);
      expect(await d.decide('reversible', 'balanced', 'haiku')).toMatchObject({ decided: false, advice: { choice: 'yup', escalated: 'the votes split (2/3)' } });
      expect(d.models).toEqual(['haiku']);
    });
    it('a question the agent marked as a human\'s, a multi-select or an open one: no vote at all', async () => {
      for (const h of ['contract', 'cost', 'security', 'Irreversible']) {
        const d = scripted(agreed);
        expect(await d.decide(h), h).toMatchObject({ decided: false, advice: { choice: null, escalated: `the agent marked it ${h.toLowerCase()}` } });
        expect(d.models, h).toEqual([]);
      }
      for (const q of [{ multiSelect: true }, { options: [] }]) {
        const d = scripted(agreed);
        expect(await d.decide('reversible', 'autonomous', 'sonnet', q)).toMatchObject({ decided: false, advice: { escalated: 'multi-select or open question' } });
        expect(d.models).toEqual([]);
      }
    });
    // a behaviour is the developer's, unless they have written the answer already
    describe('a behaviour question', () => {
      const WRITTEN = { ...ctx, spec: '## 6. web\n- The **Done** lane is folded at first; every other lane is open.', design: 'Header: "N waiting on you".',
        decisions: '# D\n## Live\n- 2026-12-24 · ui · The Figma frames win over the brief\n## Superseded\n- 2026-12-01 · ui · Every lane is folded at first\n',
        preferences: [{ at: '', feature: 'a', question: 'Show empty lanes?', header: 'behavior', answer: 'No, hide them', kind: 'answer' as const }, { at: '', feature: 'b', question: 'Sort by date?', header: 'behavior', answer: 'By date, oldest first', kind: 'contested' as const }] };
      const w = (quote: string, o: Partial<Vote> = {}): Vote => ({ choice: 'yup', category: 'behavior', source: { kind: 'spec', ref: '§6', quote }, rationale: 'r', against: null, ...o });
      const ask = async (rounds: Vote[][], header = 'behavior', autonomy: 'prudent' | 'balanced' | 'autonomous' = 'balanced') => {
        const models: string[] = [];
        const d = new (class extends Decider { async round(_p: string, model: string) { models.push(model); return tally(rounds[models.length - 1] || []); } })();
        return { out: await d.decide({ ...NAME, header }, WRITTEN, { autonomy, votes: 3, model: 'haiku', escalation: 'sonnet' }, '.'), models };
      };
      const LANE = 'the done lane is folded at first'; const three = (x: Vote): Vote[] => [x, x, x];

      it('answered in writing, quoted word for word by every vote of both models: settled', async () => {
        const r = await ask([three(w(LANE)), three(w('Done lane is folded … every other lane is open'))]);
        expect(r.out).toMatchObject({ decided: true, choice: 'yup', model: 'sonnet', tally: { category: 'behavior' } });
        expect(r.models).toEqual(['haiku', 'sonnet']);
        for (const q of ['N waiting on you', 'The Figma frames win over the brief', 'Show empty lanes? → No, hide them']) expect((await ask([three(w(q)), three(w(q))])).out.decided, q).toBe(true);
        // the agent said behavior: a vote that calls it reversible does not make it lighter
        expect((await ask([three(w(LANE, { category: 'reversible' })), three(w(LANE, { category: 'visible' }))])).out).toMatchObject({ decided: true, tally: { category: 'behavior' } });
      });
      it('what the agents write in the spec after the plan was approved settles nothing, and no vote is shown it', async () => {
        const said = 'the dialog should close when the user clicks outside it';
        for (const spec of [`## 6. web\n- a\n\n## Remediation\n\n### 2026-12-01 — review\n- [ ] MEDIUM · a.ts:3 · ${said}\n`,
          `## 6. web\n- a\n\n## Remediation\n\n\`\`\`md\n## 6. web\n\`\`\`\n${said}\n\n### Decisions — build\n- ${said}\n\n## Rollback\nrevert\n`,
          `## 6. web\r\n- a\r\n\r\n## 11. Remediation (log)\r\n${said}\r\n`, `# F\n## Findings\n${said}\n## Deferred\n${said}\n## Notes\n${said}\n`]) {
          const c = { ...WRITTEN, spec };
          expect(quoted(said, writtenTexts(c)), spec).toBe(false);
          const p = promptFor({ ...NAME, header: 'behavior' }, c);
          expect(p, spec).not.toContain(said);
          if (/## Rollback/.test(spec)) expect(p).toContain('revert'); // only those sections leave
        }
        // …however the heading is written
        for (const h of ['## Remediation log', '## Deferred items', '## Review findings', '## Findings of the review', '## Open findings', '## Build notes', '## Implementation notes', '## Notes from the build', '## Decisions / notes',
          '## Remediation ##', '   ## 11. Remediation', '# Remediation', '**Remediation**', 'Remediation\n-----------'])
          expect(quoted(said, writtenTexts({ ...WRITTEN, spec: `# F\n\n## 1. Goal\na\n\n${h}\n\n${said}\n` })), h).toBe(false);
        for (const h of ['## Design decisions', '## 4. Decisions taken with the developer', '## Notes / constraints', '## 2. Deferral of payments'])
          expect(quoted(said, writtenTexts({ ...WRITTEN, spec: `# Findings export\n\n${h}\n\n${said}\n` })), h).toBe(true);
        // a heading shown in a code block of the spec cuts nothing
        const kept = `## 5\n\`\`\`\`md\n\`\`\`\n## Remediation\n\`\`\`\n\`\`\`\`\n${said}\n`;
        expect(quoted(said, writtenTexts({ ...WRITTEN, spec: kept }))).toBe(true);
      });
      it('waits as soon as one of these is missing', async () => {
        const waits = async (first: Vote[], second = three(w(LANE)), autonomy: 'balanced' | 'autonomous' = 'autonomous'): Promise<string> => {
          const { out } = await ask([first, second], 'behavior', autonomy);
          expect(out.decided).toBe(false);
          return (out as { advice: { escalated: string } }).advice.escalated;
        };
        const ok = w(LANE);
        expect(await waits([ok, ok, w(LANE, { choice: 'zod (Recommended)' })])).toBe('a behavior decision is yours (the votes split 2/3)');
        expect(await waits([ok, ok, w('the Done lane is closed by default')])).toMatch(/nothing written answers it word for word/); // words that are nowhere
        expect(await waits([ok, ok, w('lane')])).toMatch(/word for word/);                                                       // too short to say anything
        expect(await waits([ok, ok, w('Every lane is folded at first')])).toMatch(/word for word/);                             // superseded
        expect(await waits([ok, ok, w('By date, oldest first')])).toMatch(/word for word/);                                     // contested
        expect(await waits([ok, ok, w(LANE, { source: { kind: 'code', ref: '', quote: LANE } })])).toMatch(/word for word/);
        expect(await waits([ok, ok, w(LANE, { against: 'the frames show the Backlog lane folded too' })])).toBe('a behavior decision is yours (the frames show the Backlog lane folded too)');
        expect(await waits([ok, ok, w(LANE, { against: undefined })])).toMatch(/did not say/);
        expect(await waits([ok, ok, parseVote('', opts)])).toMatch(/1\/3 votes got no answer/);
        expect(await waits(three(w(LANE, { choice: null })))).toMatch(/nothing written answers it/);
        expect(await waits([ok, ok, w(LANE, { category: 'contract' })])).toBe('a contract decision is yours');
        // the bigger model does not confirm it
        expect(await waits(three(ok), three(w(LANE, { choice: 'zod (Recommended)' })))).toMatch(/read it differently/);
        expect(await waits(three(ok), [ok, ok, w(LANE, { against: 'x' })])).toMatch(/\(x\)/);
        expect(await waits(three(ok), three(w(LANE, { category: 'security' })))).toBe('a security decision is yours');
      });
      it('no recommendation is ever taken for it, and prudent asks without a vote', async () => {
        const silent = three(w('', { choice: null, category: 'reversible', source: { kind: 'none', ref: '', quote: '' } }));
        expect((await ask([silent], 'behavior', 'autonomous')).out).toMatchObject({ decided: false, advice: { category: 'behavior' } });
        expect(await ask([three(w(LANE))], 'behavior', 'prudent')).toMatchObject({ models: [], out: { decided: false, advice: { escalated: 'the agent marked it behavior' } } });
      });
    });
    it('split on both models: the developer decides, with the second round\'s reading — a cited source is never overridden by the recommendation', async () => {
      const d = scripted(split, split);
      expect(await d.decide('reversible')).toMatchObject({ decided: false, advice: { choice: 'yup', escalated: 'the votes split (2/3)' } });
      expect(d.models).toEqual(['haiku', 'sonnet']);
    });
    it('nothing written settles a reversible choice: the recommendation, at once — but never when prudent', async () => {
      const d = scripted(nothing, agreed);
      expect(await d.decide('reversible')).toMatchObject({ decided: true, choice: 'zod (Recommended)', model: 'recommendation' });
      expect(d.models).toEqual(['haiku']);
      const p = scripted(nothing, nothing);
      expect(await p.decide('reversible', 'prudent')).toMatchObject({ decided: false, advice: { choice: null, escalated: 'no option was picked' } });
      expect(p.models).toEqual(['haiku', 'sonnet']);
    });
    it('a failed first round escalates, and the second round\'s real votes decide', async () => {
      const dead = [parseVote('', opts), parseVote('', opts), parseVote('', opts)];
      const d = scripted(dead, nothing);
      expect(await d.decide('reversible')).toMatchObject({ decided: true, choice: 'zod (Recommended)', model: 'recommendation' });
      expect(d.models).toEqual(['haiku', 'sonnet']);
    });
  });
  it('reads a declared category from the header', () => { expect(headerCategory(' Security ')).toBe('security'); expect(headerCategory('DB')).toBeNull(); });
  it('builds a prompt with the settled context', () => {
    const p = promptFor({ question: 'Which validator?', header: 'visible', multiSelect: false, options: [{ label: 'zod', description: '' }] },
      { plan: null, spec: 'SPEC BODY', decisions: '- 2026 · api · zod everywhere', conventions: '', preferences: [{ at: '', feature: 'f', question: 'lib?', header: '', answer: 'zod', kind: 'answer' }], stage: 'build', feature: 'f1' });
    expect(p).toContain('SPEC BODY'); expect(p).toContain('zod everywhere'); expect(p).toContain('Q: lib? → zod (the developer answered)');
  });
  it('the decisions in force are the newest: a long list loses its oldest lines, and a superseded one is never shown', () => {
    const md = `# D\n## Live\n${Array.from({ length: 200 }, (_, i) => `- d${i} · ui · ${'x'.repeat(60)}`).join('\n')}\n## Superseded\n- old rule\n`;
    const p = promptFor({ question: 'q', header: '', multiSelect: false, options: [] }, { plan: null, spec: '', design: 'BRIEF BODY', decisions: md, conventions: '', preferences: [], stage: 'build', feature: 'f' });
    expect(p).toContain('- d199 ·'); expect(p).not.toContain('- d0 ·'); expect(p).not.toContain('old rule'); expect(p).toContain('BRIEF BODY');
  });
  it('reads what a vote sees against its answer', () => {
    const of = (x: string) => parseVote(`{"choice":"yup","category":"behavior"${x}}`, opts).against;
    expect(of(',"against":null')).toBeNull(); expect(of(',"against":"none"')).toBeNull(); expect(of('')).toBeUndefined(); expect(of(',"against":"the frame differs"')).toBe('the frame differs');
  });
  it('extracts §Conventions', () => { expect(conventionsOf('# x\n## Conventions\n- **SH-001** — a\n## Design\n- b')).toBe('- **SH-001** — a'); });
});

describe('autopilot routing', () => {
  const pipe = (command: string | null, build: PipelineInfo['stages'][number]['state'] = 'todo'): PipelineInfo => ({
    stages: [{ key: 'spec', label: 'Spec', state: 'done' }, { key: 'build', label: 'Build', state: build }], next: command ? { command, args: 'f', why: '' } : null, verdict: null,
  });
  const sig = (o: Partial<Signals> = {}): Signals => ({ pipeline: pipe('cohorte-build'), readiness: null, verdict: null, verify: null, buildDead: false, ...o });
  const mem = (o: Partial<Memory> = {}): Memory => ({ rounds: 0, lastBlocking: null, reservationsAck: false, failures: {}, stages: [], ...o });
  const done = (stage: string, status: 'done' | 'failed' | 'stopped' = 'done', model = 'sonnet') => ({ stage, runId: stage, model, status, costUsd: 0, startedAt: '', endedAt: '' });
  const s = DEFAULTS;
  it('builds a frozen spec', () => { expect(nextStep('f', sig(), mem(), s)).toMatchObject({ kind: 'run', stage: 'build', model: 'sonnet', args: 'f' }); });
  it('stops on a NOT-READY spec', () => { expect(nextStep('f', sig({ readiness: 'NOT-READY' }), mem(), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' }); });
  it('checks the direction once after a build on a spec with a reservation of substance, saying which (COH-49)', () => {
    const m = mem({ stages: [done('build')] });
    const rs = ['ambiguity: who may cancel a class is not settled (cancel)'];
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review', 'done'), readiness: 'RESERVATIONS', reservations: rs }), m, s))
      .toMatchObject({ kind: 'checkpoint', cp: 'cp2', reason: 'the spec had a reservation — ambiguity: who may cancel a class is not settled (cancel) — check the direction of the first build before the review' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review', 'done'), readiness: 'RESERVATIONS', reservations: rs }), { ...m, reservationsAck: true }, s)).toMatchObject({ kind: 'run', stage: 'review' });
    // RESERVATIONS with nothing of substance (a missing error case, a skipped mechanical check): straight to the review
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review', 'done'), readiness: 'RESERVATIONS', reservations: [] }), m, s)).toMatchObject({ kind: 'run', stage: 'review' });
  });
  it('always reviews after a fix, even with a stale REVISE on disk', () => {
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: { verdict: 'REVISE', blocking: 2, high: 0, medium: 0, aborted: null } }), mem({ rounds: 1, stages: [done('build'), done('review'), done('fix')] }), s))
      .toMatchObject({ kind: 'run', stage: 'review' });
  });
  it('fixes a REVISE, escalates a round that made no progress, and gives up when stuck or out of rounds', () => {
    const v = (blocking: number) => ({ verdict: 'REVISE', blocking, high: 0, medium: 0, aborted: null });
    const after = [done('build'), done('review')];
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v(3) }), mem({ stages: after }), s)).toMatchObject({ kind: 'run', stage: 'fix', model: 'sonnet' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v(3) }), mem({ rounds: 1, lastBlocking: 3, stages: after }), s)).toMatchObject({ kind: 'run', stage: 'fix', model: 'opus' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v(3) }), mem({ rounds: 2, lastBlocking: 3, stages: after }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: v(1) }), mem({ rounds: 3, lastBlocking: 2, stages: after }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
  });
  it('never auto-fixes a security BLOCK', () => {
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-fix'), verdict: { verdict: 'BLOCK', blocking: 1, high: 0, medium: 0, aborted: null } }), mem({ stages: [done('review')] }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
  });
  it('turns a red preflight into a fix round, other aborts into CP2', () => {
    const ab = (aborted: string) => ({ verdict: 'BLOCK', blocking: null, high: 0, medium: 0, aborted });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab('preflight') }), mem({ stages: [done('review')] }), s)).toMatchObject({ kind: 'run', stage: 'fix' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab('pipeline-misconfigured') }), mem({ stages: [done('build'), done('review')] }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
  });
  it('COH-53: an empty-diff review right after a build builds again (once); a build stopped at readiness is not a build', () => {
    const ab = { verdict: 'BLOCK', blocking: null, high: 0, medium: 0, aborted: 'empty-diff' };
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab }), mem({ stages: [done('build'), done('review')] }), s)).toMatchObject({ kind: 'run', stage: 'build' });
    // TEP-11: the memory said "build done" — it had only stopped at the readiness check
    const tep11 = [{ ...done('build'), notReady: true }, done('fix'), done('review')];
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab }), mem({ stages: tep11 }), s)).toMatchObject({ kind: 'run', stage: 'build' });
    // built twice and still nothing to review: a person looks
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab }), mem({ stages: [done('build'), done('review'), done('build'), done('review')] }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
    // a build stopped at readiness never counts toward "a surface failed after a build"
    expect(nextStep('f', sig({ pipeline: { ...pipe('cohorte-build'), stages: [{ key: 'build', label: 'Build', state: 'blocked' }] } }), mem({ stages: [{ ...done('build'), notReady: true }] }), s)).toMatchObject({ kind: 'run', stage: 'build' });
  });
  it('COH-53: NOT-READY is a CP2 the lead answers (cause not-ready)', () => {
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-build'), readiness: 'NOT-READY' }), mem({}), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2', cause: 'not-ready' });
  });
  it('rebuilds when the build never finished and the preflight is red (COH-33)', () => {
    const ab = { verdict: 'BLOCK', blocking: null, high: 0, medium: 0, aborted: 'preflight' };
    const stages = [done('build', 'stopped'), done('fix'), done('review')];
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab }), mem({ rounds: 3, stages }), s)).toMatchObject({ kind: 'run', stage: 'build' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab }), mem({ rounds: 3, stages: [done('build'), done('review')] }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-review'), verdict: ab }), mem({ rounds: 0, stages: [done('build'), done('review')] }), s)).toMatchObject({ kind: 'run', stage: 'fix' });
  });
  it('fixes a SHIP that still carries HIGH/MEDIUM findings', () => {
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: { verdict: 'SHIP', blocking: 0, high: 1, medium: 0, aborted: null } }), mem({ stages: [done('review')] }), s)).toMatchObject({ kind: 'run', stage: 'fix' });
  });
  it('verifies, fixes a fresh runtime failure, re-verifies a stale one, and opens CP3 when clean', () => {
    const clean = { verdict: 'SHIP', blocking: 0, high: 0, medium: 0, aborted: null };
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: clean }), mem({ stages: [done('review')] }), s)).toMatchObject({ kind: 'run', stage: 'verify', model: 'haiku' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: clean, verify: 'FAIL' }), mem({ stages: [done('verify')] }), s)).toMatchObject({ kind: 'run', stage: 'fix' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-verify'), verdict: clean, verify: 'FAIL' }), mem({ stages: [done('fix'), done('review')] }), s)).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(nextStep('f', sig({ pipeline: pipe('cohorte-ship'), verdict: clean, verify: 'PASS' }), mem({ stages: [done('verify')] }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp3' });
  });
  it('retries a failed stage one model up, then opens CP2', () => {
    expect(nextStep('f', sig(), mem({ stages: [done('build', 'failed', 'sonnet')], failures: { build: 1 } }), s)).toMatchObject({ kind: 'run', stage: 'build', model: 'opus' });
    expect(nextStep('f', sig(), mem({ stages: [done('build', 'failed')], failures: { build: 2 } }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
    expect(nextStep('f', sig(), mem({ stages: [done('build', 'stopped')], failures: { build: 1 } }), s)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
  });
});

describe('settings', () => {
  it('normalises and escalates', () => {
    const n = normalize({ autonomy: 'wild', models: { build: 'claude-sonnet-5-5', review: 'bad model!' }, maxRounds: 99 });
    expect(n.autonomy).toBe('balanced'); expect(n.models.build).toBe('claude-sonnet-5-5'); expect(n.models.review).toBe('sonnet'); expect(n.maxRounds).toBe(3);
    expect(escalate('haiku')).toBe('sonnet'); expect(escalate('fable')).toBe('fable'); expect(escalate('claude-x')).toBe('claude-x');
  });
});

describe('tracker', () => {
  const t: Ticket = {
    id: 'csv-export', title: 'Export "CSV"', type: 'feature', status: 'done', requester: 'Marie', priority: 'high', size: 'M', created: '2026-11-20', updated: '2026-11-20T10:00:00.000Z',
    parent: null, pr: '#12', conversation: 'ab12cd34', need: 'They export by hand.', value: '2h/week', criteria: ['Given a list, when I export, then I get a CSV'], outOfScope: ['PDF'],
    notes: '', feedback: ['2026-11-22 · accepted'], dependsOn: [],
  };
  it('round-trips a ticket note', () => { expect(parse(serialize(t), 'x')).toEqual(t); });
  it('refuses a note that is not a ticket', () => { expect(parse('---\ntags: [other]\n---\n', 'x')).toBeNull(); expect(parse('no front matter', 'x')).toBeNull(); });
  it('stores tickets with unique ids', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickets-'));
    const tr = new Tracker({ kind: 'local', dir, board: null, reason: '', projectName: null });
    const a = tr.create({ title: 'Same title' }); const b = tr.create({ title: 'Same title' });
    expect([a.id, b.id]).toEqual(['same-title', 'same-title-2']);
    expect(tr.update(a.id, { status: 'framing' })?.status).toBe('framing');
    expect(tr.list().map((x) => x.id).sort()).toEqual(['same-title', 'same-title-2']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------
