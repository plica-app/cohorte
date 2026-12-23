// An item NO stage can do: it needs a tool, an access, a credential or an environment the runs do not have, or an
// action only a person can take ("compare the screen with the Figma frames" when no run can open Figma). A fix round
// cannot close it, so it is never sent round the fix loop: the stage that meets it says so in the report cohorte
// already reads — as the build's readiness.json lists its reservations (reservations.ts) —
//   - the fix stage:  specs/reports/<id>.fix.json      { …, "out_of_reach": [ { "item", "why", "needs" } ] }
//   - the review:     specs/reports/<id>.verdict.json  { …, "out_of_reach": [ … ] }  (counted in no severity row)
// and the autopilot stops at CP2 at once, with the item, why no stage can do it and what the person can do.
//
// Pure and total: anything malformed is dropped, never thrown.

export interface OutOfReach { item: string; why: string; needs: string }

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** The `out_of_reach` items of a parsed report (fix.json, verdict.json). An entry may also be `item|why|needs`, as a readiness gap is written. */
export function outOfReachOf(report: Record<string, unknown> | null | undefined): OutOfReach[] {
  const list = report && Array.isArray(report.out_of_reach) ? report.out_of_reach : [];
  const out: OutOfReach[] = [];
  for (const v of list.slice(0, 20)) {
    let o: Record<string, unknown> | null = null;
    if (typeof v === 'string') { const [item, why, ...needs] = v.split('|'); o = { item, why, needs: needs.join('|') }; }
    else if (v && typeof v === 'object') o = v as Record<string, unknown>;
    const item = o ? str(o.item, 240) : '';
    if (item) out.push({ item, why: str(o?.why, 240), needs: str(o?.needs, 240) });
  }
  return out;
}

const one = (x: OutOfReach): string => `${x.item}${x.why ? ` (${x.why})` : ''}${x.needs ? ` — it needs ${x.needs}` : ''}`;
const listed = (items: OutOfReach[]): string => (items.length === 1 ? one(items[0]) : items.map((x, i) => `(${i + 1}) ${one(x)}`).join('; '));

/** The CP2 question: the item and why no stage can do it first, what the person can do after. */
export function outOfReachReason(items: OutOfReach[]): string {
  const n = items.length;
  return `no stage can do ${n === 1 ? 'this' : `these ${n} items`}: ${listed(items)} — give what is missing, then correct; or defer ${n === 1 ? 'it' : 'them'} to CP3`;
}

/** What CP3 adds to its reason when such items were left open by the person. */
export function outOfReachLeft(items: OutOfReach[]): string {
  return items.length ? ` — still open, left to you at CP2: ${items.map((x) => x.item).join('; ')}` : '';
}
