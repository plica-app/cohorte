// An item NO stage can do: it needs a tool, an access, a credential or an environment the runs do not have, or an
// action only a person can take ("compare the screen with the Figma frames" when no run can open Figma). A fix round
// cannot close it, so it is never sent round the fix loop: the stage that meets it says so in the report cohorte
// already reads — as the build's readiness.json lists its reservations (reservations.ts) —
//   - the fix stage:  specs/reports/<id>.fix.json      { …, "out_of_reach": [ { "item", "why", "needs" } ] }
//   - the review:     specs/reports/<id>.verdict.json  { …, "out_of_reach": [ … ] }  (counted in no severity row)
// and the autopilot stops at CP2 at once, with the item, why no stage can do it and what the person can do.
//
// An item the person left open (defer, or continue) stays open until CP3 and never stops the line again. The next
// review meets it again and writes it in its own words, so words cannot tell it from a new one: it gets an id
// (`OOR-1`) when it is left open, the next fix and review are handed the list with the ids and carry them back. The
// words are only a second chance, for a report that dropped the id: the same words in another order, never "about the
// same subject" — a genuinely new item must be shown as new.
//
// Pure and total: anything malformed is dropped, never thrown.

export interface OutOfReach { item: string; why: string; needs: string; /** given when the person leaves it open; carried by the reports after */ id?: string }

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const ID = /^OOR-\d+$/;
const words = (s: string): Set<string> => new Set((s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 2 && !['the', 'and', 'that', 'with', 'for', 'this'].includes(w)));
/** The same item: the very same words, order and punctuation aside ("on Windows" and "on macOS" are two items). */
export function sameWords(a: string, b: string): boolean {
  const x = words(a); const y = words(b);
  return x.size ? x.size === y.size && [...x].every((w) => y.has(w)) : a.trim() === b.trim();
}
/** What the reports name that the person has not already left open: by id first (one item per id), else by its words. */
export function newItems(items: OutOfReach[], left: OutOfReach[]): OutOfReach[] {
  const open = [...left];
  const take = (i: number): boolean => { if (i < 0) return false; open.splice(i, 1); return true; };
  const rest = items.filter((x) => !(x.id && take(open.findIndex((l) => l.id === x.id))));
  return rest.filter((x) => !take(open.findIndex((l) => sameWords(l.item, x.item))));
}
/** The items the person leaves open now join the ones left before, each with its id. */
export function leaveOpen(left: OutOfReach[], items: OutOfReach[]): OutOfReach[] {
  let n = Math.max(0, ...left.map((x) => Number(x.id?.slice(4)) || 0));
  return [...left, ...newItems(items, left).map((x) => ({ item: x.item, why: x.why, needs: x.needs, id: `OOR-${++n}` }))];
}
/** What the next fix and review are told of them. */
export function leftOpenLines(left: OutOfReach[], report: string): string[] {
  return ['Items no stage can do that the developer has already seen and left open until the ship (their decision — do not raise them again):',
    ...left.map((x) => `- ${x.id}: ${x.item}${x.needs ? ` — needs: ${x.needs}` : ''}`),
    `Each one still open goes into ${report}'s \`out_of_reach\` with its \`id\` and its \`item\` text unchanged — never restated in other words, never merged with something else. Drop one that is done. Another thing no stage can do is a new entry, without an \`id\`.`];
}

/** The `out_of_reach` items of a parsed report (fix.json, verdict.json). An entry may also be `item|why|needs`, as a readiness gap is written. */
export function outOfReachOf(report: Record<string, unknown> | null | undefined): OutOfReach[] {
  const list = report && Array.isArray(report.out_of_reach) ? report.out_of_reach : [];
  const out: OutOfReach[] = [];
  for (const v of list.slice(0, 20)) {
    let o: Record<string, unknown> | null = null;
    if (typeof v === 'string') { const [item, why, ...needs] = v.split('|'); o = { item, why, needs: needs.join('|') }; }
    else if (v && typeof v === 'object') o = v as Record<string, unknown>;
    const item = o ? str(o.item, 240) : '';
    const id = o ? str(o.id, 20) : '';
    if (item) out.push({ item, why: str(o?.why, 240), needs: str(o?.needs, 240), ...(ID.test(id) ? { id } : {}) });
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
