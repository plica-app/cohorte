// What a `claude` is started with when its command line does not pass (Windows: 32 767 characters, 8 191 through
// cmd.exe): the long options go through files, and the session gets the same words.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { fitArgs, lineTaken, startClaude } from './claude';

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

  // what `sync` allows in a project's settings on Windows: 12 000 characters, with quotes, parentheses and backslashes
  const big = (() => { const allow: string[] = []; for (let i = 0; JSON.stringify({ permissions: { allow } }).length < 12000; i++) allow.push(`PowerShell(node "C:\\a path\\script-${i}.cjs":*)`); return JSON.stringify({ permissions: { allow } }); })();
  const OPAQUE = '@echo off\r\nset "WHO=a wrapper of their own"\r\n';
  it('12 000 characters of settings: whole on the line of what an npm shim starts, never on one cmd.exe reads — nor a short value', () => {
    expect(big.length).toBeGreaterThanOrEqual(12000);
    const { cmdShim } = require('../../scripts/ci/stand-in.cjs') as { cmdShim: (target: string) => string };
    const on = (text: string) => ({ platform: 'win32', exists: () => true, read: () => text, env: { PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
    const claude = 'C:\\npm\\claude.cmd';
    const line = ['-p', '--settings', big, '--model', 'opus'];
    expect(lineTaken(claude, line, on(cmdShim('node_modules\\claude\\cli.js')))).toBe(true);
    for (const l of [line, ['-p', '--settings', '{}'], ['-p', '--append-system-prompt', 'be brief']]) {
      expect(lineTaken(claude, l, on(OPAQUE))).toBe(false);
      const out = fitArgs(l, (a) => lineTaken(claude, a, on(OPAQUE)), () => dir);
      expect(lineTaken(claude, out, on(OPAQUE))).toBe(true);
      expect(fs.readFileSync(out[2], 'utf8')).toBe(l[2]);
    }
  });
  it.each([['found through its npm shim', false], ['behind a wrapper nobody can see through', true]])('12 000 characters of settings reach a real claude — %s', async (_, wrapped) => {
    const at = path.join(dir, wrapped ? 'wrapped' : 'shim');
    let bin = standIn(at, 'claude', `const a = process.argv.slice(2); const v = a[a.indexOf('--settings') + 1]; const own = v.startsWith('{');
process.stdout.write(JSON.stringify({ own, text: own ? v : require('fs').readFileSync(v, 'utf8'), rest: a.slice(-2) }));`);
    const cmd = wrapped && process.platform === 'win32';
    if (cmd) { const real = path.join(at, 'node_modules', 'claude', 'cli.js'); bin = path.join(at, 'wrapper.cmd'); fs.writeFileSync(bin, `${OPAQUE}"${process.execPath}" "${real}" %*\r\n`); }
    const child = startClaude(bin, ['-p', '--settings', big, '--model', 'opus'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', (d) => { out += d; });
    await new Promise((r) => child.on('close', r));
    expect(JSON.parse(out)).toEqual({ own: !cmd, text: big, rest: ['--model', 'opus'] });
  });
});
