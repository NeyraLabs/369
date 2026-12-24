/**
 * The Merkle root over a set of 32-byte hex commitments: what a consent grant names as its object set, what an
 * admitted batch commits to, and what the shadow ledger anchors. Pure hashing, no signing and no I/O.
 */

import { sha256, toHex } from './cid.js';

const te = new TextEncoder();

const hexBytes = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

/**
 * A member the root is defined over: 64 lowercase hex characters. `merkleRoot` hashes what it is given, so a member of
 * another length could be cut or padded into the same node bytes: whoever takes members from outside checks them with
 * this first and refuses the one item (the hash itself stays as it is, or every root anchored so far would change).
 */
export const isMerkleLeaf = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);

/** Binary Merkle root (hex) over 32-byte hex leaves, sorted so order cannot change it. Empty set → hash of nothing. */
export async function merkleRoot(leaves: readonly string[]): Promise<string> {
  if (leaves.length === 0) return toHex(await sha256(te.encode('drive369/v3/merkle/empty')));
  let level = [...leaves].sort();
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i] as string;
      const r = level[i + 1] ?? l;
      next.push(toHex(await sha256(new Uint8Array([...te.encode('drive369/v3/merkle/node'), ...hexBytes(l), ...hexBytes(r)]))));
    }
    level = next;
  }
  return level[0] as string;
}
