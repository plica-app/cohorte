// The marks inside a Markdown line. Only they go: every word stays, a link keeps its address, and what is not Markdown
// (`**/*.ts`, `my_file_name`) is left alone.

/** How a piece of text is drawn; `plain` is the tone of the text around it. */
export type Mark = 'plain' | 'strong' | 'code' | 'link' | 'quiet' | 'line';
export interface Span { t: string; m: Mark }

// in this order: code first, nothing is read inside it. A mark opens before a character and closes after one, never
// beside a path or a word, so a glob and a name with underscores keep theirs. The lengths are bounded: a line full of marks
// that never close is not read again from each of them.
const INLINE = new RegExp([
  /(?<tick>`+)(?<code>[^`]|[^`][\s\S]{0,1000}?[^`])\k<tick>(?!`)/,
  /!?\[(?<label>[^[\]\n]+)\]\((?<url>[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"[^"]*")?\)/,
  /<(?<auto>https?:\/\/[^\s<>]+)>/,
  /(?<![\w/*\\])\*\*(?<bold>(?=\S)[^\n]{0,1000}?[^\\\n])\*\*(?![\w/*])/,
  /(?<![\w/*\\])\*(?<star>[\p{L}\p{N}«"'(](?:[^*\n]{0,500}[^\s*\\])?)\*(?![\w/*])/u,
  /(?<![\w/\\])_(?<under>[\p{L}\p{N}«"'(](?:[^_\n]{0,500}[^\s_\\])?)_(?![\w/])/u,
  /\\(?<escaped>[*_`[\]|#])/,
].map((r) => r.source).join('|'), 'gu');

/** The pieces of a text without its marks. */
export function inline(text: string, m: Mark = 'plain'): Span[] {
  const out: Span[] = [];
  const add = (t: string, as: Mark) => { const last = out[out.length - 1]; if (!t) return; if (last && last.m === as) last.t += t; else out.push({ t, m: as }); };
  let at = 0;
  for (const x of text.matchAll(INLINE)) {
    const g = x.groups || {};
    add(text.slice(at, x.index), m);
    at = x.index + x[0].length;
    if (g.code !== undefined) add(/^ .*[^ ].* $/.test(g.code) ? g.code.slice(1, -1) : g.code, 'code');
    else if (g.label !== undefined) {
      const label = inline(g.label, 'link').map((s) => s.t).join('');
      add(label, 'link');
      if (label !== g.url) add(` (${g.url})`, 'quiet');
    } else if (g.auto) add(g.auto, 'link');
    else if (g.bold) for (const s of inline(g.bold.trimEnd(), 'strong')) add(s.t, s.m);
    else if (g.star || g.under) for (const s of inline(g.star || g.under, m)) add(s.t, s.m);
    else add(g.escaped, m);
  }
  add(text.slice(at), m);
  return out;
}

/** The words of a text without its marks: a title. */
export const unmarked = (text: string): string => inline(text).map((s) => s.t).join('');
