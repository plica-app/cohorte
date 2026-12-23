import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { expandCommand } from './agents';
import { repo } from './legacy';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const render: { layout(globalDir: string): unknown; renderCommand(source: string, L: unknown): string } = require(path.join(repo, 'lib', 'render.js'));

/** The shipped commands, installed as the installer renders them. */
function installed(names: string[]): string {
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-cmd-'));
  fs.mkdirSync(path.join(globalDir, 'commands'));
  for (const n of names) fs.writeFileSync(path.join(globalDir, 'commands', `${n}.md`), render.renderCommand(fs.readFileSync(path.join(repo, 'core', 'commands', `${n}.md`), 'utf8'), render.layout(globalDir)));
  return globalDir;
}

// audit expandcommand-legend-overmatch
describe('expandCommand', () => {
  it('resolves the legend\'s path tokens, and only those: a definition in the prose stays prose', () => {
    const globalDir = installed(['cohorte-build', 'cohorte-journal', 'cohorte-learn']);
    try {
      const build = expandCommand(globalDir, 'cohorte-build', 'export-csv');
      expect(build).toContain('<command-name>/cohorte-build</command-name>');
      expect(build).not.toMatch(/<core>\/|<workflows>\/|<fixed-agents>\//); // the legend is applied
      expect(build).toContain(path.join(globalDir, 'cohorte').split(path.sep).join('/').replace(os.homedir(), '$HOME') + '/');
      expect(build).not.toContain('vcs.patch_branch_prefixexport-csv');
      expect(build).toContain('`<prefix>` = `vcs.patch_branch_prefix`');
      expect(build).toContain('<prefix>export-csv');
      for (const name of ['cohorte-journal', 'cohorte-learn']) {
        const text = expandCommand(globalDir, name, 'export-csv');
        // the $(…) the command wrote itself (where it defines <main>), and no other: no path or command gained one
        const source = fs.readFileSync(path.join(repo, 'core', 'commands', `${name}.md`), 'utf8');
        expect(text.match(/\$\(dirname/g)).toEqual(source.match(/\$\(dirname/g));
        expect(text).toContain('<main>/specs/journal/');
      }
    } finally { fs.rmSync(globalDir, { recursive: true, force: true }); }
  });
});
