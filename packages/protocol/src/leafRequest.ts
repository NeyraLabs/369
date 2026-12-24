/**
 * A leaf a person (a Ghost ID: a node, an agent, a Drive) asks the write gateway to put on DRIVE 369 Network
 * (docs/ledger/WRITE-GATEWAY.md). The gateway submits it to EpochLeaves with its own key, so the chain's `writer` is
 * the gateway; who asked is inside the leaf instead, and their signature is what makes it theirs:
 *
 *   leaf = keccak256(abi.encode(LEAF_TAG, 1, chainId, epochLeaves, kind, ghostIdKey, inner, at, nonce))
 *   sig  = Ed25519 over taggedBytes('leaf', leaf), by the Ghost ID
 *
 * `inner` is the salted commitment of docs/ledger/EPOCH-ANCHORS.md (keccak256(salt ‖ payload hash)): the gateway
 * never sees the salt or the payload, and the random nonce keeps the leaf unguessable even for a known Ghost ID and
 * inner. The person keeps the request (key, inner, at, nonce, sig) with the salt; with the leaf's place on the chain
 * that is their proof: recompute the leaf, check the signature, find the leaf in a Leaf event. The gateway cannot make
 * a leaf for anyone, because it cannot sign for them.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { publicKeyOf, taggedBytes, verifySignature, type Signer } from './identity.js';
import type { Hex32 } from './miningClaims.js';

/** keccak256("drive369/leaf"): the first word of every leaf, so no other 369 hash can be one. */
export const LEAF_TAG: Hex32 = toHex(keccak_256(new TextEncoder().encode('drive369/leaf')));
export const LEAF_VERSION = 1;
/** EpochLeaves kinds (EPOCH-ANCHORS.md): 0x01 Drive notary, 0x02 agent action, 0x03 resource receipt, 0x04 storage proof. */
export const LEAF_KINDS = [1, 2, 3, 4] as const;
export type LeafKind = (typeof LEAF_KINDS)[number];

/** Which chain and which EpochLeaves contract a leaf is for. */
export interface LeafDomain {
  readonly chainId: number | bigint;
  readonly contract: string;
}

/** What a client sends the gateway. Hex fields are 0x-prefixed lowercase; `at` is milliseconds since the epoch. */
export interface LeafRequest {
  readonly v: 1;
  readonly kind: LeafKind;
  /** The Ghost ID's Ed25519 public key. */
  readonly pub: Hex32;
  readonly inner: Hex32;
  readonly at: number;
  readonly nonce: Hex32;
  /** 64-byte Ed25519 signature. */
  readonly sig: `0x${string}`;
}

/**
 * Where a leaf landed: everything a proof needs besides the person's own request and salt. The epoch is the block
 * timestamp's (EPOCH-ANCHORS.md); `treeVersion` is the leaf encoding the epoch tree uses.
 */
export interface LeafReceipt {
  readonly leaf: Hex32;
  readonly status: 'queued' | 'sent' | 'mined';
  readonly kind: LeafKind;
  readonly chainId: number;
  readonly epochLeaves: string;
  readonly writer: string;
  readonly txHash?: Hex32;
  readonly block?: number;
  readonly blockTimestamp?: number;
  readonly logIndex?: number;
  readonly treeVersion: number;
}

export class LeafRequestError extends Error {
  override readonly name = 'LeafRequestError';
}

const HEX32 = /^0x[0-9a-f]{64}$/;
const SIG = /^0x[0-9a-f]{128}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function toHex(b: Uint8Array): Hex32 {
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
}
function fromHex(h: string): Uint8Array {
  return Uint8Array.from((h.slice(2).match(/../g) ?? []).map((x) => parseInt(x, 16)));
}
/** One ABI word: a number or an address left-padded to 32 bytes, as abi.encode lays out a static field. */
function word(v: bigint | string): Uint8Array {
  const n = typeof v === 'bigint' ? v : BigInt(v);
  if (n < 0n || n >= 1n << 256n) throw new LeafRequestError('a word holds 0 to 2^256 - 1');
  return fromHex(`0x${n.toString(16).padStart(64, '0')}`);
}

/** The leaf for these fields; it is what the Ghost ID signs and what goes on the chain. */
export function leafOf(d: LeafDomain, r: Pick<LeafRequest, 'kind' | 'pub' | 'inner' | 'at' | 'nonce'>): Hex32 {
  if (!ADDRESS.test(d.contract)) throw new LeafRequestError('the contract is not an address');
  if (!LEAF_KINDS.includes(r.kind)) throw new LeafRequestError(`unknown kind ${r.kind}`);
  if (!Number.isSafeInteger(r.at) || r.at < 0) throw new LeafRequestError('at is a whole number of milliseconds');
  for (const k of ['pub', 'inner', 'nonce'] as const) if (!HEX32.test(r[k])) throw new LeafRequestError(`${k} is 32 bytes of lowercase hex`);
  const words = [LEAF_TAG, BigInt(LEAF_VERSION), BigInt(d.chainId), d.contract, BigInt(r.kind), r.pub, r.inner, BigInt(r.at), r.nonce].map(word);
  const out = new Uint8Array(32 * words.length);
  words.forEach((w, i) => out.set(w, 32 * i));
  return toHex(keccak_256(out));
}

/** EPOCH-ANCHORS.md's private commitment: keccak256(salt ‖ payloadHash), with a 32-byte salt the person keeps. */
export function saltedCommitment(salt: Uint8Array, payloadHash: Uint8Array): Hex32 {
  if (salt.length !== 32 || payloadHash.length !== 32) throw new LeafRequestError('salt and payload hash are 32 bytes each');
  const b = new Uint8Array(64);
  b.set(salt); b.set(payloadHash, 32);
  return toHex(keccak_256(b));
}

/** Signs a leaf request as `signer`; a fresh random nonce unless one is given (tests). */
export async function signLeafRequest(
  signer: Signer, d: LeafDomain, p: { kind: LeafKind; inner: Hex32; at?: number; nonce?: Hex32 },
): Promise<{ request: LeafRequest; leaf: Hex32 }> {
  const pub = toHex(publicKeyOf(signer.ghostId));
  const nonce = p.nonce ?? toHex(crypto.getRandomValues(new Uint8Array(32)));
  const fields = { kind: p.kind, pub, inner: p.inner.toLowerCase() as Hex32, at: p.at ?? Date.now(), nonce };
  const leaf = leafOf(d, fields);
  const sig = toHex(await signer.sign(taggedBytes('leaf', fromHex(leaf))));
  return { request: { v: 1, ...fields, sig }, leaf };
}

/** The request's shape alone (no signature check): a LeafRequest, or null when anything is off. */
export function parseLeafRequest(raw: unknown): LeafRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const keys = Object.keys(r);
  if (keys.length !== 7 || !['v', 'kind', 'pub', 'inner', 'at', 'nonce', 'sig'].every((k) => keys.includes(k))) return null;
  if (r.v !== 1) return null;
  if (typeof r.kind !== 'number' || !LEAF_KINDS.includes(r.kind as LeafKind)) return null;
  if (typeof r.at !== 'number' || !Number.isSafeInteger(r.at) || r.at < 0) return null;
  for (const k of ['pub', 'inner', 'nonce'] as const) if (typeof r[k] !== 'string' || !HEX32.test(r[k])) return null;
  if (typeof r.sig !== 'string' || !SIG.test(r.sig)) return null;
  return r as unknown as LeafRequest;
}

/** Whether the request's signature is its Ghost ID's over its leaf; returns the leaf when it is. */
export async function verifyLeafRequest(r: LeafRequest, d: LeafDomain): Promise<Hex32 | null> {
  const leaf = leafOf(d, r);
  const ok = await verifySignature(fromHex(r.pub), taggedBytes('leaf', fromHex(leaf)), fromHex(r.sig));
  return ok ? leaf : null;
}
