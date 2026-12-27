// Starting `claude` — a run's turn, a vote, a Jira session. The prompt goes in on stdin; what is on the command line is
// the options, and some are long: `--settings` JSON, the text appended to the system prompt, an MCP configuration.
// Windows takes 32 767 characters in all — 8 191 when `claude` is a batch file we could not see through, which cannot be
// handed a line break either, nor a quote beside a `%`. Claude Code reads those options from a file as well: where the
// line does not pass, they go through one, longest first, in a private folder removed when the session ends. What still
// does not pass is refused with the reason, never cut.

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ChildProcess, ChildProcessWithoutNullStreams, SpawnOptions } from 'child_process';
import { WIN, spawn, spawnPlan } from './system';

/** The options that take a file: under which name, given in place of the value. */
const BY_FILE: Record<string, string> = { '--settings': '--settings', '--mcp-config': '--mcp-config', '--append-system-prompt': '--append-system-prompt-file', '--system-prompt': '--system-prompt-file' };

/** `args` with as few of its long values as needed written under `dir()`, so that `passes` · unchanged when it already does. */
export function fitArgs(args: string[], passes: (a: string[]) => boolean, dir: () => string): string[] {
  let out = args;
  const long = args.flatMap((a, i) => (BY_FILE[a] && args[i + 1] !== undefined && !(a in { '--settings': 1, '--mcp-config': 1 } && !/^\s*\{/.test(args[i + 1])) ? [i] : []))
    .sort((a, b) => args[b + 1].length - args[a + 1].length);
  for (const i of long) {
    if (passes(out)) break;
    const file = path.join(dir(), `${args[i].slice(2)}${args[i].endsWith('prompt') ? '.md' : '.json'}`);
    fs.writeFileSync(file, args[i + 1], { mode: 0o600 });
    out = [...out.slice(0, i), BY_FILE[args[i]], file, ...out.slice(i + 2)];
  }
  return out;
}

/** `spawn(bin, args, opts)` for a `claude`. Throws as spawn does. */
export function startClaude(bin: string, args: string[], opts: SpawnOptions & { stdio: ['pipe', 'pipe', 'ignore'] | ['pipe', 'pipe', 'pipe'] }): ChildProcessWithoutNullStreams {
  let dir: string | null = null;
  const drop = (): void => { if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the system clears its temp */ } } };
  try {
    const fit = !WIN ? args : fitArgs(args, (a) => !('error' in spawnPlan(bin, a, { env: opts.env, cwd: opts.cwd })), () => (dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-claude-'))));
    const child: ChildProcess = spawn(bin, fit, opts);
    if (dir) { child.once('close', drop); child.once('error', drop); }
    return child as ChildProcessWithoutNullStreams;
  } catch (e) { drop(); throw e; }
}
