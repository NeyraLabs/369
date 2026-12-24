/**
 * Ghost ID: the person's public identity on the network, derived from the vault root. One Ed25519 key per vault,
 * so it travels with the recovery words and is the same on every device. The Ghost ID is the public key in
 * lowercase base32 (52 characters, no padding); people share the short form (first 8) and the QR.
 *
 *   identity seed = HKDF(root, "drive369/v3/identity")      → Ed25519 private key (WebCrypto, pkcs8 import)
 *   ghost id      = base32(public key)                      → "k7m2…"  (case-insensitive, QR friendly)
 *   device record = { deviceId, name, peerId?, added } signed by the identity, kept in the vault's identity document
 *   alias         = @name bound to the Ghost ID: reserved locally first, registered on Base (GhostNames.sol) later
 */

const te = new TextEncoder();

import { base32Decode, base32Encode } from './cid.js';
import type * as Composite from './composite.js';
// composite.ts (ML-DSA) is loaded on first post-quantum use, not with every Identity: it is ~5 kB gzipped the app's main
// chunk does not carry (plan 042; .size-limit.mjs)
const composite = (): Promise<typeof Composite> => import('./composite.js');

const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

export class IdentityError extends Error {
  override readonly name = 'IdentityError';
}

// ── Ed25519 through WebCrypto ──────────────────────────────────────────────

/** PKCS#8 prefix for an Ed25519 private key (RFC 8410): the seed follows these 16 bytes. */
const PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const ED = { name: 'Ed25519' } as const;

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export const GHOST_ID_LENGTH = 52;

export function ghostIdOf(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new IdentityError('public key must be 32 bytes');
  return base32Encode(publicKey);
}

export function publicKeyOf(ghostId: string): Uint8Array {
  const id = ghostId.trim().toLowerCase();
  if (id.length !== GHOST_ID_LENGTH) throw new IdentityError('a Ghost ID has 52 characters');
  const key = base32Decode(id);
  if (key.length !== 32) throw new IdentityError('not a Ghost ID');
  return key;
}

/** `k7m2 q3x9 …`: the id in groups of four, for reading aloud or typing. */
export function formatGhostId(ghostId: string): string {
  return ghostId.replace(/(.{4})/g, '$1 ').trim();
}

/** The first eight characters: enough to recognise a contact, never enough to verify one. */
export const shortGhostId = (ghostId: string): string => ghostId.slice(0, 8);

/**
 * Anything that can sign for a Ghost ID: a local Identity, or a role whose key lives on another machine (a policy
 * enforcement point can sign key releases from its own host; the worker never holds that key).
 */
export interface Signer {
  readonly ghostId: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/**
 * A Signer that also signs post-quantum (plan 042): composite ML-DSA-65 + Ed25519 (RFC 10073, composite.ts), whose
 * Ed25519 half is the Ghost ID key itself. `pqPublicKey` is the 1984-byte composite public key a binding publishes.
 */
export interface HybridSigner extends Signer {
  pqPublicKey(): Promise<Uint8Array>;
  signComposite(message: Uint8Array, ctx: Uint8Array): Promise<Uint8Array>;
}

export const isHybridSigner = (s: Signer): s is HybridSigner =>
  typeof (s as Partial<HybridSigner>).signComposite === 'function' && typeof (s as Partial<HybridSigner>).pqPublicKey === 'function';

/** What every composite message representative M' begins with (RFC 10073 §2.2, composite.ts PREFIX; a test keeps them equal). */
export const COMPOSITE_PREFIX = new TextEncoder().encode('CompositeAlgorithmSignatures2025');
const startsWith = (m: Uint8Array, p: Uint8Array): boolean => m.length >= p.length && p.every((b, i) => m[i] === b);

/** The ML-DSA seed of a Ghost ID: derived from its identity seed under its own label, as the X-Wing mailbox key is. */
const MLDSA_SEED_DOMAIN = new TextEncoder().encode('drive369/v3/ghost-mldsa65');

export class Identity implements HybridSigner {
  #pqKey: Uint8Array | null = null;
  /** SHA-256("drive369/v3/ghost-mldsa65" ‖ identity seed): the ML-DSA half of the composite key (plan 042). A true
   *  private field: never enumerated, serialised or cloned with the object (the Ed25519 key is a non-extractable key). */
  readonly #mldsaSeed: Uint8Array;
  private constructor(
    readonly ghostId: string,
    readonly publicKey: Uint8Array,
    private readonly privateKey: CryptoKey,
    mldsaSeed: Uint8Array,
  ) { this.#mldsaSeed = mldsaSeed; }

  /** From the 32-byte identity seed (HKDF output of the vault root). */
  static async fromSeed(seed: Uint8Array): Promise<Identity> {
    if (seed.length !== 32) throw new IdentityError('seed must be 32 bytes');
    const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + 32);
    pkcs8.set(PKCS8_PREFIX); pkcs8.set(seed, PKCS8_PREFIX.length);
    let priv: CryptoKey;
    try {
      priv = await crypto.subtle.importKey('pkcs8', pkcs8 as BufferSource, ED, true, ['sign']);
    } catch (err) {
      throw new IdentityError(`Ed25519 is not available here: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      pkcs8.fill(0);
    }
    const jwk = await crypto.subtle.exportKey('jwk', priv);
    if (!jwk.x) throw new IdentityError('could not derive the public key');
    const pub = b64urlToBytes(jwk.x);
    const sealed = await crypto.subtle.importKey('pkcs8', await crypto.subtle.exportKey('pkcs8', priv), ED, false, ['sign']);
    const input = concatBytes(MLDSA_SEED_DOMAIN, seed);
    let mldsaSeed: Uint8Array;
    try { mldsaSeed = new Uint8Array(await crypto.subtle.digest('SHA-256', input as BufferSource)); } finally { input.fill(0); }
    return new Identity(ghostIdOf(pub), pub, sealed, mldsaSeed);
  }

  /**
   * A raw Ed25519 signature by this Ghost ID. It never signs a composite message representative (bytes beginning
   * "CompositeAlgorithmSignatures2025", RFC 10073): that would be the Ed25519 half of a composite signature, and with it
   * anyone holding their own ML-DSA key could bind that key to this Ghost ID, for good, since the first binding is final
   * (run-5 audit PQO-6, docs/FORMATS.md). Only signComposite makes that half, together with the ML-DSA half.
   */
  async sign(message: Uint8Array): Promise<Uint8Array> {
    if (startsWith(message, COMPOSITE_PREFIX)) throw new IdentityError('a composite message is signed only with signComposite');
    return this.#edSign(message);
  }

  async #edSign(message: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.sign(ED, this.privateKey, message as BufferSource));
  }

  /** The composite public key (ML-DSA-65 ‖ this Ghost ID's Ed25519 key), made once on first use (~8 ms). */
  async pqPublicKey(): Promise<Uint8Array> {
    this.#pqKey ??= (await composite()).compositePublicKey(this.#mldsaSeed, this.publicKey);
    return this.#pqKey.slice();
  }

  async signComposite(message: Uint8Array, ctx: Uint8Array): Promise<Uint8Array> {
    return (await composite()).compositeSignWith(this.#mldsaSeed, (m) => this.#edSign(m), message, ctx);
  }
}

export async function verifySignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', publicKey as BufferSource, ED, false, ['verify']);
    return await crypto.subtle.verify(ED, key, signature as BufferSource, message as BufferSource);
  } catch {
    return false;
  }
}

// ── device records ─────────────────────────────────────────────────────────

export interface DeviceRecord {
  readonly deviceId: string;
  readonly name: string;
  /** libp2p peer id of this device when it was on the swarm. */
  readonly peerId?: string;
  readonly added: number;
  /**
   * The device's own public keys (deviceKeys.ts on the device, private halves never leave it): Ed25519 to sign what
   * this device approves, X25519 to receive keys sealed to it. Base32; absent on devices that cannot hold them.
   */
  readonly signKey?: string;
  readonly boxKey?: string;
  /** base32 Ed25519 signature by the identity over the canonical record. */
  readonly sig: string;
}

/** A record with device keys signs as v2, which covers them; a record without keys keeps v1, so old records verify. */
function canonical(d: Omit<DeviceRecord, 'sig'>): Uint8Array {
  // JSON spells NaN and Infinity as null, so without this a record signed with one verifies with the other.
  if (!Number.isSafeInteger(d.added) || d.added < 0) throw new IdentityError('device record added must be a non-negative integer timestamp');
  if (d.signKey !== undefined || d.boxKey !== undefined) {
    return te.encode(JSON.stringify({ v: 2, deviceId: d.deviceId, name: d.name, peerId: d.peerId ?? null, added: d.added, signKey: d.signKey ?? null, boxKey: d.boxKey ?? null }));
  }
  return te.encode(JSON.stringify({ v: 1, deviceId: d.deviceId, name: d.name, peerId: d.peerId ?? null, added: d.added }));
}

/**
 * Domain-separated bytes for an Ed25519 signature: `drive369/v3/signed/<type>\0` before the payload, so a signature
 * made for one kind of object can never verify as another. Records signed before the tag existed still verify
 * through `verifyTagged`'s legacy path (their JSON shapes are distinct); everything signed now carries the tag.
 */
export function taggedBytes(type: string, payload: Uint8Array): Uint8Array {
  // The tag ends at the NUL, so a type containing one would let two (type, payload) pairs spell the same bytes.
  if (!/^[a-z][a-z0-9-]*$/.test(type)) throw new IdentityError('signed-object type must be lowercase letters, digits and hyphens');
  const tag = te.encode(`drive369/v3/signed/${type}\0`);
  const out = new Uint8Array(tag.length + payload.length);
  out.set(tag); out.set(payload, tag.length);
  return out;
}

/** Verifies a tagged signature, then the untagged legacy form of the same payload. */
export async function verifyTagged(publicKey: Uint8Array, type: string, payload: Uint8Array, sig: Uint8Array): Promise<boolean> {
  let tagged: Uint8Array;
  try { tagged = taggedBytes(type, payload); } catch { return false; }
  if (await verifySignature(publicKey, tagged, sig)) return true;
  return verifySignature(publicKey, payload, sig);
}

/**
 * What a Ghost ID signs to claim an @name in GhostNames: the chain, the contract, the name, the Ghost ID
 * (hex public key) and the wallet that will own the record, under the `ghost-name` tag. Readers verify it against
 * the record's `ghostSig`; the contract only stores it.
 */
export function ghostNameMessage(p: { chainId: number | bigint; contract: string; name: string; ghostIdHex: string; owner: string }): Uint8Array {
  return taggedBytes('ghost-name', te.encode(JSON.stringify({
    v: 1, chainId: p.chainId.toString(), contract: p.contract.toLowerCase(), name: p.name, ghostId: p.ghostIdHex.toLowerCase(), owner: p.owner.toLowerCase(),
  })));
}

export async function signDeviceRecord(id: Identity, d: Omit<DeviceRecord, 'sig'>): Promise<DeviceRecord> {
  return { ...d, sig: base32Encode(await id.sign(taggedBytes('device', canonical(d)))) };
}

export async function verifyDeviceRecord(publicKey: Uint8Array, d: DeviceRecord): Promise<boolean> {
  try {
    const sig = base32Decode(d.sig);
    // a record with device keys is new (v2): only its tagged signature counts; old v1 records keep the legacy path
    if (d.signKey !== undefined || d.boxKey !== undefined) return await verifySignature(publicKey, taggedBytes('device', canonical(d)), sig);
    return await verifyTagged(publicKey, 'device', canonical(d), sig);
  } catch { return false; }
}

// ── aliases ────────────────────────────────────────────────────────────────

export const ALIAS_MIN = 3;
export const ALIAS_MAX = 32;
const ALIAS_RE = /^[a-z][a-z0-9_]{2,31}$/;

/** `@name`: 3–32 characters, lowercase letters, digits and underscore, starting with a letter. */
export function normalizeAlias(input: string): string {
  return input.trim().replace(/^@/, '').toLowerCase();
}

export function aliasError(input: string): string | null {
  const a = normalizeAlias(input);
  if (a.length < ALIAS_MIN) return `at least ${ALIAS_MIN} characters`;
  if (a.length > ALIAS_MAX) return `at most ${ALIAS_MAX} characters`;
  if (!ALIAS_RE.test(a)) return 'letters, digits and _ only, starting with a letter';
  return null;
}

/** Record hash committed on chain: SHA-256 of the alias record (ghost id and the relay hints a sender needs). */
export async function aliasRecordHash(record: { ghostId: string; relays?: readonly string[]; nodePeerIds?: readonly string[] }): Promise<Uint8Array> {
  const canon = JSON.stringify({ v: 1, ghostId: record.ghostId, relays: [...(record.relays ?? [])].sort(), nodePeerIds: [...(record.nodePeerIds ?? [])].sort() });
  return new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(canon)));
}
