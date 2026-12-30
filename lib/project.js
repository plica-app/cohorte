#!/usr/bin/env node
'use strict';
// cohorte — wire ONE project, deterministically.
//
//   node <core>/lib/project.js sync   [root]   # copy the gate, register its hook, pointer, .gitignore,
//                                              # and .claude/profile.json (the parsed profile block)
//   node <core>/lib/project.js unsync [root]   # undo exactly what sync wrote
//
// Everything that describes a project lives in that project and is committed with it:
// PIPELINE.md, the surface agents, gate-config.json, the gate hook itself and its
// registration. The machine-wide install (`cohorte install`) only provides the commands
// and the generic core. A teammate who clones the repo therefore gets the gate even
// before installing Cohorte.
//
// This file is SELF-CONTAINED on purpose: the installer copies it to
// `~/.claude/cohorte/lib/project.js`, and `/cohorte-setup` runs it from there, so it
// must work without the `cohorte` binary on PATH (npx users). Its one sibling is `yaml.js` (the
// installer ships it next to this file), the same parser `cohorte doctor` uses — so sync and
// doctor cannot disagree about the profile. It is required lazily: a core missing it still wires
// the gate, and only `.claude/profile.json` is skipped, with a note saying why.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const GATE_FILE = path.join('.claude', 'hooks', 'cohorte-gate.py');
const LAUNCHER_FILE = path.join('.claude', 'hooks', 'cohorte-gate.cjs');
const PROFILE_FILE = path.join('.claude', 'profile.json');
const LOCAL_SETTINGS = '.claude/settings.local.json';
// `Agent` is the subagent tool's name since Claude Code 2.1.63, `Task` its former one; `PowerShell` is the only shell
// tool on a Windows without Git Bash; `Monitor` runs a shell command too.
const GATE_MATCHER = 'Bash|PowerShell|Monitor|Task|Agent';
const EDIT_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit';
const INSTALL_HINT = 'npm i -g @plica/cohorte && cohorte install';
// (a line a person pastes: Windows PowerShell 5.1 has no `&&`)
const AND = process.platform === 'win32' ? ';' : ' &&';
const UPGRADE = `npm i -g @plica/cohorte@latest${AND} cohorte update`;
const IGNORE_LINES = ['.claude/preflight.ok', '.claude/ship.ok', '.claude/pipeline-metrics.jsonl', '.claude/journal/', 'specs/journal/', '.claude/product-updates.md', 'specs/_product-updates.md', 'specs/reports/', '.claude/settings.local.json'];
const IGNORE_HEADER = '# cohorte — local-only pipeline artifacts (never commit these)';
const COMMIT_LIST = '.claude/settings.json, .claude/hooks/cohorte-gate.py, .claude/hooks/cohorte-gate.cjs, .claude/pipeline.json, .claude/profile.json and .gitignore';

/** What to commit after a sync — .mcp.json too when it was written: a feature's worktree only has what is committed. */
const commitHint = (changes) => `Commit ${COMMIT_LIST}${changes.some((c) => c.includes('.mcp.json')) ? ' — and .mcp.json (a feature\'s worktree only has what is on the default branch)' : ''}.`;

// --- the design server ---------------------------------------------------------
// Every run the engine starts is `claude -p --strict-mcp-config --mcp-config <project>/.mcp.json`: it loads the
// servers of the project's .mcp.json and nothing else — no user-scope server, and no claude.ai connector (checked
// on Claude Code 2.1.357: the run's init lists no `claude.ai …` server under the flag, and a subagent's inline
// `mcpServers` is refused, "blocked by --strict-mcp-config"). So a stage reads a design only through a server that
// is one named entry of .mcp.json, under the tool names `mcp__<entry>__<tool>`. A project once rendered its design
// agent with `mcp__claude_ai_Figma__…` (the connector's names): its build ran without the frames and said so at the end.
//
// `tools` are the server's READ tools — the only ones a design surface lists and sync allows: `design.direction` is
// design-to-code, no stage writes to the design file.
const DESIGN_PROVIDERS = {
  figma: {
    server: 'figma',
    entry: { type: 'http', url: 'https://mcp.figma.com/mcp' },
    host: 'mcp.figma.com',
    tools: ['whoami', 'create_session', 'get_metadata', 'get_design_context', 'get_screenshot', 'get_variable_defs'],
  },
};
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * The MCP server the stages read designs through, from the parsed profile. null ⇒ design is off (or has no provider).
 * `name` is null when the provider has no server cohorte knows and the profile names none (`design.mcp_server`).
 */
function designServer(profile) {
  const d = profile && profile.design;
  if (!d || d.enabled !== true) return null;
  const provider = typeof d.provider === 'string' ? d.provider.trim() : '';
  if (!provider || provider === 'none' || provider.startsWith('<')) return null;
  const known = DESIGN_PROVIDERS[provider] || null;
  const given = typeof d.mcp_server === 'string' && d.mcp_server.trim() && d.mcp_server.trim() !== 'none' && !d.mcp_server.trim().startsWith('<')
    ? d.mcp_server.trim() : null;
  const name = given || (known ? known.server : null);
  return {
    provider, name, known, validName: !name || SERVER_NAME.test(name),
    tools: name && known ? known.tools.map((t) => `mcp__${name}__${t}`) : [],
  };
}

/** Does this `tools` entry (a surface's, an agent file's) give a tool of MCP server `name`? `mcp__<name>`, `mcp__<name>__*` or one tool. */
const isToolOf = (tool, name) => typeof tool === 'string' && (tool === `mcp__${name}` || tool.startsWith(`mcp__${name}__`));

/**
 * The `uses_design` surfaces whose `tools` give no tool of the design server: their agent cannot open a design.
 * `foreign` are the design-looking tools they list instead (a claude.ai connector's, `DesignSync`) — what to replace.
 */
function designSurfaceGaps(profile, ds) {
  if (!ds || !ds.name) return [];
  const out = [];
  for (const s of Array.isArray(profile && profile.surfaces) ? profile.surfaces : []) {
    if (!s || s.uses_design !== true) continue;
    const tools = Array.isArray(s.tools) ? s.tools.filter((t) => typeof t === 'string') : [];
    if (tools.some((t) => isToolOf(t, ds.name))) continue;
    out.push({ key: s.key, agent: s.agent || s.key, foreign: tools.filter((t) => /^mcp__claude_ai_/i.test(t) || t === 'DesignSync' || new RegExp(ds.provider.replace(/[^a-z]/gi, ''), 'i').test(t)) });
  }
  return out;
}

/** The .mcp.json entry (its name) that points at the provider's own server, whatever it is called. */
function providerEntry(servers, known) {
  if (!known) return null;
  return Object.keys(servers || {}).find((k) => {
    const v = servers[k];
    return v && typeof v === 'object' && typeof v.url === 'string' && v.url.includes(known.host);
  }) || null;
}

// --- where the shipped assets are -------------------------------------------
// Installed:   <core>/lib/project.js, <core>/hooks/gate.{py,cjs}, <core>/pipeline/VERSION
// From source: <pkg>/lib/project.js, <pkg>/core/hooks/gate.{py,cjs}, <pkg>/package.json
function assets() {
  const up = path.join(__dirname, '..');
  const installed = fs.existsSync(path.join(up, 'pipeline', 'VERSION'));
  const coreDir = installed ? up : path.join(up, 'core');
  let version = null;
  try {
    version = installed
      ? fs.readFileSync(path.join(up, 'pipeline', 'VERSION'), 'utf8').trim()
      : JSON.parse(fs.readFileSync(path.join(up, 'package.json'), 'utf8')).version;
  } catch { /* reported by the caller */ }
  return {
    // Where the commands read the scripts from: this core when installed, else the machine's.
    installedCore: installed ? up : path.join(process.env.CLAUDE_CONFIG_DIR || path.join(require('os').homedir(), '.claude'), 'cohorte'),
    gate: path.join(coreDir, 'hooks', 'gate.py'),
    launcher: path.join(coreDir, 'hooks', 'gate.cjs'),
    specTemplate: path.join(coreDir, 'templates', 'spec.template.md'),
    templatesDir: path.join(coreDir, 'templates'),
    version,
  };
}

// --- JSON that is never clobbered ---------------------------------------------
class ProjectError extends Error {}

// Read a JSON object file. Absent ⇒ {}. Present but unparseable ⇒ throw: a settings file
// with a trailing comma or a BOM used to be silently replaced by a fresh one, taking the
// user's model, env and permissions with it.
function readJsonObject(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new ProjectError(`cannot read ${file}: ${e.message}`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) return {};
  let data;
  try { data = JSON.parse(text); } catch (e) {
    throw new ProjectError(`${file} is not valid JSON (${e.message}). Fix it and re-run — `
      + 'cohorte never rewrites a file it cannot parse.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ProjectError(`${file} must contain a JSON object — leaving it untouched.`);
  }
  return data;
}

function writeIfChanged(file, content, changes, label) {
  let before = null;
  try { before = fs.readFileSync(file, 'utf8'); } catch { /* new file */ }
  if (before === content) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  changes.push(`${before === null ? 'created' : 'updated'} ${label}`);
  return true;
}

// Semver compare — returns -1|0|1 (a<b|a==b|a>b). A pre-release sorts before its release
// (3.0.0-dev.8 < 3.0.0), and between pre-releases the tags compare as strings.
function cmpSemver(a, b) {
  if (!a || !b) return null;
  const split = (v) => { const [core, pre] = String(v).split('-', 2); return [core.split('.').map(n => parseInt(n, 10) || 0), pre || null]; };
  const [pa, ra] = split(a);
  const [pb, rb] = split(b);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  if (ra === rb) return 0;
  if (!ra) return 1;
  if (!rb) return -1;
  return ra < rb ? -1 : 1;
}

// --- the hook registration -----------------------------------------------------
// Ours: a command naming `cohorte-gate.cjs`, or `cohorte-gate.py` (what sync registered before the
// launcher) — another tool's hook is not ours to remove.
function isOurCommand(cmd) {
  return typeof cmd === 'string' && /cohorte-gate\.(?:cjs|py)/.test(cmd);
}

// A hook entry is ours in every form sync has written: a shell line (`python3 "$CLAUDE_PROJECT_DIR/…"`,
// the whole of it in `command`), or an executable and its `args`.
function isOurHook(h) {
  if (!h || typeof h !== 'object') return false;
  if (isOurCommand(h.command)) return true;
  return Array.isArray(h.args) && h.args.some((a) => isOurCommand(String(a)));
}

// Remove our hook objects from every PreToolUse group; drop a group only when it ends up
// empty, so a user's own hook sharing a matcher group survives.
function stripOurHooks(list) {
  const out = [];
  let removed = 0;
  for (const group of Array.isArray(list) ? list : []) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) { out.push(group); continue; }
    const kept = group.hooks.filter((h) => !isOurHook(h));
    removed += group.hooks.length - kept.length;
    if (kept.length) out.push(kept.length === group.hooks.length ? group : { ...group, hooks: kept });
  }
  return { list: out, removed };
}

// One registration for every OS, since the file is committed and a team shares it: `node` and an `args` list, started
// with no shell (Claude Code >= 2.1.139 substitutes `${CLAUDE_PROJECT_DIR}` itself). A shell line was sh's on macOS and
// Linux, Git Bash's or PowerShell's on Windows — which does not read `$CLAUDE_PROJECT_DIR` — and named `python3`, which
// Windows does not have. `node` is there: cohorte runs on it. The launcher finds the Python (core/hooks/gate.cjs).
function gateGroups() {
  const hook = { type: 'command', command: 'node', args: ['${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs'], onFailure: 'block' };
  return [
    { matcher: GATE_MATCHER, hooks: [hook] },
    { matcher: EDIT_MATCHER, hooks: [{ ...hook }] },
  ];
}

// The permissions the PIPELINE itself needs (its scripts, the branch it cuts, read-only git):
// written by sync, deterministically, so no command has to Edit settings.json for them — the
// gate asks before any edit of that file, which is a hard stop in a headless run.
// Read-only shell commands agents reach for (COH-34): allowed so a read never stops the developer on a prompt.
// None of them writes; a redirection on them is still the gate's to judge (a surface agent's is denied).
const READ_ONLY_SHELL = ['Bash(cat:*)', 'Bash(ls:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)', 'Bash(grep:*)',
  'Bash(rg:*)', 'Bash(pwd)',
  // …and the ones the prompts themselves tell agents to run (COH-35): the review's item hash, existence checks
  'Bash(shasum:*)', 'Bash(sha256sum:*)', 'Bash(test:*)', 'Bash(stat:*)', 'Bash(diff:*)', 'Bash(jq:*)', 'Bash(command -v:*)'];

/** The core's scripts folder, as the rules write it: from the home folder (`~/…`) when it is in it, and absolute. */
function scriptFolders(coreDir) {
  const home = require('os').homedir();
  const abs = path.join(coreDir, 'pipeline', 'scripts');
  const posix = (p) => p.split(path.sep).join('/');
  return [...(abs.startsWith(home + path.sep) ? [`~/${posix(path.relative(home, abs))}`] : []), posix(abs)];
}

/** `oldGate`: for a checkout whose gate is older than the Node scripts — they are allowed by the .sh names it reads, never by the .cjs ones. */
function pipelineAllow(coreDir, oldGate = false) {
  const os = require('os');
  const home = os.homedir();
  const scripts = path.join(coreDir, 'pipeline', 'scripts');
  // <sync> (re-wiring this repo) is a step of /cohorte-build and /cohorte-update: allowed in the forms they write it
  const lib = path.join(coreDir, 'lib', 'project.js').split(path.sep).join('/');
  const libShown = lib.startsWith(home.split(path.sep).join('/') + '/') ? '~/' + path.relative(home, path.join(coreDir, 'lib', 'project.js')).split(path.sep).join('/') : lib;
  const sync = [...new Set([lib, libShown])].flatMap((l) => [`Bash(node ${l} sync:*)`, `Bash(node "${l}" sync:*)`]);
  // One rule per shipped script: Claude Code matches a `Bash(prefix:*)` rule on whole words, so a folder prefix
  // (`Bash(node <scripts>/:*)`) never matched `node <scripts>/kanban-move.cjs …` and every pipeline script asked.
  // The rules an earlier sync wrote for the `.sh` names are kept (moved to the local settings with the others): agents
  // rendered before the scripts were Node still call those names, for as long as the wrappers ship.
  let names = [];
  try { names = fs.readdirSync(scripts).filter((n) => n.endsWith(oldGate ? '.sh' : '.cjs')).sort(); } catch { /* no core yet */ }
  // Both the `~` form and the absolute one (COH-35): an agent that runs `node /Users/…/phase-clock.cjs` is not
  // matched by a `~/…` rule, the way Read rules are written in both forms below. And the absolute one in quotes: a
  // home folder with a space (C:/Users/Jane Doe) leaves no other way to write it.
  const folders = scriptFolders(coreDir);
  const each = names.flatMap((n) => [...folders.map((dir) => `${dir}/${n}`), `"${folders[folders.length - 1]}/${n}"`]
    .flatMap((p) => (oldGate ? [`Bash(${p}:*)`, `Bash(bash ${p}:*)`] : [`Bash(node ${p}:*)`])));
  // The commands read the core's schema and templates (outside the project): `//` is an absolute path in a Read rule.
  const coreAbs = coreDir.split(path.sep).join('/');
  const coreShown = coreDir.startsWith(home + path.sep) ? '~/' + path.relative(home, coreDir).split(path.sep).join('/') : null;
  const abs = (p) => `/${p.startsWith('/') ? '' : '/'}${p}`;
  const cfg = path.dirname(coreDir).split(path.sep).join('/');
  const cfgShown = coreShown ? coreShown.replace(/\/cohorte$/, '') : null;
  // …and the installed cohorte commands and agents (a fix re-reads /cohorte-build's steps, for one)
  // COH-43: <config>/projects may be a symlink (a config dir moved, shared between machines): a Read of a spill
  // file is matched against its real path, so that path gets its rule too
  let projectsReal = null;
  try {
    const pj = path.join(path.dirname(coreDir), 'projects');
    const real = fs.realpathSync(pj).split(path.sep).join('/');
    if (real !== `${cfg}/projects`) projectsReal = real;
  } catch { /* no projects dir yet */ }
  // …and so for the core, the commands and the agents: a config folder may link to another one's (two Claude configs, one
  // copy of cohorte), and a Read through a link is matched against the real path too: a stage could not read its own steps
  const linked = [[coreDir, '**'], [path.join(path.dirname(coreDir), 'commands'), 'cohorte-*'], [path.join(path.dirname(coreDir), 'agents'), 'cohorte-*']].flatMap(([dir, glob]) => {
    try { const real = fs.realpathSync(dir).split(path.sep).join('/'); return real === dir.split(path.sep).join('/') ? [] : [`Read(${abs(real)}/${glob})`]; } catch { return []; }
  });
  const reads = [
    // COH-45: the pipeline's own local state a stage reads (learn reads the metrics) — never a prompt
    'Read(**/.claude/pipeline-metrics.jsonl)', 'Read(**/.claude/journal/**)', 'Read(**/.claude/product-updates.md)',
    `Read(${abs(coreAbs)}/**)`, `Read(${abs(cfg)}/commands/cohorte-*)`, `Read(${abs(cfg)}/agents/cohorte-*)`,
    // Claude Code's own spill file for a large tool output (COH-36): <config>/projects/<slug>/<session>/tool-results/
    `Read(${abs(cfg)}/projects/**/tool-results/**)`,
    ...(projectsReal ? [`Read(${abs(projectsReal)}/**/tool-results/**)`] : []), ...linked,
    ...(coreShown ? [`Read(${coreShown}/**)`, `Read(${cfgShown}/commands/cohorte-*)`, `Read(${cfgShown}/agents/cohorte-*)`,
      `Read(${cfgShown}/projects/**/tool-results/**)`] : [])];
  return [...each, ...reads, ...sync, 'Bash(cohorte sync:*)', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)',
    'Bash(git rev-parse:*)', 'Bash(git switch:*)', 'Bash(date:*)', ...READ_ONLY_SHELL];
}

// A rule that names a place of ONE machine (its home, its Claude config folder) has no business in the committed
// settings.json: it holds a user name, and means nothing to a teammate. Those go to .claude/settings.local.json, which
// Claude Code merges with it (and reads at the main checkout's root from a worktree); a run of the engine gets them on
// its command line (engine/src/runs.ts `settings`), so it needs neither file.
const isMachineRule = (r) => /^(?:Bash\((?:bash |node )?"?|Read\()(?:~?\/|[A-Za-z]:\/)/.test(r);
const machineAllow = (coreDir, oldGate = false) => pipelineAllow(coreDir, oldGate).filter(isMachineRule);
// The ones an earlier sync committed — from this machine or a teammate's: the exact shapes sync writes, for a script
// cohorte ships (or shipped), in a Claude config folder. Anything else is the project's own rule, however close it looks:
// one sync cannot tell from its own (a config folder of another name) stays where it is.
const SHIPPED = 'feature-diff|journal-count|kanban-move|loop|loop-detach|phase-clock|preflight|secret-scan|ship-check|telemetry-send|verify-run';
const AT = '(?:~|/|[A-Za-z]:/)(?:(?! (?:~|/|[A-Za-z]:/))[^;&|<>$`()])*/\\.claude[^/ ]*';
const COMMITTED_BY_SYNC = [
  new RegExp(`^Bash\\((?:bash |node )?("?)${AT}/cohorte/pipeline/scripts/(?:${SHIPPED})\\.(?:sh|cjs)\\1:\\*\\)$`),
  new RegExp(`^Bash\\(node ("?)${AT}/cohorte/lib/project\\.js\\1 sync:\\*\\)$`),
  /^Read\((?:~|\/\/.*)\/\.claude[^/]*\/(?:cohorte\/\*\*|commands\/cohorte-\*|agents\/cohorte-\*|projects\/\*\*\/tool-results\/\*\*)\)$/,
  /^Read\(\/\/(?:Users|home|[A-Za-z]:\/Users)\/.*\/[^/]*projects\/\*\*\/tool-results\/\*\*\)$/, // <config>/projects was a link: its real path
];
const writtenBySync = (r) => COMMITTED_BY_SYNC.some((x) => x.test(r));
// …for this machine's core, whatever its config folder is called (a space in it, no `.claude` in front): the rules sync
// writes now, and those any version wrote for a script it shipped, compared as whole strings.
function ofThisCore(coreDir) {
  const own = new Set([...machineAllow(coreDir), ...powershellPaths(coreDir)]);
  for (const dir of scriptFolders(coreDir)) for (const name of SHIPPED.split('|')) for (const ext of ['sh', 'cjs']) {
    const p = `${dir}/${name}.${ext}`;
    for (const by of ['', 'bash ', 'node ']) { own.add(`Bash(${by}${p}:*)`); own.add(`Bash(${by}"${p}":*)`); }
  }
  return (r) => own.has(r);
}
// ── the PowerShell tool ──
// On Windows without Git Bash, Claude Code has no Bash tool: every command goes through `PowerShell`, which no `Bash(…)`
// rule covers. These are the same permissions for it. They are never committed: a team without Windows would carry them
// for nothing, and each Windows developer runs `cohorte sync` anyway — they go where this machine's rules go.
// Claude Code matches such a rule as text (checked on 2.1.358): the quotes and the slashes have to be the rule's, so a
// script has one rule per way of writing its path. `~` and `$HOME` have none: PowerShell 5.1 hands `~` to a program as
// it is, and a variable in an argument is refused whatever the rules say. What only reads (Get-Content, Get-ChildItem,
// Select-String, Test-Path…) runs without a rule.
const POWERSHELL_SHELL = ['PowerShell(cohorte sync:*)', 'PowerShell(git status:*)', 'PowerShell(git diff:*)', 'PowerShell(git log:*)',
  'PowerShell(git rev-parse:*)', 'PowerShell(git switch:*)', 'PowerShell(rg:*)', 'PowerShell(Get-Command:*)'];

function powershellPaths(coreDir) {
  const forms = (file) => {
    const slash = file.split(path.sep).join('/');
    const back = slash.split('/').join('\\');
    // bare only when PowerShell reads it as one word (a home folder may hold a space, a quote, a parenthesis)
    return [slash, back].flatMap((p) => [...(/^[\w.:/\\~+-]+$/.test(p) ? [p] : []), `"${p}"`]);
  };
  const scripts = path.join(coreDir, 'pipeline', 'scripts');
  let names = [];
  try { names = fs.readdirSync(scripts).filter((n) => n.endsWith('.cjs')).sort(); } catch { /* no core yet */ }
  return [...names.flatMap((n) => forms(path.join(scripts, n)).map((p) => `PowerShell(node ${p}:*)`)),
    ...forms(path.join(coreDir, 'lib', 'project.js')).map((p) => `PowerShell(node ${p} sync:*)`)];
}

/** `Bash(<command>:*)` rules of the project that name one of the profile's own commands, for PowerShell. */
function powershellTwins(allow, profile) {
  const commands = profileStrings(profile).filter(([, v]) => !/[;&|<>`$]/.test(v)).map(([, v]) => v.trim());
  return allow.flatMap((r) => {
    const m = /^Bash\(([^()]+?)(?::\*| \*)?\)$/.exec(r);
    return m && commands.some((c) => c === m[1] || c.startsWith(`${m[1]} `)) ? [r.replace(/^Bash/, 'PowerShell')] : [];
  });
}

/**
 * The PowerShell rules for this machine and this project, as `permissions` holds them. None unless the gate sees the
 * tool: a `Bash(…)` rule is given knowing the gate reads the call first (preflight.cjs runs what it is handed), and
 * without it the twin would be the looser one. What a settings file denies or asks for `Bash` is denied or asked for
 * PowerShell too — otherwise that tool would run it (and with Git Bash there as well, an allow rule for it is what keeps
 * it on beside a `Bash` deny: Claude Code turns it off otherwise).
 */
function powershellRules(root, coreDir, win = process.platform === 'win32') {
  const none = { allow: [], deny: [], ask: [] };
  if (!win) return none;
  const read = (f) => { try { return readJsonObject(f); } catch { return {}; } };
  const settings = read(path.join(root, '.claude', 'settings.json'));
  const groups = settings.hooks && Array.isArray(settings.hooks.PreToolUse) ? settings.hooks.PreToolUse : [];
  const sees = (g) => { try { return !g.matcher || g.matcher === '*' || new RegExp(`^(?:${g.matcher})$`).test('PowerShell'); } catch { return false; } };
  if (!groups.some((g) => g && Array.isArray(g.hooks) && g.hooks.some(isOurHook) && sees(g))) return none;
  const files = [settings, read(path.join(root, LOCAL_SETTINGS)), read(path.join(path.dirname(coreDir), 'settings.json'))];
  const listed = (from, key) => from.flatMap((s) => (s.permissions && Array.isArray(s.permissions[key]) ? s.permissions[key] : [])).filter((r) => typeof r === 'string');
  const twins = (key) => [...new Set(listed(files, key).filter((r) => /^Bash(?:\(|$)/.test(r)).map((r) => r.replace(/^Bash/, 'PowerShell')))];
  let profile = {};
  try { profile = JSON.parse(profileJson(root).text || '{}') || {}; } catch { /* no profile yet */ }
  return {
    allow: [...new Set([...powershellPaths(coreDir), ...POWERSHELL_SHELL, ...powershellTwins(listed([settings], 'allow'), profile)])],
    deny: twins('deny'), ask: twins('ask'),
  };
}
/** Takes the rules `mine` says are sync's out of the allow list; returns them. */
function takeMachineAllow(data, mine) {
  const list = data.permissions && data.permissions.allow;
  if (!Array.isArray(list)) return [];
  const taken = list.filter((r) => typeof r === 'string' && mine(r));
  if (taken.length) data.permissions.allow = list.filter((r) => !taken.includes(r));
  return taken;
}
/** Whether git tracks this file of the project (then it is as shared as settings.json). */
const isTracked = (root, rel) => spawnSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', rel], { stdio: 'ignore', windowsHide: true }).status === 0;

// The project's format commands (COH-35): each surface's `format_cmd` and `commands.format`, as `Bash(<cmd>:*)`,
// so an implementer formatting its files does not stop on a prompt. Skipped when a gate ask/deny pattern
// (profile `gate.*` or .claude/gate-config.json) covers it: that command stays the gate's to judge.
function formatAllow(root, profileText) {
  let prof = {};
  try { prof = JSON.parse(profileText || '{}') || {}; } catch { return []; }
  const cmds = [];
  for (const s of Array.isArray(prof.surfaces) ? prof.surfaces : []) if (s && typeof s.format_cmd === 'string') cmds.push(s.format_cmd);
  if (prof.commands && typeof prof.commands.format === 'string') cmds.push(prof.commands.format);
  const pats = [];
  const add = (o) => { for (const k of ['ask', 'deny']) if (o && Array.isArray(o[k])) pats.push(...o[k].filter((x) => typeof x === 'string')); };
  add(prof.gate);
  try { add(JSON.parse(fs.readFileSync(path.join(root, '.claude', 'gate-config.json'), 'utf8'))); } catch { /* none */ }
  const words = (t) => t.trim().split(/\s+/).filter(Boolean);
  // A pattern covers the command when its words all appear in it, in order (conservative: skips more, never fewer).
  const covered = (cmd) => pats.some((p) => {
    const pw = words(p); const cw = words(cmd); let i = 0;
    for (const w of cw) if (i < pw.length && w === pw[i]) i++;
    return pw.length > 0 && i === pw.length;
  });
  return [...new Set(cmds.map((c) => c.trim()).filter((c) => c && !/[;&|<>`$]/.test(c) && !covered(c)))].map((c) => `Bash(${c}:*)`);
}

/** What stops sync from adding a rule to a settings file: a value there that is not the list it should be. It stays as it is. */
function notAList(data, key = 'allow') {
  const p = data.permissions;
  if (p !== undefined && p !== null && (typeof p !== 'object' || Array.isArray(p))) return '`permissions` is not an object';
  if (p && p[key] !== undefined && p[key] !== null && !Array.isArray(p[key])) return `\`permissions.${key}\` is not a list`;
  return '';
}
function ensureAllow(data, rules, key = 'allow') {
  if (notAList(data, key)) return;
  if (!data.permissions) data.permissions = {};
  if (!data.permissions[key]) data.permissions[key] = [];
  for (const r of rules) if (!data.permissions[key].includes(r)) data.permissions[key].push(r);
}

function pruneEmpty(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) if (e.isDirectory()) pruneEmpty(path.join(dir, e.name));
  try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* not empty */ }
}

// --- .gitignore -------------------------------------------------------------------
function ensureIgnored(root, changes) {
  const file = path.join(root, '.gitignore');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/^\/+/, '')));
  const missing = IGNORE_LINES.filter((l) => !have.has(l) && !have.has(l.replace(/\/$/, '')));
  if (!missing.length) return;
  const sep = text && !text.endsWith('\n') ? '\n' : '';
  const block = (text.includes(IGNORE_HEADER) ? '' : `${text ? '\n' : ''}${IGNORE_HEADER}\n`) + missing.join('\n') + '\n';
  fs.writeFileSync(file, text + sep + block);
  changes.push(`added ${missing.join(', ')} to .gitignore`);
}

// --- .claude/profile.json ----------------------------------------------------------
// The `yaml pipeline-profile` block of PIPELINE.md, parsed once here so every agent that needs only
// the machine block (implementers, the reviewer, the release agent, the workflows' profile-reader)
// reads a small JSON file instead of the whole profile. Committed, regenerated by every sync.
// Returns { text } to write, or { note } saying why nothing was written.
function profileJson(root) {
  let md;
  try { md = fs.readFileSync(path.join(root, 'PIPELINE.md'), 'utf8'); } catch {
    return { note: 'PIPELINE.md not found — .claude/profile.json not written (run /cohorte-setup)' };
  }
  let yaml;
  try { yaml = require('./yaml.js'); } catch {
    return { note: `yaml.js missing next to ${__filename} — .claude/profile.json not written (reinstall cohorte)` };
  }
  let text = null;
  try { text = yaml.profileJsonText(md); } catch { /* reported below */ }
  if (!text) {
    return { note: 'PIPELINE.md has no parseable `yaml pipeline-profile` block — .claude/profile.json not written'
      + (fs.existsSync(path.join(root, PROFILE_FILE)) ? ' (the existing one was left as is and may be stale)' : '') };
  }
  return { text };
}

// --- sync / unsync -----------------------------------------------------------------
// The pipeline's scripts are Node files (`node <core>/pipeline/scripts/<name>.cjs`). A surface agent rendered before
// that still tells its agent to run `<name>.sh`: wrappers answer those names for one version, on macOS and Linux
// only. Sync cannot render an agent (that takes the profile's prose: /cohorte-update), so it says which ones are old.
const NODE_SCRIPTS = ['feature-diff', 'journal-count', 'kanban-move', 'phase-clock', 'preflight', 'secret-scan', 'ship-check', 'verify-run'];
const HAD_SH = NODE_SCRIPTS.filter((n) => n !== 'secret-scan'); // born a Node file
const OLD_SCRIPT_RE = new RegExp(`/pipeline/scripts/(?:${HAD_SH.join('|')})\\.sh\\b`);
function shCallers(root) {
  const dir = path.join(root, '.claude', 'agents');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort(); } catch { return []; }
  return names.filter((n) => { try { return OLD_SCRIPT_RE.test(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return false; } });
}
/** The JavaScript linters and formatters set up at the project's root: a .cjs file cohorte adds may fail their check. */
function wholeRepoReaders(root) {
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) || {}; } catch { /* none */ }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  return [['ESLint', /^(eslint\.config\.[cm]?[jt]s|\.eslintrc.*)$/, 'eslint'], ['Prettier', /^(\.prettierrc.*|prettier\.config\.[cm]?[jt]s|\.prettierignore)$/, 'prettier'],
    ['Biome', /^\.?biome\.jsonc?$/, '@biomejs/biome'], ['Oxlint', /^(\.oxlintrc\.jsonc?|oxlint\.config\.ts)$/, 'oxlint']]
    .filter(([, file, dep]) => names.some((n) => file.test(n)) || deps[dep]).map(([name]) => name);
}

/** The committed agents that say `<core>` is a folder only some machine has (rendered before 1.14.1, from an install in another Claude folder). */
function machineAgents(root) {
  const dir = path.join(root, '.claude', 'agents');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort(); } catch { return []; }
  return names.filter((n) => {
    try { const m = /^> - `<core>` = `([^`]+)`/m.exec(fs.readFileSync(path.join(dir, n), 'utf8')); return !!m && m[1] !== '~/.claude/cohorte'; } catch { return false; }
  });
}
const MACHINE_AGENTS_WHY = 'cohorte\'s folder is written in there as it is on one machine, and these files are committed';
const SH_CALLERS_WHY = 'the pipeline\'s scripts are Node now, and the .sh names answer for this version only (never on Windows)';

// …and the profile's own commands: `bash ~/.claude/cohorte/pipeline/scripts/feature-diff.sh --default main --patch | gitleaks stdin`.
// One call: what runs it (bash, sh, node…), then the path — in quotes, or bare.
const SCRIPT_CALL = /(?:\b(?:bash|sh|dash|zsh|node)\s+(?:-[A-Za-z-]+\s+)*)?(?:(["'])([^"'\n]*\/pipeline\/scripts\/)([\w-]+)\.(sh|cjs)\1|([^\s"'`;&|()<>=]*\/pipeline\/scripts\/)([\w-]+)\.(sh|cjs)(?![\w.-]))/g;
const callOf = (m) => ({ quote: m[1] || '', dir: m[2] || m[5], name: m[3] || m[6], ext: m[4] || m[7] });
/** The command with each `.sh` script of the pipeline called by its Node name; the secret-scan recipe becomes secret-scan.cjs. */
function nodeForm(command) {
  const diff = [...command.matchAll(SCRIPT_CALL)].map(callOf).find((c) => c.name === 'feature-diff');
  const scan = diff && command.includes('security-scan.patch') && /--default\s+(\S+)\s+--patch[^]*\b(gitleaks|trufflehog)\s+stdin\b/.exec(command);
  if (scan) return `node ${diff.quote}${diff.dir}secret-scan.cjs${diff.quote} ${scan[2]} --default ${scan[1]}`;
  return command.replace(SCRIPT_CALL, (...m) => { const c = callOf(m); return c.ext === 'sh' && NODE_SCRIPTS.includes(c.name) ? `node ${c.quote}${c.dir}${c.name}.cjs${c.quote}` : m[0]; });
}
/** Every command of the profile, with its key: `commands`, `verify`, and each surface's. */
function profileStrings(profile) {
  const out = [];
  const walk = (key, v) => {
    if (typeof v === 'string') out.push([key, v]);
    else if (Array.isArray(v)) v.forEach((x, k) => walk(`${key}[${k}]`, x));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(`${key}.${k}`, x);
  };
  const p = profile && typeof profile === 'object' ? profile : {};
  walk('commands', p.commands); walk('verify', p.verify);
  (Array.isArray(p.surfaces) ? p.surfaces : []).forEach((s, k) => { if (s && typeof s === 'object') walk(typeof s.key === 'string' ? s.key : `surfaces[${k}]`, s); });
  return out;
}
/** Which of them call a pipeline script by its old name, or one that does not exist. → [{ key, command, rewrite | null, missing: [name] }] */
function oldScriptCalls(profile) {
  const out = [];
  for (const [key, command] of profileStrings(profile)) {
    const missing = [];
    for (const m of command.matchAll(SCRIPT_CALL)) {
      const c = callOf(m);
      if ((c.ext === 'cjs' ? NODE_SCRIPTS : HAD_SH).includes(c.name) || !/(?:^|\/)cohorte\/pipeline\/scripts\/$/.test(c.dir)) continue;
      const file = c.dir.replace(/^~(?=\/)/, () => require('os').homedir()) + `${c.name}.${c.ext}`;
      if (!fs.existsSync(file)) missing.push(`${c.name}.${c.ext}`); // (a script of the user's own put there exists)
    }
    const node = nodeForm(command);
    if (node !== command || missing.length) out.push({ key, command, rewrite: node === command ? null : node, missing });
  }
  return out;
}
const missingScripts = (xs) => xs.filter((c) => c.missing.length).map((c) => `${c.key} calls ${c.missing.join(', ')}, which cohorte does not ship (its scripts: ${NODE_SCRIPTS.map((n) => `${n}.cjs`).join(', ')})`).join('; ');

function sync(rootArg) {
  const root = path.resolve(rootArg || process.cwd());
  if (!fs.statSync(root).isDirectory()) throw new ProjectError(`${root} is not a directory`);
  const A = assets();
  for (const f of [A.gate, A.launcher]) if (!fs.existsSync(f)) throw new ProjectError(`gate hook not found at ${f} — reinstall cohorte`);
  const changes = [];
  const notes = [];

  // Parse everything we will touch BEFORE writing anything: an invalid file aborts the
  // whole sync rather than leaving the project half-wired.
  const settingsPath = path.join(root, '.claude', 'settings.json');
  const pointerPath = path.join(root, '.claude', 'pipeline.json');
  const settings = readJsonObject(settingsPath);
  const pointer = readJsonObject(pointerPath);
  // A teammate already moved the project to a newer version: this one would commit an older gate over theirs.
  if (cmpSemver(pointer.core_version, A.version) === 1) {
    throw new ProjectError(`this project was synced with cohorte ${pointer.core_version} (.claude/pipeline.json) and this is ${A.version}: `
      + `its gate would be replaced by an older one. Nothing was written. Update this machine first:  ${UPGRADE}`);
  }
  const localPath = path.join(root, LOCAL_SETTINGS);
  const localTracked = isTracked(root, LOCAL_SETTINGS);
  // the local file is one developer's own: broken, it is said and left to them — the project is wired all the same
  let local = {}; let localBroken = '';
  if (!localTracked) { try { local = readJsonObject(localPath); } catch (e) { localBroken = e.message; } }
  // .mcp.json is read only when the profile has a design server to wire: a project without one never fails on it.
  const pj = profileJson(root);
  let prof = {};
  try { prof = JSON.parse(pj.text || '{}') || {}; } catch { /* no profile yet */ }
  const ds = designServer(prof);
  const mcpPath = path.join(root, '.mcp.json');
  const mcp = ds && ds.name ? readJsonObject(mcpPath) : {};
  if (mcp.mcpServers !== undefined && (!mcp.mcpServers || typeof mcp.mcpServers !== 'object' || Array.isArray(mcp.mcpServers))) {
    throw new ProjectError(`${mcpPath}: "mcpServers" must be an object — leaving it untouched.`);
  }

  // 1. The gate itself and what starts it, committed with the repo.
  const newLauncher = !fs.existsSync(path.join(root, LAUNCHER_FILE));
  for (const [from, rel] of [[A.gate, GATE_FILE], [A.launcher, LAUNCHER_FILE]]) {
    if (writeIfChanged(path.join(root, rel), fs.readFileSync(from, 'utf8'), changes, rel) && process.platform !== 'win32') {
      try { fs.chmodSync(path.join(root, rel), 0o755); } catch { /* optional */ }
    }
  }

  // Said once, with the file that raises it: a lint of the whole repository read none of cohorte's files while they were .sh and .py.
  const readers = newLauncher ? wholeRepoReaders(root) : [];
  if (readers.length) notes.push(`${readers.join(' and ')}: a check that reads the whole repository must leave out cohorte's files (.claude/, scripts/new-feature.cjs, scripts/remove-feature.cjs), then run your lint and format checks before you commit`);

  // 2. Its registration — exactly one of ours, whatever form an earlier sync wrote, every foreign hook untouched.
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) settings.hooks = {};
  const { list } = stripOurHooks(settings.hooks.PreToolUse);
  settings.hooks.PreToolUse = list.concat(gateGroups());
  if (prof.gate && prof.gate.hook_form !== undefined) notes.push('PIPELINE.md: gate.hook_form has no effect any more (the gate is registered in one form, which starts on every OS) — delete the line');
  // 2b. The design server (design.enabled with a provider): one named entry of .mcp.json — the only place a run of
  //     the engine loads a server from — and its read tools allowed, so no stage stops on a prompt to open a frame.
  let designAllow = [];
  if (ds && ds.name && !ds.validName) {
    notes.push(`design.mcp_server: "${ds.name}" is not a server name (letters, digits, - and _) — fix it in PIPELINE.md and re-run`);
  } else if (ds && ds.name) {
    const servers = mcp.mcpServers || {};
    const login = `sign in once, so the runs can read the designs: \`claude mcp login ${ds.name}\` in this folder (or \`claude\` here, then /mcp → ${ds.name} → Authenticate)`;
    if (servers[ds.name]) designAllow = ds.tools;
    else {
      const twin = providerEntry(servers, ds.known);
      if (twin) {
        notes.push(`.mcp.json already has the ${ds.provider} server, as "${twin}" — set \`design.mcp_server: ${twin}\` in PIPELINE.md, then re-run (the stages look for "${ds.name}")`);
      } else if (ds.known) {
        mcp.mcpServers = { ...servers, [ds.name]: { ...ds.known.entry } };
        writeIfChanged(mcpPath, JSON.stringify(mcp, null, 2) + '\n', changes, `.mcp.json (the ${ds.provider} design server, "${ds.name}")`);
        notes.push(login);
        designAllow = ds.tools;
      } else {
        notes.push(`design.mcp_server: ${ds.name} has no entry in .mcp.json — add it (\`claude mcp add --scope project ${ds.name} …\`): the runs load only the servers of that file`);
      }
    }
  }
  if (ds && ds.name && ds.validName) {
    for (const g of designSurfaceGaps(prof, ds)) {
      notes.push(`surface ${g.key} uses designs but lists no tool of the "${ds.name}" server${g.foreign.length ? ` (it lists ${g.foreign.slice(0, 2).join(', ')}${g.foreign.length > 2 ? '…' : ''}, which no run of the pipeline loads)` : ''} — /cohorte-update rewrites its tools; \`cohorte doctor\` shows the exact lines`);
    }
  }
  const machine = machineAllow(A.installedCore);
  // …to settings.local.json, all of them: another machine's too (its owner may be the one who wrote it). When that file
  // cannot take them, they stay where they are
  const localStuck = localTracked || localBroken || notAList(local);
  const moved = localStuck ? [] : takeMachineAllow(settings, (r) => machine.includes(r) || writtenBySync(r));
  if (notAList(settings)) notes.push(`.claude/settings.json: ${notAList(settings)} — left as it is: no allow rule was added, so the stages may stop on a prompt`);
  ensureAllow(settings, [...pipelineAllow(A.installedCore).filter((r) => !isMachineRule(r)), ...formatAllow(root, pj.text), ...designAllow]);
  writeIfChanged(settingsPath, JSON.stringify(settings, null, 2) + '\n', changes, `.claude/settings.json (gate hook${moved.length ? `; ${moved.length} rule(s) that named a folder of one machine moved to ${LOCAL_SETTINGS}` : ''})`);
  if (localTracked) notes.push(`${LOCAL_SETTINGS} is tracked by git: the rules for this machine's cohorte scripts were not written there — \`git rm --cached ${LOCAL_SETTINGS}\`, then re-run`);
  else if (localBroken) notes.push(`${localBroken} The rules for this machine's cohorte scripts were not written there: fix it, then re-run`);
  else if (localStuck) notes.push(`${LOCAL_SETTINGS}: ${localStuck} — left as it is: the rules for this machine's cohorte scripts were not written there`);
  else {
    const ps = powershellRules(root, A.installedCore); // (settings.json is written: its hooks and rules are the ones that hold)
    // what is denied goes first: with no place to write that, nothing is allowed
    const stuck = ['deny', 'ask'].filter((k) => ps[k].length).map((k) => notAList(local, k)).find(Boolean);
    if (stuck) notes.push(`${LOCAL_SETTINGS}: ${stuck} — left as it is: the rules for the PowerShell tool were not written there`);
    else for (const k of ['deny', 'ask']) if (ps[k].length) ensureAllow(local, ps[k], k);
    ensureAllow(local, [...machine, ...moved, ...(stuck ? [] : ps.allow)]);
    writeIfChanged(localPath, JSON.stringify(local, null, 2) + '\n', changes, `${LOCAL_SETTINGS} (this machine's cohorte scripts; not committed)`);
  }

  // 3. The pointer: tells a teammate (and /cohorte-check) which core this repo expects.
  Object.assign(pointer, { pipeline: 'cohorte', core_version: A.version, install: INSTALL_HINT });
  writeIfChanged(pointerPath, JSON.stringify(pointer, null, 2) + '\n', changes, '.claude/pipeline.json');

  // 4. Local-only artifacts stay out of git.
  ensureIgnored(root, changes);

  // 5. The spec template /cohorte-spec copies from.
  const specTpl = path.join(root, 'specs', '_template.md');
  if (!fs.existsSync(specTpl) && fs.existsSync(A.specTemplate)) {
    fs.mkdirSync(path.dirname(specTpl), { recursive: true });
    fs.copyFileSync(A.specTemplate, specTpl);
    changes.push('created specs/_template.md');
  }

  const old = shCallers(root);
  if (old.length) notes.push(`.claude/agents: ${old.join(', ')} still call the .sh scripts — ${SH_CALLERS_WHY}. Run /cohorte-update in Claude Code: it renders them again`);

  const elsewhere = machineAgents(root);
  if (elsewhere.length) notes.push(`.claude/agents: ${elsewhere.join(', ')} — ${MACHINE_AGENTS_WHY}. Run /cohorte-update in Claude Code: it renders them again`);

  const calls = oldScriptCalls(prof);
  const byName = calls.filter((c) => c.rewrite);
  if (byName.length) notes.push(`PIPELINE.md: ${byName.map((c) => c.key).join(', ')} call(s) the .sh scripts — ${SH_CALLERS_WHY}. Change  ${byName.map((c) => `${c.key} to \`${c.rewrite}\``).join('  ·  ')}  then run cohorte sync`);
  if (missingScripts(calls)) notes.push(`PIPELINE.md: ${missingScripts(calls)}`);

  // 6. The parsed profile block, for agents that need only the machine block. Written AFTER
  //    PIPELINE.md: every command that edits the block re-runs sync so this file follows it.
  if (pj.text) writeIfChanged(path.join(root, PROFILE_FILE), pj.text, changes, '.claude/profile.json');
  else notes.push(pj.note);
  return { root, version: A.version, changes, notes };
}

function unsync(rootArg) {
  const root = path.resolve(rootArg || process.cwd());
  const changes = [];
  const settingsPath = path.join(root, '.claude', 'settings.json');
  const settings = readJsonObject(settingsPath);
  if (settings.hooks && Array.isArray(settings.hooks.PreToolUse)) {
    const { list, removed } = stripOurHooks(settings.hooks.PreToolUse);
    if (removed) {
      if (list.length) settings.hooks.PreToolUse = list; else delete settings.hooks.PreToolUse;
      if (!Object.keys(settings.hooks).length) delete settings.hooks;
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      changes.push(`removed ${removed} gate hook registration(s) from .claude/settings.json`);
    }
  }
  const localPath = path.join(root, LOCAL_SETTINGS);
  if (fs.existsSync(localPath)) {
    let local = {};
    try { local = readJsonObject(localPath); } catch (e) { changes.push(`left ${LOCAL_SETTINGS} as it is (${e.message})`); }
    // only this machine's: a rule moved here for another folder may be one a person wrote, and deleting it is not ours
    const n = takeMachineAllow(local, ofThisCore(assets().installedCore)).length;
    const others = local.permissions && Array.isArray(local.permissions.allow) ? local.permissions.allow.filter((r) => typeof r === 'string' && writtenBySync(r)).length : 0;
    if (n) {
      if (!local.permissions.allow.length) delete local.permissions.allow;
      if (!Object.keys(local.permissions).length) delete local.permissions;
      if (Object.keys(local).length) fs.writeFileSync(localPath, JSON.stringify(local, null, 2) + '\n'); else fs.rmSync(localPath);
      changes.push(`removed ${n} rule(s) for this machine's cohorte scripts from ${LOCAL_SETTINGS}`);
    }
    const ps = ['allow', 'deny', 'ask'].flatMap((k) => (local.permissions && Array.isArray(local.permissions[k]) ? local.permissions[k] : [])).filter((r) => typeof r === 'string' && /^PowerShell(?:\(|$)/.test(r)).length;
    if (ps) changes.push(`left ${ps} rule(s) of ${LOCAL_SETTINGS} for the PowerShell tool: delete the ones you did not write`);
    if (others) changes.push(`left ${others} rule(s) of ${LOCAL_SETTINGS} that name another cohorte folder: delete them if nobody needs them`);
  }
  for (const rel of [GATE_FILE, LAUNCHER_FILE, path.join('.claude', 'pipeline.json'), PROFILE_FILE]) {
    if (fs.existsSync(path.join(root, rel))) { fs.rmSync(path.join(root, rel)); changes.push(`removed ${rel}`); }
  }
  pruneEmpty(path.join(root, '.claude', 'hooks'));
  const left = ['PIPELINE.md', '.claude/gate-config.json', '.claude/agents', 'specs', 'scripts/new-feature.cjs', 'scripts/remove-feature.cjs',
    'scripts/new-feature.sh', 'scripts/remove-feature.sh'].filter((p) => fs.existsSync(path.join(root, p)));
  return { root, changes, left };
}

module.exports = { sync, unsync, machineAllow, powershellRules, shCallers, SH_CALLERS_WHY, machineAgents, MACHINE_AGENTS_WHY, NODE_SCRIPTS, nodeForm, oldScriptCalls, missingScripts, cmpSemver, AND, UPGRADE, readJsonObject, stripOurHooks, isOurCommand, ProjectError, profileJson,
  commitHint, designServer, designSurfaceGaps, isToolOf, providerEntry, DESIGN_PROVIDERS,
  GATE_MATCHER, EDIT_MATCHER, GATE_FILE, LAUNCHER_FILE, PROFILE_FILE, IGNORE_LINES, COMMIT_LIST };

// --- CLI -----------------------------------------------------------------------------
if (require.main === module) {
  const [verb, root] = process.argv.slice(2);
  try {
    if (verb === 'sync') {
      const r = sync(root);
      console.log(`cohorte sync — ${r.root} (core ${r.version})`);
      for (const c of r.changes) console.log(`  · ${c}`);
      if (!r.changes.length) console.log('  · already in sync');
      for (const n of r.notes) console.log(`  ! ${n}`);
      if (r.changes.length) console.log(`  ${commitHint(r.changes)}`);
    } else if (verb === 'unsync') {
      const r = unsync(root);
      for (const c of r.changes) console.log(`  · ${c}`);
      if (r.left.length) console.log(`  Project files kept (yours to delete): ${r.left.join(', ')}`);
    } else {
      console.error('usage: project.js sync|unsync [root]');
      process.exit(2);
    }
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}
