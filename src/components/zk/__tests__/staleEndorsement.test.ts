/**
 * RegistryAnchor keeps a removed publisher's endorsement (REG-9); the publish tool counts only current publishers and
 * refuses to complete a checkpoint on anyone else's endorsement.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { staleEndorsementProblem } from '../registryAnchorAbi';

describe('endorsements from publishers that are no longer publishers', () => {
  it('the contract keeps them: setPublisher does not touch endorsed or endorsements', () => {
    // vitest runs from the repository root (the jsdom project has no file: import.meta.url)
    const sol = readFileSync(join(process.cwd(), 'packages/contracts/contracts/RegistryAnchor.sol'), 'utf8');
    const setPublisher = /function setPublisher\(address publisher, bool allowed\) external onlyAdmin \{([\s\S]*?)\n {4}\}/.exec(sol)![1]!;
    expect(setPublisher).not.toMatch(/endorse/);
    expect(sol).toMatch(/uint256 n = \+\+endorsements\[id\];/);
  });
  it('refuses only when this call would complete the checkpoint on one of them', () => {
    // threshold 2: a removed publisher endorsed, nobody current has: this call would anchor it alone
    expect(staleEndorsementProblem({ endorsements: 1n, current: 0, threshold: 2n })).toMatch(/one endorsement of this checkpoint comes from an address that is not a publisher now/);
    expect(staleEndorsementProblem({ endorsements: 2n, current: 0, threshold: 3n })).toMatch(/2 endorsements/);
    // the honest cases go on
    expect(staleEndorsementProblem({ endorsements: 0n, current: 0, threshold: 2n })).toBeNull();
    expect(staleEndorsementProblem({ endorsements: 1n, current: 1, threshold: 2n })).toBeNull();
    // a stale one that would not complete the checkpoint now, or one not needed because current ones suffice
    expect(staleEndorsementProblem({ endorsements: 1n, current: 0, threshold: 3n })).toBeNull();
    expect(staleEndorsementProblem({ endorsements: 2n, current: 1, threshold: 2n })).toBeNull();
  });
});
