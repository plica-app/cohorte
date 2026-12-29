// The Jira provider — the local store mirrored to Jira through the developer's own Atlassian MCP server.
//
// Cohorte holds no credential and calls no Jira API: each pull or push is ONE `claude -p` session (the binary is
// COHORTE_CLAUDE_BIN, like the decider's) that loads the developer's Atlassian MCP server (only that one when
// their config declares it; no --strict-mcp-config, which would need its definition) — and reads or writes Jira with
// it. What it is to do is the installed agent sheet
// `cohorte-tracker-jira` (core/agents/, appended to its system prompt); what it did comes back in a fenced block the
// engine parses (shared/blocks.ts): ```cohorte-tickets```, ```cohorte-ticket-key``` or ```cohorte-tracker-error```. The
// texts of a pull are not in it: they are read in the search answers of the session's stream (jira-issues.ts).
// No block, an error block, a timeout: a FlowError — a mirror never silently succeeds.

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Ticket } from '../../shared/api';
import { ticketKeyOf, trackerFailureOf, trackerReplyOf, type RemoteTicket } from '../../shared/blocks';
import { ticketProblems, type TicketDraft } from '../../shared/ticket-format';
import { FlowError } from '../agents';
import type { Tracker } from '../tracker';
import type { ProviderCapabilities, TicketProvider } from '../providers';
import { startClaude } from '../claude';
import { endProgram } from '../system';
import { issuesIn, ticketsOf, type ReadIssue } from './jira-issues';

export const JIRA_AGENT = 'cohorte-tracker-jira';
/** MCP server names the Atlassian server is usually registered under (`claude mcp add atlassian …`, claude.ai's connector). */
const MCP_SERVERS = ['atlassian', 'claude_ai_Atlassian', 'atlassian-remote'];
/** How long a session may take: a push writes one issue, a pull reads a whole project. */
const PUSH_MS = 5 * 60_000;
const PULL_MS = 15 * 60_000;
/** Local statuses a pull keeps: the flow is working on the ticket, or it still waits for a person's CP0 — Jira has no such
 * status, its To Do never means "validated". */
const KEPT = ['discussion', 'validate', 'framing', 'building', 'checkpoint', 'pr'];
/** Of these, the ones only the flow gives. With no feature behind it, such a status came from Jira: a pull follows Jira. */
const FLOWS = ['framing', 'building', 'checkpoint', 'pr'];
const CLOSED = ['done', 'rejected'];

export interface JiraConfig { project?: string; site?: string; mcp?: string[] | string; model?: string }
/** The session's final text, and the issues its tools answered with. */
export interface AgentReply { text: string; issues?: ReadIssue[] }
/** Runs one tracker session: the task in, its final text out. Injected by the tests; spawns `claude -p` by default. */
export type TrackerRunner = (task: string, system: string, opts: { cwd: string; allowed: string[]; only: string[]; model: string; timeoutMs: number }) => Promise<AgentReply>;

export const claudeRunner: TrackerRunner = (task, system, { cwd, allowed, only, model, timeoutMs }) => new Promise((resolve, reject) => {
  const bin = process.env.COHORTE_CLAUDE_BIN || 'claude';
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--no-session-persistence', '--append-system-prompt', system,
    '--allowedTools', allowed.join(' '),
    // Only what this session needs: the developer's other MCP servers, the skills and the built-in tools are some 40k
    // tokens on every call. ToolSearch stays — without it every tool of the server is loaded in full, which costs far more.
    '--disable-slash-commands', '--tools', 'ToolSearch',
    ...(only.length ? ['--settings', JSON.stringify({ allowedMcpServers: only.map((serverName) => ({ serverName })) })] : [])];
  let rest = ''; let plain = ''; let err = ''; let timedOut = false;
  let result: { text: string; isError: boolean } | null = null;
  const issues: ReadIssue[] = [];
  const line = (l: string): void => {
    let v: any = null;
    try { v = JSON.parse(l); } catch { /* plain text */ }
    if (!v || typeof v !== 'object') { plain += `${l}\n`; return; }
    if (v.type === 'result') result = { text: typeof v.result === 'string' ? v.result : '', isError: v.is_error === true };
    else issues.push(...issuesIn(v));
  };
  let child;
  try { child = startClaude(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, COHORTE_TRACKER: 'jira' } }); }
  catch (e) { reject(new FlowError(`could not start ${bin}: ${String((e as Error)?.message || e)}`)); return; }
  const timer = setTimeout(() => { timedOut = true; endProgram(child); }, timeoutMs);
  child.stdout.setEncoding('utf8'); // a character may be cut between two reads
  child.stdout.on('data', (d: string) => { const ls = (rest + d).split('\n'); rest = ls.pop()!; ls.forEach(line); });
  child.stderr.on('data', (d: Buffer) => { err += d; });
  child.on('error', (e: Error) => { clearTimeout(timer); reject(new FlowError(`could not start ${bin}: ${e.message}`)); });
  child.on('close', (code: number | null) => {
    clearTimeout(timer);
    if (timedOut) { reject(new FlowError(`the Jira session took longer than ${Math.round(timeoutMs / 1000)}s — nothing was changed locally (COHORTE_TRACKER_TIMEOUT_MS sets that limit)`)); return; }
    if (rest) line(rest);
    const { text, isError } = result ?? { text: plain, isError: false };
    if ((code !== 0 || isError) && !trackerFailureOf(text)) { reject(new FlowError(`the Jira session failed (exit ${code})${err.trim() ? `: ${err.trim().split('\n').slice(-1)[0]}` : ''}`)); return; }
    resolve({ text, issues });
  });
  child.stdin.on('error', () => { /* closed early */ });
  child.stdin.end(task);
});

/**
 * Which of `names` the developer's Claude Code config declares, user-wide or for this folder — names only, nothing else
 * of the file is kept. The session is limited to these. Empty (a claude.ai connector, a plugin's server) ⇒ no limit: an
 * allowlist, whatever it names, blocks every claude.ai connector.
 */
export function declaredServers(globalDir: string, cwd: string, names: string[]): string[] {
  const read = (f: string): any => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
  const cfg = read(process.env.CLAUDE_CONFIG_DIR ? path.join(globalDir, '.claude.json') : path.join(os.homedir(), '.claude.json'));
  const known = new Set([cfg, cfg?.projects?.[cwd], read(path.join(cwd, '.mcp.json'))].flatMap((c) => Object.keys(c?.mcpServers || {})));
  return names.filter((n) => known.has(n));
}

/** The agent sheet's body (frontmatter dropped), from the machine-wide install. */
export function agentSheet(globalDir: string): string {
  let text: string;
  try { text = fs.readFileSync(path.join(globalDir, 'agents', `${JIRA_AGENT}.md`), 'utf8'); }
  catch { throw new FlowError(`the ${JIRA_AGENT} agent is not installed — run \`cohorte install\` (or update cohorte)`, 400); }
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

/**
 * `open`: the keys Cohorte still shows open. "Not Done" never lists an issue closed in Jira, so a ticket finished there by
 * hand stayed `building` here for good: these are asked for by key.
 */
export function pullTask(cfg: JiraConfig, epic?: string, open: string[] = []): string {
  return [
    `${JIRA_AGENT}: pull`,
    `Jira site: ${cfg.site || '(the one the Atlassian MCP server is connected to)'} · project: ${cfg.project}`,
    epic ? `Read the epic ${epic} and every issue under it (its child issues).` : `Read every open issue of project ${cfg.project} (not Done).`,
    ...(!epic && open.length ? [`Then the ones closed since the last pull, with a second search: statusCategory = Done AND key in (${open.join(', ')}). Put them in the same block, with their status.`] : []),
    'Reply with ONE ```cohorte-tickets``` block, as your sheet says.',
  ].join('\n');
}

/** The stable marker a ticket's issue carries in Jira (a label): how a retried create finds the issue it already made. */
export const markerOf = (id: string): string => `cohorte-${id}`;

/**
 * The status a push asks Jira for. The agent sheet has a transition for five (backlog, building, pr, done, rejected);
 * the four others are Cohorte's own and were sent as they are, leaving the agent to guess (audit JIRA-PUSH-STATUS-ENUM).
 * Not validated yet is To Do — a pull keeps the local discussion/validate over it (KEPT); being framed or at a
 * checkpoint is in progress, as bin/tracker-mirror.js already sends it.
 */
export const pushedStatus = (s: Ticket['status']): Ticket['status'] =>
  (s === 'discussion' || s === 'validate' ? 'backlog' : s === 'framing' || s === 'checkpoint' ? 'building' : s);

export function pushTask(cfg: JiraConfig, t: Ticket, keys: { parent: string | null; blockedBy: string[] }): string {
  const label = markerOf(t.id);
  const ticket = { key: t.key || null, id: t.id, label, title: t.title, type: t.type, status: pushedStatus(t.status), need: t.need, value: t.value, criteria: t.criteria, outOfScope: t.outOfScope, notes: t.notes || '', priority: t.priority, parent: keys.parent, blockedBy: keys.blockedBy };
  return [
    `${JIRA_AGENT}: push`,
    `Jira site: ${cfg.site || '(the one the Atlassian MCP server is connected to)'} · project: ${cfg.project}`,
    t.key ? `UPDATE the issue ${t.key} with this ticket (it carries the label ${label}).`
      : `CREATE an issue in project ${cfg.project} for this ticket — unless one exists already: FIRST search JQL \`project = ${cfg.project} AND labels = "${label}"\`; found ⇒ UPDATE that issue instead and reply with its key; none ⇒ create it WITH the label ${label}.`,
    '```json', JSON.stringify(ticket, null, 2), '```',
    'Reply with ONE ```cohorte-ticket-key``` block, as your sheet says.',
  ].join('\n');
}

export class JiraProvider implements TicketProvider {
  readonly kind = 'jira';
  readonly capabilities: ProviderCapabilities = { epics: true, dependencies: true, sprints: true, remote: true };
  constructor(private tr: Tracker, private cfg: JiraConfig, private o: { globalDir: string; cwd: string; run?: TrackerRunner; timeoutMs?: number; /** Does the flow work on this ticket? */ flowOn?: (id: string) => boolean }) {
    if (!cfg.project || !/^[A-Z][A-Z0-9_]{0,19}$/.test(cfg.project)) throw new FlowError('tickets.provider is jira but tickets.jira.project (the Jira project key, e.g. COH) is missing or not a key — run /cohorte-setup');
  }

  private async ask(task: string, limitMs: number): Promise<{ text: string; issues: ReadIssue[] }> {
    // `tickets.jira.mcp` is "the name(s)" of the server: one name written as a string is a one-item list, like the
    // profile's other lists — it used to throw `names.map is not a function` (audit JIRA-MCP-SCALAR-CRASH)
    const given = ([] as unknown[]).concat(this.cfg.mcp ?? []).filter((n): n is string => typeof n === 'string' && !!n.trim()).map((n) => n.trim());
    const names = given.length ? given : MCP_SERVERS;
    const allowed = names.map((s) => `mcp__${s}`);
    const only = declaredServers(this.o.globalDir, this.o.cwd, names);
    const timeoutMs = this.o.timeoutMs ?? (Number(process.env.COHORTE_TRACKER_TIMEOUT_MS) || limitMs);
    const { text, issues = [] } = await (this.o.run || claudeRunner)(task, agentSheet(this.o.globalDir), { cwd: this.o.cwd, allowed, only, model: this.cfg.model || 'sonnet', timeoutMs });
    const failure = trackerFailureOf(text);
    if (failure) {
      throw new FlowError(failure.error === 'not-connected'
        ? `the Atlassian MCP server is not connected in Claude Code — connect it (claude mcp add, or the claude.ai connector), then retry${failure.message ? ` (${failure.message})` : ''}`
        : `Jira: ${failure.error}${failure.message ? ` — ${failure.message}` : ''}`);
    }
    return { text, issues };
  }

  async pull(scope: { epic?: string }): Promise<{ pulled: Ticket[] }> {
    // Only this project's: a key typed by hand (`create --key`) may be another's, which this search has no reason to read.
    const open = scope.epic ? [] : this.tr.list().filter((t) => !CLOSED.includes(t.status) && t.key?.startsWith(`${this.cfg.project}-`)).map((t) => t.key!).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const { text, issues } = await this.ask(pullTask(this.cfg, scope.epic, open), PULL_MS);
    const reply = trackerReplyOf(text);
    if (!reply) throw new FlowError('the Jira session gave no ```cohorte-tickets``` block — nothing was pulled');
    const { tickets: remote, unread, unlisted } = ticketsOf(reply, issues);
    if (unread.length && !remote.length) throw new FlowError(`the Jira session read none of the ${unread.length} issue(s) it lists — nothing was pulled`);
    if (unread.length) process.stderr.write(`cohorte: not pulled, their text did not come through — pull again: ${unread.join(', ')}\n`);
    if (unlisted.length) process.stderr.write(`cohorte: read in Jira but left out by the session, not pulled — pull again if they belong here: ${unlisted.join(', ')}\n`);
    const seen = new Set([...remote.map((x) => x.key), ...unread, ...unlisted]);
    const missing = open.filter((k) => !seen.has(k));
    if (missing.length) process.stderr.write(`cohorte: open here, but the session found them neither open nor closed in Jira — left as they are: ${missing.join(', ')}\n`);
    const pulled = upsert(this.tr, remote, this.o.flowOn);
    const commented = remote.filter((r) => r.comments > 0 && !CLOSED.includes(r.status) && pulled.some((t) => t.key === r.key));
    if (commented.length) process.stderr.write(`cohorte: comments are not pulled — read them in Jira, and put what matters in the description: ${commented.map((r) => `${r.key} (${r.comments})`).join(', ')}\n`);
    return { pulled };
  }

  async push(t: Ticket): Promise<{ key: string | null }> {
    const keyOfId = (id: string | null): string | null => (id ? this.tr.get(id)?.key || null : null);
    const { text } = await this.ask(pushTask(this.cfg, t, { parent: keyOfId(t.parent), blockedBy: t.dependsOn.map(keyOfId).filter((k): k is string => !!k) }), PUSH_MS);
    const key = ticketKeyOf(text);
    if (!key) throw new FlowError(`the Jira session gave no \`\`\`cohorte-ticket-key\`\`\` block — ${t.key ? `${t.key} may not be updated` : 'no issue key to keep'}`);
    return { key };
  }
}

/**
 * What the canonical format refuses in a ticket read on the tracker. One rule is not for it: an epic must say its
 * context (`need`) when Cohorte writes it, but an epic that already exists in Jira with only a summary is the team's —
 * refused, it was skipped and its tickets arrived with no parent (audit JIRA-EPIC-NEEDS-NEED). Its need stays empty here.
 */
const remoteProblems = (t: TicketDraft): string[] => ticketProblems(t.type === 'epic' && !t.need?.trim() ? { ...t, need: t.title } : t);

/**
 * The tracker's tickets into the local store, matched by key (or, for a ticket with no key yet, by the label its push
 * gave the issue): a known key updates its note (the local status is kept
 * while the flow is working on it, it waits for its CP0, or the flow merged it), a new one gets a note whose id comes from its title. Parents and dependencies
 * arrive as keys and are written as local ids; a key the store does not hold is dropped, a local link to a ticket with no key yet is kept. A ticket the canonical
 * format refuses is skipped (said on stderr), never half-written.
 */
export function upsert(tr: Tracker, remote: RemoteTicket[], flowOn: (id: string) => boolean = () => true): Ticket[] {
  const byKey = new Map<string, Ticket>();
  // A ticket whose create-push made the issue but brought no key back (a timeout, a reply with no block) has no key
  // yet: its issue is the one labelled cohorte-<id>. Matched by key only, a pull before the retry made a second note
  // for that issue, and both could be built (audit pull-duplicates-keyless-ticket).
  const byMarker = new Map<string, Ticket>();
  for (const t of tr.list()) { if (t.key) byKey.set(t.key, t); else byMarker.set(markerOf(t.id), t); }
  const touched: Ticket[] = [];
  // epics first, so their tickets' parents resolve
  for (const r of [...remote].sort((a, b) => Number(b.type === 'epic') - Number(a.type === 'epic'))) {
    // a "Notes" section the issue has replaces the local notes; none keeps them (COH-66)
    const fields = { title: r.title, type: r.type, need: r.need, value: r.value, criteria: r.criteria, outOfScope: r.outOfScope, priority: r.priority, ...(r.notes ? { notes: r.notes } : {}) };
    const cur = byKey.get(r.key) || r.labels.map((l) => byMarker.get(l)).find((t) => !!t);
    if (cur) byMarker.delete(markerOf(cur.id)); // one issue per ticket
    const problems = remoteProblems({ ...fields, parent: null, dependsOn: [] });
    if (problems.length) { process.stderr.write(`cohorte: ${r.key} skipped — ${problems.join('; ')}\n`); continue; }
    const open = !CLOSED.includes(r.status);
    // A ticket the flow merged (done, with its PR) and that Jira still shows open: the push of `done` failed, and Jira
    // is the stale side. Taking its status moved the card back to "PR open" and reopened the epic (audit
    // pull-reverts-local-done). It stays done, and the person is told how to send it.
    const merged = !!cur && cur.status === 'done' && !!cur.pr && cur.type !== 'epic';
    if (merged && open) process.stderr.write(`cohorte: ${r.key} is merged here (${cur.pr}) and Jira still shows it open — ${cur.id} stays done; send it with \`cohorte ticket push ${cur.id}\`\n`);
    const kept = !!cur && KEPT.includes(cur.status) && (!FLOWS.includes(cur.status) || flowOn(cur.id));
    const status = cur && open && (kept || merged) ? cur.status : r.status;
    const t = cur ? tr.update(cur.id, { ...fields, status, key: r.key }) : tr.create(fields, { status, key: r.key, ...(r.notes ? { notes: r.notes } : {}) });
    if (!t) continue;
    byKey.set(r.key, t); touched.push(t);
  }
  // then the links, now that every key has a local id
  return touched.map((t) => {
    const r = remote.find((x) => x.key === t.key)!;
    // A local link to a ticket Jira does not know yet (no key: its push failed, or is still to come) was never sent, so
    // Jira not having it says nothing: it is kept. Dropped, the ticket could start before what it depends on and left
    // its epic (audit pull-drops-local-links).
    const unsent = (id: string | null): id is string => { const o = id ? tr.get(id) : null; return !!o && !o.key; };
    const parent = (r.parent ? byKey.get(r.parent)?.id : null) || (unsent(t.parent) ? t.parent : null);
    const dependsOn = [...new Set([...r.dependsOn.map((k) => byKey.get(k)?.id), ...t.dependsOn.filter(unsent)])].filter((id): id is string => !!id && id !== t.id);
    const ok = !remoteProblems({ id: t.id, title: t.title, type: t.type, need: t.need, parent: t.type === 'epic' ? null : parent, dependsOn }).length;
    return (ok ? tr.update(t.id, { parent: t.type === 'epic' ? null : parent, dependsOn }) : null) || t;
  });
}
