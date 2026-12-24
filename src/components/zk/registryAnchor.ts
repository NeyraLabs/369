/**
 * Rules of the Base anchor (packages/contracts/contracts/RegistryAnchor.sol), mirrored off-chain so a light client
 * can check an anchored checkpoint list without trusting the RPC that served it. No o1js dependency.
 */

/** A field element (< 2^255) as the bytes32 hex the anchor stores. */
export function fieldToBytes32(f: string | { toString(): string }): `0x${string}` {
  return `0x${BigInt(typeof f === 'string' ? f : f.toString()).toString(16).padStart(64, '0')}`;
}

export interface AnchorRecord {
  head: string; // bytes32 hex
  count: bigint;
  baseHead: string;
  baseCount: bigint;
  proofHash: string;
}

/** Each anchor must extend the previous one (base = previous head/count, genesis for the first) and grow the count. */
export function checkAnchorChain(anchors: readonly AnchorRecord[]): boolean {
  let prevHead: string = fieldToBytes32('0');
  let prevCount = 0n;
  for (const a of anchors) {
    if (a.baseHead.toLowerCase() !== prevHead.toLowerCase() || a.baseCount !== prevCount || a.count <= prevCount) return false;
    if (!/^0x0*[1-9a-f][0-9a-f]*$/i.test(a.proofHash)) return false;
    prevHead = a.head;
    prevCount = a.count;
  }
  return true;
}
