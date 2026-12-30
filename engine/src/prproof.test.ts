import fs from 'fs';
import { describe, expect, it } from 'vitest';
import { allGreen } from './gitinfo';
import { PROVED, proofOf, tickProved } from './prproof';

const dod = (text: string, done = false): { done: boolean; text: string } => ({ done, text });
const WIN = dod('The core tests pass on **Linux and Windows** · pr-checks');

describe('proofOf — what the checks of a PR prove', () => {
  it('ticks the item the spec tags, however the description ends its line', () => {
    for (const line of ['The core tests pass on Linux and Windows · `pr-checks`', "The core tests pass on Linux and Windows — proven by this PR's CI checks (`ci.yml`).", 'C2 — The core tests pass on Linux and Windows.']) {
      expect(proofOf(`### Still to prove\n\n- [ ] ${line}\n- [ ] The tab fits in 720 px\n`, [WIN])).toBe(`### Still to prove\n\n- [x] ${line} — ${PROVED}\n- [ ] The tab fits in 720 px\n`);
    }
  });
  it('never an item only the description tags, nor one the spec holds as already done', () => {
    expect(proofOf('- [ ] The tab fits in 720 px · pr-checks\n', [dod('The tab fits in 720 px'), WIN])).toBeNull();
    expect(proofOf('- [ ] The core tests pass on Linux and Windows\n', [dod(WIN.text, true)])).toBeNull();
  });
  it('nothing sure is nothing ticked: two lines, a longer word, other words, a word too short to name one', () => {
    const l = '- [ ] The core tests pass on Linux and Windows\n';
    expect(proofOf(l + l, [WIN])).toBeNull();
    expect(proofOf('- [ ] The core tests pass on Linux and Windowsill\n', [WIN])).toBeNull();
    expect(proofOf('- [ ] Someone checks that the core tests pass on Linux and Windows\n', [WIN])).toBeNull();
    expect(proofOf('- [ ] CI\n', [dod('CI · pr-checks')])).toBeNull();
  });
  it('keeps the line ends of a description written on the web', () => {
    expect(proofOf('- [ ] The core tests pass on Linux and Windows\r\nend\r\n', [WIN])).toBe(`- [x] The core tests pass on Linux and Windows — ${PROVED}\r\nend\r\n`);
  });
});

describe('tickProved — the forge is asked, and written to only when every check passed', () => {
  const body = '- [ ] The core tests pass on Linux and Windows\n';
  const forge = (roll: unknown, out?: string) => {
    const calls: string[][] = []; let sent = '';
    const gh = async (a: string[]): Promise<{ code: number; out: string }> => {
      calls.push(a);
      if (a[1] === 'edit') sent = fs.readFileSync(a[a.indexOf('--body-file') + 1], 'utf8');
      return { code: 0, out: out ?? JSON.stringify({ body, statusCheckRollup: roll }) };
    };
    return { calls, gh, sent: () => sent };
  };
  it('green: the description is sent back with the item ticked, and the file it went through is removed', async () => {
    const f = forge([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }]);
    expect(await tickProved(f.gh, 31, [WIN], allGreen)).toBe(true);
    expect(f.sent()).toBe(`- [x] The core tests pass on Linux and Windows — ${PROVED}\n`);
    expect(f.calls[1].slice(0, 3)).toEqual(['pr', 'edit', '31']);
    expect(fs.existsSync(f.calls[1][4])).toBe(false);
  });
  it('a red, running, cancelled or absent check, or an answer that cannot be read: nothing is written', async () => {
    for (const roll of [[{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }], [{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }], [{ conclusion: 'SUCCESS' }, { conclusion: 'CANCELLED' }], [{ conclusion: 'SKIPPED' }], [], null]) {
      const f = forge(roll);
      expect(await tickProved(f.gh, 31, [WIN], allGreen)).toBe(false);
      expect(f.calls.length).toBe(1);
    }
    const bad = forge([], 'not json');
    expect(await tickProved(bad.gh, 31, [WIN], allGreen)).toBe(false);
  });
  it('a spec with no such item asks the forge nothing', async () => {
    const f = forge([{ conclusion: 'SUCCESS' }]);
    expect(await tickProved(f.gh, 31, [dod('The tab fits in 720 px')], allGreen)).toBe(false);
    expect(f.calls).toEqual([]);
  });
});
