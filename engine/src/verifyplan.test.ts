// COH-52: verify proves the flow — the local dev env exists without a file to copy, the dev server gets the ticket's
// port and log, the e2e runs with them, the touched routes are captured at 360 px and desktop, and the runtime DoD items
// it proves (main flow, mobile-first) are ticked by the engine so CP3 stops asking "ship anyway?".
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { briefRoutes, localEnvOf, notChecked, ownDb, remoteDb, routeOf, tickRuntimeDoD, verifyPlan, verifySignal, writeLocalEnv, type DbPlace } from './verifyplan';
import { nextStep, readyToShip, type Memory, type Signals } from './next';
import { DEFAULTS } from './settings';
import type { PipelineInfo } from '../shared/api';

const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** The Tepida profile of TEP-16: no .dev.vars anywhere, e2e that need the mail log and the port. */
const TEPIDA = {
  name: 'tepida',
  commands: { e2e: 'pnpm exec playwright test' },
  local_env: [{ path: 'apps/api/.dev.vars', vars: { DEV_LOGIN: '1', MAIL_TRANSPORT: 'log', SESSION_SECRET: '{random}' } }],
  verify: {
    dev_server: { command: 'pnpm dev --port {port}', ready: 'http://localhost:{port}/health', port: 5180 },
    e2e_env: { TEPIDA_E2E_MAIL_LOG: '{log}', TEPIDA_E2E_PORT: '{port}' },
    surfaces: { web: { base_url: 'http://localhost:{port}', paths: ['/login'], routes: 'apps/web/src/routes/{route}.tsx' } },
  },
};

describe('COH-52 — the local dev env exists without a file to copy', () => {
  it('written from the profile into the main checkout and the worktree, secrets generated, never committed', () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-env-')));
    try {
      const main = path.join(base, 'tepida'); const wt = path.join(base, 'tepida-tep-16');
      fs.mkdirSync(main);
      git(main, 'init', '-q', '-b', 'main');
      git(main, '-c', 'user.email=t@t.t', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'i');
      git(main, 'worktree', 'add', '-q', '-b', 'feature/tep-16', wt);
      expect(writeLocalEnv(main, wt, TEPIDA)).toEqual(['main:apps/api/.dev.vars', 'worktree:apps/api/.dev.vars']);
      const text = fs.readFileSync(path.join(main, 'apps/api/.dev.vars'), 'utf8');
      expect(text).toMatch(/^DEV_LOGIN=1\nMAIL_TRANSPORT=log\nSESSION_SECRET=[0-9a-f]{64}\n$/);
      expect(fs.readFileSync(path.join(wt, 'apps/api/.dev.vars'), 'utf8')).toBe(text); // the worktree shares the main's values
      expect(git(main, 'status', '--porcelain')).toBe(''); // ignored through .git/info/exclude
      expect(git(wt, 'status', '--porcelain')).toBe('');
      expect(writeLocalEnv(main, wt, TEPIDA)).toEqual([]); // never rewritten: a person's values stay
      fs.writeFileSync(path.join(main, 'apps/api/.dev.vars'), 'MINE=1\n');
      expect(fs.readFileSync(path.join(main, 'apps/api/.dev.vars'), 'utf8')).toBe('MINE=1\n');
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('a path outside the checkout, into .git or .claude, or a bad key is ignored', () => {
    expect(localEnvOf({ local_env: [{ path: '../x', vars: { A: '1' } }, { path: '.claude/settings.json', vars: {} }, { path: '/etc/x', vars: {} }, { path: 'ok/.env', vars: { 'BAD-KEY': 'x', GOOD: 2 } }] }))
      .toEqual([{ path: 'ok/.env', vars: { GOOD: '2' } }]);
  });
});

describe('COH-52 — verify gets the ticket\'s dev server, port, log, e2e and routes', () => {
  it('routes the diff touched (TanStack and Next layouts), dynamic ones left out', () => {
    const p = 'apps/web/src/routes/{route}.tsx';
    expect(routeOf('apps/web/src/routes/_app/settings.tsx', p)).toBe('/settings');
    expect(routeOf('apps/web/src/routes/_app/courses/index.tsx', p)).toBe('/courses');
    expect(routeOf('apps/web/src/routes/_app.courses.new.tsx', p)).toBe('/courses/new');
    expect(routeOf('apps/web/src/routes/index.tsx', p)).toBe('/');
    expect(routeOf('apps/web/src/routes/__root.tsx', p)).toBe('/');
    expect(routeOf('apps/web/src/routes/_app/courses/$courseId.tsx', p)).toBeNull();
    expect(routeOf('apps/web/src/routes/-components/card.tsx', p)).toBeNull();
    expect(routeOf('apps/web/src/lib/errors.ts', p)).toBeNull();
    expect(routeOf('app/(shop)/cart/page.tsx', 'app/{route}.tsx')).toBe('/cart');
    expect(briefRoutes('- **Planning** at `/planning` · `/courses/new` (`/courses/$id` is dynamic) `apps/x.ts` `/`')).toEqual(['/planning', '/courses/new', '/']);
  });

  it('the flags: dev server with {port}, the e2e and its env with {log}/{port}, screenshots of the touched routes — not only /login', () => {
    const plan = verifyPlan(TEPIDA, 'tep-16', ['apps/web/src/routes/_app/settings.tsx', 'apps/web/src/routes/_app/courses/index.tsx', 'apps/api/src/app.ts'], '');
    const f = plan.flags.join(' ');
    expect(f).toMatch(/--dev "pnpm dev --port \{port\}" --ready "http:\/\/localhost:\{port\}\/health" --port-from 5\d{3}/);
    expect(f).toContain('--check "e2e=pnpm exec playwright test"');
    expect(f).toContain('--env "TEPIDA_E2E_MAIL_LOG={log}"');
    expect(f).toContain('--env "TEPIDA_E2E_PORT={port}"');
    expect(plan.screenshots).toEqual([
      { name: 'web/settings', url: 'http://localhost:{port}/settings' },
      { name: 'web/courses', url: 'http://localhost:{port}/courses' },
    ]);
    expect(plan.lines.join('\n')).toMatch(/a failing e2e is a FAIL/);
    // the same ticket gets the same first port; another starts its search elsewhere
    expect(verifyPlan(TEPIDA, 'tep-16', [], '').flags).toContain(plan.flags.find((x) => x.startsWith('--port-from')));
    // nothing touched a route, the brief names none: the profile's fixed paths
    expect(verifyPlan(TEPIDA, 'x', ['apps/api/src/app.ts'], '').screenshots).toEqual([{ name: 'web/login', url: 'http://localhost:{port}/login' }]);
    expect(verifyPlan(TEPIDA, 'x', [], 'Screens: `/planning`').screenshots.map((s) => s.name)).toEqual(['web/planning']);
    expect(verifyPlan({ ...TEPIDA, verify: { ...TEPIDA.verify, screenshots: 'off' } }, 'x', ['apps/web/src/routes/_app/settings.tsx'], '').screenshots).toEqual([]);
    expect(verifyPlan({}, 'x', [], '')).toEqual({ lines: [], flags: [], screenshots: [] });
  });

  // audit E2E-ENV-VALUE-TYPES-DROPPED — what lib/yaml.js gives for `A: {port}` (an empty map), `B: true`, `C:` (null)
  it('e2e_env takes booleans like local_env does, and a value it cannot pass is named in the plan', () => {
    const plan = verifyPlan({ ...TEPIDA, verify: { ...TEPIDA.verify, e2e_env: { MY_E2E_PORT: {}, E2E_HEADLESS: true, E2E_DEBUG: false, RETRIES: 2, EMPTY: null, 'bad-name': 'x', QUOTED: '{port}' } } }, 'x', [], '');
    expect(plan.flags).toEqual(expect.arrayContaining(['--env "E2E_HEADLESS=true"', '--env "E2E_DEBUG=false"', '--env "RETRIES=2"', '--env "QUOTED={port}"']));
    expect(plan.flags.filter((f) => f.startsWith('--env'))).toHaveLength(4);
    const line = plan.lines.find((l) => l.startsWith('NOT passed to the e2e'));
    expect(line).toMatch(/`MY_E2E_PORT`, `EMPTY`, `bad-name`/);
    expect(line).toMatch(/"\{port\}"/);
    expect(line).not.toMatch(/E2E_HEADLESS|QUOTED/);
    // nothing skipped: no such line
    expect(verifyPlan(TEPIDA, 'x', [], '').lines.join('\n')).not.toMatch(/NOT passed/);
  });

  it('migrates for a ticket that declares a migration, or on a database of the worktree\'s own — never anybody else\'s for a ticket that has none', () => {
    const D1 = { ...TEPIDA, commands: { ...TEPIDA.commands, migrate: 'npm run db:migrate:local' } };
    const plan = (profile: Record<string, unknown>, place: Partial<DbPlace> = {}) => { const p = verifyPlan(profile, 'x', [], '', { gate: 'allow', own: false, declared: false, remote: null, ...place }); return { flags: p.flags.join(' '), lines: p.lines.join('\n') }; };
    // neither: the main checkout's database is the developer's
    expect(plan(D1).flags).not.toMatch(/--migrate/);
    expect(plan(D1).lines).toMatch(/declares no migration and this worktree has no database of its own/);
    expect(plan(D1, { declared: true }).flags).toMatch(/^--migrate "npm run db:migrate:local" --db local --db-per-worktree false --slots "\.worktrees\/slots\.tsv"/);
    expect(plan(D1, { declared: true }).flags).not.toMatch(/--migrate-optional/);
    // its own: an empty one is a new worktree's; a failure there is no defect of this ticket
    expect(plan(D1, { own: true }).flags).toMatch(/--migrate "npm run db:migrate:local" .*--migrate-optional/);
    expect(plan(D1, { own: true }).lines).toMatch(/a failure is SKIPPED/);
    expect(plan(D1, { own: true }).flags).not.toMatch(/migrate-down/);
    // verify.db unset, and the URL is another machine's: only a ticket that declares a migration
    const unset = { ...D1, verify: { ...D1.verify, db: undefined } };
    expect(plan(unset, { own: true, remote: 'db.example.com' }).flags).not.toMatch(/--migrate/);
    expect(plan(unset, { own: true, remote: 'db.example.com' }).lines).toMatch(/on db\.example\.com, and the profile does not say whose it is \(verify\.db\)/);
    expect(plan(unset, { declared: true, remote: 'db.example.com' }).flags).toMatch(/--migrate/);
    expect(plan(unset, { own: true }).flags).toMatch(/--migrate/);
    // a shared database: only the worktree's own is ever migrated
    const shared = { ...D1, verify: { ...D1.verify, db: 'shared' }, isolation: { db_per_worktree: true } };
    expect(plan(shared, { declared: true }).flags).not.toMatch(/--migrate/);
    expect(plan(shared, { declared: true }).lines).toMatch(/database is shared/);
    expect(plan(shared, { own: true }).flags).toMatch(/--migrate .* --db shared --db-per-worktree true/);
    // a project whose gate asks before a migration: verify runs as before, no question at each one
    for (const gate of ['ask', 'deny'] as const) {
      expect(plan(D1, { gate, declared: true }).flags).not.toMatch(/--migrate/);
      expect(plan(D1, { gate, declared: true }).lines).toMatch(/gate does not let `npm run db:migrate:local` run/);
    }
    // nothing to run the app with: migrating proves nothing
    expect(plan({ commands: { migrate: 'm' } }, { declared: true }).flags).toBe('');
  });

  it('remoteDb: the host of a database URL that is not this machine — from the worktree\'s env files, the profile\'s, the environment', () => {
    const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-url-')));
    try {
      const env = (s: string): void => fs.writeFileSync(path.join(wt, '.env'), s);
      expect(remoteDb(wt, {}, {})).toBeNull();
      for (const local of ['postgres://u:p@localhost:5432/x', 'postgresql://127.0.0.1/x', 'mysql://root@[::1]:3306/x', 'postgres://u:p@db:5432/x', 'mongodb://host.docker.internal/x', 'file:./dev.db', 'postgres:///x']) {
        env(`DATABASE_URL="${local}"\n`); expect(remoteDb(wt, {}, {}), local).toBeNull();
      }
      env('# x\nexport DATABASE_URL=\'postgres://u:p%40@ep-cool.eu-central-1.aws.neon.tech/x?sslmode=require\'\n'); expect(remoteDb(wt, {}, {})).toBe('ep-cool.eu-central-1.aws.neon.tech');
      env('DB_HOST=10.0.0.4\n'); expect(remoteDb(wt, {}, {})).toBe('10.0.0.4');
      env('API_URL=https://api.example.com\n'); expect(remoteDb(wt, {}, {})).toBeNull();
      for (const [line, host] of [['DB_SERVER=sql.example.com,1433', 'sql.example.com'], ['DB_CONNECTION_STRING=Server=tcp:x.database.windows.net,1433;Database=y', 'x.database.windows.net'],
        ['DATABASE_DSN="host=pg.example.com dbname=x"', 'pg.example.com'], ['DATABASE_URL=postgres://localhost/x?host=db.example.com', 'db.example.com'], ['DATABASE_URL=oracle://u@db.example.com/x', 'db.example.com'],
        ['DB_HOST=prod-db', 'prod-db'], ['DATABASE_URL=postgres://u:p@warehouse/x', 'warehouse'],
        ['DB_CONNECTION=mysql', null], ['DB_CONNECTION_STRING=Server=localhost;Database=y', null], ['DATABASE_URL=postgres:///x?host=/var/run/postgresql', null], ['DB_HOST=postgres', null], ['DATABASE_URL=file:./x.db', null], ['DATABASE_URL=sqlite://x.db', null]] as const) {
        env(`${line}\n`); expect(remoteDb(wt, {}, {}), line).toBe(host);
      }
      // one word is this machine's when the project's compose file names it
      fs.writeFileSync(path.join(wt, 'docker-compose.yml'), 'services:\n  warehouse:\n    image: postgres\n');
      env('DB_HOST=warehouse\n'); expect(remoteDb(wt, {}, {})).toBeNull();
      env('API_URL=https://api.example.com\n');
      expect(remoteDb(wt, {}, { DATABASE_URL: 'mongodb+srv://u:p@c0.mongodb.net/x' })).toBe('c0.mongodb.net');
      fs.mkdirSync(path.join(wt, 'apps', 'api'), { recursive: true }); fs.writeFileSync(path.join(wt, 'apps', 'api', '.env.local'), 'DATABASE_URL=mysql://u@sql.example.com/x\n');
      expect(remoteDb(wt, { surfaces: [{ path: 'apps/api' }] }, {})).toBe('sql.example.com');
    } finally { fs.rmSync(wt, { recursive: true, force: true }); }
  });

  it('a worktree has its own database when the slot registry lists its branch', () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-db-'))); const wt = path.join(base, 'wt');
    try {
      fs.mkdirSync(path.join(base, '.worktrees')); fs.mkdirSync(wt);
      execFileSync('git', ['init', '-q', '-b', 'feature/x', wt]);
      execFileSync('git', ['-C', wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'i']);
      const prof = { isolation: { db_per_worktree: true } };
      expect(ownDb(base, wt, prof)).toBe(false);
      fs.writeFileSync(path.join(base, '.worktrees', 'slots.tsv'), 'x\t1\n');
      expect(ownDb(base, wt, prof)).toBe(true);
      expect(ownDb(base, wt, { isolation: {} })).toBe(false);
      expect(ownDb(wt, wt, prof)).toBe(false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('a PASS that never ran the declared e2e is INCOMPLETE: verify again, then a CP2 — never CP3', () => {
    const pass = (checks: unknown[]) => ({ verdict: 'PASS', checks });
    expect(verifySignal(TEPIDA, pass([{ name: 'ready', status: 'PASS' }]))).toBe('INCOMPLETE');
    expect(verifySignal(TEPIDA, pass([{ name: 'e2e', status: 'PASS' }]))).toBe('PASS');
    expect(verifySignal({ commands: {} }, pass([{ name: 'smoke', status: 'PASS' }]))).toBe('PASS');
    expect(verifySignal(TEPIDA, { verdict: 'FAIL', checks: [] })).toBe('FAIL');
    const pipe: PipelineInfo = { stages: [], next: { command: 'cohorte-ship', args: 'x', why: '' }, verdict: null };
    const sig: Signals = { pipeline: pipe, readiness: 'READY', verdict: { verdict: 'SHIP', blocking: 0, high: 0, medium: 0, aborted: null }, verify: 'INCOMPLETE', buildDead: false };
    const st = (stage: string) => ({ stage, runId: stage, model: 'sonnet', status: 'done' as const, costUsd: 0, startedAt: '', endedAt: '' });
    const mem = (stages: ReturnType<typeof st>[]): Memory => ({ rounds: 0, lastBlocking: null, reservationsAck: true, failures: {}, stages });
    expect(nextStep('x', sig, mem([st('build'), st('review'), st('verify')]), DEFAULTS)).toMatchObject({ kind: 'run', stage: 'verify' });
    expect(nextStep('x', sig, mem([st('review'), st('verify'), st('verify')]), DEFAULTS)).toMatchObject({ kind: 'checkpoint', cp: 'cp2' });
    expect(nextStep('x', { ...sig, verify: 'PASS' }, mem([st('verify')]), DEFAULTS)).toMatchObject({ kind: 'checkpoint', cp: 'cp3' });
  });
});

describe('COH-52 — the runtime DoD items verify proved are ticked by the engine', () => {
  const SPEC = [
    '---', 'status: frozen', '---', '## 9. Acceptance criteria / DoD',
    '- [ ] La réservation d\'un cours collectif fonctionne',
    '- [ ] The app starts and the feature\'s main flow works · runtime: e2e',
    '- [ ] Migrations apply and roll back on the dev DB (if `migrations: true`) · runtime: rollback',
    '- [ ] Mobile-first / responsive verified (if UI) · runtime',
    '- [ ] Mobile-first / responsive verified (if UI) · runtime: mobile',
    '- [ ] A screen looks right · runtime',
    '## 10. Notes', '- [ ] not a DoD line · runtime: e2e',
  ].join('\n');
  it('e2e PASS and mobile PASS: the main flow and mobile-first ticked (bare and tagged), nothing else', () => {
    const v = { verdict: 'PASS', checks: [{ name: 'e2e', status: 'PASS' }, { name: 'mobile', status: 'PASS' }, { name: 'rollback', status: 'SKIPPED' }] };
    const r = tickRuntimeDoD(SPEC, v);
    expect(r.ticked).toHaveLength(3);
    const lines = r.text.split('\n');
    expect(lines[5]).toMatch(/^- \[x\] The app starts/);
    expect(lines[6]).toMatch(/^- \[ \] Migrations/);
    expect(lines[7]).toMatch(/^- \[x\] Mobile-first/);
    expect(lines[8]).toMatch(/^- \[x\] Mobile-first/);
    expect(lines[9]).toMatch(/^- \[ \] A screen looks right/);
    expect(lines[4]).toMatch(/^- \[ \] La réservation/);
    expect(lines[11]).toMatch(/^- \[ \] not a DoD line/);
  });
  // audit CRLF-RUNTIME-DOD-NOT-TICKED
  it('a spec with CRLF line endings is ticked the same, and keeps its line endings', () => {
    const v = { verdict: 'PASS', checks: [{ name: 'e2e', status: 'PASS' }, { name: 'mobile', status: 'PASS' }] };
    const crlf = SPEC.replace(/\n/g, '\r\n');
    const r = tickRuntimeDoD(crlf, v);
    expect(r.ticked).toEqual(tickRuntimeDoD(SPEC, v).ticked);
    expect(r.ticked).toHaveLength(3);
    expect(r.text).toBe(tickRuntimeDoD(SPEC, v).text.replace(/\n/g, '\r\n'));
  });
  it('a failed or missing check ticks nothing', () => {
    expect(tickRuntimeDoD(SPEC, { verdict: 'FAIL', checks: [{ name: 'e2e', status: 'FAIL' }, { name: 'mobile', status: 'SKIPPED' }] }).ticked).toEqual([]);
    expect(tickRuntimeDoD(SPEC, null).ticked).toEqual([]);
    expect(tickRuntimeDoD(SPEC, { checks: [{ name: 'e2e', status: 'PASS' }, { name: 'e2e:web', status: 'FAIL' }] }).ticked).toEqual([]);
  });
});

describe('what verify did not check is said, in plain words', () => {
  const dod = (...l: string[]): string => `---\nfeature_id: f\ndesign_files: [https://www.figma.com/design/a/B]\n---\n# F\n\n## 9. Acceptance criteria / DoD\n${l.join('\n')}\n\n## Remediation\n- [ ] not a criterion · runtime\n`;
  const no = 'no local Playwright CLI (node_modules/.bin/playwright) — evidence not captured';

  it('a PASS without a browser: the screens and the criteria that rest on them are named', () => {
    const v = { verdict: 'PASS', checks: [{ name: 'smoke', status: 'PASS' }, { name: 'screenshot:web/cohorte', status: 'SKIPPED', note: no }, { name: 'screenshot:web/x', status: 'SKIPPED', note: no }, { name: 'mobile', status: 'SKIPPED', note: 'needs…' }] };
    const gaps = notChecked(v, dod('- [x] **C1** it lists the tickets', '- [ ] **C2** the row looks as the frame draws it · runtime', '- [x] starts · runtime: e2e', '- [ ] rolls back · runtime: rollback'));
    expect(gaps).toEqual(['no screenshot of `web/cohorte`, `web/x` (Playwright is not installed in this project)', 'the layout at phone width (360 px)', 'criterion not proven: C2 the row looks as the frame draws it']);
    expect(readyToShip(gaps)).toMatch(/^the review is clean and every check that ran passed — ready to ship, but not everything was checked: no screenshot of/);
  });
  it('a ticket with design files and no screenshot at all; a check the gate refused', () => {
    expect(notChecked({ verdict: 'PASS', checks: [{ name: 'smoke', status: 'PASS' }, { name: 'e2e', status: 'SKIPPED', note: 'denied by the project gate (gate.deny) — not run' }] }, dod()))
      .toEqual(['the screens the design draws were not looked at (no screenshot was taken)', '`e2e` did not run (denied by the project gate (gate.deny) — not run)']);
  });
  it('a verify that ran nothing is never "clean"', () => {
    const gaps = notChecked({ verdict: 'SKIPPED', reason: 'no runtime commands in the profile', checks: [] }, '# f\n');
    expect(readyToShip(gaps)).toBe('the review is clean — ready to ship, but nothing was checked on the running app (no runtime commands in the profile)');
  });
  it('everything ran, and a forward-only database: clean', () => {
    const v = { verdict: 'PASS', checks: [{ name: 'e2e', status: 'PASS' }, { name: 'screenshot:web/', status: 'PASS' }, { name: 'mobile', status: 'PASS' }, { name: 'rollback', status: 'SKIPPED', note: 'no commands.migrate_down in the profile' }] };
    expect(notChecked(v, dod('- [x] a · runtime: e2e', '- [ ] b · runtime: rollback'))).toEqual([]);
    expect(readyToShip([])).toBe('review and verification are clean — ready to ship');
    expect(notChecked(null, '')).toEqual([]);
  });
});
