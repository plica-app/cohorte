// What a `claude` is started with when its command line does not pass (Windows: 32 767 characters, 8 191 through
// cmd.exe): the long options go through files, and the session gets the same words.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { fitArgs, startClaude } from './claude';

const { standIn } = require('../../scripts/ci/stand-in.cjs') as { standIn: (dir: string, name: string, source: string) => string };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-claude-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const args = ['-p', '--settings', `{"a":"${'s'.repeat(300)}"}`, '--append-system-prompt', `line one\n${'p'.repeat(200)}`, '--mcp-config', '{"mcpServers":{}}', '--model', 'opus'];
const total = (a: string[]): number => a.join(' ').length;

describe('the options of a claude that do not fit on a command line', () => {
  it('nothing is written while the line passes', () => {
    expect(fitArgs(args, () => true, () => { throw new Error('no folder is needed'); })).toBe(args);
  });
  it('the longest goes to a file first, and no more of them than needed', () => {
    const out = fitArgs(args, (a) => total(a) < 450, () => dir);
    expect(out).toEqual(['-p', '--settings', path.join(dir, 'settings.json'), ...args.slice(3)]);
    expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe(args[2]);
  });
  it('…all of them when needed, a prompt under the option that reads a file; the rest never moves', () => {
    const out = fitArgs(args, () => false, () => dir);
    expect(out).toEqual(['-p', '--settings', path.join(dir, 'settings.json'), '--append-system-prompt-file', path.join(dir, 'append-system-prompt.md'), '--mcp-config', path.join(dir, 'mcp-config.json'), '--model', 'opus']);
    expect(fs.readFileSync(path.join(dir, 'append-system-prompt.md'), 'utf8')).toBe(args[4]);
  });
  it('a value that is a file already is left as it is', () => {
    const own = ['--settings', '/etc/claude.json', '--mcp-config', '.mcp.json'];
    expect(fitArgs(own, () => false, () => dir)).toEqual(own);
  });
  it('started for real: the long options arrive whole, whatever the system, and no file is left behind', async () => {
    const bin = standIn(path.join(dir, 'bin'), 'claude', `const a = process.argv.slice(2); const fs = require('fs');
const of = (k) => { const i = a.indexOf(k); return i < 0 ? null : a[i + 1]; };
const settings = of('--settings'); const file = of('--append-system-prompt-file');
process.stdout.write(JSON.stringify({ settings: settings.startsWith('{') ? settings : fs.readFileSync(settings, 'utf8'), prompt: file ? fs.readFileSync(file, 'utf8') : of('--append-system-prompt'), files: [settings, file].filter((x) => x && !x.startsWith('{')) }));`);
    const settings = JSON.stringify({ permissions: { allow: Array.from({ length: 900 }, (_, i) => `Bash("/a path/script-${i}.cjs":*)`) } }); const prompt = 'one\ntwo "three" 50% & <four>';
    const child = startClaude(bin, ['-p', '--settings', settings, '--append-system-prompt', prompt], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', (d) => { out += d; });
    await new Promise((r) => child.on('close', r));
    const got = JSON.parse(out) as { settings: string; prompt: string; files: string[] };
    expect([got.settings === settings, got.prompt]).toEqual([true, prompt]);
    expect(got.files.length).toBe(process.platform === 'win32' ? 1 : 0); // 40 000 characters: over what Windows takes
    expect(got.files.filter((f) => fs.existsSync(f))).toEqual([]);
  });
});
