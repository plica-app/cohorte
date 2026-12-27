// COH-52: what the runtime verification of a ticket needs, computed from the profile instead of improvised by the agent.
//
//   local_env            the local dev env files (`apps/api/.dev.vars`…) a dev server and the e2e need: written from the
//                        profile's template into each worktree, and into the main checkout when it has none — never
//                        committed (`.git/info/exclude`), secrets generated (`{random}`), never a real one
//   verify.dev_server    the dev server: its command, ready probe and first port (`{port}`): verify-run.cjs takes the first
//                        free port from there, per ticket, and keeps its log (`{log}`)
//   verify.e2e_env       the variables the checks (the e2e) get, `{port}` and `{log}` substituted
//   screenshots          the routes the diff touched (verify.surfaces.<key>.routes, a file pattern with `{route}`) and the
//                        ones the design brief names, at 360 px and desktop — not only a fixed `/login`
//   tickRuntimeDoD       the runtime DoD items verify.json proves, ticked by the engine itself: `· runtime: <check>`, and
//                        the mobile-first item once the e2e passed and every route rendered at 360 px (`mobile`)
//
// Pure functions plus small file writes; never throws on a malformed profile (a hint is skipped, not an error).

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { namesDesignFiles } from './agents';

type Json = Record<string, any>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() && !v.trim().startsWith('<') ? v.trim() : null);
const SAFE_REL = /^[A-Za-z0-9._@-]+(\/[A-Za-z0-9._@-]+)*$/;
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface LocalEnvFile { path: string; vars: Record<string, string> }

/** The profile's `local_env` entries that are usable: a relative path inside the checkout, KEY=value pairs. */
export function localEnvOf(profile: Json): LocalEnvFile[] {
  const list = Array.isArray(profile?.local_env) ? profile.local_env : [];
  const out: LocalEnvFile[] = [];
  for (const e of list) {
    const p = typeof e?.path === 'string' ? e.path.trim().replace(/^\.\//, '') : '';
    if (!p || !SAFE_REL.test(p) || p.split('/').includes('..') || p.startsWith('.git/') || p.startsWith('.claude/')) continue;
    const vars: Record<string, string> = {};
    for (const [k, v] of Object.entries(e?.vars && typeof e.vars === 'object' ? e.vars : {})) {
      if (KEY.test(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) vars[k] = String(v);
    }
    out.push({ path: p, vars });
  }
  return out;
}

const randomSecret = (): string => crypto.randomBytes(32).toString('hex');

/** The text of a local env file from its template: `{random}` becomes a fresh secret (one per key). */
export function renderLocalEnv(vars: Record<string, string>): string {
  return Object.entries(vars).map(([k, v]) => `${k}=${v.split('{random}').join(randomSecret())}`).join('\n') + '\n';
}

function git(cwd: string, args: string[]): { code: number; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 });
  return { code: r.status === null ? -1 : r.status, out: (r.stdout || '').trim() };
}

/** Keeps a local env file out of git: `.git/info/exclude` of the repository (shared by its worktrees). */
function exclude(dir: string, rel: string): void {
  if (git(dir, ['check-ignore', '-q', '--', rel]).code === 0) return;
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).out;
  if (!common) return;
  const file = path.join(common, 'info', 'exclude');
  try {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (text.split('\n').includes(`/${rel}`)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}/${rel}\n`);
  } catch { /* a hint: the file is still local */ }
}

/**
 * Writes the profile's local env files where they are missing: the main checkout first (from the template), then the
 * worktree (a copy of the main checkout's, so both share their values; the template when there is none). Returns the
 * files written, relative to each checkout, prefixed with `main:` or `worktree:`.
 */
export function writeLocalEnv(root: string, worktree: string | null, profile: Json): string[] {
  const written: string[] = [];
  for (const e of localEnvOf(profile)) {
    const main = path.join(root, e.path);
    try {
      if (!fs.existsSync(main) && fs.existsSync(root)) {
        fs.mkdirSync(path.dirname(main), { recursive: true });
        fs.writeFileSync(main, renderLocalEnv(e.vars), { mode: 0o600 });
        written.push(`main:${e.path}`);
      }
      exclude(root, e.path);
      if (worktree && path.resolve(worktree) !== path.resolve(root) && fs.existsSync(worktree)) {
        const wt = path.join(worktree, e.path);
        if (!fs.existsSync(wt)) {
          fs.mkdirSync(path.dirname(wt), { recursive: true });
          if (fs.existsSync(main)) fs.copyFileSync(main, wt); else fs.writeFileSync(wt, renderLocalEnv(e.vars), { mode: 0o600 });
          written.push(`worktree:${e.path}`);
        }
      }
    } catch { /* never a reason to stop a stage */ }
  }
  return written;
}

/**
 * A route the diff touched, from a file and the surface's `routes` pattern (`apps/web/src/routes/{route}.tsx`): the
 * captured part, split on `/` and `.` (flat routes), without pathless layouts (`_app`, `__root`), groups (`(auth)`),
 * `index`/`route`/`page`/`layout`. A dynamic segment (`$id`, `[id]`, `:id`) has no URL to capture: null.
 */
export function routeOf(file: string, pattern: string): string | null {
  const i = pattern.indexOf('{route}');
  if (i < 0) return null;
  const pre = pattern.slice(0, i); const post = pattern.slice(i + '{route}'.length);
  if (!file.startsWith(pre) || !file.endsWith(post) || file.length <= pre.length + post.length) return null;
  const mid = file.slice(pre.length, file.length - post.length);
  const segs: string[] = [];
  for (const raw of mid.split('/').flatMap((x) => x.split('.'))) {
    if (!raw || raw.startsWith('-')) return null; // an ignored route file (TanStack's `-components/`)
    if (/^[$:[]/.test(raw) || raw.includes('$')) return null;
    if (raw.startsWith('_') || /^\(.*\)$/.test(raw) || ['index', 'route', 'page', 'layout'].includes(raw)) continue;
    segs.push(raw);
  }
  return `/${segs.join('/')}`;
}

/** The routes a design brief (or the spec's §8) names in backticks: `/settings`, `/courses/new` — static ones only. */
export function briefRoutes(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/`(\/[A-Za-z0-9_\-/]*)`/g)) {
    const r = m[1].replace(/\/+$/, '') || '/';
    if (r.startsWith('//') || /\.[a-z]{1,5}$/i.test(r)) continue;
    out.add(r);
  }
  return [...out];
}

/** The files this branch changed against the default branch (committed or not), and its untracked ones. */
export function touchedFiles(wt: string, defaultBranch: string): string[] {
  let mb = '';
  for (const ref of [`origin/${defaultBranch}`, defaultBranch]) { const r = git(wt, ['merge-base', ref, 'HEAD']); if (r.code === 0 && r.out) { mb = r.out; break; } }
  const files = new Set<string>();
  if (mb) for (const f of git(wt, ['diff', '--name-only', mb]).out.split('\n')) if (f) files.add(f);
  for (const f of git(wt, ['ls-files', '--others', '--exclude-standard']).out.split('\n')) if (f) files.add(f);
  return [...files];
}

/** What the plan needs to know of this checkout to bring its database up to date before the app starts. */
export interface DbPlace { /** the gate's word on commands.migrate */ gate: 'allow' | 'ask' | 'deny'; /** the worktree has a database of its own (a row in isolation.registry) */ own: boolean;
  /** the spec says `migrations: true` */ declared: boolean; /** the host of its database URL when that is another machine (remoteDb) */ remote: string | null }
/** Whether the worktree's slot registry gives it a database of its own (verify-run applies the same rule). */
export function ownDb(root: string, wt: string, profile: Json): boolean {
  if (profile?.isolation?.db_per_worktree !== true || path.resolve(root) === path.resolve(wt)) return false;
  const id = git(wt, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim().split('/').pop();
  try { return fs.readFileSync(path.resolve(root, str(profile.isolation.registry) || '.worktrees/slots.tsv'), 'utf8').split('\n').some((l) => !!id && l.split('\t')[0] === id); } catch { return false; }
}

const DB_SCHEME = /^(?:jdbc:)?(?:prisma\+)?(?:postgres(?:ql)?|mysql2?|mariadb|mongodb(?:\+srv)?|sqlserver|mssql|cockroach(?:db)?|libsql)(?:\+\w+)?:\/\//i;
const DB_KEY = /(?:^|_)(?:DB|DATABASE|PG|POSTGRES(?:QL)?|MYSQL|MARIADB|MONGO(?:DB)?)_?(URL|URI|DSN|HOST|HOSTNAME|SERVER|CONN(?:ECTION)?(?:_?STR(?:ING)?)?)$/i;
const isLocalHost = (h: string): boolean => !h || /^(?:localhost|.*\.localhost|127\.[\d.]+|0\.0\.0\.0|::1|host\.docker\.internal|.*\.local)$/.test(h);
/** A host of one word is this machine's when it is the usual name of a compose service, or one the project's compose files name; any other is a machine of the network. */
const SERVICE = /^(?:(?:my)?(?:db|database|sql|postgres(?:ql)?|pg|pgsql|mysql|mariadb|mongo(?:db)?|mssql|sqlserver|cockroach(?:db)?|libsql)\d*)$/;
function composeNames(wt: string): string {
  let out = '';
  for (const d of ['.', '.devcontainer', 'docker']) {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(wt, d)); } catch { /* not there */ }
    for (const n of names) if (/^(?:docker-)?compose.*\.ya?ml$/.test(n)) try { out += `\n${fs.readFileSync(path.join(wt, d, n), 'utf8')}`; } catch { /* unreadable */ }
  }
  return out;
}
const isService = (h: string, compose: string): boolean => SERVICE.test(h) || new RegExp(`^\\s+(?:(?:container_name|hostname):\\s*)?["']?${h.replace(/[^a-z0-9_-]/g, '\\$&')}["']?:?\\s*$`, 'mi').test(compose);
const bare = (h: string): string => (/^\[([^\]]*)\]/.exec(h)?.[1] ?? h.replace(/^tcp:/i, '').replace(/[,\\].*$/, '').replace(/:\d+$/, '')).trim().toLowerCase();
/** The hosts one variable names, when it is a database's: a URL by its scheme or its name, a DB_HOST. */
function dbHosts(key: string, value: string): string[] {
  const named = DB_KEY.exec(key);
  // "Server=tcp:db.example.com,1433;Database=x", "host=db.example.com dbname=x"
  const pairs = named && !value.includes('://') ? [...value.matchAll(/(?:^|[;\s])(?:server|data source|host|hostaddr|addr(?:ess)?)\s*=\s*([^;\s]+)/gi)].map((m) => m[1]) : [];
  if (pairs.length) return pairs.filter((h) => !h.startsWith('/')).map(bare);
  if (named && /^(?:HOST|SERVER)/i.test(named[1]) && !value.includes('://')) return value.startsWith('/') ? [] : [bare(value)];
  if (!DB_SCHEME.test(value) && !(named && /^(?!file:|sqlite)[a-z][\w+.-]*:\/\//i.test(value))) return [];
  const authority = /:\/\/([^/?#;\s]*)/.exec(value)?.[1] || '';
  // `?host=` wins over the authority where the driver reads it: both count
  const query = [...value.matchAll(/[?&;](?:host|hostaddr|server(?:name)?)=([^&;#\s]+)/gi)].flatMap((m) => { try { return decodeURIComponent(m[1]).split(','); } catch { return [m[1]]; } }).filter((h) => !h.startsWith('/'));
  return [...authority.slice(authority.lastIndexOf('@') + 1).split(','), ...query].map(bare);
}
/**
 * The host of the project's database when it is not this machine: from the environment, and the env files of the worktree,
 * its surfaces and `local_env`. Null: local, a file, or nothing says. Any remote one counts: which of them the
 * migration command reads is its own business.
 */
export function remoteDb(wt: string, profile: Json, env: Record<string, string | undefined>): string | null {
  let compose: string | undefined;
  const remote = (k: string, v: string): string | undefined => dbHosts(k, v).find((h) => !isLocalHost(h) && (/[.:]/.test(h) || !isService(h, compose ??= composeNames(wt))));
  for (const [k, v] of Object.entries(env)) { const h = v ? remote(k, v) : undefined; if (h) return h; }
  const local = localEnvOf(profile).map((e) => e.path);
  const dirs = new Set(['.', ...local.map((f) => path.dirname(f)), ...(Array.isArray(profile?.surfaces) ? profile.surfaces : []).map((s: Json) => str(s?.path)).filter((d: string | null): d is string => !!d && !d.includes('*'))]);
  const files = new Set(local);
  for (const d of dirs) {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(wt, d)); } catch { /* not there */ }
    for (const n of names) if (/^(?:\.env(?:\..+)?|\.dev\.vars)$/.test(n) && !/\.(?:example|sample|template|dist)$/.test(n)) files.add(path.join(d, n));
  }
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(wt, f), 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/.exec(line);
      const v = m ? /^(["'])(.*?)\1/.exec(m[2])?.[2] ?? m[2].replace(/\s+#.*$/, '').trim() : '';
      const h = m && v ? remote(m[1], v) : undefined;
      if (h) return h;
    }
  }
  return null;
}

export interface VerifyPlan { lines: string[]; flags: string[]; screenshots: { name: string; url: string }[] }

/** A stable per-ticket offset (0, 2, … 98) from the first port: parallel verifies start their search apart. */
const offsetOf = (id: string): number => (parseInt(crypto.createHash('sha1').update(id).digest('hex').slice(0, 6), 16) % 50) * 2;

/**
 * The verify-run.cjs flags for this ticket, from the profile: the dev server with its `{port}` and log, the e2e and its
 * environment, the screenshots of the touched routes. Empty when the profile declares none of it (the agent builds
 * the call from the profile as before).
 */
export function verifyPlan(profile: Json, id: string, files: string[], brief: string, place: DbPlace = { gate: 'allow', own: false, declared: false, remote: null }): VerifyPlan {
  const v = profile?.verify && typeof profile.verify === 'object' ? profile.verify : {};
  const flags: string[] = []; const lines: string[] = [];
  const ds = v.dev_server && typeof v.dev_server === 'object' ? v.dev_server : null;
  const dev = str(ds?.command); const ready = str(ds?.ready);
  const port = Number.isInteger(ds?.port) && ds.port > 1024 && ds.port < 65000 ? ds.port : null;
  // (a value with double quotes goes between single ones: PowerShell does not read `\"`)
  const q = (s: string): string => (s.includes('"') && !s.includes("'") ? `'${s}'` : JSON.stringify(s));
  if (dev && ready) {
    flags.push(`--dev ${q(dev)}`, `--ready ${q(ready)}`);
    if (port) flags.push(`--port-from ${port + offsetOf(id)}`);
    lines.push(`The dev server: \`${dev}\`, ready at ${ready}${port ? ` — verify-run.cjs gives this ticket the first free port from ${port + offsetOf(id)} as {port}` : ''}; its output is {log} (the run's dev.log).`);
  }
  const e2e = str(profile?.commands?.e2e);
  if (e2e) {
    flags.push(`--check ${q(`e2e=${e2e}`)}`);
    lines.push(`The e2e is declared (\`${e2e}\`): it RUNS, and a failing e2e is a FAIL of this verify — never skipped, never "passed with failures".`);
  }
  // A worktree's own database is empty at first, then behind what the default branch merged: the app starts on tables
  // that are not there and every e2e waits for its timeout. So it is migrated whatever the spec says — and what fails
  // there is no defect of a ticket that declares no migration. Any other database is somebody's: only a ticket that
  // declares a migration applies one to it. One on another machine that the profile does not call its own is not even
  // the worktree's, whatever the registry says; a shared one is never touched; and a command the gate asks about is
  // not worth a question at every verify
  const migrate = str(profile?.commands?.migrate);
  if (migrate && !migrate.startsWith('<') && ((dev && ready) || e2e || str(profile?.commands?.dev))) {
    if (v.db === 'shared' && !place.own) lines.push(`The database is shared (verify.db): this verify applies no migration (\`${migrate}\`). Checks that fail on a missing table or column fail on that, not on the code — say so.`);
    else if (!place.declared && !place.own) lines.push(`The spec declares no migration and this worktree has no database of its own: the database is used as it is (no \`${migrate}\`). Checks that fail on a missing table or column fail on that, not on the code — say so.`);
    else if (!place.declared && !str(v.db) && place.remote) lines.push(`The database is on ${place.remote}, and the profile does not say whose it is (verify.db): this verify applies no migration (\`${migrate}\`) for a ticket that declares none. Checks that fail on a missing table or column fail on that, not on the code — say so.`);
    else if (place.gate !== 'allow') lines.push(`The project's gate does not let \`${migrate}\` run without a person: the database is used as it is. Checks that fail on a missing table or column fail on that, not on the code — say so.`);
    else {
      flags.unshift(`--migrate ${q(migrate)}`, `--db ${v.db === 'shared' ? 'shared' : 'local'}`, `--db-per-worktree ${profile?.isolation?.db_per_worktree === true}`, `--slots ${q(str(profile?.isolation?.registry) || '.worktrees/slots.tsv')}`, ...(place.declared ? [] : ['--migrate-optional']));
      lines.push(place.declared ? `The ticket's migrations are applied first (\`${migrate}\`). Add \`--migrate-down\` when the profile has a down command.`
        : `This worktree's own database is brought up to date first (\`${migrate}\`): a new one is empty. The spec declares no migration, so a failure is SKIPPED with its reason (\`--migrate-optional\`), never a defect of this ticket. No \`--migrate-down\`.`);
    }
  }
  const env = v.e2e_env && typeof v.e2e_env === 'object' ? v.e2e_env : {};
  // The same values as local_env's vars (text, number, boolean). One that cannot be passed is named in the plan, never
  // dropped in silence: an unquoted `{port}` is read by the profile's YAML as an empty map, and the e2e would run
  // without its port (audit E2E-ENV-VALUE-TYPES-DROPPED).
  const skipped: string[] = [];
  for (const [k, val] of Object.entries(env)) {
    if (KEY.test(k) && (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean')) flags.push(`--env ${q(`${k}=${val}`)}`);
    else skipped.push(k);
  }
  if (skipped.length) lines.push(`NOT passed to the e2e — verify.e2e_env gives ${skipped.map((k) => `\`${k}\``).join(', ')} no usable value (a name that is not a variable name, an empty value, or a placeholder written without quotes: write \`KEY: "{port}"\`). Say so in the verify report: the e2e runs without ${skipped.length === 1 ? 'it' : 'them'}.`);
  const shots: { name: string; url: string }[] = [];
  if (v.screenshots !== 'off') {
    const surfaces = v.surfaces && typeof v.surfaces === 'object' ? v.surfaces : {};
    let briefDone = false;
    for (const [key, s] of Object.entries<any>(surfaces)) {
      const base = str(s?.base_url) || (ready && /^https?:\/\//.test(ready) ? ready.replace(/^(https?:\/\/[^/]+).*$/, '$1') : null);
      if (!base) continue;
      const routes = new Set<string>();
      const pattern = str(s?.routes);
      if (pattern) for (const f of files) { const r = routeOf(f, pattern); if (r) routes.add(r); }
      if (!briefDone) { for (const r of briefRoutes(brief)) routes.add(r); briefDone = true; }
      if (!routes.size) for (const p of Array.isArray(s?.paths) ? s.paths : []) if (typeof p === 'string' && p.startsWith('/')) routes.add(p);
      for (const r of [...routes].slice(0, 8)) shots.push({ name: `${key}${r}`, url: `${base.replace(/\/+$/, '')}${r}` });
    }
  }
  for (const s of shots) flags.push(`--screenshot ${q(`${s.name}=${s.url}`)}`);
  if (shots.length) lines.push(`Screenshots of the routes this ticket touched, at 360 px and desktop: ${shots.map((s) => s.name).join(', ')}.`);
  return { lines, flags, screenshots: shots };
}

/**
 * The verify.json's verdict for the autopilot: a PASS that never ran the e2e the profile declares proves no flow —
 * "INCOMPLETE" (verify runs again; twice, a CP2). Anything else as written.
 */
export function verifySignal(profile: Json, verify: Json | null): string | null {
  const verdict = typeof verify?.verdict === 'string' ? verify.verdict : null;
  if (verdict !== 'PASS' || !str(profile?.commands?.e2e)) return verdict;
  const checks: Json[] = Array.isArray(verify?.checks) ? verify!.checks : [];
  return checks.some((c) => typeof c?.name === 'string' && (c.name === 'e2e' || c.name.startsWith('e2e:')) && c.status === 'PASS') ? verdict : 'INCOMPLETE';
}

/**
 * Ticks the spec's runtime DoD items verify.json proves: `· runtime: <check>` when every check named `<check>` or
 * `<check>:…` passed; the bare mobile-first/responsive item when the `mobile` check passed (the e2e passed and every
 * touched route rendered at 360 px). Never unticks, never touches another line. Returns the new text and the items.
 */
export function tickRuntimeDoD(spec: string, verify: Json | null): { text: string; ticked: string[] } {
  const checks: Json[] = Array.isArray(verify?.checks) ? verify!.checks : [];
  const passed = (name: string): boolean => {
    const mine = checks.filter((c) => typeof c?.name === 'string' && (c.name === name || c.name.startsWith(`${name}:`)));
    return mine.length > 0 && mine.every((c) => c.status === 'PASS');
  };
  const ticked: string[] = [];
  let inside = false;
  const out = spec.split('\n').map((line) => {
    if (/^#{1,3} /.test(line)) { inside = /acceptance criteria|definition of done|\bdod\b/i.test(line); return line; }
    // a spec checked out with CRLF (Git for Windows' autocrlf) keeps its `\r`: `.` stops before it, so it is matched
    // apart and written back — the file's line endings are not ours to change (audit CRLF-RUNTIME-DOD-NOT-TICKED)
    const m = /^(\s*[-*] )\[ \](.*?)(\r?)$/.exec(line);
    if (!inside || !m) return line;
    const tag = /·\s*runtime(?::\s*([A-Za-z0-9_-]+))?/.exec(m[2]);
    if (!tag) return line;
    const ok = tag[1] ? passed(tag[1]) : (/mobile|responsive/i.test(m[2]) && passed('mobile'));
    if (!ok) return line;
    ticked.push(m[2].trim());
    return `${m[1]}[x]${m[2]}${m[3]}`;
  });
  return { text: out.join('\n'), ticked };
}

const quoted = (names: string[]): string => names.map((n) => `\`${n}\``).join(', ');
/**
 * What this verify did NOT prove, in plain words, for CP3: a PASS speaks for the checks that ran, never for the ones
 * that were skipped. Four sources: a verify that ran nothing; the checks it skipped, with why; the screens of a ticket
 * whose spec names design files, when no screenshot was taken; the criteria only a running app proves (`· runtime`)
 * still open in the spec. None of them stops the line — a tool missing here is no defect of the ticket — but the person
 * who approves the ship reads them. A rollback nobody can run (a forward-only database) is a decision, not a gap.
 */
export function notChecked(verify: Json | null, spec: string): string[] {
  if (!verify || typeof verify.verdict !== 'string') return [];
  const out: string[] = [];
  const checks: Json[] = (Array.isArray(verify.checks) ? verify.checks : []).filter((c: Json) => typeof c?.name === 'string');
  const note = (c: Json): string => (typeof c.note === 'string' ? c.note.replace(/\s+/g, ' ').trim().slice(0, 160) : '');
  if (verify.verdict === 'SKIPPED') out.push(`nothing was checked on the running app${str(verify.reason) ? ` (${String(verify.reason).slice(0, 160)})` : ''}`);
  const skipped = checks.filter((c) => c.status === 'SKIPPED');
  const shots = skipped.filter((c) => c.name.startsWith('screenshot:'));
  const looked = checks.some((c) => c.name.startsWith('screenshot:') && c.status === 'PASS');
  if (shots.length) {
    const why = /no local Playwright/i.test(note(shots[0])) ? 'Playwright is not installed in this project' : note(shots[0]);
    out.push(`no screenshot of ${quoted(shots.map((c) => c.name.slice('screenshot:'.length)))}${why ? ` (${why})` : ''}`);
  } else if (!looked && namesDesignFiles(spec)) out.push('the screens the design draws were not looked at (no screenshot was taken)');
  for (const c of skipped) {
    if (c.name.startsWith('screenshot:') || (c.name === 'rollback' && !/denied|refus/i.test(note(c)))) continue;
    if (c.name === 'mobile') out.push('the layout at phone width (360 px)');
    else out.push(`\`${c.name}\` did not run${note(c) ? ` (${note(c)})` : ''}`);
  }
  let inside = false;
  for (const line of spec.split(/\r?\n/)) {
    if (/^#{1,3} /.test(line)) { inside = /acceptance criteria|definition of done|\bdod\b/i.test(line); continue; }
    const m = inside ? /^\s*[-*] \[ \]\s*(.*?)\s*·\s*runtime(?::\s*([A-Za-z0-9_-]+))?(.*)$/.exec(line) : null;
    if (!m || m[2] === 'rollback' || /N\/A/.test(m[3])) continue;
    out.push(`criterion not proven: ${m[1].replace(/[*_`]/g, '').slice(0, 160)}`);
  }
  return out.slice(0, 8);
}
