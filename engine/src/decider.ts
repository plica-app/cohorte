// The decider — settles a question an agent asked mid-run, on the developer's behalf, only when what is already
// settled answers it. Same shape as a classifier (Jev-style): a STATE (the question, its options, the feature's
// settled context) in, a TYPED ANSWER out (one of the options, a category, a cited source), with a probability.
//
// The probability is not a number a model makes up: it is the agreement of N independent votes (`claude -p`,
// one turn, no tools, the context inlined). Unanimous on a light model ⇒ settled. Split ⇒ the same question goes
// to the next model up. Still split, or no source to cite, or a category a human must own ⇒ it goes to the
// developer, with the decider's best reading attached so they decide in one click.
//
// It NEVER settles a contract change, security, cost, or anything irreversible: those are the developer's, whatever the
// votes say. A behaviour or UX the business would see is the developer's too — unless they have already written the
// answer (the plan, the spec, the design brief, a decision, a past answer). Agents mark `behavior` whatever touches a
// screen, and re-asking what the brief says word for word teaches people to click the first option. So such a question
// is voted, and settled only when all of this holds (`behaviorRefusal`): every vote picks the same option; every vote
// quotes a text whose words are really in what it was given (checked here, not taken on its word); no vote sees
// anything against it — another text, a new fact, a reason to depart from what is written; and the bigger model,
// asked again, says the same under the same rules. Never at `prudent`.

import fs from 'fs';
import path from 'path';
import type { Autonomy, DecisionAdvice, DecisionSource, PendingQuestion, Plan } from '../shared/api';
import { fenced } from './mdfence';
import { startClaude } from './claude';
import { endProgram } from './system';

export const CATEGORIES = ['reversible', 'visible', 'behavior', 'contract', 'cost', 'security', 'irreversible'] as const;
export type Category = (typeof CATEGORIES)[number];
const HUMAN_ONLY: readonly Category[] = ['behavior', 'contract', 'cost', 'security', 'irreversible'];
const SOURCE_KINDS: readonly DecisionSource['kind'][] = ['spec', 'design', 'plan', 'decision', 'convention', 'preference', 'code', 'none']; // a vote never claims `recommendation`
const SETTLED: readonly DecisionSource['kind'][] = ['spec', 'design', 'plan', 'decision', 'convention', 'preference'];

/** `failed`: the vote never happened (no reply, an error, nothing parseable) — it says nothing about the question. */
export interface Vote { choice: string | null; category: Category; source: DecisionSource; rationale: string; failed?: true;
  /** What the vote sees against its own answer (null: nothing, said so; absent: it did not say). */
  against?: string | null }
/** `failed`: how many of `votes` never happened. `cited`: how many named a source, whatever they picked. */
export interface Tally { choice: string | null; agreement: number; votes: number; failed: number; cited: number; category: Category; source: DecisionSource; rationale: string;
  /** What each vote cites, and the first thing one of them sees against the answer (behaviorRefusal). */
  cites: DecisionSource[]; against: string | null }
export type Outcome =
  | { decided: true; choice: string; tally: Tally; model: string }
  | { decided: false; advice: DecisionAdvice };

const clip = (s: unknown, n: number): string => { const t = typeof s === 'string' ? s : ''; return t.length > n ? `${t.slice(0, n)}…` : t; };

/** The category a question's header already declares (the commands set it), if it is one. */
export function headerCategory(header: string): Category | null {
  const h = header.trim().toLowerCase();
  return (CATEGORIES as readonly string[]).includes(h) ? (h as Category) : null;
}

/**
 * One vote from a model's reply text. Tolerant: the first JSON object in the text; anything malformed is a null vote,
 * marked `failed` — "the model did not answer" is not "the model found nothing that settles it" (audit
 * decider-failed-votes-take-recommendation).
 */
export function parseVote(text: string, options: string[]): Vote {
  const none: Vote = { choice: null, category: 'reversible', source: { kind: 'none', ref: '', quote: '' }, rationale: '', failed: true };
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return none;
  let o: any;
  try { o = JSON.parse(m[0]); } catch { return none; }
  const choice = typeof o.choice === 'string' ? options.find((x) => x.trim().toLowerCase() === o.choice.trim().toLowerCase()) ?? null : null;
  const category = (CATEGORIES as readonly string[]).includes(o.category) ? (o.category as Category) : 'behavior'; // unknown ⇒ the cautious reading
  const s = o.source && typeof o.source === 'object' ? o.source : {};
  const kind = (SOURCE_KINDS as readonly string[]).includes(s.kind) ? s.kind : 'none';
  return { choice, category, source: { kind, ref: clip(s.ref, 200), quote: clip(s.quote, 400) }, rationale: clip(o.rationale, 600),
    ...(o.against === null ? { against: null } : typeof o.against === 'string' && o.against.trim() ? { against: /^(null|none|nothing)\.?$/i.test(o.against.trim()) ? null : clip(o.against, 300) } : {}) };
}

/** Majority choice, its share of the votes, and the MOST severe category any vote saw. */
export function tally(votes: Vote[]): Tally {
  const count = new Map<string, number>();
  for (const v of votes) if (v.choice) count.set(v.choice, (count.get(v.choice) || 0) + 1);
  let choice: string | null = null; let best = 0;
  for (const [c, n] of count) if (n > best) { best = n; choice = c; }
  const severity = (c: Category): number => CATEGORIES.indexOf(c);
  const category = votes.reduce<Category>((a, v) => (severity(v.category) > severity(a) ? v.category : a), 'reversible');
  const backing = votes.filter((v) => v.choice === choice);
  const cited = backing.find((v) => v.source.kind !== 'none') || backing[0];
  const failed = votes.filter((v) => v.failed).length;
  return { choice, agreement: votes.length ? best / votes.length : 0, votes: votes.length, failed, cited: votes.filter((v) => v.source.kind !== 'none').length, category,
    cites: votes.map((v) => v.source), against: votes.find((v) => v.against)?.against || (votes.some((v) => v.against === undefined) ? 'a vote did not say whether anything goes against it' : null), source: cited?.source || { kind: 'none', ref: '', quote: '' }, rationale: cited?.rationale || '' };
}

/** Whether a tally may be acted on at this autonomy. `null` = yes; otherwise why not. */
export function refusal(t: Tally, autonomy: Autonomy): string | null {
  if (!t.choice) return t.failed ? `no option was picked (${t.failed}/${t.votes} votes got no answer from the model)` : 'no option was picked';
  if (HUMAN_ONLY.includes(t.category)) return `a ${t.category} decision is yours`;
  if (autonomy === 'prudent' && t.category !== 'reversible') return `prudent: only reversible choices are settled alone (this one is ${t.category})`;
  if (t.source.kind === 'none') return 'nothing settled answers it (no source)';
  if (t.source.kind === 'code' && autonomy !== 'autonomous' && t.category !== 'reversible') return 'only a precedent in the code backs it';
  if (autonomy === 'prudent' && !SETTLED.includes(t.source.kind)) return 'prudent: needs a written decision, not a code precedent';
  const need = autonomy === 'autonomous' ? 2 / 3 : 1;
  if (t.agreement + 1e-9 < need) return `the votes split (${Math.round(t.agreement * t.votes)}/${t.votes})`;
  return null;
}

const plain = (s: string): string => s.toLowerCase().normalize('NFKC').replace(/[*_`"“”«»]/g, '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
/** Sections the stages write into a spec (or a design brief) once the developer has approved the plan. */
const REPORTED = '(?:remediation|findings?|deferred|out of reach|not reviewed)';
const AGENTS_WROTE = new RegExp([
  `^(?:${REPORTED}|notes?|decisions?)\\s*(?:$|[(:,—–-])`,
  // their variants: "Remediation log", "Deferred items", "Findings of the review", "Review findings", "Open findings"
  `^${REPORTED}\\s+(?:log|items?|findings?|list|rounds?|history|addressed|of|from|by|after|left)\\b`, `\\b${REPORTED}$`,
  // …and "Build notes", "Notes from the build", "Decisions / notes" — "Design decisions" or "Notes / constraints" are the lead's
  '^(?:build|implementation|implementer|review|reviewer|fix|verify|verification|agents?)\\s+(?:notes?|log|report|decisions?)\\b',
  '^(?:notes?|decisions?|log|report)\\s+(?:from|of|by)\\s+(?:the\\s+)?(?:build|implement\\w*|review\\w*|fix|verif\\w*|agents?|stages?)\\b',
  `^(?:notes?|decisions?)\\s*(?:/|&|and)\\s*(?:notes?|decisions?|${REPORTED})\\b`].join('|'), 'i');
/** The same as a title written another way: the document's top level, an underlined one, a line in bold. */
const TITLED = new RegExp(`^${REPORTED}\\b`, 'i');
/** The text without them: a finding, or an answer a stage gave itself, is no word of the developer's. */
export function approvedText(md: string): string {
  const lines = md.split(/\r?\n/); const code = fenced(lines);
  let cut = 0; // the level of the heading being left out
  let titled = false; // the document's own title is no section
  return lines.filter((l, i) => {
    if (code[i]) return !cut;
    const h = /^ {0,3}(#{1,6})\s+(?:§?\s*\d+(?:\.\d+)*[.)]?\s*)?(.*?)(?:\s+#+)?\s*$/.exec(l);
    const says = h ? h[2].replace(/[*_`]/g, '').trim() : '';
    if (h && (!cut || h[1].length <= cut)) cut = (h[1].length > 1 ? AGENTS_WROTE.test(says) : titled && TITLED.test(says)) ? h[1].length : 0;
    // a title written another way only opens such a section: what closes it is a heading
    else if (!h && !cut && ((/^\s*(\*\*|__).+\1:?\s*$/.test(l) || (/^ {0,3}(?:-{2,}|=+)\s*$/.test(lines[i + 1] || '') && !/^\s*[-*+>|]/.test(l))) && TITLED.test(l.replace(/[*_`]/g, '').trim()))) cut = 7;
    if (h) titled = true;
    return !cut;
  }).join('\n');
}

/** The texts a behaviour may be settled from: what the developer wrote or validated, never a decision they contested. */
export const writtenTexts = (ctx: DeciderContext): string[] => [planText(ctx.plan), approvedText(ctx.spec), approvedText(ctx.design || ''), liveDecisions(ctx.decisions), ctx.conventions,
  ...ctx.preferences.filter((p) => p.kind !== 'contested').map((p) => `Q: ${p.question} → ${p.answer}`)].map(plain).filter(Boolean);
/** Whether these words are really in one of the texts (a quote may leave out a middle with "…"). */
export function quoted(quote: string, texts: string[]): boolean {
  const parts = plain(quote).split(/\s*(?:…|\.{3}|\[…\])\s*/).filter(Boolean);
  if (parts.join(' ').length < 12) return false;
  return texts.some((t) => { let at = 0; return parts.every((p) => { const i = t.indexOf(p, at); at = i + p.length; return i >= 0; }); });
}
/** Whether the votes show that a question about a behaviour is answered in writing. `null` = yes; otherwise why not. */
export function behaviorRefusal(t: Tally, ctx: DeciderContext, autonomy: Autonomy): string | null {
  const no = (why: string): string => `a behavior decision is yours (${why})`;
  if (autonomy === 'prudent') return no('prudent');
  if (t.failed) return no(`${t.failed}/${t.votes} votes got no answer from the model`);
  if (!t.choice) return no('nothing written answers it');
  if (t.agreement < 1) return no(`the votes split ${Math.round(t.agreement * t.votes)}/${t.votes}`);
  const texts = writtenTexts(ctx);
  if (!t.cites.length || t.cites.some((c) => !SETTLED.includes(c.kind) || !quoted(c.quote, texts))) return no('nothing written answers it word for word');
  if (t.against) return no(t.against);
  return null;
}

/**
 * A reversible choice nothing written settles (every vote said `reversible`, none could cite a source): not worth a
 * person's attention. Outside `prudent`, the asking agent's own recommended option is taken — and listed at CP3 like
 * any other decision, so it can still be contested. A vote that never happened (model unavailable, rate limit,
 * timeout, an unreadable reply) said nothing: one is enough for the question to stay the developer's. So is one vote
 * that cites a source: something written may settle it, and votes that split over it go to the next model up, then
 * to the developer — the recommendation never overrides what a vote found written (audit T07).
 */
export function reversibleDefault(t: Tally, q: PendingQuestion, autonomy: Autonomy): Outcome | null {
  if (autonomy === 'prudent' || t.category !== 'reversible' || t.votes === 0 || t.failed || t.cited) return null;
  const rec = q.options.find((o) => /\(recommended\)\s*$/i.test(o.label));
  if (!rec) return null;
  return { decided: true, choice: rec.label, model: 'recommendation',
    tally: { ...t, choice: rec.label, source: { kind: 'recommendation', ref: '', quote: '' }, rationale: 'reversible, and nothing written settles it — took the agent\'s recommendation' } };
}

// ---------------------------------------------------------------------------------------------------------------
// The developer's preferences: every answer they gave, every decider choice they confirmed or contested.

export interface Preference { at: string; feature: string; question: string; header: string; answer: string; kind: 'answer' | 'confirmed' | 'contested'; note?: string }
export class Preferences {
  constructor(private dir: string) {}
  private file(projectId: string): string { return path.join(this.dir, `${projectId.replace(/[^A-Za-z0-9._-]/g, '')}.jsonl`); }
  add(projectId: string, p: Omit<Preference, 'at'>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.file(projectId), `${JSON.stringify({ at: new Date().toISOString(), ...p, question: clip(p.question, 500), answer: clip(p.answer, 300), note: p.note ? clip(p.note, 500) : undefined })}\n`);
    } catch (e) { process.stderr.write(`cohorte: a preference could not be saved (${String((e as Error)?.message || e)}) — the decider will not learn from it\n`); }
  }
  list(projectId: string, limit = 60): Preference[] {
    try {
      return fs.readFileSync(this.file(projectId), 'utf8').split('\n').filter(Boolean).slice(-limit).map((l) => JSON.parse(l) as Preference);
    } catch { return []; }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The prompt

export interface DeciderContext { plan: Plan | null; spec: string; /** the design brief (specs/design/<id>.md) */ design?: string; decisions: string; conventions: string; preferences: Preference[]; stage: string; feature: string }

const planText = (p: Plan | null): string => (p ? [p.summary, ...p.criteria.map((c) => `${c.id} ${c.text}`), ...p.assumptions.map((a) => `assumed: ${a}`)].join('\n') : '');
/** The decisions in force: the file's ## Live section (all of it when it has none) — a superseded one settles nothing. */
export function liveDecisions(md: string): string {
  const m = /^## Live[ \t]*\r?$([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(md);
  return (m ? m[1] : md).trim();
}
/** The END of a text that is too long: decisions are appended, the newest are the ones that hold. */
const clipHead = (s: string, n: number): string => (s.length > n ? `…${s.slice(s.length - n).replace(/^[^\n]*\n/, '\n')}` : s);

export function promptFor(q: PendingQuestion, ctx: DeciderContext): string {
  const prefs = ctx.preferences.map((p) => `- Q: ${p.question} → ${p.answer} (${p.kind === 'answer' ? 'the developer answered' : p.kind === 'confirmed' ? 'decided for them, they confirmed' : `decided for them, they CONTESTED${p.note ? `: ${p.note}` : ''}`})`).join('\n');
  const plan = planText(ctx.plan);
  return [
    'You are the DECIDER of a software team. An agent of an automated pipeline asked the question below while working on',
    `feature "${ctx.feature}" (stage: ${ctx.stage}). You answer on the developer's behalf ONLY when what is already settled`,
    'for this project answers it — the plan and spec they validated, the project\'s written decisions and conventions, their',
    'past answers. You never invent a preference. When nothing settled answers it, say so (choice null, source none).',
    '',
    'Categories (pick the one that fits the CONSEQUENCE of the answer, the most severe when unsure):',
    '  reversible   — internal, invisible outside the code, cheap to change later (naming, structure, a helper)',
    '  visible      — visible to the developer but not the business (a library, a file layout, a test approach)',
    '  behavior     — changes what a user or the business sees or experiences (UX, copy, an edge case\'s outcome)',
    '  contract     — changes an interface other code depends on (API shape, schema, events)',
    '  cost         — spends money or paid resources',
    '  security     — authentication, authorization, data exposure, secrets',
    '  irreversible — data loss, destructive migration, publishing, anything that cannot be undone',
    '',
    'Reply with ONLY this JSON object, nothing else:',
    '{"choice": "<one option label, exactly as written, or null>", "category": "<one category>",',
    ' "source": {"kind": "plan|spec|design|decision|convention|preference|code|none", "ref": "<section, line or id>", "quote": "<the words that settle it, copied exactly from the texts below>"},',
    ' "against": <null, or "<what goes against this answer>">,',
    ' "rationale": "<one sentence>"}',
    '"against" is null ONLY when the quoted words answer this very question and nothing stands against them. Otherwise say what',
    'does: another text that says something else (unless one says which wins), a case or a fact in the question the quoted words',
    'do not cover, a reason the asker gives to depart from what is written, a quote about something close but not the same.',
    'What the question itself reports (a design frame, the code, a test) is not a source; when it contradicts your quote, say so.',
    '',
    `QUESTION${q.header ? ` [${q.header}]` : ''}: ${q.question}`,
    'OPTIONS:',
    ...q.options.map((o) => `- ${o.label}${o.description ? ` — ${o.description}` : ''}`),
    '',
    '=== PLAN (validated by the developer at CP1) ===', plan || '(none)',
    '', '=== SPEC ===', clip(approvedText(ctx.spec), 24000) || '(none)',
    ...(ctx.design ? ['', '=== DESIGN BRIEF ===', clip(approvedText(ctx.design), 12000)] : []),
    '', '=== PROJECT DECISIONS (specs/_decisions.md, newest last) ===', clipHead(liveDecisions(ctx.decisions), 6000) || '(none)',
    '', '=== CONVENTIONS (PIPELINE.md) ===', clip(ctx.conventions, 6000) || '(none)',
    '', '=== THE DEVELOPER\'S PAST ANSWERS ===', prefs || '(none yet)',
  ].join('\n');
}

/** §Conventions of a PIPELINE.md (the prose section after the machine block). */
export function conventionsOf(pipelineMd: string): string {
  const m = pipelineMd.match(/^## Conventions\s*$([\s\S]*?)(?=^## |$(?![\s\S]))/m);
  return m ? m[1].trim() : '';
}

// ---------------------------------------------------------------------------------------------------------------
// The votes

export class Decider {
  bin: string;
  constructor({ bin }: { bin?: string } = {}) { this.bin = bin || process.env.COHORTE_CLAUDE_BIN || 'claude'; }

  vote(prompt: string, model: string, cwd: string, options: string[]): Promise<Vote> {
    return new Promise((resolve) => {
      // A vote is one turn with no tools, no MCP servers, no settings and a one-line system prompt: measured at
      // ~700 input tokens ($0.0001 on haiku) where a default session costs 230k tokens before it says a word.
      const args = ['-p', '--output-format', 'json', '--model', model, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
        '--no-session-persistence', '--system-prompt', 'You are a careful decider. You reply with exactly one JSON object and nothing else.'];
      let out = '';
      let child;
      try { child = startClaude(this.bin, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, COHORTE_DECIDER: '1' } }); } catch { resolve(parseVote('', options)); return; }
      const timer = setTimeout(() => { endProgram(child); }, 120000);
      child.stdout.on('data', (d: Buffer) => { out += d; });
      child.on('error', () => { clearTimeout(timer); resolve(parseVote('', options)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        let text = out;
        // a session that ended in error (a failing exit, the timeout's kill, `is_error`: rate limit, unknown model)
        // did not vote, whatever its error text looks like
        let failed = code !== 0;
        try { const v = JSON.parse(out); if (v.is_error) failed = true; if (typeof v.result === 'string') text = v.result; } catch { /* plain text */ }
        resolve(parseVote(failed ? '' : text, options));
      });
      child.stdin.on('error', () => { /* closed early */ });
      child.stdin.end(prompt);
    });
  }

  async round(prompt: string, model: string, n: number, cwd: string, options: string[]): Promise<Tally> {
    return tally(await Promise.all(Array.from({ length: n }, () => this.vote(prompt, model, cwd, options))));
  }

  /** One question (single-select). Multi-select and free-text questions always go to the human. */
  async decide(q: PendingQuestion, ctx: DeciderContext, s: { autonomy: Autonomy; votes: number; model: string; escalation: string }, cwd: string): Promise<Outcome> {
    const declared = headerCategory(q.header);
    const advice = (t: Tally | null, why: string): Outcome => ({ decided: false, advice: { choice: t?.choice ?? null, rationale: t?.rationale || '', agreement: t?.agreement ?? 0, category: t?.category || declared || '', escalated: why } });
    if (q.multiSelect || !q.options.length) return advice(null, 'multi-select or open question');
    if (declared && HUMAN_ONLY.includes(declared) && (declared !== 'behavior' || s.autonomy === 'prudent')) return advice(null, `the agent marked it ${declared}`);
    const options = q.options.map((o) => o.label);
    const prompt = promptFor(q, ctx);
    // what the agent marked a behaviour stays one, however lightly the votes class it
    const round = async (model: string): Promise<Tally> => { const t = await this.round(prompt, model, s.votes, cwd, options); return declared === 'behavior' && !HUMAN_ONLY.includes(t.category) ? { ...t, category: 'behavior' } : t; };
    const first = await round(s.model);
    if (first.category === 'behavior') {
      const no = behaviorRefusal(first, ctx, s.autonomy);
      if (no) return advice(first, no);
      const again = await round(s.escalation);
      const no2 = again.category !== 'behavior' && HUMAN_ONLY.includes(again.category) ? refusal(again, s.autonomy)
        : behaviorRefusal(again, ctx, s.autonomy) || (again.choice !== first.choice ? 'a behavior decision is yours (the two models read it differently)' : null);
      return no2 ? advice(again, no2) : { decided: true, choice: again.choice as string, tally: { ...again, category: 'behavior' }, model: s.escalation };
    }
    const why1 = refusal(first, s.autonomy);
    if (!why1) return { decided: true, choice: first.choice as string, tally: first, model: s.model };
    if (reversibleDefault(first, q, s.autonomy)) return reversibleDefault(first, q, s.autonomy) as Outcome;
    // Escalate only a split: a refusal on category or source would be the same on a bigger model.
    if (!/votes split|no option/.test(why1) || s.escalation === s.model) return advice(first, why1);
    const second = await round(s.escalation);
    const why2 = refusal(second, s.autonomy);
    if (!why2) return { decided: true, choice: second.choice as string, tally: second, model: s.escalation };
    return reversibleDefault(second, q, s.autonomy) || advice(second, why2);
  }
}
