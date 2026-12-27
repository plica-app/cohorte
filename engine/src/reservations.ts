// COH-49: which reservations of a frozen spec deserve a human look before the review, and why — said exactly.
//
// The build's readiness verdict (specs/reports/<id>.readiness.json, /cohorte-build §1.6) lists its gaps as
// `<check>|<where>|<what>`. Only a reservation OF SUBSTANCE stops the autopilot at CP2 after the first build:
//   - `ambiguity` — a product assumption the spec leaves open, that the build had to settle on its own;
//   - `risk`      — a risk the lead declared and nobody settled (security, cost, irreversible data);
//   - the spec declares `migrations: true` and its `## Rollback` is empty (the engine's own rollback check).
// A skipped mechanical step (the lead did not run `verify-run.cjs rollback-check`, a command, a check) is never one:
// the engine runs the rollback check itself (rollbackCheck below, the same rules as verify-run.cjs), and a spec that
// passes it carries no rollback reservation. A missing error case (`contract`), a patch's hypothesis (`repro`) are
// assumptions the implementers apply and flag, the review audits — never a stop.

import fs from 'fs';

/** `checked`: the spec declares migrations, so its `## Rollback` was really read — `ok` with `checked: false` is "nothing to check". */
export interface RollbackResult { ok: boolean; detail: string; checked: boolean }

/** Whether the spec's front matter says `migrations: true` — never what its body quotes. */
export function declaresMigrations(text: string): boolean {
  const L = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (L[0] !== '---') return false;
  for (let i = 1; i < L.length && L[i] !== '---'; i++) if (/^migrations:[ \t]*true([ \t]|#|$)/.test(L[i])) return true;
  return false;
}

/**
 * `verify-run.cjs rollback-check`, in the engine (no shell, the same on Windows): a spec whose front-matter says
 * `migrations: true` needs at least one real line in `## Rollback` — not blank, not a `>` note or a comment, not a
 * template stub (`- **Label:** …`, `<placeholder>`, `none`). No `migrations: true` ⇒ nothing to check.
 */
export function rollbackCheck(text: string): RollbackResult {
  const L = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (!declaresMigrations(text)) return { ok: true, checked: false, detail: 'the spec declares no migrations — nothing to check' };
  let inside = false; let n = 0;
  for (const line of L) {
    if (/^## /.test(line)) { inside = /^## Rollback[ \t]*$/.test(line); continue; }
    if (!inside || /^[ \t]*$/.test(line) || /^[ \t]*>/.test(line) || /^[ \t]*<!--/.test(line)) continue;
    const l = line.replace(/<!--.*-->/g, '').replace(/^[ \t]*[-*][ \t]*/, '').replace(/^\*\*[^*]*\*\*[ \t]*:?[ \t]*/, '').replace(/[ \t]/g, '');
    if (l === '' || l === '…' || l === '...' || /^<[^>]*>$/.test(l) || l === '`none`' || l === 'none') continue;
    n++;
  }
  return n > 0 ? { ok: true, checked: true, detail: `## Rollback filled (${n} line${n === 1 ? '' : 's'})` }
    : { ok: false, checked: true, detail: 'the spec says `migrations: true` but its ## Rollback is empty — no way back from the migration' };
}

export function rollbackCheckFile(file: string): RollbackResult | null {
  try { return rollbackCheck(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * The gap names a step nobody ran (a check, a command) — the engine runs it, the gap is not about the spec. Either it
 * names one of the pipeline's own steps, or it says "not run / never checked / skipped" ABOUT a step: the same words
 * about the product ("the paid quota was never checked with finance") are a risk the lead declared, and stay one.
 * A step is also one of the checks the pipeline runs by itself later (the tests, the e2e, the lint, the typecheck,
 * verify): "the tests were not run" before the freeze is not a risk — the autopilot must not stop on it.
 */
const OWN_STEP = /rollback[-_ ]?check|verify-run|preflight/i;
const NOT_RUN = /\b(?:not|never|n't)\s+(?:been\s+)?(?:run|ran|executed|launched|checked)\b|\b(?:was|were)\s+skipped\b|pas\s+(?:été\s+)?lanc|non\s+lanc/i;
const A_STEP = /rollback|\.sh\b|\b(?:script|command|commande|check|step|étape|vérification|tests|e2e|lint|typecheck|verify|suite)\b/i;
const mechanical = (gap: string): boolean => OWN_STEP.test(gap) || (NOT_RUN.test(gap) && A_STEP.test(gap));
/** The gap classes that are about the product or a declared risk: the developer settles them, the build cannot. */
const SUBSTANTIVE = new Set(['ambiguity', 'risk']);

/** One reservation, in its parts; `gap`: the readiness.json line it comes from (null: the engine's own rollback check). */
export interface Reservation { check: string; where: string; what: string; gap: string | null }
/**
 * The reservations that stop the autopilot once after the first build. `readiness` is the parsed readiness.json;
 * `rollback` the engine's own rollback check of the frozen spec (null: not checked).
 */
export function reservationsOf(readiness: Record<string, unknown> | null, rollback: RollbackResult | null): Reservation[] {
  const out: Reservation[] = [];
  if (readiness && readiness.verdict === 'RESERVATIONS' && Array.isArray(readiness.gaps)) {
    for (const g of readiness.gaps) {
      if (typeof g !== 'string' || !g.trim()) continue;
      const [check, where, ...what] = g.split('|').map((x) => x.trim());
      if (!SUBSTANTIVE.has((check || '').toLowerCase())) continue;
      if (mechanical(g)) continue;
      // the engine checked the way back itself: a gap about the rollback the check passed is settled — only when it
      // really read a ## Rollback (a spec that declares no migrations was not checked, and settles nothing)
      if (rollback?.ok && rollback.checked && /rollback/i.test(g)) continue;
      out.push({ check, where: what.length ? where : '', what: what.join('|') || where || check, gap: g });
    }
  }
  if (rollback && !rollback.ok) out.push({ check: 'rollback', where: '', what: rollback.detail, gap: null });
  return out;
}
/** The same, each as one exact line. */
export const substantiveReservations = (readiness: Record<string, unknown> | null, rollback: RollbackResult | null): string[] =>
  reservationsOf(readiness, rollback).map((r) => `${r.check}: ${r.what}${r.where ? ` (${r.where})` : ''}`);

/** The CP2 question: the exact reservations first (what `run --status` shows on one line), the ask after. */
export function reservationsReason(rs: string[]): string {
  const list = rs.length === 1 ? rs[0] : rs.map((r, i) => `(${i + 1}) ${r}`).join('; ');
  return `the spec had ${rs.length === 1 ? 'a reservation' : `${rs.length} reservations`} — ${list} — check the direction of the first build before the review`;
}
