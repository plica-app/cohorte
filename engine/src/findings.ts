// Reads a REVIEW REPORT (specs/reports/<id>.md, the shape in core/agents/cohorte-review.md) into rows.
// One line per finding:  - **[SEVERITY]** `file:line` · category · problem → **Fix:** change [· out of scope: why] [· seen: C2] [· new evidence: what]
// Anything that does not match stays out: a host also offers the raw report, so a drifting prompt costs rows, not truth.

import type { Finding, FindingsReport } from '../shared/api';

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const SECURITY = /\b(?:security|secrets?|auth(?:[nz]|entication|orization)?|vulnerabilit(?:y|ies)|injection|xss|csrf|ssrf|idor)\b/i;
const LINE = /^\s*[-*]\s+\*\*\[(CRITICAL|HIGH|MEDIUM|LOW)\]\*\*\s*(.*)$/i;

export function parseFinding(line: string): Finding | null {
  const m = LINE.exec(line);
  if (!m) return null;
  let rest = m[2].trim();
  const severity = m[1].toUpperCase();
  let file = ''; let ln: number | null = null;
  const loc = /^`([^`]+)`\s*(?:·|—|-)?\s*(.*)$/.exec(rest);
  if (loc) {
    rest = loc[2];
    const pos = /^(.*?):(\d+)(?:[-–]\d+)?$/.exec(loc[1]);
    file = pos ? pos[1] : loc[1];
    ln = pos ? Number(pos[2]) : null;
  }
  const parts = rest.split(/\s+·\s+/);
  let category = '';
  const label = parts[0].replace(/[*_`[\]]/g, '').trim();
  if (parts.length > 1 && /^(spec-violation|quality|security|complexity)$/i.test(label)) { category = label.toLowerCase(); parts.shift(); }
  // "security (authz)", "security: …", "quality, security", "authz": in doubt it is security — its words stay in the text
  else if (/^security\b/i.test(label) || (parts.length > 1 && label.length <= 40 && SECURITY.test(label))) category = 'security';
  let evidence = ''; let seen = '';
  const kept = parts.filter((x) => {
    const e = /^new evidence:\s*(.+)$/i.exec(x.trim()); if (e) { evidence = e[1].trim(); return false; }
    const s = /^seen:\s*(C\d+)\b/i.exec(x.trim()); if (s) { seen = s[1].toUpperCase(); return false; }
    return true;
  });
  let body = kept.join(' · ');
  let scope = '';
  const oos = /\s*·\s*out of scope:\s*(.*)$/i.exec(body);
  if (oos) { scope = oos[1].trim(); body = body.slice(0, oos.index); }
  const fix = /^(.*?)\s*(?:→|->)\s*\*\*Fix:\*\*\s*(.*)$/s.exec(body);
  return { severity, file, line: ln, category, problem: (fix ? fix[1] : body).trim(), fix: fix ? fix[2].trim() : '', outOfScope: scope, ...(seen ? { seen } : {}), ...(evidence ? { evidence } : {}) };
}

export function parseReviewReport(md: string): FindingsReport {
  const out: FindingsReport = { findings: [], deferred: [], verdict: null };
  let section: 'findings' | 'deferred' | null = null;
  for (const raw of md.split(/\r?\n/)) {
    const h = /^##\s+(.*)$/.exec(raw);
    if (h) { const t = h[1].trim().toLowerCase(); section = t.startsWith('findings') ? 'findings' : t.startsWith('deferred') ? 'deferred' : null; continue; }
    const v = /^Verdict:\s*(SHIP|REVISE|BLOCK)\b/i.exec(raw);
    if (v) { out.verdict = v[1].toUpperCase(); continue; }
    if (!section) continue;
    const f = parseFinding(raw);
    if (f) out[section].push(f);
  }
  const rank = (s: string): number => SEVERITIES.indexOf(s);
  out.findings.sort((a, b) => rank(a.severity) - rank(b.severity));
  out.deferred.sort((a, b) => rank(a.severity) - rank(b.severity));
  return out;
}
