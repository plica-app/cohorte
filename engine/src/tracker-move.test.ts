import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tracker } from './tracker';

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

// audit kanban-move-project-from-cwd
describe.skipIf(process.platform === 'win32')('a ticket card on a board with its own column names', () => {
  it('moves by the columns of the ticket\'s project, wherever the process runs', async () => {
    const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-board-')); dirs.push(vault);
    const board = path.join(vault, 'B', 'Tasks.md');
    fs.mkdirSync(path.dirname(board));
    fs.writeFileSync(board, ['---', '', 'kanban-plugin: board', '', '---', '', '## A faire', '', '- [ ] #export-csv', '', '## En cours', '', '## Fini', '', ''].join('\n'));
    const config = path.join(vault, 'cohorte.config.yaml');
    fs.writeFileSync(config, ['enabled: true', 'obsidian:', `  vault_path: "${vault}"`, 'kanban:', '  enabled: true', '  boards:', '    B:', '      board: "B/Tasks.md"',
      '      columns: { backlog: "A faire", building: "En cours", done: "Fini" }', ''].join('\n'));
    vi.stubEnv('COHORTE_CONFIG', config);
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(vault, '.claude')); // the script asks whether the board lies in the install
    // this process runs in engine/, which is not project B's checkout: no PIPELINE.md here names it
    expect(fs.existsSync(path.join(process.cwd(), 'PIPELINE.md'))).toBe(false);
    const tr = new Tracker({ kind: 'obsidian', dir: path.join(vault, 'B', 'Tickets'), board, reason: '', projectName: 'B' }, vault);
    const t = tr.create({ title: 'Export CSV' }, { status: 'building' });
    const said = await tr.move(t);
    expect(said).not.toMatch(/error/);
    const text = fs.readFileSync(board, 'utf8');
    expect(text.slice(text.indexOf('## En cours'), text.indexOf('## Fini'))).toContain('#export-csv');
    expect(text.slice(0, text.indexOf('## En cours'))).not.toContain('#export-csv');
  });
});
