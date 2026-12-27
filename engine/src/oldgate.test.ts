// A project not synced yet after an update: its committed gate knows the pipeline's scripts by their .sh names only.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { gateBeforeNodeScripts, promptFor } from './oldgate';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cohorte-oldgate-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const checkout = (name: string, gate: string | null): string => {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, '.claude', 'hooks'), { recursive: true });
  if (gate !== null) fs.writeFileSync(path.join(d, '.claude', 'hooks', 'cohorte-gate.py'), gate);
  return d;
};
const shipped = fs.readFileSync(path.resolve(__dirname, '..', '..', 'core', 'hooks', 'gate.py'), 'utf8');
const C = '/home/x/.claude/cohorte/pipeline/scripts';
const prompt = `Run \`node ${C}/feature-diff.cjs --default main\`, then node "${C}/preflight.cjs" r.txt "npm test"; the line \`node ${C}/secret-scan.cjs gitleaks\` and node scripts/x.cjs stay.`;

describe('promptFor', () => {
  it('leaves the prompt alone when the gate is the one this version ships, or when there is none', () => {
    expect(promptFor(checkout('new', shipped), prompt)).toBe(prompt);
    expect(promptFor(checkout('none', null), prompt)).toBe(prompt);
  });

  it.skipIf(process.platform === 'win32')('an older gate: the scripts by the .sh names it knows, and the reason — the .sh wrappers are POSIX', () => {
    const d = checkout('old', '# a gate from before\nSCRIPTS = "preflight.sh verify-run.sh"\n');
    expect(gateBeforeNodeScripts(d)).toBe(true);
    const text = promptFor(d, prompt);
    expect(text).toContain(`Run \`${C}/feature-diff.sh --default main\``);
    expect(text).toContain(`then "${C}/preflight.sh" r.txt "npm test"`);
    expect(text).toContain(`node ${C}/secret-scan.cjs gitleaks`); // no .sh of that name ever existed
    expect(text).toContain('node scripts/x.cjs stay');
    expect(text).toContain('cohorte sync');
  });
});
