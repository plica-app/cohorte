// COH-49: a skipped mechanical check never stops the autopilot at CP2 — the engine runs the rollback check itself
// at the freeze; only a reservation of substance (an open product assumption, a declared risk, a migration with no
// way back) opens the CP2 after the first build, and its reason names it exactly.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { declaresMigrations, reservationsReason, rollbackCheck, substantiveReservations } from './reservations';
import { nextStep, type Memory, type Signals } from './next';
import { DEFAULTS } from './settings';
import { Flow } from './flow';
import { Runs } from './runs';
import { Jobs } from './jobs';
import { registry, repo } from './legacy';
import type { PipelineInfo } from '../shared/api';

const spec = (fm: string, rollback: string): string => `---\nfeature_id: x\nstatus: frozen\n${fm}\n---\n\n# X\n\n## Rollback\n\n${rollback}\n## Remediation\n`;
const STUB = '- **Revert:** …\n- **Data lost:** <what>\n> a note\n<!-- comment -->\n';

describe('COH-49 — the engine\'s own rollback check', () => {
  it('declaresMigrations reads the front matter only: a line of the body, a code block or a second `---` block declares nothing', () => {
    const body = '# f\n\n```yaml\n---\nmigrations: true\n---\n```\n\n---\n\nmigrations: true\n';
    expect(declaresMigrations(`---\nid: f\nmigrations: true # the plan\n---\n# f\n`)).toBe(true);
    expect(declaresMigrations(`---\r\nmigrations: true\r\n---\r\n`)).toBe(true);
    for (const t of [`---\nmigrations: false\n---\n${body}`, `---\nid: f\n---\n${body}`, body, '---\nmigrations: truey\n---\n']) expect(declaresMigrations(t), t).toBe(false);
  });
  it('passes a spec with no migrations, or a filled ## Rollback; fails migrations: true with only stubs', () => {
    expect(rollbackCheck(spec('kind: feature', STUB)).ok).toBe(true);
    expect(rollbackCheck(spec('migrations: false', '')).ok).toBe(true);
    expect(rollbackCheck(spec('migrations: true', STUB))).toMatchObject({ ok: false, detail: expect.stringMatching(/migrations: true.*## Rollback is empty/) });
    expect(rollbackCheck(spec('migrations: true', `${STUB}- **Revert:** \`wrangler d1 migrations apply --down\` drops planning\n`)).ok).toBe(true);
    expect(rollbackCheck(spec('migrations: true', '- none\n')).ok).toBe(false);
    expect(rollbackCheck(spec('migrations: true', STUB).replace(/\n/g, '\r\n')).ok).toBe(false); // CRLF never fails open
  });

  it.skipIf(process.platform === 'win32')('agrees with verify-run.sh rollback-check on the same specs', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
    try {
      const cases = [spec('kind: feature', STUB), spec('migrations: true', STUB), spec('migrations: true', `${STUB}- drop table planning\n`), spec('migrations: true # yes', '- `none`\n')];
      for (const [i, text] of cases.entries()) {
        const f = path.join(d, `s${i}.md`); fs.writeFileSync(f, text);
        const sh = spawnSync('sh', [path.join(repo, 'scripts', 'verify-run.sh'), 'rollback-check', f], { encoding: 'utf8' });
        expect(rollbackCheck(text).ok, `case ${i}`).toBe(sh.status === 0);
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe('COH-49 — which reservations stop the line', () => {
  const rd = (...gaps: string[]) => ({ verdict: 'RESERVATIONS', gaps });
  it('a skipped mechanical step is never a reservation (the TEP-10 / TEP-16 case)', () => {
    expect(substantiveReservations(rd('ambiguity|## Rollback|the lead did not run verify-run.sh rollback-check before the freeze'), { ok: true, checked: true, detail: '' })).toEqual([]);
    expect(substantiveReservations(rd('ambiguity|migration|rollback-check not run'), null)).toEqual([]);
    expect(substantiveReservations(rd('dependency|rollback-check|was not run'), null)).toEqual([]);
    expect(substantiveReservations(rd('ambiguity|migrations|la vérification du rollback n\'a pas été lancée'), null)).toEqual([]);
    // the engine's check passed: a gap about the way back is settled
    expect(substantiveReservations(rd('risk|0009_planning.sql|rollback path unclear'), { ok: true, checked: true, detail: '' })).toEqual([]);
  });
  // audit RESERVATION-WORD-FILTERS: the wording of a declared risk never hides it
  it('a risk that mentions a rollback on a spec with no migrations, or something "never checked", still stops', () => {
    const unchecked = rollbackCheck(spec('kind: feature', STUB));
    expect(unchecked).toMatchObject({ ok: true, checked: false });
    expect(rollbackCheck(spec('migrations: true', '- drop table planning\n'))).toMatchObject({ ok: true, checked: true });
    const gaps = rd('risk|orders|dropping the legacy column is irreversible — no rollback of the data', 'risk|billing|the paid SMS quota was never checked with finance', 'ambiguity|cancel|the refund rule was not checked with the client');
    const all = ['risk: dropping the legacy column is irreversible — no rollback of the data (orders)', 'risk: the paid SMS quota was never checked with finance (billing)', 'ambiguity: the refund rule was not checked with the client (cancel)'];
    expect(substantiveReservations(gaps, unchecked)).toEqual(all);
    expect(substantiveReservations(gaps, null)).toEqual(all);
    // a ## Rollback the engine really read settles the gap about the way back — and only that one
    expect(substantiveReservations(gaps, { ok: true, checked: true, detail: '' })).toEqual(all.slice(1));
    // "not run" about a step stays mechanical
    expect(substantiveReservations(rd('risk|ci|the e2e command was never run', 'ambiguity|freeze|the lint step was skipped', 'risk|db|scripts/seed.sh not executed'), unchecked)).toEqual([]);
    // … also when the step is named by what it is, with no "step" or "command" beside it (review)
    expect(substantiveReservations(rd('risk|x|the tests were not run', 'risk|x|the e2e was skipped', 'ambiguity|x|verify was not run', 'risk|web|lint and typecheck not run before the freeze'), unchecked)).toEqual([]);
  });
  it('contract and repro gaps are assumptions the implementers apply and flag — not a stop', () => {
    expect(substantiveReservations(rd('contract|POST /orders|no 409 case for a duplicate id', 'repro|§1|the cause is a hypothesis'), null)).toEqual([]);
  });
  it('an open product assumption or a declared risk stops, named exactly', () => {
    expect(substantiveReservations(rd('ambiguity|cancel|who may cancel a class is not settled', 'risk|payments|refund on cancel is irreversible', 'contract|x|y'), null))
      .toEqual(['ambiguity: who may cancel a class is not settled (cancel)', 'risk: refund on cancel is irreversible (payments)']);
  });
  it('a migration with no way back is a reservation of substance, READY or not', () => {
    const fail = { ok: false, checked: true, detail: 'the spec says `migrations: true` but its ## Rollback is empty — no way back from the migration' };
    expect(substantiveReservations({ verdict: 'READY', gaps: [] }, fail)).toEqual([`rollback: ${fail.detail}`]);
  });
  it('the CP2 reason carries them first — what run --status shows on its one line', () => {
    expect(reservationsReason(['a', 'b'])).toBe('the spec had 2 reservations — (1) a; (2) b — check the direction of the first build before the review');
  });

  it('routing: a mechanical-only RESERVATIONS spec goes from the build straight to the review', () => {
    const pipe: PipelineInfo = { stages: [{ key: 'spec', label: 'Spec', state: 'done' }, { key: 'build', label: 'Build', state: 'done' }], next: { command: 'cohorte-review', args: 'f', why: '' }, verdict: null };
    const sig: Signals = { pipeline: pipe, readiness: 'RESERVATIONS', verdict: null, verify: null, buildDead: false,
      reservations: substantiveReservations(rd('ambiguity|## Rollback|rollback-check not run before freeze'), rollbackCheck(spec('migrations: true', '- drop table planning\n'))) };
    const mem: Memory = { rounds: 0, lastBlocking: null, reservationsAck: false, failures: {}, stages: [{ stage: 'build', runId: 'b', model: 'sonnet', status: 'done', costUsd: 0, startedAt: '', endedAt: '' }] };
    expect(nextStep('f', sig, mem, DEFAULTS)).toMatchObject({ kind: 'run', stage: 'review' });
  });
});

describe('COH-49 — the freeze runs the rollback check', () => {
  function setup(rollback: string) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-freeze-')));
    const proj = path.join(base, 'proj'); fs.mkdirSync(path.join(proj, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'PIPELINE.md'), '# p\n');
    fs.writeFileSync(path.join(proj, 'specs', 'z.md'), spec('migrations: true', rollback).replace('feature_id: x', 'feature_id: z'));
    const globalDir = path.join(base, 'claude'); fs.mkdirSync(globalDir, { recursive: true });
    const { project } = registry.add(globalDir, proj);
    const flow = new Flow({ globalDir, runs: new Runs({ bin: '/nonexistent' }), jobs: new Jobs(), dataDir: path.join(base, 'data'), by: 'cli' });
    const replies: string[] = [];
    (flow.runs as unknown as { reply: unknown }).reply = (_r: unknown, t: string) => { replies.push(t); return null; };
    const advanced: string[] = [];
    (flow as unknown as { advance: unknown }).advance = async (_p: unknown, f: { id: string }) => { advanced.push(f.id); };
    const f = flow.features.create(project.id, 'z', 'Z'); f.worktree = proj; f.branch = 'feature/z';
    flow.features.phase(f, 'freezing');
    const run = { id: 'lead', status: 'done', events: [], meta: { role: 'lead' }, projectId: project.id } as unknown;
    const end = (): Promise<void> => (flow as unknown as { onLeadEnd: (r: unknown, f: unknown) => Promise<void> }).onLeadEnd(run, flow.features.get(project.id, 'z'));
    return { base, flow, project, replies, advanced, end, done: () => { flow.stop(); fs.rmSync(base, { recursive: true, force: true }); } };
  }

  it('an empty ## Rollback sends the lead back once to fill it; the autopilot starts after its second end either way', async () => {
    const t = setup(STUB);
    try {
      await t.end();
      expect(t.replies).toHaveLength(1);
      expect(t.replies[0]).toMatch(/rollback check on specs\/z\.md.*## Rollback is empty[\s\S]*Fill ## Rollback/);
      let g = t.flow.features.get(t.project.id, 'z')!;
      expect(g.phase).toBe('freezing');
      expect(g.rollbackCheck).toMatchObject({ ok: false, asked: true });
      await t.end(); // the lead ended without filling it: no loop — the build goes on, the reservation names it at CP2
      expect(t.replies).toHaveLength(1);
      g = t.flow.features.get(t.project.id, 'z')!;
      expect(g.phase).toBe('autopilot');
      expect(t.advanced).toEqual(['z']);
    } finally { t.done(); }
  });

  it('a filled ## Rollback: no reply, straight to the autopilot, the check on record', async () => {
    const t = setup('- **Revert:** `wrangler d1 migrations apply --down` drops the planning table\n');
    try {
      await t.end();
      expect(t.replies).toEqual([]);
      const g = t.flow.features.get(t.project.id, 'z')!;
      expect(g.phase).toBe('autopilot');
      expect(g.rollbackCheck).toMatchObject({ ok: true });
      expect(t.advanced).toEqual(['z']);
    } finally { t.done(); }
  });
});
