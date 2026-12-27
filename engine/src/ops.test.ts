// The project's gate, asked with --check: how its answer is read. The project's isolation script: how it is started.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { createWorktree, gateVerdict, isolationScript, OpError } from './ops';
import type { Jobs } from './jobs';
import type { Project } from './legacy';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-ops-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const answer = (body: string): string => {
  const d = path.join(tmp, String(n++));
  fs.mkdirSync(path.join(d, '.claude', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(d, '.claude', 'hooks', 'cohorte-gate.py'), `import sys\n${body}\n`);
  return gateVerdict(d, 'ls').verdict;
};

describe('gateVerdict', () => {
  it('reads the exit code', () => {
    expect(answer('print("gate: allow")')).toBe('allow');
    expect(answer('print("gate: defer — no rule"); sys.exit(3)')).toBe('allow');
    expect(answer('print("gate: ask — x"); sys.exit(1)')).toBe('ask');
    expect(answer('print("gate: deny — x"); sys.exit(2)')).toBe('deny');
  });

  it('exit 0 without `gate: allow` is a gate that crashed on its refusal: a deny', () => {
    expect(answer('')).toBe('deny');
    expect(answer('print("{}")')).toBe('deny');
  });
});

describe('isolationScript', () => {
  const project = (...scripts: string[]): string => {
    const d = path.join(tmp, `a project ${n++}`);
    fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
    for (const s of scripts) fs.writeFileSync(path.join(d, 'scripts', s), '');
    return d;
  };

  it('the .cjs runs with this very Node on every OS, whatever .sh is left beside it', () => {
    for (const os of ['darwin', 'linux', 'win32']) {
      expect(isolationScript(project('new-feature.cjs', 'new-feature.sh'), 'x', os)).toEqual({ file: process.execPath, args: ['scripts/new-feature.cjs', 'x'], command: 'node scripts/new-feature.cjs x' });
    }
  });

  it('no script: null, a plain worktree is made', () => {
    expect(isolationScript(project(), 'x', 'win32')).toBeNull();
  });

  it('only the .sh of an earlier setup, on Windows: refused, with the way to render it again', () => {
    const root = project('new-feature.sh');
    const jobs = { start: () => { throw new Error('started'); } } as unknown as Jobs;
    for (const ask of [() => isolationScript(root, 'x', 'win32'), () => createWorktree(jobs, { id: 'p', root } as Project, 'x', { confirmed: true, platform: 'win32' })]) {
      expect(ask).toThrow(OpError);
      expect(ask).toThrow(/scripts\/new-feature\.sh is a bash script, and cohorte uses no bash on Windows — run \/cohorte-update .* scripts\/new-feature\.cjs/);
    }
  });

  it('…elsewhere: bash runs it, and is refused the same where there is none', () => {
    const root = project('new-feature.sh');
    const PATH = process.env.PATH;
    try {
      if (process.platform !== 'win32') expect(isolationScript(root, 'x')).toEqual({ file: 'bash', args: ['scripts/new-feature.sh', 'x'], command: 'bash scripts/new-feature.sh x' });
      process.env.PATH = tmp;
      expect(() => isolationScript(root, 'x', 'linux')).toThrow(/there is no bash here/);
    } finally { process.env.PATH = PATH; }
  });

  it('the gate is asked about the very command that is started', () => {
    const root = project('new-feature.cjs');
    fs.mkdirSync(path.join(root, '.claude', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', 'hooks', 'cohorte-gate.py'), 'import sys\nprint("asked: " + sys.argv[-1])\nsys.exit(1)\n');
    const started: { file?: string; args?: string[] }[] = [];
    const jobs = { start: (o: { file?: string; args?: string[] }) => { started.push(o); return o; } } as unknown as Jobs;
    const p = { id: 'p', root } as Project;
    expect(() => createWorktree(jobs, p, 'x')).toThrow(expect.objectContaining({ needsConfirmation: true, command: 'node scripts/new-feature.cjs x', reason: 'asked: node scripts/new-feature.cjs x' }));
    expect(started).toEqual([]);
    createWorktree(jobs, p, 'x', { confirmed: true });
    expect(started).toMatchObject([{ file: process.execPath, args: ['scripts/new-feature.cjs', 'x'] }]);
  });
});
