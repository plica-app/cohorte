// The Markdown people and agents write (a ticket, a plan, what a stage said), as lines a terminal can show.

import { inline, type Mark, type Span } from './inline';
import { chop, clean, codeLine, widthOf, wrap } from './model';

/** Pieces wrapped on words to `width` columns, each line with its own. */
export function wrapSpans(spans: Span[], width: number): Span[][] {
  const whole = spans.map((s) => s.t).join('');
  let i = 0; let from = 0; let at = 0; // the piece, where it starts, where the text is
  return wrap(whole, width).map((line) => {
    at = Math.max(at, whole.indexOf(line, at)); // what wrapping drops is the space between two lines
    const end = at + line.length; const out: Span[] = [];
    while (i < spans.length && at < end) {
      const stop = from + spans[i].t.length;
      const t = whole.slice(at, Math.min(end, stop));
      if (t) out.push({ t, m: spans[i].m });
      at += t.length;
      if (at >= stop) { from = stop; i++; }
    }
    return out;
  });
}

const under = (first: Span, lines: Span[][]): Span[][] => lines.map((l, k) => [k ? { t: ' '.repeat(widthOf(first.t)), m: 'quiet' as const } : first, ...l]);

const GAP = 2; const LEAST = 8;
const cellsOf = (row: string): string[] => {
  const cells: string[] = []; let cell = ''; let code = false;
  const body = row.trim().replace(/^\|/, '');
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\' && body[i + 1] === '|') { cell += '|'; i++; continue; }
    if (body[i] === '`') code = !code;
    if (body[i] === '|' && !(code && body.indexOf('`', i) > 0)) { cells.push(cell.trim()); cell = ''; } else cell += body[i];
  }
  if (cell.trim()) cells.push(cell.trim());
  return cells;
};
const isRule = (row: string | undefined): boolean => !!row && row.includes('-') && row.includes('|') && /^[\s|:-]+$/.test(row);

/** A table in columns, the widest ones narrowed to fit; where they cannot, each row is a list of `name: value`. */
function table(rows: string[], width: number): Span[][] {
  const [head, ...body] = rows.map(cellsOf);
  const n = Math.max(1, ...body.map((r) => r.length), head.length);
  const spans = (t: string | undefined, m: Mark = 'plain') => inline(t || '', m);
  if (n * LEAST + (n - 1) * GAP > width) {
    return body.flatMap((r, k) => [...(k ? [[]] : []), ...r.flatMap((c, i) => wrapSpans([...(head[i] ? [...spans(head[i], 'strong'), { t: ': ', m: 'plain' as const }] : []), ...spans(c)], width))]);
  }
  const all = [head.map((c) => spans(c, 'strong')), ...body.map((r) => r.map((c) => spans(c)))];
  const size = (cell: Span[] | undefined): number => widthOf((cell || []).map((s) => s.t).join(''));
  const wide = Array.from({ length: n }, (_, i) => Math.max(1, ...all.map((r) => size(r[i]))));
  for (let over = wide.reduce((a, b) => a + b, (n - 1) * GAP) - width; over > 0; over--) wide[wide.indexOf(Math.max(...wide))]--;
  const drawn = all.map((r) => {
    const cells = wide.map((w, i) => wrapSpans(r[i] || [], w));
    return Array.from({ length: Math.max(...cells.map((c) => c.length)) }, (_, k) => cells.flatMap((c, i): Span[] => {
      const line = c[k] || [];
      return i === n - 1 ? line : [...line, { t: ' '.repeat(wide[i] - size(line) + GAP), m: 'plain' }];
    }));
  });
  return [...drawn[0], [{ t: '─'.repeat(wide.reduce((a, b) => a + b, (n - 1) * GAP)), m: 'line' }], ...drawn.slice(1).flat()];
}

/** A Markdown text as lines of `width` columns. */
export function markdown(text: string, width: number): Span[][] {
  const lines = clean(text).split('\n');
  const out: Span[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})[^`]*$/.exec(line);
    if (fence) {
      const close = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      for (i++; i < lines.length && !close.test(lines[i]); i++) for (const t of chop(codeLine(lines[i]), width - 2)) out.push([{ t: '  ', m: 'quiet' }, { t, m: 'code' }]);
      continue;
    }
    if (line.includes('|') && isRule(lines[i + 1])) {
      const rows = [line];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(lines[i]);
      i--;
      out.push(...table(rows, width));
      continue;
    }
    if (/^ {0,3}([-*_])(?: *\1){2,} *$/.test(line)) { out.push([{ t: '─'.repeat(width), m: 'line' }]); continue; }
    const head = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (head) { out.push(...wrapSpans(inline(head[1], 'strong').map((s) => ({ ...s, m: 'strong' })), width)); continue; }
    const item = /^(\s*)(?:([-*+•])|(\d+[.)]))\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
    const quote = /^\s*>\s?(.*)$/.exec(line);
    const pad = ' '.repeat(Math.min(12, /^\s*/.exec(line)![0].length));
    const first = item ? `${pad}${item[4] ? (item[4] === ' ' ? '○' : '✓') : item[3] || '·'} ` : quote ? '│ ' : pad;
    const said = wrapSpans(inline(item ? item[5] : quote ? quote[1] : line.trim()), width - widthOf(first));
    if (quote) out.push(...said.map((l): Span[] => [{ t: first, m: 'quiet' }, ...l]));
    else out.push(...(first ? under({ t: first, m: 'quiet' }, said) : said));
  }
  return out;
}
