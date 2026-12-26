// A finding keeps its class from one review to the next. Each review is a fresh agent: on the very same line of code
// it may say HIGH where four before it said MEDIUM, and that alone reopens a paid fix round.
//
// So cohorte remembers what the reviews of a feature classed (`Feature.classed`): each finding, open or deferred, with
// an id (`C1`). An entry stands as long as the code it names has not changed since; the next review gets the list
// (specs/reports/<id>.classed.md) and marks a finding it meets again `· seen: C1`, with the same class. To change the
// class it states what is new: `· new evidence: …`. A finding raised without it does not start a fix round: when nothing
// else blocks, a short review run puts it back where it was (KEEP-CLASS, /cohorte-review §Autopilot rounds).
//
// Never for a security finding, nor one raised to CRITICAL: those always stop the line. An id is the reviewer's own word
// that it is the same finding; without one, the same words are the same finding only at the same place in the file.

import path from 'path';
import type { Finding, FindingsReport } from '../shared/api';
import { sameWords } from './outofreach';

export interface Classed { id: string; severity: string; file: string; line: number | null; category: string; problem: string }
export interface Raised { id: string; from: string; to: string; file: string; line: number | null; problem: string }

const ORDER = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const MAX = 40;
const rel = (file: string, wt: string): string => (path.isAbsolute(file) ? path.relative(wt, file) : file).split(path.sep).join('/').replace(/^\.\//, '');

/** The same place in a file: a line or two apart (a reviewer points at the call or at the statement), or neither named. */
const near = (a: number | null, b: number | null): boolean => (a === null || b === null ? a === b : Math.abs(a - b) <= 3);

/** The entries whose code is as it was: neither their file nor another one their text names is among `changed` (null: unknown). */
export function stillClassed(list: Classed[], changed: string[] | null): Classed[] {
  return changed ? list.filter((c) => !changed.some((f) => c.file === f || c.problem.includes(f))) : [];
}

/** What a review's report adds to what was classed before it, and the findings it raised with nothing new to say. */
export function classify(before: Classed[], report: FindingsReport, wt: string): { classed: Classed[]; raised: Raised[] } {
  const out = before.map((c) => ({ ...c }));
  const raised: Raised[] = [];
  let n = Math.max(0, ...before.map((c) => Number(c.id.slice(1)) || 0));
  const one = (f: Finding, open: boolean): void => {
    if (/^\s*security/i.test(f.category)) return;
    const file = rel(f.file, wt);
    const known = out.find((c) => c.id === f.seen) || out.find((c) => c.file === file && near(c.line, f.line) && sameWords(c.problem, f.problem));
    if (!known) { out.push({ id: `C${++n}`, severity: f.severity, file, line: f.line, category: f.category, problem: f.problem.slice(0, 300) }); return; }
    if (f.severity === known.severity) return;
    if (f.evidence) { known.severity = f.severity; return; }
    if (open && f.severity !== 'CRITICAL' && ORDER.indexOf(f.severity) > ORDER.indexOf(known.severity))
      raised.push({ id: known.id, from: known.severity, to: f.severity, file, line: f.line, problem: f.problem });
  };
  for (const f of report.findings) one(f, true);
  for (const f of report.deferred) one(f, false);
  return { classed: out.slice(-MAX), raised };
}

/** specs/reports/<id>.classed.md — what each reviewer reads. */
export const classedText = (list: Classed[]): string => ['# Already classed by an earlier review — this code has not changed since', '',
  ...list.map((c) => `- ${c.id} · ${c.severity} · \`${c.file}${c.line ? `:${c.line}` : ''}\` · ${c.category || 'quality'} · ${c.problem}`), ''].join('\n');

/** The context block of the review that gets the list. */
export const classedLines = (id: string): string[] => [
  `ALREADY CLASSED — specs/reports/${id}.classed.md lists what earlier reviews of this feature found in code that has not changed since, each with its id and its class.`,
  `Add to every reviewer's variable block: \`· already classed: specs/reports/${id}.classed.md (read it first; a finding you meet again keeps its class and ends with "· seen: <id>")\`.`,
  'Such a finding keeps its class, up and down, wherever it is reported (Findings or Deferred). It changes only on evidence the earlier review did not have — a failing case, a caller it did not see — written on the same line: `· new evidence: <what>`. Another reading of the same code is not evidence.',
];

/** What the KEEP-CLASS run is asked. */
export const keepClassArgs = (raised: Raised[]): string => `KEEP-CLASS: these findings are on code that has not changed and an earlier review classed them lower, with no new evidence stated: ${
  raised.map((r) => `${r.id} \`${r.file}${r.line ? `:${r.line}` : ''}\` stays ${r.from}, not ${r.to}`).join('; ')} — do not review again: follow /cohorte-review §Autopilot rounds (KEEP-CLASS)`;

/** What the PARK-BELOW run is asked: `parks`, the class from which a finding still blocks. */
export const parkArgs = (parks: 'critical' | 'high' | 'medium'): string => `PARK-BELOW: the last review counted ${parks === 'critical' ? 'HIGH or MEDIUM' : 'MEDIUM'} findings it was told to park — do not review again: follow /cohorte-review §Autopilot rounds (PARK-BELOW) for every non-security ${parks === 'critical' ? 'HIGH and MEDIUM' : 'MEDIUM'} finding of its report`;
