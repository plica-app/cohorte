// The project's gate, asked with --check: how its answer is read.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { gateVerdict } from './ops';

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
