import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { designAccess, designLines, expandCommand, namesDesignFiles, READ_ONLY } from './agents';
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

it('READ_ONLY takes away every tool that runs a command, on every OS: PowerShell stays when only Bash is denied, Monitor runs one too', () => {
  for (const t of ['Bash', 'PowerShell', 'Monitor', 'Edit', 'Write', 'NotebookEdit']) expect(READ_ONLY).toContain(t);
});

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

describe('designAccess — what a run of this checkout can open', () => {
  const project = (profile: unknown, mcp?: unknown): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-design-'));
    fs.mkdirSync(path.join(d, '.claude'));
    fs.writeFileSync(path.join(d, '.claude', 'profile.json'), JSON.stringify(profile));
    if (mcp) fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify(mcp));
    return d;
  };
  const front = (tools: string[]) => [{ key: 'frontend', agent: 'frontend', tools, uses_design: true }];
  const figma = { mcpServers: { figma: { type: 'http', url: 'https://mcp.figma.com/mcp' } } };

  it('design off ⇒ nothing to say, in any prompt', () => {
    const d = project({ design: { enabled: false, provider: 'figma' } });
    try { expect(designAccess(d)).toBeNull(); expect(designLines(d)).toEqual([]); } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('names the server and its tool prefix when the runs load it', () => {
    const d = project({ design: { enabled: true, provider: 'figma' }, surfaces: front(['Read', 'mcp__figma__get_metadata']) }, figma);
    try {
      expect(designAccess(d)).toEqual({ provider: 'figma', server: 'figma', problem: null, fix: null });
      expect(designLines(d)[0]).toMatch(/MCP server `figma` \(tools `mcp__figma__…`\)/);
      // the same checkout, a run that started without it
      expect(designLines(d, [{ name: 'figma', status: 'needs-auth' }])[0]).toMatch(/^Design files: NO ACCESS — the "figma" server did not connect[\s\S]*claude mcp login figma/);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('no entry, a renamed entry the profile does not name, an agent on a connector\'s tools, claude-design: each is NO ACCESS with its fix', () => {
    const cases: [unknown, unknown, RegExp][] = [
      [{ design: { enabled: true, provider: 'figma' }, surfaces: front(['mcp__figma']) }, { mcpServers: { serena: {} } }, /no "figma" server[\s\S]*cohorte sync/],
      [{ design: { enabled: true, provider: 'figma' }, surfaces: front(['mcp__figma']) }, undefined, /no "figma" server/],
      [{ design: { enabled: true, provider: 'figma', mcp_server: 'fig' }, surfaces: front(['mcp__figma']) }, figma, /no "fig" server/],
      [{ design: { enabled: true, provider: 'figma' }, surfaces: front(['mcp__claude_ai_Figma__get_metadata']) }, figma, /lists no tool of the "figma" server \(it lists mcp__claude_ai_Figma__get_metadata/],
      [{ design: { enabled: true, provider: 'claude-design' }, surfaces: front(['DesignSync']) }, figma, /names no MCP server[\s\S]*design\.mcp_server/],
    ];
    for (const [profile, mcp, want] of cases) {
      const d = project(profile, mcp);
      try { expect(designLines(d).join('\n')).toMatch(/^Design files: NO ACCESS/); expect(designLines(d).join('\n')).toMatch(want); } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }
  });

  it('namesDesignFiles: a filled design_files or a design link, never an empty key', () => {
    const fm = (v: string) => `---\nfeature_id: x\ndesign_files: ${v}\nstatus: draft\n---\n# x\n`;
    for (const yes of [fm('[https://www.figma.com/design/k/n?node-id=1-2]'), fm('home.html'), fm('\n  - https://claude.ai/design/p/1?file=a'), '# t\nSee https://www.figma.com/design/abc/App?node-id=3-4\n', '# t\nhttps://claude.ai/design/p/9?file=x\n']) expect(namesDesignFiles(yes)).toBe(true);
    for (const no of [fm('[]'), fm(''), fm('none'), fm('[]   # links pasted at the design gate'), '# t\nno design here, see https://www.figma.com/pricing\n', '']) expect(namesDesignFiles(no)).toBe(false);
  });
});
