/**
 * RegistryAnchor's read functions and the checkpoint typed data, with no app or browser imports, so the batch and
 * publish scripts (Node) and the app's light client share one definition (plan 044 step 4).
 */
import type { Address, Hex } from 'viem';

export const REGISTRY_ANCHOR_READS = [
  { type: 'function', name: 'vkHash', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'committeeHash', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'checkpointCount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'latestHead', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'latestCount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
  {
    type: 'function', name: 'checkpointAt', stateMutability: 'view', inputs: [{ name: 'index', type: 'uint256' }],
    outputs: [{ type: 'tuple', components: [
      { name: 'head', type: 'bytes32' }, { name: 'count', type: 'uint64' }, { name: 'baseHead', type: 'bytes32' },
      { name: 'baseCount', type: 'uint64' }, { name: 'proofHash', type: 'bytes32' }, { name: 'blockNumber', type: 'uint64' },
      { name: 'timestamp', type: 'uint64' }, { name: 'publisher', type: 'address' },
    ] }],
  },
] as const;

export interface CheckpointArgs { head: Hex; count: bigint; baseHead: Hex; baseCount: bigint; proofHash: Hex }
/** RegistryAnchorV3.digest(): EIP-712 "Ghostdrive RegistryAnchor" version 3 on chain 6290369. */
export function checkpointTypedData(anchor: Address, a: CheckpointArgs) {
  return {
    domain: { name: 'Ghostdrive RegistryAnchor' as const, version: '3' as const, chainId: 6290369, verifyingContract: anchor },
    types: { Checkpoint: [
      { name: 'head', type: 'bytes32' }, { name: 'count', type: 'uint64' }, { name: 'baseHead', type: 'bytes32' },
      { name: 'baseCount', type: 'uint64' }, { name: 'proofHash', type: 'bytes32' },
    ] } as const,
    primaryType: 'Checkpoint' as const,
    message: a,
  };
}

/**
 * The evaluators' checkpoint signatures for one publish: each output must name this anchor and exactly these
 * arguments and recover to a distinct signer of the anchor; at least two. Returns the signatures in order, or throws.
 */
export async function checkpointSignatures(anchor: Address, signers: readonly Address[], a: CheckpointArgs, outputs: readonly { name: string; body: unknown }[]): Promise<Hex[]> {
  const { recoverTypedDataAddress } = await import('viem');
  const td = checkpointTypedData(anchor, a);
  const allowed = new Set(signers.map((s) => s.toLowerCase()));
  const seen = new Set<string>(); const sigs: Hex[] = [];
  for (const o of outputs) {
    const s = o.body as { signature?: Hex; head?: string; count?: string; baseHead?: string; baseCount?: string; proofHash?: string; anchor?: string } | null;
    if (!s || typeof s.signature !== 'string') throw new Error(`${o.name}: not a sign-checkpoint output`);
    const low = (x: unknown) => (typeof x === 'string' ? x.toLowerCase() : '');
    if (low(s.anchor) !== low(anchor) || low(s.head) !== low(a.head) || BigInt(s.count ?? -1) !== a.count || low(s.baseHead) !== low(a.baseHead) || BigInt(s.baseCount ?? -1) !== a.baseCount || low(s.proofHash) !== low(a.proofHash)) throw new Error(`${o.name}: signed other arguments than this checkpoint`);
    let who = '';
    try { who = (await recoverTypedDataAddress({ ...td, signature: s.signature })).toLowerCase(); } catch { who = ''; }
    if (!allowed.has(who)) throw new Error(`${o.name}: not signed by a signer of the anchor`);
    if (seen.has(who)) throw new Error(`${o.name}: the same signer twice`);
    seen.add(who); sigs.push(s.signature);
  }
  if (sigs.length < 2) throw new Error('two evaluator signatures are needed');
  return sigs;
}

/**
 * The first RegistryAnchor kept an endorsement after its publisher was removed (audit REG-9). RegistryAnchorV3 does
 * not: every admin change starts a new endorsement generation and `endorsements` counts only the current one, so on
 * V3 `endorsements` always equals the current publishers' count, and registry-publish.ts no longer asks this (it knew
 * the publishers from a file, so it refused a replaced one). Kept with its test as the record of REG-9. `endorsements` is the anchor's count for this checkpoint, `current` how many of them
 * come from addresses that are publishers now (each recorded publisher, read from the anchor). Null when it may go on;
 * otherwise why not, when its own endorsement would complete the checkpoint only with an endorsement from a removed or
 * unknown publisher.
 */
export function staleEndorsementProblem(o: { endorsements: bigint; current: number; threshold: bigint }): string | null {
  if (o.endorsements <= BigInt(o.current)) return null;
  if (o.endorsements + 1n < o.threshold) return null;
  if (BigInt(o.current) + 1n >= o.threshold) return null;
  const stale = o.endorsements - BigInt(o.current);
  return `${stale === 1n ? 'one endorsement' : `${stale} endorsements`} of this checkpoint come${stale === 1n ? 's' : ''} from an address that is not a publisher now: publishing would anchor it on that. Not sent; run a new batch, so the checkpoint gets endorsements from the current publishers only`;
}
