// What a pull takes from Jira itself, not from the session's reply.
//
// The session searches Jira; the search answers pass through its output stream, where the engine reads the issues' texts.
// The model used to copy every description into its reply: some 80 tickets' worth of text took more than the five
// minutes a session had, and a section was cut at 4,000 characters — which the next push would send back to Jira. Now it
// only says what needs judgment (type, status, priority, links, which heading is which section); the texts are Jira's own.
//
// Pure and total: what does not parse is skipped, never thrown.

import { TRACKER_KEY, toRemoteTicket, type RemoteTicket, type TrackerReply } from '../../shared/blocks';

/** An issue as a tool answer gave it. A field that answer did not have is absent (`description: null` is an empty one). */
export interface ReadIssue { key: string; title?: string; description?: string; labels?: string[]; comments?: number }
export type Section = 'need' | 'value' | 'criteria' | 'outOfScope' | 'notes';

/** The headings a push writes, and their French; the session names the others (`sections` in its reply). */
const HEADINGS: Record<Section, string[]> = {
  need: ['need', 'needs', 'besoin', 'besoins'],
  value: ['value', 'valeur'],
  criteria: ['acceptance criteria', "critères d'acceptation", "critères d'acceptance"],
  outOfScope: ['out of scope', 'hors périmètre'],
  notes: ['notes', 'note'],
};
const plain = (s: string): string => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function issueOf(o: Record<string, any>): ReadIssue | null {
  const key = typeof o.key === 'string' ? o.key.trim().toUpperCase() : '';
  if (!TRACKER_KEY.test(key)) return null;
  const f = o.fields && typeof o.fields === 'object' ? o.fields : o;
  const out: ReadIssue = { key };
  if (typeof f.summary === 'string' && f.summary.trim()) out.title = f.summary.trim();
  if (typeof f.description === 'string') out.description = f.description;
  else if (f.description === null) out.description = '';
  if (Array.isArray(f.labels)) out.labels = f.labels.filter((l: unknown) => typeof l === 'string');
  const count = f.comment?.total ?? (Array.isArray(f.comment?.comments) ? f.comment.comments.length : undefined);
  if (Number.isInteger(count)) out.comments = count;
  return out;
}

/** The issues in one answer. An issue's own fields are not searched: its parent and links are issues too, half read. */
function walk(v: unknown, found: ReadIssue[], depth = 0): void {
  if (!v || typeof v !== 'object' || depth > 8) return;
  if (Array.isArray(v)) { for (const x of v) walk(x, found, depth + 1); return; }
  const issue = issueOf(v as Record<string, any>);
  if (issue) { found.push(issue); return; }
  for (const x of Object.values(v)) walk(x, found, depth + 1);
}

/** The issues one line of the session's stream carries: a tool's answer, whole (`tool_use_result`) or as the model saw it. */
export function issuesIn(event: any): ReadIssue[] {
  if (event?.type !== 'user') return [];
  const texts = (c: unknown): string[] => (typeof c === 'string' ? [c] : Array.isArray(c) ? c.flatMap((b) => (typeof b?.text === 'string' ? [b.text] : [])) : []);
  const read = (all: string[]): ReadIssue[] => {
    const found: ReadIssue[] = [];
    for (const t of all) if (/^\s*[[{]/.test(t)) try { walk(JSON.parse(t), found); } catch { /* cut, or not JSON */ }
    return found;
  };
  const whole = read(texts(event.tool_use_result?.content ?? event.tool_use_result));
  if (whole.length) return whole;
  const blocks = event.message?.content;
  return read(Array.isArray(blocks) ? blocks.filter((b) => b?.type === 'tool_result').flatMap((b) => texts(b.content)) : []);
}

/** The items of a list section: one per bullet or number, what is under it kept with it; with no list, one per paragraph. */
export function itemsOf(body: string): string[] {
  const out: string[] = [];
  let depth = -1; let width = 0; let gap = true; // the last bullet's indent, and where its text starts
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) { gap = true; continue; }
    const indent = line.length - line.trimStart().length;
    const b = line.match(/^(\s*(?:[-*+•]|\d+[.)])\s+)(?:\\?\[[ xX]\\?\]\s+)?(.*\S)\s*$/); // Jira's Markdown escapes a box typed as text: `\[ \]`
    if (b && (depth < 0 || indent <= depth + 1)) { out.push(b[2]); depth = indent; width = b[1].length; }
    else if (out.length && (!gap || (depth >= 0 && indent > depth))) out[out.length - 1] += `\n${depth >= 0 ? line.slice(Math.min(indent, width)).trimEnd() : line.trim()}`;
    else { out.push(line.trim()); depth = -1; }
    gap = false;
  }
  return out;
}

/**
 * A description cut at its section headings (`## Need`, or a bold line). No Need section: what comes before the first one
 * is the need. A heading that is no section of ours ends the one above it and goes to the notes with its text — nothing is
 * dropped, since a push writes the whole description again.
 */
export function sectionsOf(description: string, named: Partial<Record<Section, string[]>> = {}): Pick<RemoteTicket, Section> {
  const known = new Map<string, Section>();
  for (const from of [named, HEADINGS]) for (const [s, names] of Object.entries(from) as [Section, string[]][]) for (const n of names) if (plain(n)) known.set(plain(n), s);
  const text: Record<Section | 'before' | 'rest', string[]> = { need: [], value: [], criteria: [], outOfScope: [], notes: [], before: [], rest: [] };
  let cur: keyof typeof text = 'before'; let level = 9; let fence = '';
  for (const line of description.split(/\r?\n/)) {
    const f = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (f && !fence) fence = f; else if (f && f.startsWith(fence)) fence = '';
    const h = fence || f ? null : line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    const bold = fence || f || h ? null : line.match(/^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*:?\s*$/);
    const at = h ? h[1].length : 7;
    const section = h || bold ? known.get(plain((h ? h[2] : bold![1]))) : undefined;
    if (section && at <= level) { cur = section; level = at; text[cur].push(''); continue; }
    if (h && at <= level && cur !== 'before') { cur = 'rest'; level = at; text.rest.push(''); }
    text[cur].push(line);
  }
  const of = (k: keyof typeof text): string => text[k].join('\n').trim();
  const before = of('before');
  const need = of('need');
  // a title alone above the sections says nothing the summary does not
  const lead = need && before.split('\n').some((l) => l.trim() && !/^#{1,6}\s/.test(l)) ? before : '';
  return {
    need: need || before, value: of('value'), criteria: itemsOf(of('criteria')), outOfScope: itemsOf(of('outOfScope')),
    notes: [of('notes'), lead, of('rest')].filter(Boolean).join('\n\n'),
  };
}

/** The later answers complete the earlier ones: a search may ask for the links only. */
export function merged(issues: ReadIssue[]): Map<string, ReadIssue> {
  const by = new Map<string, ReadIssue>();
  for (const i of issues) by.set(i.key, { ...by.get(i.key), ...i });
  return by;
}

/**
 * The tickets of a reply: what the session said of each, with the texts Jira gave. `unread`: a key it lists whose text
 * never came through (a search answer too large, saved to a file) and that it did not write itself — nothing must be
 * written for it, an empty need would replace the local one. `unlisted`: an issue read whole that its reply forgot.
 */
export function ticketsOf(reply: TrackerReply, issues: ReadIssue[]): { tickets: RemoteTicket[]; unread: string[]; unlisted: string[] } {
  const read = merged(issues);
  const tickets = new Map<string, RemoteTicket>(); const unread = new Set<string>(); const listed = new Set<string>();
  const named = Object.fromEntries(Object.entries(reply.sections).filter(([k]) => k in HEADINGS)) as Partial<Record<Section, string[]>>;
  for (const e of reply.entries) {
    const key = typeof e.key === 'string' ? e.key.trim().toUpperCase() : '';
    if (!TRACKER_KEY.test(key)) continue;
    listed.add(key);
    const i = read.get(key);
    const description = i?.description ?? (e.noDescription === true ? '' : undefined);
    let t: RemoteTicket | null = null;
    if (i?.title && description !== undefined) {
      // longer than Cohorte's titles: kept as it is, the import refuses it and says why
      t = toRemoteTicket({ ...e, title: i.title, labels: i.labels ?? e.labels, comments: i.comments ?? e.comments });
      if (t) t = { ...t, title: i.title, ...sectionsOf(description, named) };
    } else if ('need' in e) t = toRemoteTicket(e); // the session wrote the text itself
    if (t) { tickets.set(key, t); unread.delete(key); } else if (!tickets.has(key)) unread.add(key);
  }
  const unlisted = [...read.values()].filter((i) => i.title && i.description !== undefined && !listed.has(i.key)).map((i) => i.key);
  return { tickets: [...tickets.values()], unread: [...unread], unlisted };
}
