'use strict';
// A checkout whose committed gate is older than the Node scripts (an older branch, a worktree opened before the update).
//
// Such a gate knows preflight.sh, not `node …/preflight.cjs`: it says nothing about the commands in that call, while
// .claude/settings.local.json (gitignored: it stays from one branch to the next) allows it without a prompt. A command
// the project denies would run. So the script that was handed the commands asks that gate itself, in `--check` mode, as
// verify-run.cjs does whatever the gate's age.
//
//   gateBeforeNodeScripts(text)      is this gate's text one that does not read the .cjs calls
//   oldGates(cwd, env)               the gates of that kind that may have judged a call made from `cwd` → [path] — with
//                                    those that are there and cannot be read: what they would say is not known
//   refusedByOldGate(tool, cmds, o)  what to print when one of them does not allow a command → text · null: go on

const fs = require('fs');
const path = require('path');
const { run } = require('./proc.cjs');
const { repoTop, mainCheckout } = require('./git.cjs');

const GATE = path.join('.claude', 'hooks', 'cohorte-gate.py');
/** The function that reads `node <core>/pipeline/scripts/<name>.cjs …` came with the Node scripts (engine/src/oldgate.ts looks for it too). */
const gateBeforeNodeScripts = (text) => !text.includes('def interp_pipeline(');

/**
 * Which gate judged the call is not known here: the session's (its project may be the main checkout while the command
 * runs in a worktree) or this checkout's. Every one that may have is looked at: from `cwd` up to the checkout's top,
 * the same folders of the main checkout, CLAUDE_PROJECT_DIR.
 */
function oldGates(cwd, env = process.env) {
  const top = repoTop(cwd) || path.resolve(cwd);
  const main = mainCheckout(cwd);
  let here = path.resolve(cwd);
  try { here = fs.realpathSync.native(here); } catch { /* as written */ }
  const inside = path.relative(top, here);
  const parts = inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? inside.split(path.sep) : [];
  const dirs = [path.resolve(cwd)];
  for (let n = parts.length; n >= 0; n--) for (const root of [top, main]) dirs.push(path.join(root, ...parts.slice(0, n)));
  if (env.CLAUDE_PROJECT_DIR) dirs.push(path.resolve(cwd, env.CLAUDE_PROJECT_DIR));
  const found = new Map();
  for (const d of dirs) {
    const file = path.join(d, GATE);
    const r = readGate(file);
    if (r.error) found.set(`unread ${file}`, file);
    else if (r.text !== null && gateBeforeNodeScripts(r.text)) found.set(r.text, file); // (the same text answers the same: asked once)
  }
  return [...found.values()];
}

/** The gate file's text → { text: null } when there is none · { error } when there is one and it cannot be read (a link that leads nowhere included). */
function readGate(file) {
  try { return { text: fs.readFileSync(file, 'utf8') }; } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return { error: e.code || e.message };
    try { fs.lstatSync(file); return { error: e.code }; } catch { return { text: null }; }
  }
}

/**
 * `o`: { cwd, env }. Only the gate's `gate: allow` with exit 0 lets a command run: an "ask" has nobody to ask here, no
 * python3 is no answer, and neither is an exit 0 without the words (an empty gate file, a python3 that is a stub).
 */
function refusedByOldGate(tool, cmds, { cwd, env = process.env }) {
  const gates = oldGates(cwd, env);
  if (!gates.length) return null;
  for (const gate of gates) {
    const { error } = readGate(gate);
    if (error) return `${tool}: this checkout's gate cannot be read (${gate}: ${error}), so it cannot say which commands may run. Nothing was run, nothing was verified. Make it readable, or run \`cohorte sync\` in the project\n`;
  }
  const no = [];
  for (const cmd of cmds) {
    for (const gate of gates) {
      const r = run('python3', [gate, '--check', '--cwd', cwd, '--', cmd], { cwd, fullEnv: env, timeout: 60000 });
      const said = /^gate: (.*)/m.exec(r.stdout || '');
      if (r.status === 0 && said && said[1].trim() === 'allow') continue;
      no.push(`${tool}: not run — ${cmd}\n${tool}:   ${said ? said[1] : 'the gate did not answer (python3 ≥ 3.9 is needed)'}\n`);
      break;
    }
  }
  if (!no.length) return null;
  return `${no.join('')}${tool}: this checkout's gate is older than the installed cohorte, and does not allow the above. `
    + 'Nothing was run, nothing was verified. Run `cohorte sync` in the project and commit it (in a feature\'s worktree: take the default branch in once it is there)\n';
}

module.exports = { gateBeforeNodeScripts, oldGates, refusedByOldGate };
