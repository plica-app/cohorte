import { describe, expect, it } from 'vitest';
import { lockedCoherence, lockedSteps } from './lockedsteps';

const spec = (six: string): string => `# t\n\n## 5. CONTRACT\n- git push\n\n## 6. Surface tasks\n\n${six}\n\n## 9. Acceptance criteria / DoD\n- [ ] git push works\n`;

describe('a step no background stage may run', () => {
  it('the one of a real spec: commit, push, start the workflow', () => {
    const s = spec('### lead — the Windows result, before review\n\n1. Once the local checks are green, commit and push `feat/x`.\n2. Run `gh workflow run ci.yml --ref feat/x`. The gate asks the person.\n3. Read the result.');
    expect(lockedSteps(s)).toHaveLength(2);
    expect(lockedCoherence(s)).toMatch(/"Once the local checks are green, commit and push `feat\/x`\."/);
    for (const x of ['- [ ] `git push origin feat/x`', '- run `git commit -am wip`', '- Push the branch', '- Build it, then push the feature branch', '- **Run `gh pr create`**']) expect(lockedSteps(spec(x)), x).toHaveLength(1);
  });
  it('not a task about a product that runs git, a quote, an example, nor another section', () => {
    for (const x of ['- `commit_changes` runs `git commit -m` with the typed message', '- test: a push notification reaches the phone', '- the commit bar shows `git push` errors', '- Push the item on the stack', '> git push is ship\'s', '```\ngit push\n```',
      '- after a merge, the branch list is read again']) expect(lockedSteps(spec(x)), x).toEqual([]);
    expect(lockedCoherence(spec('- build it'))).toBeNull(); expect(lockedSteps('')).toEqual([]);
  });
});
