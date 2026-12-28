'use strict';
// Programmatic port of the /cohorte-check checks (core/commands/cohorte-check.md), so
// `cohorte doctor` can report without a coding agent in the loop.
// Read-only: inspects files only. Checks that need a live process (MCP connectivity,
// git worktree state, DesignSync) are reported as `skip` with a note — the node server
// can't run them, and honest "not checked here" beats a false green.

const fs = require('fs');
const path = require('path');
const { parseProfileBlock, profileJsonText } = require('./yaml');
const { versions } = require('./versions');
const identity = require('./identity');
const { designServer, designSurfaceGaps, isToolOf, providerEntry, shCallers, SH_CALLERS_WHY, machineAgents, MACHINE_AGENTS_WHY, nodeForm, oldScriptCalls, missingScripts, cmpSemver, AND, UPGRADE, isOurCommand, GATE_FILE, LAUNCHER_FILE } = require('./project');
const { checkProfileCommands, legacySecretScan } = require('../scripts/lib/commands.cjs');
const { hasBash, startProgramSync: spawnSync } = require('../scripts/lib/proc.cjs');
const { renameOver } = require('../scripts/lib/files.cjs');
const { findPython } = require('../scripts/lib/python.cjs');

// Shipped (non-surface) agent names, installed machine-wide. Never reported as stray surface agents.
const FIXED_AGENTS = new Set(['cohorte-review', 'cohorte-release', 'cohorte-profile-reader', 'cohorte-tracker-jira', 'implementer.template']);
const WORKFLOWS = ['cohorte-review.js', 'cohorte-audit.js'];
const PROFILE_JSON = path.join('.claude', 'profile.json');

// The spec lifecycle (profile/schema/spec-status.md).
const VALID_STATUS = ['draft', 'frozen', 'in-progress', 'in-review', 'shipped', 'merged', 'blocked', 'abandoned'];

// Artifacts the pipeline itself writes into specs/ that are NOT feature specs and have no
// front-matter status. `/cohorte-audit` writes specs/refactor-backlog.md by design, so scanning it
// as a spec made /cohorte-check warn about a file cohorte had just created — a false positive that
// fired in every project that had ever run /cohorte-audit. `_`-prefixed files (e.g. _template.md)
// are already skipped by the reader below.
const NON_SPEC_FILES = new Set(['refactor-backlog.md']);

const exists = p => { try { return fs.existsSync(p); } catch { return false; } };
const readText = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const isTrue = v => v === true;
// Anything but a list counts as empty: a hand-edited `deny:` that parses to a map made `new Set({})` throw, and the
// whole doctor died on it (audit yaml-multiline-flow).
const sameSet = (a, b) => {
  const A = new Set(Array.isArray(a) ? a : []), B = new Set(Array.isArray(b) ? b : []);
  if (A.size !== B.size) return false;
  for (const x of A) if (!B.has(x)) return false;
  return true;
};

// Paths are reported to a human looking at a repo: show them relative to it.
const rel = (projectRoot) => (p) => {
  const r = path.relative(projectRoot, p);
  return r && !r.startsWith('..') ? r : p;
};

function mk(id, label, status, detail, fix) {
  return fix ? { id, label, status, detail, fix } : { id, label, status, detail };
}

// --- individual checks -------------------------------------------------------

function checkCore(v, isProject) {
  if (v.installMode === 'none') {
    return mk('core', 'Core & pointer', 'bad', 'cohorte is not installed on this machine',
      `npm i -g @plica/cohorte${AND} cohorte install`);
  }
  if (isProject && v.pointer.present && v.pointer.core_version && v.pointer.core_version !== v.installedVersion) {
    // never `sync` here: it would put an older gate in the project
    if (cmpSemver(v.pointer.core_version, v.installedVersion) === 1) {
      return mk('core', 'Core & pointer', 'warn',
        `the project is on core ${v.pointer.core_version}, newer than the installed ${v.installedVersion}`, UPGRADE);
    }
    return mk('core', 'Core & pointer', 'warn',
      `pointer says core ${v.pointer.core_version} but the installed core is ${v.installedVersion}`,
      'cohorte sync   (bumps .claude/pipeline.json — commit it)');
  }
  if (v.freshness === -1) {
    return mk('core', 'Core & pointer', 'warn',
      `core ${v.installedVersion} installed; npm latest is ${v.latest}`,
      UPGRADE);
  }
  const tail = v.latest ? `, npm latest ${v.latest}` : '';
  return mk('core', 'Core & pointer', 'ok', `core ${v.installedVersion}${tail}`);
}

// A stored command that pipes into tail/head loses its exit status unless pipefail is set: the
// preflight and verify-run.cjs set it, but an agent's own Bash call does not.
function maskedPipes(profile) {
  const out = [];
  const look = (where, v) => {
    if (typeof v === 'string' && /\|\s*(tail|head)\b/.test(v) && !/pipefail/.test(v)) out.push(where);
  };
  for (const [k, v] of Object.entries((profile && profile.commands) || {})) look(`commands.${k}`, v);
  for (const s of (profile && profile.surfaces) || []) {
    for (const k of ['test_cmd', 'test_quiet_cmd', 'lint_cmd', 'lint_quiet_cmd', 'typecheck_cmd', 'build_cmd']) look(`${s.key}.${k}`, s[k]);
  }
  return out;
}

// `surfaces` as every check reads it: a list of maps. A map keyed by name (`surfaces:` / `backend:` / `path: …`, a
// natural hand edit) or an empty `-` item made the checks iterate a non-list or read a key of null, and doctor died
// with a raw TypeError instead of saying so (audit DOCTOR-CRASH-ON-SURFACES-SHAPE).
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const surfacesOf = (profile) => (profile && Array.isArray(profile.surfaces) ? profile.surfaces.filter(isMap) : []);
const surfacesMalformed = (profile) => !!profile && profile.surfaces != null
  && (!Array.isArray(profile.surfaces) || profile.surfaces.some((s) => !isMap(s)));

function checkProfile(profile, hasPipelineMd, malformed) {
  if (!hasPipelineMd) {
    return mk('profile', 'Profile (PIPELINE.md)', 'bad', 'PIPELINE.md not found',
      '/cohorte-setup   (generate the project profile)');
  }
  if (!profile) {
    return mk('profile', 'Profile (PIPELINE.md)', 'bad',
      'PIPELINE.md present but its `yaml pipeline-profile` block is missing or unparseable',
      '/cohorte-setup   (or fix the fenced yaml block)');
  }
  if (malformed) {
    return mk('profile', 'Profile (PIPELINE.md)', 'bad',
      '`surfaces` must be a list of maps (`- key: backend` / `  path: apps/api`), one item per surface',
      'fix the `surfaces:` block in PIPELINE.md, then  cohorte sync');
  }
  const n = (profile.surfaces || []).length;
  const masked = maskedPipes(profile);
  if (masked.length) {
    return mk('profile', 'Profile (PIPELINE.md)', 'warn',
      `${masked.join(', ')} pipe(s) into tail/head without pipefail — an agent running it sees exit 0 on a red run`,
      'prefix it with `set -o pipefail; ` or use the runner\'s quiet flag (--reporter=dot, -q)');
  }
  return mk('profile', 'Profile (PIPELINE.md)', n ? 'ok' : 'warn',
    `${profile.name || 'unnamed'} · ${n} surface${n === 1 ? '' : 's'}`,
    n ? undefined : 'add at least one surface to §surfaces');
}

// The profile's commands are run without a shell where that gives what bash gives (scripts/lib/proc.cjs). A line written
// for a shell runs through bash on macOS and Linux; on Windows, or without bash, preflight.cjs / verify-run.cjs refuse
// it before anything runs, in the middle of a feature: said here first, with the line to write when there is a
// mechanical one. The secret-scan recipe cohorte used to document is still run (as secret-scan.cjs), for one version.
const plainReason = (r) => String(r).replace(/ \(.*\)$/s, ''); // the explanation in brackets: the line to write says it better
function checkCommands(profile, bash = hasBash()) {
  const label = 'Profile commands';
  if (!profile) return mk('commands', label, 'skip', 'no profile to read');
  const bad = checkProfileCommands(profile);
  const still = bad.filter((b) => legacySecretScan(b.command));
  const shell = bad.filter((b) => !still.includes(b));
  const calls = oldScriptCalls(profile).filter((c) => !still.some((b) => b.key === c.key));
  const old = calls.filter((c) => c.rewrite);
  if (!bad.length && !calls.length) return mk('commands', label, 'ok', 'none needs a shell: they run on every OS');
  // what to write for one command: its rewrite for every OS, with the pipeline's scripts by their Node names
  const how = (xs) => xs.map((x) => {
    const b = bad.find((y) => y.key === x.key); const c = old.find((y) => y.key === x.key);
    if (b && b.rewrite !== null) return `${x.key} to ${[].concat(b.rewrite).map((r) => `\`${nodeForm(r)}\``).join(' and ')}`;
    return c ? `${x.key} to \`${c.rewrite}\`${b ? ` (and ${b.note})` : ''}` : `${x.key}: ${b.note}`;
  }).join('  ·  ');
  const list = shell.map((b) => `${b.key} (${plainReason(b.reason)})`).join(', ');
  const recipe = still.length ? `${still.map((b) => b.key).join(', ')} is the old secret-scan recipe — it still runs in this version, not in the next` : '';
  const names = old.length ? `${old.map((c) => c.key).join(', ')} call(s) the .sh scripts — ${SH_CALLERS_WHY}` : '';
  // macOS and Linux run such a line with bash: nothing to repair here, only something to know before a Windows machine does
  const here = shell.length && bash ? `${shell.length} command(s) work here through bash, not on Windows: ${list}` : '';
  if (here && !still.length && !calls.length) return mk('commands', label, 'ok', `${here}. For every OS, change  ${how(shell)}`);
  const stops = shell.length && !bash ? `${shell.length} command(s) need a shell, and there is no bash to run them (none is used on Windows) — the review or the verify stops on: ${list}` : '';
  const change = [...(bash ? [] : shell), ...still, ...old.filter((c) => bash || !shell.some((b) => b.key === c.key))];
  return mk('commands', label, 'warn', [missingScripts(calls), stops, recipe, names, here].filter(Boolean).join('; '),
    change.length ? `in PIPELINE.md, change  ${how(change)}  then run  cohorte sync` : 'name an existing script in PIPELINE.md, then run  cohorte sync');
}

// `.claude/profile.json` is the parsed machine block agents read instead of the whole PIPELINE.md.
// The CONTENT decides freshness — compared byte for byte with what `cohorte sync` would write now,
// through the same serializer. Modification times alone cannot: git does not preserve them (a fresh
// clone can show the JSON "older" than PIPELINE.md while identical), and sync rightly leaves an
// identical file alone after a prose-only edit. mtime only names the likely cause of a mismatch.
function checkProfileJson(pipelineMd, projectRoot) {
  const want = pipelineMd != null ? profileJsonText(pipelineMd) : null;
  if (!want) return mk('profile-json', 'Profile cache (.claude/profile.json)', 'skip', 'no parseable profile block to cache');
  const file = path.join(projectRoot, PROFILE_JSON);
  const have = readText(file);
  if (have == null) {
    return mk('profile-json', 'Profile cache (.claude/profile.json)', 'warn',
      'missing — agents fall back to parsing PIPELINE.md themselves (slower, costlier)',
      'cohorte sync   (writes .claude/profile.json — commit it)');
  }
  // A Windows checkout with core.autocrlf rewrites line endings: that is not staleness.
  if (have.replace(/\r\n/g, '\n') !== want) {
    let older = false;
    try { older = fs.statSync(file).mtimeMs < fs.statSync(path.join(projectRoot, 'PIPELINE.md')).mtimeMs; } catch { /* unknown */ }
    return mk('profile-json', 'Profile cache (.claude/profile.json)', 'warn',
      older ? 'stale — PIPELINE.md was edited after the last sync; agents read the old machine block'
        : 'differs from a fresh parse of PIPELINE.md (hand-edited?) — agents read the wrong machine block',
      'cohorte sync   (regenerates .claude/profile.json — commit it)');
  }
  if (isTracked(projectRoot, PROFILE_JSON) === false) {
    return mk('profile-json', 'Profile cache (.claude/profile.json)', 'warn',
      'fresh, but not committed — teammates\' agents fall back to parsing PIPELINE.md',
      `git add .claude/profile.json${AND} git commit`);
  }
  return mk('profile-json', 'Profile cache (.claude/profile.json)', 'ok', 'matches PIPELINE.md');
}

function checkAgents(profile, projectRoot, win = process.platform === 'win32') {
  if (!profile || !(profile.surfaces || []).length) {
    return mk('agents', 'Surfaces ↔ agents', 'skip', 'no surfaces to reconcile');
  }
  const agentsDir = path.join(projectRoot, '.claude', 'agents');
  const surfaceAgents = profile.surfaces.map(s => s.agent).filter(Boolean);
  const missing = surfaceAgents.filter(a => !exists(path.join(agentsDir, `${a}.md`)));
  let files = [];
  try { files = fs.readdirSync(agentsDir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)); }
  catch { /* dir absent → handled by `missing` */ }
  const orphans = files.filter(f => !FIXED_AGENTS.has(f) && !surfaceAgents.includes(f));
  if (missing.length) {
    return mk('agents', 'Surfaces ↔ agents', 'bad',
      `surface(s) with no rendered agent in .claude/agents: ${missing.join(', ')}`,
      '/cohorte-update   (re-renders the surface agents)');
  }
  if (orphans.length) {
    return mk('agents', 'Surfaces ↔ agents', 'warn',
      `agent file(s) with no owning surface: ${orphans.join(', ')}`,
      'remove the stale agent file, or add its surface to PIPELINE.md');
  }
  const old = shCallers(projectRoot);
  if (old.length) {
    return mk('agents', 'Surfaces ↔ agents', 'warn', `${old.join(', ')} still call the .sh scripts — ${SH_CALLERS_WHY}`,
      '/cohorte-update   (re-renders the surface agents)');
  }
  const machine = machineAgents(projectRoot);
  if (machine.length) {
    return mk('agents', 'Surfaces ↔ agents', 'warn', `${machine.join(', ')}: ${MACHINE_AGENTS_WHY}`,
      '/cohorte-update   (re-renders the surface agents)');
  }
  // Without Git Bash, Claude Code gives a Windows machine no Bash tool: such an agent has no shell to run its tests in.
  const noShell = !win ? [] : surfaceAgents.filter(a => { const t = agentTools(path.join(agentsDir, `${a}.md`)) || []; return t.includes('Bash') && !t.includes('PowerShell'); });
  if (noShell.length) {
    return mk('agents', 'Surfaces ↔ agents', 'warn', `${noShell.join(', ')}: \`tools\` list Bash without PowerShell — on a Windows machine without Git Bash they can run no command`,
      'add PowerShell beside Bash in surfaces[].tools of PIPELINE.md, then /cohorte-update   (re-renders the surface agents; the name is ignored on macOS and Linux)');
  }
  return mk('agents', 'Surfaces ↔ agents', 'ok',
    `${surfaceAgents.length} surface agent(s) rendered in .claude/agents, no orphans`);
}

function checkGate(profile, projectRoot) {
  const stateDirs = [path.join(projectRoot, '.claude')];
  const gate = profile && profile.gate;
  if (!gate || (!gate.deny && !gate.ask && !gate.ask_on_default_branch && !gate.preflight)) {
    return mk('gate', 'Gate config', 'skip', 'no gate block in the profile');
  }
  const cfgPath = stateDirs.map(d => path.join(d, 'gate-config.json')).find(exists);
  const cfg = cfgPath ? readJson(cfgPath) : null;
  if (!cfg) {
    return mk('gate', 'Gate config', 'bad',
      `gate-config.json missing or unreadable (looked in ${stateDirs.map(rel(projectRoot)).join(', ')})`,
      '/cohorte-setup   (regenerate gate-config.json from the gate block)');
  }
  // One protected branch (audit CFG-DEFAULT-BRANCH-TWO-KEYS): the engine and ship-check merge into
  // vcs.default_branch, the gate protects gate.default_branch. Left different (the template's literal `main`
  // on a `develop` repo), the branch the PRs land on is the one the gate does not guard.
  const vcsBranch = profile.vcs && profile.vcs.default_branch;
  if (gate.default_branch && vcsBranch && gate.default_branch !== vcsBranch) {
    return mk('gate', 'Gate config', 'warn',
      `gate.default_branch (${gate.default_branch}) is not vcs.default_branch (${vcsBranch}) — the gate protects a branch the pull requests do not merge into`,
      `set gate.default_branch to ${vcsBranch} in PIPELINE.md, run cohorte sync, then regenerate ${rel(projectRoot)(cfgPath)}`);
  }
  const drifted = [];
  if (!sameSet(cfg.deny, gate.deny)) drifted.push('deny');
  if (!sameSet(cfg.ask, gate.ask)) drifted.push('ask');
  if (!sameSet(cfg.ask_on_default_branch, gate.ask_on_default_branch)) drifted.push('ask_on_default_branch');
  if ((cfg.default_branch || 'main') !== (gate.default_branch || vcsBranch || 'main')) drifted.push('default_branch');
  // The phase gate (1.3.0) lives in the same file: a profile that enables
  // gate.preflight with a pre-1.3.0 gate-config.json silently never fires it.
  const wantPf = gate.preflight || {};
  const havePf = (cfg.preflight && typeof cfg.preflight === 'object') ? cfg.preflight : {};
  if (!!wantPf.enabled !== !!havePf.enabled
      || !sameSet(wantPf.agents || ['cohorte-review'], havePf.agents || ['cohorte-review'])
      || Number(wantPf.max_age_minutes || 30) !== Number(havePf.max_age_minutes || 30)) {
    drifted.push('preflight');
  }
  if (drifted.length) {
    return mk('gate', 'Gate config', 'warn',
      `gate-config.json drifted from PIPELINE.md gate block (${drifted.join(', ')})`,
      `regenerate ${rel(projectRoot)(cfgPath)} to mirror the gate block`);
  }
  const branchGated = (gate.ask_on_default_branch || []).length;
  return mk('gate', 'Gate config', 'ok',
    `mirrors the profile (${(gate.deny || []).length} deny, ${(gate.ask || []).length} ask` +
    (branchGated ? `, ${branchGated} gated on ${gate.default_branch || vcsBranch || 'main'}` : '') + ')');
}

// Local-only pipeline artifacts, under the project's `.claude` state dir. `preflight.ok` is the
// one that BREAKS things when versioned rather than merely being noise: the stamp names the tree
// it verified, committing it moves HEAD past that, and the committed copy then rides into every
// fresh clone and worktree — the phase gate either blocks a clean tree or greens one it never
// checked.
function localArtifacts(stateRels) {
  const out = [];
  for (const d of stateRels) {
    out.push({ path: `${d}/preflight.ok`, stamp: true,
      why: 'the phase-gate stamp — a versioned one breaks the gate in every clone and worktree' });
    out.push({ path: `${d}/pipeline-metrics.jsonl`,
      why: 'the per-dispatch metrics sink (local, append-only)' });
  }
  out.push({ path: 'specs/reports/',
    why: 'the /cohorte-review report buffer (derived, regenerated each run)' });
  return out;
}

// Does any .gitignore in play cover `rel`? Deliberately literal — it recognizes the exact
// path, its basename, a trailing-slash dir prefix and a `*.<ext>` glob, which is every form
// /cohorte-setup writes. Anything more clever would need a real gitignore engine.
function ignoreCovers(projectRoot, rel) {
  const base = rel.replace(/\/$/, '').split('/').pop();
  const ext = base.includes('.') ? '*' + base.slice(base.lastIndexOf('.')) : null;
  const files = [
    path.join(projectRoot, '.gitignore'),
    path.join(projectRoot, '.claude', '.gitignore'),
  ];
  for (const f of files) {
    const text = readText(f);
    if (!text) continue;
    for (let line of text.split('\n')) {
      line = line.trim();
      if (!line || line.startsWith('#')) continue;
      const p = line.replace(/^\/+/, '').replace(/\/+$/, '');
      if (!p) continue;
      if (p === rel.replace(/\/$/, '') || p === base || p === ext) return true;
      // A directory rule covers everything under it (`.claude/` ignores the stamp too).
      if (rel.startsWith(p + '/')) return true;
    }
  }
  return false;
}

function checkLocalArtifacts(projectRoot, stateRels) {
  const artifacts = localArtifacts(stateRels);
  const unignored = artifacts.filter(a => !ignoreCovers(projectRoot, a.path));
  if (!unignored.length) {
    return mk('artifacts', 'Local artifacts', 'ok',
      `${artifacts.length} local-only artifact path(s) all gitignored`);
  }
  const stamp = unignored.find(a => a.stamp);
  return mk('artifacts', 'Local artifacts', stamp ? 'bad' : 'warn',
    `not gitignored: ${unignored.map(a => a.path).join(', ')} — ${unignored[0].why}`,
    `add ${unignored.map(a => a.path).join(' + ')} to .gitignore`
    + (stamp ? `, then \`git rm --cached --ignore-unmatch ${stamp.path}\`` : ''));
}

// Our hook entries in one settings file: the project gate.
function gateEntries(settingsPath, isOurs) {
  const data = readJson(settingsPath);
  const list = data && data.hooks && Array.isArray(data.hooks.PreToolUse) ? data.hooks.PreToolUse : [];
  const out = [];
  for (const g of list) {
    for (const h of (g && Array.isArray(g.hooks) ? g.hooks : [])) {
      // Shell form keeps the whole line in `command`; exec form splits it into `command` + `args`.
      const line = [h && h.command, ...((h && Array.isArray(h.args)) ? h.args : [])].filter(Boolean).join(' ');
      if (h && isOurs(String(line).replace(/\\/g, '/'))) out.push({ matcher: String(g.matcher || ''), command: line });
    }
  }
  return out;
}

const matches = (matcher, name) => {
  if (!matcher || matcher === '*') return true;
  try { return new RegExp(`^(?:${matcher})$`).test(name); } catch { return false; }
};

function isTracked(projectRoot, rel) {
  const r = spawnSync('git', ['-C', projectRoot, 'ls-files', '--error-unmatch', '--', rel], { stdio: 'ignore' });
  return r.status === 0 ? true : r.status === 1 ? false : null;
}

function checkHooks(projectRoot) {
  const settingsPath = path.join(projectRoot, '.claude', 'settings.json');
  if (exists(settingsPath) && readJson(settingsPath) == null) {
    return mk('hooks', 'Gate hook', 'bad', '.claude/settings.json is not valid JSON — Claude Code ignores it, so no gate runs',
      'fix the JSON, then  cohorte sync');
  }
  const ours = gateEntries(settingsPath, isOurCommand);
  const problems = [];
  let status = 'ok'; let py = {};
  const worst = (s) => { if (s === 'bad' || (s === 'warn' && status === 'ok')) status = s; };

  const shell = ours.filter(e => matches(e.matcher, 'Bash'));
  if (!shell.length) {
    worst('bad');
    problems.push('gate not registered in .claude/settings.json');
  } else {
    if (shell.length > 1) { worst('warn'); problems.push(`registered ${shell.length}× for Bash — it will double-prompt`); }
    if (!shell.some(e => matches(e.matcher, 'Agent'))) {
      worst('bad'); problems.push(`matcher "${shell[0].matcher}" does not cover Agent — the preflight phase gate never fires`);
    }
    if (!ours.some(e => matches(e.matcher, 'Write'))) { worst('warn'); problems.push('no Write|Edit registration — the gate files are not self-protected'); }
    // What an earlier sync wrote: a shell line, or `python3` by name. It works where that name does.
    const oldForm = ours.some(e => !e.command.includes('cohorte-gate.cjs'));
    if (oldForm) { worst('warn'); problems.push('registered in the form of an older cohorte (python3 by name), which does not start on every OS'); }
    else if (!shell.some(e => matches(e.matcher, 'PowerShell'))) { worst('warn'); problems.push(`matcher "${shell[0].matcher}" does not cover PowerShell — on Windows its commands are not checked`); }
    py = findPython({ gate: path.join(projectRoot, GATE_FILE) });
    if (py.missing) { worst('bad'); problems.push(`${py.why} — the fail-closed gate refuses every shell command`); }
    for (const rel of oldForm ? [GATE_FILE] : [GATE_FILE, LAUNCHER_FILE]) {
      if (!exists(path.join(projectRoot, rel))) {
        worst('bad'); problems.push(`${rel} is registered but missing — every shell command is refused`);
      } else if (isTracked(projectRoot, rel) === false) {
        worst('warn'); problems.push(`${rel} is not committed — teammates get no gate`);
      }
    }
  }

  if (problems.length) {
    const onlyUncommitted = problems.every((p) => /not committed/.test(p));
    const blocked = problems.some((p) => /refuse|cannot run/.test(p));
    const fix = py.missing
      ? `${py.fix} — until then Claude Code refuses every shell command here`
      : blocked
        ? 'cohorte sync   — from a terminal, or `! cohorte sync` in Claude Code: inside a session every call is refused'
        : onlyUncommitted
      ? `git add ${[GATE_FILE, LAUNCHER_FILE].map((f) => f.split(path.sep).join('/')).join(' ')} .claude/settings.json${AND} git commit`
        : 'cohorte sync   (copies and registers the project gate — then commit .claude/)';
    return mk('hooks', 'Gate hook', status, problems.join(' · '), fix);
  }
  return mk('hooks', 'Gate hook', 'ok', `registered once (${shell[0].matcher} + Write|Edit|MultiEdit|NotebookEdit), committed`);
}

// Claude Code ignores a project's permissions.allow until its folder is trusted (the dialog an
// interactive `claude` shows once). Under `claude -p` — CI, and tools such as francois that drive
// Claude Code headless — nothing ever shows that dialog, so every pipeline script and test command
// prompts (or is refused) instead of running. Hooks still run: the gate is unaffected. The answer
// lives on the user store (`<config>/.claude.json`, or `~/.claude.json` without CLAUDE_CONFIG_DIR),
// keyed by the git root and honoured from any ancestor folder.
function claudeUserStore(globalDir) {
  if (process.env.CLAUDE_CONFIG_DIR) return path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
  return path.join(require('os').homedir(), '.claude.json');
}

const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// Trusted folders, as written and resolved (macOS: /var ⇄ /private/var, /tmp ⇄ /private/tmp) — on Windows, whatever the
// case: `c:\app` and `C:\App` are one folder.
function trustedBy(projects, dirs) {
  const same = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const trusted = new Map();
  for (const [k, node] of Object.entries(projects || {})) {
    if (node && node.hasTrustDialogAccepted === true) { trusted.set(same(path.resolve(k)), k); trusted.set(same(realOr(k)), k); }
  }
  for (const start of dirs) {
    for (let d = path.resolve(start); ; d = path.dirname(d)) {
      if (trusted.has(same(d))) return trusted.get(same(d));
      if (path.dirname(d) === d) break;
    }
  }
  return null;
}

function checkTrust(projectRoot, globalDir) {
  const store = readJson(claudeUserStore(globalDir));
  if (!store) return mk('trust', 'Folder trust', 'skip', 'no Claude Code user store found (never run on this machine?)');
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: projectRoot, encoding: 'utf8' });
  const root = top.status === 0 && top.stdout.trim() ? path.resolve(top.stdout.trim()) : path.resolve(projectRoot);
  const by = trustedBy(store.projects, [root, realOr(root), projectRoot]);
  if (by) {
    const self = [root, realOr(root), path.resolve(projectRoot)].some((d) => realOr(by) === realOr(d));
    return mk('trust', 'Folder trust', 'ok', self ? 'trusted' : `trusted through ${by}`);
  }
  const settings = readJson(path.join(projectRoot, '.claude', 'settings.json'));
  const n = (settings && settings.permissions && Array.isArray(settings.permissions.allow)) ? settings.permissions.allow.length : 0;
  return mk('trust', 'Folder trust', 'warn',
    `not trusted — under \`claude -p\` (CI, francois, scripts) Claude Code ignores the ${n} permissions.allow rule(s), so every pipeline script prompts or is refused (the gate itself still runs)`,
    `run \`claude\` once in ${root} (or a parent folder) and accept the trust dialog`);
}

// A feature's worktree is the same repository as its main checkout: when the developer trusted that checkout,
// trust the worktree too — Claude Code otherwise ignores its permissions.allow under `claude -p`, and the autopilot
// stalls on the first pipeline script. Never trusts a folder whose main checkout is not trusted. Returns whether
// it wrote. The user store is rewritten atomically, every other key kept — and as the file it was: the store holds
// account data and MCP settings, so the new file keeps its permissions (0600, where a plain write under umask 022
// left it readable by every local user), and a store that is a symlink (a dotfiles manager) is written through to
// its target, not replaced by a regular file (audit trust-worktree-store-rewrite).
function trustWorktree(worktree, mainRoot, globalDir) {
  if (checkTrust(worktree, globalDir).status !== 'warn') return false;
  if (checkTrust(mainRoot, globalDir).status !== 'ok') return false;
  const file = realOr(claudeUserStore(globalDir));
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* the default */ }
  // read last, written at once: Claude Code saves this file too, and what it wrote in between would be lost
  const store = readJson(file);
  if (!store || typeof store !== 'object') return false;
  const projects = store.projects && typeof store.projects === 'object' ? store.projects : (store.projects = {});
  const key = path.resolve(worktree);
  // Windows: Claude Code writes a project under `C:\app` and reads it under `C:/app`, or the reverse, by version and by
  // command: the answer goes under both
  for (const k of new Set([key, process.platform === 'win32' ? key.replace(/\\/g, '/') : key])) projects[k] = { ...(projects[k] || {}), hasTrustDialogAccepted: true };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode });
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode); // the mode asked at creation is cut by the umask
    renameOver(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* never created */ } throw e; }
  return true;
}

function checkRetrieval(profile, projectRoot) {
  const provider = profile && profile.retrieval && profile.retrieval.provider;
  if (!provider || provider === 'none' || String(provider).startsWith('<')) {
    return mk('retrieval', 'Code retrieval', 'skip', 'provider: none');
  }
  // The profile alone isn't proof the provider was ever wired: /cohorte-setup
  // registers it at project scope in .mcp.json. Verify the entry exists on disk;
  // live connectivity still needs a session — note it, don't fake green.
  const mcp = readJson(path.join(projectRoot, '.mcp.json'));
  const servers = (mcp && mcp.mcpServers) || {};
  const wired = Object.keys(servers).some(k => k.toLowerCase().includes(String(provider).toLowerCase()));
  if (!wired) {
    return mk('retrieval', 'Code retrieval', 'warn',
      `profile says provider: ${provider} but .mcp.json has no matching server entry`,
      '/cohorte-setup or /cohorte-update   (re-wire the retrieval provider)');
  }
  return mk('retrieval', 'Code retrieval', 'ok',
    `provider: ${provider} — registered in .mcp.json (connectivity needs /cohorte-check in-session)`);
}

// The Claude profile (config folder) `claude` uses here, as a person writes it. A sign-in belongs to ONE profile: with
// several on a machine (CLAUDE_CONFIG_DIR), "signed in" says nothing unless it says where.
function claudeProfile() {
  const home = require('os').homedir();
  const dir = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  const rel = path.relative(home, dir);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join('/')}` : dir;
}

// What `claude mcp get <name>` says of a server, from the project folder: 'connected' | 'needs-auth' | 'failed' |
// 'pending' (a .mcp.json server not yet approved for interactive sessions: Claude Code does not connect to it here,
// though a `claude -p` run loads it without asking) | null (not said, or worded differently by this CLI — never guessed).
function designServerLive(name, projectRoot) {
  const bin = process.env.COHORTE_CLAUDE_BIN || 'claude';
  const r = spawnSync(bin, ['mcp', 'get', name], { cwd: projectRoot, encoding: 'utf8', timeout: 20000 });
  const m = r.status === 0 && String(r.stdout).match(/^\s*Status:\s*(.+)$/m);
  if (!m) return null;
  if (/needs authentication/i.test(m[1])) return 'needs-auth';
  if (/failed/i.test(m[1])) return 'failed';
  if (/connected/i.test(m[1])) return 'connected';
  if (/pending approval/i.test(m[1])) return 'pending';
  return null;
}

// The `tools:` of a rendered agent file, as a list (a comma-separated string or a YAML flow list).
function agentTools(file) {
  const txt = readText(file);
  const fm = txt && txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const m = fm && fm[1].match(/^tools:\s*(.*)$/m);
  if (!m) return null;
  return m[1].replace(/^\[|\]$/g, '').split(',').map(t => t.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

// Design is read by the stages through ONE server of the project's .mcp.json (lib/project.js designServer): a run of
// the engine loads nothing else. Enabled with a provider whose server no run loads, the build still runs — from the
// written brief, without the frames — and says so at the end. This row says it before.
function checkDesign(profile, projectRoot, offline) {
  const d = profile && profile.design;
  if (!d || !isTrue(d.enabled)) return mk('design', 'Design system', 'skip', 'design.enabled: false');
  const targets = [['ui_kit_path', d.ui_kit_path], ['tokens_path', d.tokens_path]];
  const missing = targets.filter(([, p]) => p && !exists(path.join(projectRoot, p))).map(([k]) => k);
  const paths = missing.length ? mk('design', 'Design system', 'warn', `missing path(s): ${missing.join(', ')}`,
    'create the missing design paths or fix them in PIPELINE.md §design') : null;
  const ds = designServer(profile);
  if (!ds) return paths || mk('design', 'Design system', 'ok', `provider: ${d.provider} — DS paths present`);

  if (!ds.name) {
    // claude-design: its agents call `DesignSync`, a tool no `claude -p` run has (Claude Code 2.1.357 lists none,
    // with or without --strict-mcp-config), and the profile names no server that would serve the pages instead.
    return mk('design', 'Design system', 'warn',
      `provider: ${ds.provider} — no stage can open a design file: the pipeline's runs load only the servers of .mcp.json, and the profile names none for designs (\`DesignSync\` is not a tool a headless run has)`,
      `add the MCP server that serves your designs to .mcp.json and name it in PIPELINE.md (\`design.mcp_server: <entry name>\`), then /cohorte-update — or switch to \`provider: figma\` (cohorte sync wires it) — until then every design is built from the written brief`);
  }
  if (!ds.validName) {
    return mk('design', 'Design system', 'bad', `design.mcp_server: "${ds.name}" is not a server name (letters, digits, - and _)`, 'fix it in PIPELINE.md §design, then cohorte sync');
  }
  const mcp = readJson(path.join(projectRoot, '.mcp.json'));
  const servers = (mcp && mcp.mcpServers && typeof mcp.mcpServers === 'object') ? mcp.mcpServers : {};
  if (!servers[ds.name]) {
    const twin = providerEntry(servers, ds.known);
    if (twin) {
      return mk('design', 'Design system', 'bad',
        `provider: ${ds.provider} — .mcp.json has its server as "${twin}", the stages look for "${ds.name}": no stage can open a design file`,
        `set \`design.mcp_server: ${twin}\` in PIPELINE.md §design, then cohorte sync and /cohorte-update`);
    }
    return mk('design', 'Design system', 'bad',
      `provider: ${ds.provider} — no "${ds.name}" server in .mcp.json: the pipeline's runs load only that file's servers (never a claude.ai connector or a user-scope server), so no stage can open a design file`,
      ds.known ? `cohorte sync   (adds the entry) — commit .mcp.json, then sign in once: claude mcp login ${ds.name}`
        : `claude mcp add --scope project ${ds.name} …   (the server that serves your designs) — commit .mcp.json`);
  }
  // The design surfaces: PIPELINE.md's `tools` and the rendered agent's `tools:` both name the server's tools.
  const want = ds.tools.length ? ds.tools.filter(t => !/__whoami$/.test(t)).join(', ') : `mcp__${ds.name}__<tool>, …`;
  const gaps = designSurfaceGaps(profile, ds).map(g => ({ ...g, where: 'PIPELINE.md' }));
  for (const s of (profile.surfaces || [])) {
    if (!s || s.uses_design !== true || gaps.some(g => g.key === s.key)) continue;
    const file = path.join(projectRoot, '.claude', 'agents', `${s.agent || s.key}.md`);
    const tools = agentTools(file);
    if (tools && !tools.some(t => isToolOf(t, ds.name))) gaps.push({ key: s.key, agent: s.agent || s.key, foreign: tools.filter(t => /^mcp__claude_ai_/i.test(t) || t === 'DesignSync'), where: `.claude/agents/${s.agent || s.key}.md` });
  }
  if (gaps.length) {
    const g = gaps[0];
    return mk('design', 'Design system', 'bad',
      `surface ${gaps.map(x => x.key).join(', ')}: the agent has no tool of the "${ds.name}" server (${g.where}${g.foreign.length ? ` lists ${g.foreign[0]}${g.foreign.length > 1 ? '…' : ''}, which no run of the pipeline loads` : ''}) — it cannot open a design file`,
      `/cohorte-update   (rewrites the design tools) — or by hand, in PIPELINE.md surfaces[${g.key}].tools and the \`tools:\` line of .claude/agents/${g.agent}.md, replace the design tools with: ${want} — then cohorte sync`);
  }
  if (paths) return paths;
  const live = offline ? null : designServerLive(ds.name, projectRoot);
  if (live === 'needs-auth') {
    return mk('design', 'Design system', 'bad',
      `provider: ${ds.provider} — the "${ds.name}" server is not signed in for the Claude profile ${claudeProfile()}: a run starts without its tools, and no stage can open a design file`,
      `claude mcp login ${ds.name}   (in ${projectRoot}${process.env.CLAUDE_CONFIG_DIR ? `, with CLAUDE_CONFIG_DIR=${claudeProfile()}` : ''} — or \`claude\` there, then /mcp → ${ds.name} → Authenticate)`);
  }
  if (live === 'failed') {
    return mk('design', 'Design system', 'warn', `provider: ${ds.provider} — the "${ds.name}" server did not answer just now (\`claude mcp get ${ds.name}\`)`,
      `check the entry's url in .mcp.json and the network, then: claude mcp get ${ds.name}`);
  }
  return mk('design', 'Design system', 'ok',
    `provider: ${ds.provider} — server "${ds.name}" in .mcp.json, design agents carry its tools${live === 'connected' ? `, signed in for the Claude profile ${claudeProfile()}`
      : live === 'pending' ? ` — sign-in not checked: Claude Code has not connected to it here yet with the Claude profile ${claudeProfile()} (run \`claude mcp login ${ds.name}\` once; the first run of a ticket reports a server that is not signed in, at CP1)`
        : ` (sign-in not checked here: claude mcp get ${ds.name})`}`);
}

function checkIsolation(profile, projectRoot, platform = process.platform) {
  const iso = profile && profile.isolation;
  if (!iso || !isTrue(iso.enabled)) return mk('isolation', 'Isolation', 'skip', 'isolation.enabled: false');
  const problems = [];
  const shell = []; // rendered when the templates were bash scripts
  for (const name of ['scripts/new-feature', 'scripts/remove-feature']) {
    const txt = readText(path.join(projectRoot, `${name}.cjs`));
    if (txt != null) { if (/__[A-Z_]+__/.test(txt)) problems.push(`${name}.cjs has unrendered __TOKEN__`); }
    else if (exists(path.join(projectRoot, `${name}.sh`))) shell.push(`${name}.sh`);
    else problems.push(`${name}.cjs missing`);
  }
  if (shell.length) {
    const win = platform === 'win32';
    return mk('isolation', 'Isolation', win ? 'bad' : 'warn',
      [`${shell.join(' and ')}: ${win ? 'bash, which cohorte does not use on Windows — they cannot run here' : 'still bash — they run here, never on a teammate\'s Windows machine'}`, ...problems].join('; '),
      '/cohorte-update   (renders them again as Node files, .cjs)');
  }
  if (problems.length) {
    return mk('isolation', 'Isolation', 'warn', problems.join('; '),
      '/cohorte-setup   (re-render the isolation scripts)');
  }
  return mk('isolation', 'Isolation', 'ok', 'feature scripts rendered (worktree state not checked here)');
}

// Workflows: audit runs only as a workflow, review has an opt-in variant. A machine without them still has the core cycle, so nothing here is ever 'bad'.
// Claude Code itself: the flow engine drives it through `claude -p --output-format stream-json` (engine/src/runs.ts),
// a protocol no one guarantees. CLAUDE_MIN is the floor every command needs; CLAUDE_CHECKED is the release the
// protocol was last checked against (scripts/ci/claude-contract.mjs) — newer is a warn, not a failure.
const CLAUDE_MIN = '2.1.154';
const CLAUDE_CHECKED = '2.1.345';
// The contract script is not in the npm package (package.json `files` leaves scripts/ci out): the command is shown
// only where it exists, a git checkout — elsewhere it failed with "Cannot find module" (audit PKG-DOCTOR-CI-SCRIPT).
function checkClaude(pkgRoot = path.resolve(__dirname, '..')) {
  const bin = process.env.COHORTE_CLAUDE_BIN || 'claude';
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000 });
  const m = r.status === 0 && String(r.stdout).match(/(\d+\.\d+\.\d+)/);
  if (!m) return mk('claude', 'Claude Code', 'warn', `\`${bin} --version\` did not answer — the autopilot cannot run without it`, 'install Claude Code and put `claude` on PATH');
  const v = m[1];
  const cmp = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
  if (cmp(v, CLAUDE_MIN) < 0) return mk('claude', 'Claude Code', 'bad', `${v} is older than ${CLAUDE_MIN}, the version cohorte needs`, 'update Claude Code');
  if (cmp(v, CLAUDE_CHECKED) > 0) {
    const script = path.join(pkgRoot, 'scripts', 'ci', 'claude-contract.mjs');
    return mk('claude', 'Claude Code', 'warn', `${v} is newer than ${CLAUDE_CHECKED}, the last version the autopilot's protocol was checked against`,
      exists(script) ? `COHORTE_CONTRACT_CONFIRM=yes node ${script}   (a few cents) — or ignore until a run misbehaves`
        : `nothing to do until a run misbehaves — then  ${UPGRADE}  (a newer cohorte is checked against a newer Claude Code)`);
  }
  return mk('claude', 'Claude Code', 'ok', `${v} (protocol checked up to ${CLAUDE_CHECKED})`);
}

function checkWorkflows(globalDir, installMode) {
  if (installMode === 'none') return mk('workflows', 'Workflows', 'skip', 'no core installed');
  const dir = path.join(globalDir, 'workflows');
  const missing = WORKFLOWS.filter(s => !exists(path.join(dir, s)));
  if (missing.length) {
    return mk('workflows', 'Workflows', 'warn', `missing script(s) in ~/.claude/workflows: ${missing.join(', ')}`,
      'cohorte update');
  }
  if (!exists(path.join(globalDir, 'agents', 'cohorte-profile-reader.md'))) {
    return mk('workflows', 'Workflows', 'warn',
      'scripts present but the cohorte-profile-reader agent (their phase 0) is missing', 'cohorte update');
  }
  return mk('workflows', 'Workflows', 'ok',
    'scripts + cohorte-profile-reader installed — /cohorte-audit needs Claude Code ≥ 2.1.154 with ' +
    'workflows enabled (run /cohorte-check in-session to check the live half)');
}

function scanSpecs(projectRoot) {
  const dir = path.join(projectRoot, 'specs');
  const specs = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.md') && !f.startsWith('_') && !NON_SPEC_FILES.has(f)); }
  catch { return specs; }
  for (const f of files) {
    const txt = readText(path.join(dir, f)) || '';
    const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const body = fm ? fm[1] : '';
    const get = k => { const m = body.match(new RegExp(`^${k}:\\s*(.*)$`, 'm')); return m ? m[1].trim() : null; };
    const status = get('status');
    specs.push({
      file: f,
      id: get('feature_id') || f.replace(/\.md$/, ''),
      title: get('title'),
      status: status ? status.split('#')[0].trim() : null,
      branch: get('branch'),
    });
  }
  return specs;
}

// The author every commit in this repo would carry. Unset, git invents `<os user>@<hostname>` (enzo@Mac.lan): the
// commit lands, the code host cannot link it to an account, and the fix is a history rewrite + force-push.
function checkIdentity(projectRoot, offline) {
  const inRepo = spawnSync('git', ['-C', projectRoot, 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status === 0;
  if (!inRepo) return mk('identity', 'Git identity', 'skip', 'not a git repository');
  // COH-70: a CI runner authors no commits of the developer's, and usually has no identity at all — the check would
  // fail every pipeline that runs `cohorte doctor`.
  if (process.env.CI && process.env.CI !== 'false') return mk('identity', 'Git identity', 'skip', 'CI: no commits are authored here');
  const id = identity.readIdentity(projectRoot);
  if (id.status === 'ok') {
    return mk('identity', 'Git identity', 'ok', `${id.name} <${id.email}>${id.emailOrigin ? ` (from ${id.emailOrigin})` : ''}`);
  }
  const gh = offline ? null : identity.githubIdentity(projectRoot);
  const fix = gh ? `${identity.fixCommand(gh.name, gh.email)}   (your GitHub identity, this repo only)`
    : `${identity.fixCommand(id.name || 'Your Name', 'you@example.com')}   (this repo only — the email your code host knows)`;
  return mk('identity', 'Git identity', id.status === 'missing' ? 'bad' : 'warn',
    `${id.reason}${id.effective ? ` — commits would be authored "${id.effective}"` : ''}`, fix);
}

function checkSpecs(specs) {
  if (!specs.length) return mk('specs', 'Specs', 'skip', 'no specs yet');
  const bad = specs.filter(s => !VALID_STATUS.includes(s.status));
  const counts = {};
  for (const s of specs) counts[s.status || '?'] = (counts[s.status || '?'] || 0) + 1;
  const summary = VALID_STATUS.filter(st => counts[st]).map(st => `${counts[st]} ${st}`).join(', ');
  if (bad.length) {
    return mk('specs', 'Specs', 'warn',
      `invalid status in: ${bad.map(s => s.file).join(', ')}`,
      `set status to one of: ${VALID_STATUS.join(' · ')}`);
  }
  return mk('specs', 'Specs', 'ok', `${specs.length} spec(s) — ${summary}`);
}

// --- orchestrator ------------------------------------------------------------

async function state({ projectRoot, globalDir, cliVersion, offline }) {
  const v = await versions({ projectRoot, globalDir, cliVersion, offline });

  const pipelineMd = readText(path.join(projectRoot, 'PIPELINE.md'));
  const parsed = pipelineMd ? parseProfileBlock(pipelineMd) : null;
  const malformed = surfacesMalformed(parsed);
  const profile = parsed && !Array.isArray(parsed) ? { ...parsed, surfaces: surfacesOf(parsed) } : null;
  const specs = scanSpecs(projectRoot);
  const isProject = pipelineMd != null || v.pointer.present;

  const checks = [
    checkCore(v, isProject),
    checkProfile(profile, pipelineMd != null, malformed),
    checkCommands(profile),
    checkProfileJson(pipelineMd, projectRoot),
    checkAgents(profile, projectRoot),
    checkGate(profile, projectRoot),
    checkLocalArtifacts(projectRoot, ['.claude']),
    isProject ? checkHooks(projectRoot)
      : mk('hooks', 'Gate hook', 'skip', 'not a cohorte project yet (no PIPELINE.md / .claude/pipeline.json)'),
    isProject ? checkTrust(projectRoot, globalDir)
      : mk('trust', 'Folder trust', 'skip', 'not a cohorte project yet'),
    checkRetrieval(profile, projectRoot),
    checkDesign(profile, projectRoot, offline),
    checkIsolation(profile, projectRoot),
    checkWorkflows(globalDir, v.installMode),
    offline ? mk('claude', 'Claude Code', 'skip', 'offline') : checkClaude(),
    checkIdentity(projectRoot, offline),
    checkSpecs(specs),
  ];

  const summary = { ok: 0, warn: 0, bad: 0, skip: 0 };
  for (const c of checks) summary[c.status]++;

  return {
    project: projectRoot,
    runtimes: v.installMode === 'none' ? [] : [{ id: 'claude', label: 'Claude Code', scope: 'global',
      capabilities: { subagents: true, hooks: true, workflows: true }, legacy: false }],
    versions: v,
    profile: profile ? {
      name: profile.name,
      one_liner: profile.one_liner,
      surfaces: (profile.surfaces || []).map(s => ({
        key: s.key, label: s.label, agent: s.agent, path: s.path,
        model: s.model, uses_design: s.uses_design, tools: s.tools,
      })),
    } : null,
    specs,
    checks,
    summary,
  };
}

module.exports = { state, scanSpecs, checkIsolation, checkTrust, trustWorktree, checkClaude, checkAgents };
