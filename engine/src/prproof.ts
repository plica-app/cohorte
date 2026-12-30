// What the checks of a pull request prove, ticked in its description: the DoD items the spec tags `· pr-checks` ("only the
// PR's own CI can show it") were left open for ever, green or not, and read as work somebody put off. The spec says which
// they are, never the description: whoever wrote it may have tagged an item a person has to look at. proofOf is pure;
// tickProved asks the forge, and changes nothing unless every check of the PR passed.

import fs from 'fs';
import os from 'os';
import path from 'path';

const plain = (s: string): string => s.replace(/<!--.*?-->/g, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
/** The criterion alone: neither its tag nor what follows it. */
const claim = (s: string): string => plain(s.replace(/\s*·\s*`?pr-checks\b.*$/i, '')).replace(/[.;:]+$/, '');
export const PROVED = "proven: every check of this PR passed";

/** The description with the open items the checks prove ticked, or null when there is none. `dod`: the spec's criteria. */
export function proofOf(body: string, dod: { done: boolean; text: string }[]): string | null {
  const mine = dod.filter((d) => !d.done && /·\s*`?pr-checks\b/i.test(d.text)).map((d) => claim(d.text)).filter((x) => x.length > 7);
  if (!mine.length) return null;
  const lines = body.split('\n'); let n = 0;
  for (const c of mine) {
    // one line, which starts with the criterion (its number may stand before it): two of them say nothing sure
    const at = lines.flatMap((l, i) => { const m = /^\s*[-*] \[ \] (.+?)\r?$/.exec(l); const t = m ? plain(m[1]) : ''; const from = t.indexOf(c); return from >= 0 && from <= 12 && !/[a-z0-9]/.test(t[from + c.length] || '') ? [i] : []; });
    if (at.length !== 1) continue;
    const cr = lines[at[0]].endsWith('\r') ? '\r' : '';
    lines[at[0]] = `${lines[at[0]].replace(/\r$/, '').replace('[ ]', '[x]')} — ${PROVED}${cr}`; n += 1;
  }
  return n ? lines.join('\n') : null;
}

type Gh = (args: string[]) => Promise<{ code: number | null; out: string }>;
/** Ticks them on PR `n`. False: nothing to tick, a check that is not green, or a forge that did not answer. */
export async function tickProved(gh: Gh, n: number, dod: { done: boolean; text: string }[], green: (rollup: unknown[]) => boolean): Promise<boolean> {
  if (!dod.some((d) => !d.done && /·\s*`?pr-checks\b/i.test(d.text))) return false;
  const r = await gh(['pr', 'view', String(n), '--json', 'body,statusCheckRollup']);
  if (r.code !== 0) return false;
  let v: { body?: unknown; statusCheckRollup?: unknown };
  try { v = JSON.parse(r.out); } catch { return false; }
  if (typeof v?.body !== 'string' || !Array.isArray(v.statusCheckRollup) || !green(v.statusCheckRollup)) return false;
  const body = proofOf(v.body, dod);
  if (!body) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-pr-'));
  try {
    fs.writeFileSync(path.join(dir, 'body.md'), body);
    return (await gh(['pr', 'edit', String(n), '--body-file', path.join(dir, 'body.md')])).code === 0;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
