/** The light client with the REAL SNARK check (o1js) on real anchored checkpoints. `npm run test:zk`. */
import { describe, expect, it } from 'vitest';
import { syncFromAnchor } from '../anchorClient';
import { PINNED_V2_VK, verifyCheckpointV2 } from '../registryV2';
import { fakeAnchor, proofStore } from './anchorFixture';

describe('Base anchor light client, real SNARK', () => {
  it('verifies the latest anchored registry checkpoint against the pinned key', async () => {
    const { store } = await proofStore();
    const r = await syncFromAnchor({
      client: fakeAnchor(), address: '0x00000000000000000000000000000000000000aa', proofSource: store,
      pinnedVkHash: PINNED_V2_VK.hash, verify: verifyCheckpointV2,
    });
    expect(r.problems).toEqual([]);
    expect(r.status).toBe('verified');
    console.log(`light client verify: ${r.verifyMs} ms`);
  }, 300_000);
});
