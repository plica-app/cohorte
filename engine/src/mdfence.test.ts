import { describe, expect, it } from 'vitest';
import { mergeRemediation } from './basesync';
import { fenced } from './mdfence';

describe('fenced code in a Markdown file', () => {
  const inside = (md: string) => fenced(md.split('\n')).map((x) => (x ? '#' : '.')).join('');
  it('closes on its own marks, as many of them, with nothing after', () => {
    expect(inside('a\n```ts\nb\n```\nc')).toBe('.###.');
    expect(inside('````md\n```\n## x\n```\n````\nc')).toBe('#####.');
    expect(inside('~~~\n```\n~~~\nc')).toBe('###.');
    expect(inside('```\n```js\n```\nc')).toBe('###.');
  });
  it('one nobody closed hides nothing after it', () => {
    expect(inside('a\n````\nb\n```\nc\n```\nd')).toBe('...###.');
  });
  it('a `## Remediation` shown in a longer fence is not the spec\'s: a conflict there stays one', () => {
    const conflict = '<<<<<<< ours\n- [ ] a\n||||||| base\n=======\n- [ ] b\n>>>>>>> theirs';
    expect(mergeRemediation(`## 5\n\`\`\`\`md\n\`\`\`\n## Remediation\n\`\`\`\n\`\`\`\`\n${conflict}\n`)).toBeNull();
    expect(mergeRemediation(`## Remediation\n${conflict}\n`)).toContain('- [ ] a');
  });
});
