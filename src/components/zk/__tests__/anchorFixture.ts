import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryBlockstore, VerifyingBlockstore } from '@ghostdrive/protocol';
import type { REGISTRY_ANCHOR_ABI} from '../anchorClient';
import { proofCid } from '../anchorClient';

export interface Fixture {
  vkHash: `0x${string}`;
  committeeHash: `0x${string}`;
  checkpoints: { head: `0x${string}`; count: string; baseHead: `0x${string}`; baseCount: string; proofHash: `0x${string}` }[];
  proofs: { proofJson: string }[];
}

export const fixture = JSON.parse(readFileSync(join(process.cwd(), 'packages/contracts/test/fixtures/registry-v2-checkpoints.json'), 'utf8')) as Fixture;

/** A stand-in for a Base RPC serving RegistryAnchor state; `edit` lets a test make the RPC lie. */
export function fakeAnchor(edit: (f: Fixture) => Fixture = (f) => f) {
  const f = edit(JSON.parse(JSON.stringify(fixture)) as Fixture);
  const readContract = async ({ functionName, args }: { functionName: (typeof REGISTRY_ANCHOR_ABI)[number]['name']; args?: readonly unknown[] }) => {
    if (functionName === 'vkHash') return f.vkHash;
    if (functionName === 'committeeHash') return f.committeeHash;
    if (functionName === 'checkpointCount') return BigInt(f.checkpoints.length);
    const c = f.checkpoints[Number(args?.[0])] as Fixture['checkpoints'][number];
    return { head: c.head, count: BigInt(c.count), baseHead: c.baseHead, baseCount: BigInt(c.baseCount), proofHash: c.proofHash, blockNumber: 100n, timestamp: 1_760_000_000n, publisher: '0x0000000000000000000000000000000000000001' };
  };
  return { readContract } as never;
}

/** Proof blocks as an IPFS gateway / peer would serve them, verified by CID. */
export async function proofStore(skip: number[] = []) {
  const inner = new MemoryBlockstore();
  for (const [i, c] of fixture.checkpoints.entries()) {
    if (skip.includes(i)) continue;
    await inner.put(proofCid(c.proofHash), new TextEncoder().encode((fixture.proofs[i] as { proofJson: string }).proofJson));
  }
  return { inner, store: new VerifyingBlockstore(inner) };
}
