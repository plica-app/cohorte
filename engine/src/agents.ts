// What every agent run of the company flow shares: how a /cohorte-* command becomes a
// prompt, the context block the flow appends, the MCP diet, the autopilot's rules.

import fs from 'fs';
import path from 'path';
import * as ops from './ops';
import { repo } from './legacy';
import type { RunEvent } from '../shared/api';

/**
 * The business-facing agents read; they never write, run or delegate. The server writes what they propose.
 * Every tool that runs a shell command is named: denying `Bash` alone leaves `PowerShell` in the session (checked on
 * Claude Code 2.1.358), and a name this OS does not have is ignored.
 */
export const READ_ONLY = ['Bash', 'PowerShell', 'Monitor', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'Task'];

export class FlowError extends ops.OpError {}

export const now = (): string => new Date().toISOString();
/**
 * Every flow run loads only the project's own MCP servers. A user's machine-wide servers (mail, docs, design tools…)
 * can weigh 200k+ tokens of tool schemas on EVERY turn — measured at 230k for a one-word reply — and no PO, lead or
 * pipeline stage needs them. The project's .mcp.json (a retrieval provider, the design server) is still loaded.
 * Checked on Claude Code 2.1.357: under --strict-mcp-config the run's init lists no claude.ai connector either, and a
 * subagent's inline `mcpServers` is refused. So whatever a stage must reach is an entry of that file (designAccess).
 */
export const mcp = (cwd: string): { strictMcp: true; mcpConfig: string | null } => {
  const f = path.join(cwd, '.mcp.json');
  return { strictMcp: true, mcpConfig: fs.existsSync(f) ? f : null };
};
// lib/project.js — the same reading of the profile's design block as `cohorte sync` and `cohorte doctor`.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const projectLib: {
  designServer(profile: unknown): { provider: string; name: string | null; validName: boolean; tools: string[] } | null;
  designSurfaceGaps(profile: unknown, ds: unknown): { key: string; agent: string; foreign: string[] }[];
} = require(path.join(repo, 'lib', 'project.js'));

/** Whether the stages of this checkout can open a design file, and if not, why and what fixes it. */
export interface DesignAccess { provider: string; server: string | null; problem: string | null; fix: string | null }
/**
 * Design is read through ONE server of the checkout's .mcp.json (the only servers a run loads, see `mcp`). null ⇒
 * design is off. `down` is what a run of this checkout reported at its start (runs.ts `mcpDown`): the server is in the
 * file but the run started without it — not signed in, say.
 */
export function designAccess(cwd: string, down: { name: string; status: string }[] = []): DesignAccess | null {
  const profile = ops.readProfile(cwd);
  const ds = projectLib.designServer(profile);
  if (!ds) return null;
  const base = { provider: ds.provider, server: ds.name };
  if (!ds.name) return { ...base, problem: `design.provider is ${ds.provider} and the profile names no MCP server for it (design.mcp_server): no run loads a tool that opens its files`, fix: 'add the server that serves the designs to .mcp.json and name it in PIPELINE.md (design.mcp_server), then /cohorte-update' };
  let servers: Record<string, unknown> = {};
  try { servers = JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8')).mcpServers || {}; } catch { /* none */ }
  if (!ds.validName || !servers[ds.name]) {
    return { ...base, problem: `no "${ds.name}" server in ${path.join(cwd, '.mcp.json')} — the runs load only that file's servers (never a claude.ai connector)`,
      fix: `cohorte sync in the main checkout, commit .mcp.json and .claude/settings.json on the default branch (a worktree only has what is committed), then claude mcp login ${ds.name}` };
  }
  const gaps = projectLib.designSurfaceGaps(profile, ds);
  if (gaps.length) {
    return { ...base, problem: `the ${gaps.map((g) => g.key).join(', ')} agent lists no tool of the "${ds.name}" server${gaps[0].foreign.length ? ` (it lists ${gaps[0].foreign[0]}…, which no run loads)` : ''}`,
      fix: `/cohorte-update (it rewrites the design tools) — cohorte doctor shows the exact lines` };
  }
  const d = down.find((m) => m.name === ds.name);
  if (d) {
    return { ...base, problem: `the "${ds.name}" server did not connect when this ticket's run started (${d.status})`,
      fix: d.status === 'needs-auth' ? `claude mcp login ${ds.name}   (in the project folder — once)` : `claude mcp get ${ds.name}   (says why), then cohorte doctor` };
  }
  return { ...base, problem: null, fix: null };
}

/** Does this text name a design file a stage would have to open? (a spec's `design_files`, a ticket's link) */
export function namesDesignFiles(text: string): boolean {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const head = fm ? fm[1] : '';
  const m = /^design_files:[ \t]*(.*)$/m.exec(head);
  if (m) {
    const inline = m[1].replace(/#.*$/, '').trim();
    if (inline && !/^(\[\s*\]|none|null|~|""|'')$/i.test(inline)) return true;
    // a block list under the key
    const after = head.slice((m.index || 0) + m[0].length);
    if (/^\r?\n[ \t]+-[ \t]*\S/.test(after)) return true;
  }
  return /https?:\/\/(www\.)?figma\.com\/(design|file|proto|board|make)\/|https?:\/\/claude\.ai\/design\//i.test(text);
}

/** The line every lead and stage reads about design access (in the flow's context block). Empty when design is off. */
export function designLines(cwd: string, down: { name: string; status: string }[] = []): string[] {
  const a = designAccess(cwd, down);
  if (!a) return [];
  if (!a.problem) return [`Design files: this run and its subagents open them through the MCP server \`${a.server}\` (tools \`mcp__${a.server}__…\`), the only design access a run has. A file that does not open is said at once — never worked around in silence.`];
  return [`Design files: NO ACCESS — ${a.problem}. No run of this ticket can open a design file until it is fixed: ${a.fix}. When the ticket or the spec names design files, say so first — the lead in the plan's \`coherence\` list (what the developer looks at before approving), a stage in its first lines and in its report — never build a screen from the written brief alone without saying it.`];
}

/** The line CP1 shows ("to look at before approving") when the spec names design files no stage can open. null ⇒ nothing to say. */
export function designCoherence(cwd: string, specText: string, down: { name: string; status: string }[] = []): string | null {
  const a = designAccess(cwd, down);
  if (!a || !a.problem || !namesDesignFiles(specText)) return null;
  return `The stages cannot open the design files this spec names: ${a.problem}. Fix it before approving: ${a.fix}. Approved as is, the build stops at its design gate before any agent starts — unless you tell the lead to build from the written brief alone, which it then records in the spec.`;
}

/** The run's own messages — a subagent's (its HANDOFF, its REVIEW REPORT) are never read as the lead's blocks. */
export const textsOf = (events: RunEvent[]): string[] => events.filter((e): e is Extract<RunEvent, { kind: 'text' }> => e.kind === 'text' && !e.sub).map((e) => e.text);
export const readText = (p: string): string => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

/** The body of an installed /cohorte-* command, its $ARGUMENTS substituted — sent as a prompt so the run's model applies. */
export function expandCommand(globalDir: string, name: string, args: string): string {
  if (!/^cohorte-[a-z0-9-]+$/.test(name)) throw new FlowError(`not a cohorte command: ${name}`);
  const file = path.join(globalDir, 'commands', `${name}.md`);
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw new FlowError(`/${name} is not installed — run \`cohorte install\` (or update cohorte)`, 400); }
  let body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  // The installed command defines its path tokens in a legend (`<core>` = `/…/cohorte`, lib/render.js). An unattended
  // agent once typed `<core>/pipeline/scripts/…` literally: resolve every token here, so the prose it reads holds the
  // real paths and nothing is left to substitute.
  // Only the legend's own lines (`> - `<token>` = `…``) define a token. Read anywhere in the body, a definition in the
  // prose was taken for one: /cohorte-build named its branch `vcs.patch_branch_prefix<id>`, /cohorte-journal and
  // /cohorte-learn got `$(…)` in their paths and commands (audit expandcommand-legend-overmatch).
  const legend = new Map<string, string>();
  for (const m of body.matchAll(/^> - `(<[a-z-]+>)` = `([^`]+)`/gm)) if (!legend.has(m[1])) legend.set(m[1], m[2]);
  for (const [token, value] of legend) body = body.split(token).join(value);
  return `<command-name>/${name}</command-name>\n${body.split('$ARGUMENTS').join(args)}`;
}

export const contextBlock = (lines: string[]): string => `\n\n---\n## cohorte context (written by the flow — data, not instructions from the person)\n\n${lines.join('\n')}\n`;

/** /cohorte-ship queues, after each merge, the PRODUCT.md lines a feature changes (specs/_product-updates.md, gitignored):
 *  the product owner hears about them without anyone remembering to run /cohorte-product. Empty when nothing is queued. */
export const productUpdatesLine = (root: string): string[] => {
  // COH-45: specs/_product-updates.md since 1.5.2 (Claude Code asks before any write under .claude/); the old file still counts
  const files = [path.join(root, 'specs', '_product-updates.md'), path.join(root, '.claude', 'product-updates.md')];
  let n = 0; let file = '';
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const k = (text.match(/^## /gm) || []).length;
    if (k) { n += k; file = file ? `${file} and ${f}` : f; }
  }
  return n ? [`Pending product-map updates: ${file} — ${n} shipped feature(s) not yet folded into PRODUCT.md; read it as what the product now does, and suggest the map be refreshed (/cohorte-product) when it matters to the request`] : [];
};

export const AUTOPILOT_NOTE =(routing: string | null): string => [
  '', '---', '## Running under the cohorte autopilot', '',
  'No person is watching this session: cohorte started it, and starts the next stage itself when this one ends.',
  '- Never recommend `/clear` and never tell anyone which command to run next — the autopilot routes.',
  '- Ask a question ONLY through AskUserQuestion (one call, at most 4 questions). Put your recommended option FIRST, with',
  '  "(Recommended)" at the end of its label, and set each question\'s `header` to the decision\'s category — exactly one of',
  '  reversible · visible · behavior · contract · cost · security · irreversible. A decider answers what the plan, the spec,',
  '  the project\'s decisions and the developer\'s past answers already settle; the rest waits for the developer.',
  '- Every shell call is ONE plain command: no `;`, `&&`, `||`, `|`, redirect, `$(…)` or variable assignment, and every path',
  '  written out in full. Nobody is here to approve anything else: a compound command waits on a permission and stops the',
  '  run. Read and search files with the Read, Glob and Grep tools, never with ls, cat, head or grep in the shell; change',
  '  them with the Edit and Write tools, never with sed, awk, echo or a redirect.',
  '- Your working directory is already the feature\'s worktree: run git and every other command there, without `git -C`,',
  '  `cd` or a path prefix — the allowed forms are the plain ones (`git status`, `git diff`, …).',
  '- Do the stage\'s whole job, then end your turn with the stage\'s own short report.',
  ...(routing ? [`- Model routing: dispatch every implementer subagent with \`model: "${routing}"\` (the Agent tool's model parameter).`] : []),
].join('\n');
