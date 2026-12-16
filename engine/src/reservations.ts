// COH-49: which reservations of a frozen spec deserve a human look before the review, and why — said exactly.
//
// The build's readiness verdict (specs/reports/<id>.readiness.json, /cohorte-build §1.6) lists its gaps as
// `<check>|<where>|<what>`. Only a reservation OF SUBSTANCE stops the autopilot at CP2 after the first build:
//   - `ambiguity` — a product assumption the spec leaves open, that the build had to settle on its own;
//   - `risk`      — a risk the lead declared and nobody settled (security, cost, irreversible data);
//   - the spec declares `migrations: true` and its `## Rollback` is empty (the engine's own rollback check).
// A skipped mechanical step (the lead did not run `verify-run.sh rollback-check`, a command, a check) is never one:
// the engine runs the rollback check itself (rollbackCheck below, the same rules as verify-run.sh), and a spec that
// passes it carries no rollback reservation. A missing error case (`contract`), a patch's hypothesis (`repro`) are
// assumptions the implementers apply and flag, the review audits — never a stop.

import fs from 'fs';

export interface RollbackResult { ok: boolean; detail: string }

/**
 * `verify-run.sh rollback-check`, in the engine (no shell, the same on Windows): a spec whose front-matter says
 * `migrations: true` needs at least one real line in `## Rollback` — not blank, not a `>` note or a comment, not a
 * template stub (`- **Label:** …`, `<placeholder>`, `none`). No `migrations: true` ⇒ nothing to check.
 */
export function rollbackCheck(text: string): RollbackResult {
  const L = text.split('\n').map((l) => l.replace(/\r$/, ''));
  let migrations = false;
  if (L[0] === '---') {
    for (let i = 1; i < L.length && L[i] !== '---'; i++) if (/^migrations:[ \t]*true([ \t]|#|$)/.test(L[i])) { migrations = true; break; }
  }
  if (!migrations) return { ok: true, detail: 'the spec declares no migrations — nothing to check' };
  let inside = false; let n = 0;
  for (const line of L) {
    if (/^## /.test(line)) { inside = /^## Rollback[ \t]*$/.test(line); continue; }
    if (!inside || /^[ \t]*$/.test(line) || /^[ \t]*>/.test(line) || /^[ \t]*<!--/.test(line)) continue;
    const l = line.replace(/<!--.*-->/g, '').replace(/^[ \t]*[-*][ \t]*/, '').replace(/^\*\*[^*]*\*\*[ \t]*:?[ \t]*/, '').replace(/[ \t]/g, '');
    if (l === '' || l === '…' || l === '...' || /^<[^>]*>$/.test(l) || l === '`none`' || l === 'none') continue;
    n++;
  }
  return n > 0 ? { ok: true, detail: `## Rollback filled (${n} line${n === 1 ? '' : 's'})` }
    : { ok: false, detail: 'the spec says `migrations: true` but its ## Rollback is empty — no way back from the migration' };
}

export function rollbackCheckFile(file: string): RollbackResult | null {
  try { return rollbackCheck(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** The gap names a step nobody ran (a check, a command) — the engine runs it, the gap is not about the spec. */
const MECHANICAL = /rollback[-_ ]?check|verify-run|preflight|\b(?:not|never|n't)\s+(?:been\s+)?(?:run|ran|executed|launched|checked)\b|\b(?:was|were)\s+skipped\b|pas\s+(?:été\s+)?lanc|non\s+lanc/i;
/** The gap classes that are about the product or a declared risk: the developer settles them, the build cannot. */
const SUBSTANTIVE = new Set(['ambiguity', 'risk']);

/**
 * The reservations that stop the autopilot once after the first build — each as one exact line. `readiness` is the
 * parsed readiness.json; `rollback` the engine's own rollback check of the frozen spec (null: not checked).
 */
export function substantiveReservations(readiness: Record<string, unknown> | null, rollback: RollbackResult | null): string[] {
  const out: string[] = [];
  if (readiness && readiness.verdict === 'RESERVATIONS' && Array.isArray(readiness.gaps)) {
    for (const g of readiness.gaps) {
      if (typeof g !== 'string' || !g.trim()) continue;
      const [check, where, ...what] = g.split('|').map((x) => x.trim());
      if (!SUBSTANTIVE.has((check || '').toLowerCase())) continue;
      if (MECHANICAL.test(g)) continue;
      // the engine checked the way back itself: a gap about the rollback the check passed is settled
      if (rollback?.ok && /rollback/i.test(g)) continue;
      const body = what.join('|') || where || check;
      out.push(`${check}: ${body}${what.length && where ? ` (${where})` : ''}`);
    }
  }
  if (rollback && !rollback.ok) out.push(`rollback: ${rollback.detail}`);
  return out;
}

/** The CP2 question: the exact reservations first (what `run --status` shows on one line), the ask after. */
export function reservationsReason(rs: string[]): string {
  const list = rs.length === 1 ? rs[0] : rs.map((r, i) => `(${i + 1}) ${r}`).join('; ');
  return `the spec had ${rs.length === 1 ? 'a reservation' : `${rs.length} reservations`} — ${list} — check the direction of the first build before the review`;
}
