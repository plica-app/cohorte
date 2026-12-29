import { describe, expect, it } from 'vitest';
import { inline, unmarked } from './inline';
import { markdown, wrapSpans } from './markdown';
import { widthOf } from './model';

const text = (t: string, w = 60) => markdown(t, w).map((l) => l.map((s) => s.t).join(''));
const marked = (t: string) => inline(t).filter((s) => s.m !== 'plain').map((s) => `${s.m}:${s.t}`);

describe('Markdown on the screen', () => {
  it('a ticket pulled from Jira reads as text, not as its source', () => {
    const t = ['**Dépend de** : MC-6 · **Taille** : M', '', '**Maquette** : [81 · Page d\'un serveur](https://figma.com/design/x/?node-id=499-62691)', '', '## À faire', '',
      '* Pour un serveur de `.mcp.json`, dire que toute l\'équipe le perdra au prochain commit.', '  * Dedans.', '1. Un'].join('\n');
    expect(text(t)).toEqual(['Dépend de : MC-6 · Taille : M', '', 'Maquette : 81 · Page d\'un serveur', '(https://figma.com/design/x/?node-id=499-62691)', '', 'À faire', '',
      '· Pour un serveur de .mcp.json, dire que toute l\'équipe le', '  perdra au prochain commit.', '  · Dedans.', '1. Un']);
  });

  it('bold, code and links are drawn apart, also one inside the other', () => {
    expect(marked('a **b `c`** and [d](https://e.f) or <https://g.h>, *i* _j_')).toEqual(['strong:b ', 'code:c', 'link:d', 'quiet: (https://e.f)', 'link:https://g.h']);
    expect(unmarked('a **b `c`**, *i* _j_ [x](https://e.f/a_(b)) `` a`b ``')).toBe('a b c, i j x (https://e.f/a_(b)) a`b');
    expect(unmarked('**as agents write it ** too')).toBe('as agents write it too');
    expect(unmarked('[https://e.f](https://e.f)')).toBe('https://e.f');
  });

  it('what is not Markdown keeps its characters', () => {
    for (const t of ['src/**/*.ts and test/**/*.ts', '**/*.ts, **/*.js', '*.ts,*.js', '5 * 3 * 2', 'my_file_name and __TOKEN__', 'a __init__ b', '[ ] not a link [x] (y)', 'one ` alone', '** a **', 'C:\\dev\\new', 'node_modules/_x_/y',
      'a <id> b', 'x **unclosed', '#FRAN-12 is one', '-1 degree', '| a pipe']) expect(text(t)).toEqual([t]);
    expect(unmarked('`src/**/*.ts` and `**not bold**`')).toBe('src/**/*.ts and **not bold**');
    expect(unmarked('\\*kept\\* \\_as\\_ \\[is\\]')).toBe('*kept* _as_ [is]');
  });

  it('a fenced block is shown as it is, closed or not; rules, quotes and check boxes have their sign', () => {
    expect(text('```ts\nconst a = **b**;\n  # c\n```\nafter')).toEqual(['  const a = **b**;', '    # c', 'after']);
    expect(text('~~~\n* x')).toEqual(['  * x']);
    expect(text('---\n> said\n- [ ] to do\n- [x] done', 12)).toEqual(['─'.repeat(12), '│ said', '○ to do', '✓ done']);
  });

  it('a table keeps its columns, narrowed to fit; too narrow, each value has its name', () => {
    const t = '| Portée | Modifier |\n| --- | :-: |\n| Local | Oui |\n| `a|b` \\| c | Non, se gère dans le plugin |\nafter';
    expect(text(t, 60)).toEqual(['Portée   Modifier', '─'.repeat(36), 'Local    Oui', 'a|b | c  Non, se gère dans le plugin', 'after']);
    const thin = text(t, 24); expect(thin.every((l) => widthOf(l) <= 24)).toBe(true); expect(thin.join(' ')).toMatch(/Non, se gère/);
    expect(text(t, 12).join(' ')).toMatch(/^Portée: Local Modifier: Oui +Portée: a\|b \| c Modifier: Non, se gère dans le plugin after$/);
  });

  it('no word is lost and no line is wider than the pane, whatever the width', () => {
    const t = '**Le gras** qui `passe à la ligne` avec [un lien assez long](https://exemple.fr/un/chemin/tres/long) puis 日本語 の **テスト** fin';
    for (let w = 8; w < 90; w++) {
      const lines = wrapSpans(inline(t), w);
      expect(lines.every((l) => widthOf(l.map((s) => s.t).join('')) <= w)).toBe(true);
      expect(lines.flat().map((s) => s.t).join('').replace(/ /g, '')).toBe(unmarked(t).replace(/ /g, ''));
      expect(lines.flat().filter((s) => s.m === 'strong').map((s) => s.t).join('').replace(/ /g, '')).toBe('Legrasテスト');
    }
  });

  it('a long line full of marks that never close is read at once', () => {
    for (const x of ['**a ', '`a ', '[a](', '_a ', '*a', '| a ', '\\', '``` ']) { const at = Date.now(); markdown(x.repeat(5000), 80); expect(Date.now() - at).toBeLessThan(2000); }
  });
});
