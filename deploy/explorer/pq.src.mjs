// The explorer's crypto bundle, for what Node 22 does not have: the composite ML-DSA-65 + Ed25519 check from the protocol
// (RFC 10073, plan 042), and keccak-256 with secp256k1 recovery for checking who made a block's commit seals (audit
// 2026-12-10, EXP-10); and the OpenTimestamps proof checker (pre-audit fix #19, OTS-1), which evaluates a proof's
// operations and compares its Bitcoin attestations with block headers. Without this bundle the explorer still runs, and
// no stamp reads as checked against Bitcoin. Built reproducibly by `npm run explorer:pq` (deploy/explorer/build-pq.mjs),
// which also checks the result against the hash recorded in pq.mjs.sha256 (EXP-11).
import { keccak_256 } from '@noble/hashes/sha3.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';

export { compositeVerify } from '../../packages/protocol/src/composite.ts';
export { bitcoinDifficultyAnchors, bitcoinDifficultyKnown, bitcoinStampCheck, fetchBitcoinHeader, parseBitcoinHeader, parseBitcoinHeaderSources, parseOtsProof, DEFAULT_BITCOIN_HEADER_SOURCES } from '../../packages/protocol/src/ots.ts';

/** keccak-256 (Ethereum's, not SHA3-256). */
export const keccak256 = (bytes) => keccak_256(bytes);

/** The address that made a 65-byte (r ‖ s ‖ recovery id 0 or 1) secp256k1 signature over a 32-byte digest. */
export function recoverAddress(digest, sig65) {
  if (!(sig65 instanceof Uint8Array) || sig65.length !== 65 || sig65[64] > 1) throw new Error('a 65-byte signature with recovery id 0 or 1');
  const sig = secp256k1.Signature.fromBytes(sig65.subarray(0, 64), 'compact').addRecoveryBit(sig65[64]);
  const pub = sig.recoverPublicKey(digest).toBytes(false);
  return `0x${Buffer.from(keccak_256(pub.subarray(1))).subarray(12).toString('hex')}`;
}
