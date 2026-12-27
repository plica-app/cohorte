'use strict';
// A feature's own worktree: what a project's scripts/new-feature.cjs and scripts/remove-feature.cjs do.
//
// Those two files are rendered by /cohorte-setup and committed in the project. They hold its values (slug, branch prefix,
// port bases, commands) and its stanzas (env, database) and hand them to start(); all the rest is here, in the installed
// core, so that a fix reaches every project with `cohorte update`.
//
//   start(name, project)          'new-feature' | 'remove-feature', on this process's arguments (runMain)
//   newFeature(project, argv)     → Promise<exit code>
//   removeFeature(project, argv)  → Promise<exit code>
//   findWorktree(porcelain, dir)  the worktree at exactly `dir` in `git worktree list --porcelain`, as git spells it · null
//   databaseName(slug, id)        <slug>_<id>, what is not a letter or a digit turned into `_`
//
// project: { from (the rendered script's folder), slug, branchPrefix, defaultBranch, ports: { api, web, … }, install,
//   migrate, dev, env(w), createDb(w), dropDb(w) } — `w` is what context() returns. The commands are the profile's: run
//   without a shell where the subset of lib/proc.cjs reads them, by bash for the others where there is one (never on
//   Windows: there an install command of that kind is refused before anything is created, a stanza's when it is reached).
//
// Exit codes: 0 done · 1 usage, or it cannot be done (the worktree exists, not a checkout) · 2 an id that is not
// kebab-case, a command this machine cannot run · else the code of the git or project command that failed.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { run, readCommand, runSteps } = require('./proc.cjs');
const { readText, readLines, writeText, appendLine, isFile, byteOrder, lockPathFor, withLock } = require('./files.cjs');
const { git, repoTop, gitCommonDir } = require('./git.cjs');
const { refusalLines } = require('./commands.cjs');
const { runMain } = require('./entry.cjs');

// The id becomes a branch name, a directory, a database name and a slot key: kebab-case only (what /cohorte-spec
// assigns), so nothing downstream has to quote or escape it.
const FEATURE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Ends the script: the message on stderr, the exit code. */
class Stop extends Error { constructor(message, code = 1) { super(message); this.code = code; } }

const say = (line) => { process.stdout.write(`${line}\n`); };
const warn = (line) => { process.stderr.write(`${line}\n`); };
/** Before a program writes to the same stdout and stderr: what was said here is out first (on Windows a pipe is written later). */
const flushed = () => Promise.all([process.stdout, process.stderr].map((s) => new Promise((done) => { s.write('', () => done()); })));
const shown = (p) => (/\s/.test(p) ? `"${p}"` : p);

const databaseName = (slug, id) => `${slug}_${id.replace(/[^a-zA-Z0-9]/g, '_').replace(/_+$/, '')}`;

/** One spelling per path: on Windows git prints `C:/x` where Node says `c:\x`, and the disk ignores case. */
const pathName = (p, platform) => (platform === 'win32' ? path.win32.resolve(p).toLowerCase() : p);
/** Whole path, never a part of it: `demo-auth` is not `demo-auth-2fa`. (`platform` is a parameter for the tests.) */
function findWorktree(porcelain, dir, platform = process.platform) {
  const want = pathName(dir, platform);
  const at = porcelain.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  return at.find((p) => pathName(p, platform) === want) || null;
}

// ── the slot registry: `<id>\t<slot>` per line ──────────────────────────────────────────────────────────────────
const rowsOf = (registry) => readLines(registry).map((l) => l.split('\t'));
const slotOf = (registry, id) => { const row = rowsOf(registry).find((r) => r[0] === id); return row && row[1] ? Number(row[1]) : null; };
/** One at a time: two features provisioned together must not get the same ports. */
const locked = (registry, fn) => withLock(lockPathFor('slots', registry), {}, fn);
function takeSlot(registry, id) {
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  return locked(registry, () => {
    const mine = slotOf(registry, id);
    if (mine !== null) return mine;
    const taken = new Set(rowsOf(registry).map((r) => r[1]));
    let slot = 1;
    while (taken.has(String(slot))) slot++;
    appendWhole(registry, `${id}\t${slot}`);
    return slot;
  });
}
function freeSlot(registry, id) {
  locked(registry, () => writeText(registry, readLines(registry).filter((l) => l.split('\t')[0] !== id).map((l) => `${l}\n`).join('')));
}

// ── files ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** Append a line of its own, also to a file whose last line has no line break. */
function appendWhole(file, line) {
  const text = readText(file);
  if (text && !text.endsWith('\n')) fs.appendFileSync(file, '\n');
  appendLine(file, line);
}
/** `cp -p`, the folders on the way made. */
function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  const st = fs.statSync(from);
  fs.utimesSync(to, st.atime, st.mtime);
}
/** Replace (or append) KEY=VALUE in a dotenv file: one definitive line per key. It may hold a secret: its owner's only. */
function setEnv(file, key, value) {
  const kept = readLines(file).filter((l) => !l.startsWith(`${key}=`));
  writeText(file, [...kept, `${key}=${value}`].map((l) => `${l}\n`).join(''), { mode: 0o600 });
}

// ── commands ────────────────────────────────────────────────────────────────────────────────────────────────────
/** The steps of a command: a string (the profile's form), or a list of words handed over as they are. */
function stepsOf(tool, name, cmd, cwd, env) {
  if (Array.isArray(cmd)) return [{ pipeline: [{ argv: cmd.map(String), env: {}, mergeStderr: false }] }];
  const full = { ...process.env, ...env };
  const read = readCommand(cmd, full, { cwd });
  if (!read.ok) throw new Stop(refusalLines(tool, cmd, read.reason, { name, env: full, cwd }).trimEnd(), 2);
  return read.steps;
}
/** Run it, its output going where ours goes. A failure ends the script with its code; `optional` ⇒ the code is returned. */
async function runCommand(tool, name, cmd, { cwd, env = {}, optional = false }) {
  const steps = stepsOf(tool, name, cmd, cwd, env);
  await flushed();
  // in this process's own group: whoever stops this script (the engine's job, Ctrl-C) stops the command with it
  const { status } = await runSteps(steps, { cwd, env, out: 1, err: 2, detached: false });
  if (status !== 0 && !optional) throw new Stop(`error: ${name} failed (exit ${status}): ${[].concat(cmd).join(' ')}`, status);
  return status;
}
/** git, its output shown as it writes it. → its exit code */
async function showGit(args, cwd, stderr = 2) {
  await flushed();
  return run('git', args, { cwd, stdout: 1, stderr }).status;
}

/** Where the feature lives, by the project's values. */
function placeOf(project, id) {
  const root = repoTop(project.from);
  if (!root) throw new Stop(`error: ${project.from} is not in a git checkout`);
  return {
    id, root, dir: path.join(path.dirname(root), `${project.slug}-${id}`),
    branch: `${project.branchPrefix}${id}`, db: databaseName(project.slug, id), registry: path.join(root, '.worktrees', 'slots.tsv'),
  };
}
/** What a stanza of the rendered script gets. */
function context(tool, name, at, extra = {}) {
  const { id, root, dir, branch, db } = at;
  return {
    id, root, dir, branch, db, ...extra,
    setEnv: (file, key, value) => setEnv(path.resolve(dir, file), key, value),
    copy: (file) => { const from = path.resolve(root, file); if (!isFile(from)) return false; copyFile(from, path.resolve(dir, file)); return true; },
    run: (cmd, opts = {}) => runCommand(tool, name, cmd, { ...opts, cwd: path.resolve(root, opts.cwd || '.') }),
  };
}

// ── new-feature ─────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Carry the feature's UNCOMMITTED files into the new worktree. It starts from the remote default branch, but a frozen
 * spec is not committed until /cohorte-ship: specs/<id>.md, specs/design/<id>.md and (once /cohorte-build has authored
 * it) the contract file <contract.path>/<id>.<ext> exist only in THIS checkout, and /cohorte-build in the worktree then
 * refused ("no frozen spec"). Every untracked or modified, non-ignored file whose name is `<id>.<anything>` — no profile
 * parsing needed, and the worktree is brand new, so nothing of its own is overwritten. Gitignored buffers
 * (specs/reports/) stay behind: they describe this checkout. → how many
 */
function carry({ id, root, dir }) {
  const listed = git(['ls-files', '-z', '--others', '--modified', '--exclude-standard'], { cwd: root, raw: true }).stdout.split('\0');
  const files = [...new Set(listed)].filter((rel) => rel.split('/').pop().startsWith(`${id}.`) && isFile(path.join(root, rel)));
  for (const rel of files) { copyFile(path.join(root, rel), path.join(dir, rel)); say(`→ carried ${rel} into the worktree`); }
  if (files.length) {
    say("   the worktree's copies are now the ones that evolve; delete the main checkout's once you");
    say('   are working there (git pull refuses to overwrite an untracked file when the PR merges)');
  } else warn(`   ! no uncommitted specs/${id}.md found to carry — /cohorte-build in the worktree needs a frozen spec`);
  return files.length;
}

/**
 * Local dev env files (COH-43). A dev server / e2e that needs local env declares it with a committed example next to it
 * (`.dev.vars.example`, `.env.example`). The real file (`.dev.vars`, `.env`) is never committed: when the main checkout
 * has none, it is created ONCE from the example with safe local values only (DEV_LOGIN=1, a freshly generated
 * SESSION_SECRET, MAIL_TRANSPORT=log — never a real secret), kept out of git through .git/info/exclude; then each new
 * worktree gets a copy.
 */
function localEnv({ root, dir }) {
  const SAFE = { DEV_LOGIN: () => '1', SESSION_SECRET: () => crypto.randomBytes(32).toString('hex'), MAIL_TRANSPORT: () => 'log' };
  const examples = git(['ls-files', '-z', '--', '.dev.vars.example', '*/.dev.vars.example', '.env.example', '*/.env.example'], { cwd: root, raw: true }).stdout.split('\0').filter(Boolean);
  for (const example of [...new Set(examples)].sort(byteOrder)) {
    const rel = example.slice(0, -'.example'.length);
    const src = path.join(root, rel);
    if (!isFile(src)) {
      if (!isFile(path.join(root, example))) continue; // committed, and deleted here
      fs.copyFileSync(path.join(root, example), src);
      const keys = readLines(src).map((l) => l.split('=')[0]);
      for (const [key, value] of Object.entries(SAFE)) if (keys.includes(key)) setEnv(src, key, value());
      say(`→ created ${rel} from ${example} (local dev values only)`);
    }
    if (git(['check-ignore', '-q', '--', rel], { cwd: root }).status !== 0) {
      appendWhole(path.join(gitCommonDir(root), 'info', 'exclude'), `/${rel.replace(/[\\*?[]/g, '\\$&')}`); // (`app/[slug]/.env` is no pattern)
    }
    if (!isFile(path.join(dir, rel))) { copyFile(src, path.join(dir, rel)); say(`→ copied ${rel} into the worktree`); }
  }
}

async function newFeature(project, argv) {
  const [id] = argv;
  if (!id || argv.length > 1) throw new Stop('usage: node scripts/new-feature.cjs <feature_id>');
  if (!FEATURE_ID.test(id)) throw new Stop(`error: feature id "${id}" must be kebab-case (a-z, 0-9, -; at most 63 chars), as /cohorte-spec assigns it`, 2);
  const at = placeOf(project, id);
  const { root, dir, branch } = at;
  for (const [name, base] of Object.entries(project.ports)) if (!Number.isInteger(base)) throw new Stop(`error: scripts/new-feature.cjs: ports.${name} is not a number — render the script again (/cohorte-setup)`);
  if (fs.existsSync(dir)) throw new Stop(`error: ${dir} already exists`);
  if (project.install.trim()) stepsOf('new-feature', 'install', project.install, dir); // refused now, not once the worktree is there

  const slot = takeSlot(at.registry, id);
  const ports = Object.fromEntries(Object.entries(project.ports).map(([name, base]) => [name, base + slot]));
  say(`→ feature '${id}' → slot ${slot}   (${[`db ${at.db}`, ...Object.entries(ports).map(([n, p]) => `${n} :${p}`)].join(' · ')})`);
  say(`→ creating worktree ${dir} on ${branch} (off ${project.defaultBranch})`);
  // Branch off the REMOTE ref when it exists: `git fetch origin <branch>` updates origin/<branch>, never the local one,
  // so branching off the local ref silently started every feature from wherever the local default branch last sat.
  await showGit(['fetch', '--quiet', 'origin', project.defaultBranch], root); // offline, no remote: from what is here
  const remote = `origin/${project.defaultBranch}`;
  const base = git(['rev-parse', '--verify', '-q', remote], { cwd: root }).status === 0 ? remote : project.defaultBranch;
  const added = await showGit(['worktree', 'add', '--no-track', '-b', branch, dir, base], root); // never track the default branch
  if (added !== 0) throw new Stop(`error: git could not create the worktree ${dir} on ${branch}`, added);

  const carried = carry(at);
  localEnv(at);
  if (project.env) await project.env(context('new-feature', 'the env stanza', at, { slot, ports }));
  if (project.createDb) await project.createDb(context('new-feature', 'the database stanza', at, { slot, ports }));
  if (project.install.trim()) {
    say(`→ ${path.basename(root)} install (shared store)`);
    await runCommand('new-feature', 'install', project.install, { cwd: dir });
  }

  const wide = Math.max(0, ...Object.keys(ports).map((n) => n.length));
  say(['', `✓ worktree ready: ${dir}   (branch ${branch}, slot ${slot})`,
    ...Object.entries(ports).map(([name, port]) => `  ${name.padEnd(wide)}  http://localhost:${port}`),
    '', 'Fully isolated — run its dev + migrations alongside other worktrees:',
    `  cd ${shown(dir)}`, ...[project.migrate].filter(Boolean).map((c) => `  ${c}`),
    ...[project.dev].filter(Boolean).map((c) => `  cd ${shown(dir)} && ${c}`),
    `  /cohorte-build ${id} → test → /cohorte-review ${id} → /cohorte-ship ${id}   (spec carried in: ${carried} file(s))`,
    '', `Tear down when merged:  node scripts/remove-feature.cjs ${id}`].join('\n'));
  return 0;
}

// ── remove-feature ──────────────────────────────────────────────────────────────────────────────────────────────
async function removeFeature(project, argv) {
  const usage = 'usage: node scripts/remove-feature.cjs <feature_id> [--drop-db]';
  const [id, ...flags] = argv;
  if (!id) throw new Stop(usage);
  // Every flag is read: an unknown one (a typo'd --drop-db, a --force this script never had) used to be ignored
  // silently, so the teardown ran with options the human did not get.
  const unknown = flags.find((f) => f !== '--drop-db');
  if (unknown !== undefined) throw new Stop(`error: unknown option "${unknown}"\n${usage}`);
  if (!FEATURE_ID.test(id)) throw new Stop(`error: feature id "${id}" must be kebab-case (a-z, 0-9, -)`, 2);
  const at = placeOf(project, id);
  const { root, dir, branch, registry } = at;

  say(`→ removing worktree ${dir}`);
  const there = findWorktree(git(['worktree', 'list', '--porcelain'], { cwd: root }).stdout, dir);
  if (there) {
    const removed = await showGit(['worktree', 'remove', there], root);
    if (removed !== 0) throw new Stop(`error: git kept the worktree ${dir} — nothing else was removed`, removed);
  } else say('   (no such worktree registered — skipping)');

  if (git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root }).status === 0) {
    if (await showGit(['branch', '-d', branch], root, 'ignore') === 0) say(`→ deleted merged branch ${branch}`);
    else {
      warn(`   ! branch ${branch} is not fully merged — kept it.`);
      warn(`     delete manually when ready:  git branch -D ${branch}`);
    }
  }

  if (isFile(registry)) { freeSlot(registry, id); say(`→ freed slot for '${id}'`); }
  if (flags.length && project.dropDb) await project.dropDb(context('remove-feature', 'the database stanza', at));
  say(`✓ feature '${id}' torn down`);
  return 0;
}

const SCRIPTS = { 'new-feature': newFeature, 'remove-feature': removeFeature };
/** The last line of a rendered script. */
function start(name, project) {
  runMain(async (argv) => {
    try { return await SCRIPTS[name](project, argv); } catch (e) {
      if (!(e instanceof Stop)) throw e;
      warn(e.message);
      return e.code;
    }
  }, { name });
}

module.exports = { start, newFeature, removeFeature, findWorktree, databaseName, FEATURE_ID };
