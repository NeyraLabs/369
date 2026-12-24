/**
 * Composite ML-DSA, RFC 10073 (November 2026), algorithm id-MLDSA65-Ed25519-SHA512: a signature that holds only when
 * both an ML-DSA-65 signature (FIPS 204, post-quantum) and an Ed25519 signature (RFC 8032) hold over the same message
 * representative. Plan 042 step 1; the format rules are docs/FORMATS.md, the known-answer vector is
 * docs/test-vectors/composite-mldsa65-ed25519.json (the RFC's own).
 *
 *   M' = Prefix ‖ Label ‖ len(ctx) ‖ ctx ‖ SHA-512(M)                                   (RFC 10073 §2.2)
 *   sig = ML-DSA-65.Sign(mldsaSK, M', context = Label) ‖ Ed25519.Sign(edSK, M')        (§3.2, §4)
 *
 * Keys and signatures are plain concatenations (§4): public key mldsaPK (1952) ‖ edPK (32) = 1984 bytes; private key
 * the ML-DSA seed (32) ‖ the Ed25519 seed (32) = 64 bytes; signature mldsaSig (3309) ‖ edSig (64) = 3373 bytes.
 * The bytes follow the RFC, and the RFC's vector proves it. One deliberate deviation: the RFC says a component key
 * MUST NOT also be used as a standalone key, and a Ghost ID's Ed25519 key, the composite's classical half, still signs
 * every classical (v-less) object. The RFC's own mitigation for reuse is an application-specific context, and every
 * use here has one (`drive369/v3/signed-v2`); M' always begins "CompositeAlgorithmSignatures2025", while classical
 * signed objects begin "drive369/" and other raw Ed25519 uses carry their own tags ("ghostdrive/…", "ghost-city/…").
 * Identity.sign refuses any message with the composite prefix (run-5 audit PQO-6, PQO-10), so neither kind of Ed25519
 * signature can be taken for the other.
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';

const te = new TextEncoder();
/** "CompositeAlgorithmSignatures2025" (RFC 10073 §2.2). */
const PREFIX = te.encode('CompositeAlgorithmSignatures2025');
/** The algorithm's label (RFC 10073 §6), also the ML-DSA context. */
export const COMPOSITE_LABEL = 'COMPSIG-MLDSA65-Ed25519-SHA512';
const LABEL = te.encode(COMPOSITE_LABEL);

export const MLDSA65_PUBLIC = 1952;
export const MLDSA65_SIGNATURE = 3309;
export const COMPOSITE_PUBLIC_KEY = MLDSA65_PUBLIC + 32;
export const COMPOSITE_PRIVATE_KEY = 64;
export const COMPOSITE_SIGNATURE = MLDSA65_SIGNATURE + 64;

export class CompositeError extends Error {
  override readonly name = 'CompositeError';
}

/** The message representative M' (RFC 10073 §2.2); a context over 255 bytes is an error (§3.2 step 1). */
export function compositeMessage(message: Uint8Array, ctx: Uint8Array = new Uint8Array(0)): Uint8Array {
  if (ctx.length > 255) throw new CompositeError('context longer than 255 bytes');
  const ph = sha512(message);
  const out = new Uint8Array(PREFIX.length + LABEL.length + 1 + ctx.length + ph.length);
  let o = 0;
  out.set(PREFIX, o); o += PREFIX.length;
  out.set(LABEL, o); o += LABEL.length;
  out[o++] = ctx.length;
  out.set(ctx, o); o += ctx.length;
  out.set(ph, o);
  return out;
}

export interface CompositeKeys {
  /** mldsaPK ‖ edPK, 1984 bytes. */
  readonly publicKey: Uint8Array;
  /** ML-DSA seed ‖ Ed25519 seed, 64 bytes (RFC 10073 §4). Keep secret. */
  readonly secretKey: Uint8Array;
}

/** The composite key pair from its 64-byte private key: the ML-DSA seed (32) and the Ed25519 seed (32). */
export function compositeKeysFromSecret(secretKey: Uint8Array): CompositeKeys {
  if (secretKey.length !== COMPOSITE_PRIVATE_KEY) throw new CompositeError(`a composite private key is ${COMPOSITE_PRIVATE_KEY} bytes`);
  const { publicKey: mldsaPK } = ml_dsa65.keygen(secretKey.slice(0, 32));
  const edPK = ed25519.getPublicKey(secretKey.slice(32));
  const publicKey = new Uint8Array(COMPOSITE_PUBLIC_KEY);
  publicKey.set(mldsaPK); publicKey.set(edPK, MLDSA65_PUBLIC);
  return { publicKey, secretKey: secretKey.slice() };
}

/** The Ed25519 half of a composite public key: for a Ghost ID binding, it must be the Ghost ID's own key. */
export function compositeEd25519Public(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== COMPOSITE_PUBLIC_KEY) throw new CompositeError(`a composite public key is ${COMPOSITE_PUBLIC_KEY} bytes`);
  return publicKey.slice(MLDSA65_PUBLIC);
}

/** Composite.Sign (RFC 10073 §3.2). ML-DSA signs hedged (fresh randomness), as FIPS 204 recommends. */
export function compositeSign(secretKey: Uint8Array, message: Uint8Array, ctx?: Uint8Array): Uint8Array {
  if (secretKey.length !== COMPOSITE_PRIVATE_KEY) throw new CompositeError(`a composite private key is ${COMPOSITE_PRIVATE_KEY} bytes`);
  const m = compositeMessage(message, ctx);
  const { secretKey: mldsaSK } = ml_dsa65.keygen(secretKey.slice(0, 32));
  try {
    const mldsaSig = ml_dsa65.sign(m, mldsaSK, { context: LABEL });
    const edSig = ed25519.sign(m, secretKey.slice(32));
    const sig = new Uint8Array(COMPOSITE_SIGNATURE);
    sig.set(mldsaSig); sig.set(edSig, MLDSA65_SIGNATURE);
    return sig;
  } finally { mldsaSK.fill(0); }
}

/**
 * Composite.Sign with the Ed25519 half signed elsewhere: a Ghost ID's Ed25519 key is a non-extractable WebCrypto key
 * (identity.ts), so the composite signs M' with it through `edSign` and holds only the ML-DSA seed. Same bytes as
 * compositeSign (Ed25519 is deterministic).
 */
export async function compositeSignWith(mldsaSeed: Uint8Array, edSign: (m: Uint8Array) => Promise<Uint8Array>, message: Uint8Array, ctx?: Uint8Array): Promise<Uint8Array> {
  if (mldsaSeed.length !== 32) throw new CompositeError('an ML-DSA seed is 32 bytes');
  const m = compositeMessage(message, ctx);
  const { secretKey: mldsaSK } = ml_dsa65.keygen(mldsaSeed);
  try {
    const mldsaSig = ml_dsa65.sign(m, mldsaSK, { context: LABEL });
    const edSig = await edSign(m);
    if (edSig.length !== 64) throw new CompositeError('an Ed25519 signature is 64 bytes');
    const sig = new Uint8Array(COMPOSITE_SIGNATURE);
    sig.set(mldsaSig); sig.set(edSig, MLDSA65_SIGNATURE);
    return sig;
  } finally { mldsaSK.fill(0); }
}

/** The composite public key from an ML-DSA seed and an Ed25519 public key. */
export function compositePublicKey(mldsaSeed: Uint8Array, edPublic: Uint8Array): Uint8Array {
  if (mldsaSeed.length !== 32 || edPublic.length !== 32) throw new CompositeError('a seed and an Ed25519 public key are 32 bytes each');
  const { publicKey: mldsaPK } = ml_dsa65.keygen(mldsaSeed);
  const out = new Uint8Array(COMPOSITE_PUBLIC_KEY);
  out.set(mldsaPK); out.set(edPublic, MLDSA65_PUBLIC);
  return out;
}

/** Composite.Verify (RFC 10073 §3.3): true only when both components verify; malformed input is false. */
export function compositeVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, ctx?: Uint8Array): boolean {
  if (publicKey.length !== COMPOSITE_PUBLIC_KEY || signature.length !== COMPOSITE_SIGNATURE) return false;
  try {
    const m = compositeMessage(message, ctx);
    if (!ml_dsa65.verify(signature.subarray(0, MLDSA65_SIGNATURE), m, publicKey.subarray(0, MLDSA65_PUBLIC), { context: LABEL })) return false;
    // strict RFC 8032 (RFC 10073 encodes Ed25519 "as per section 3 of RFC 8032"): noble defaults to ZIP-215, which
    // accepts small-order keys and non-canonical encodings and would let a crafted key pass on the ML-DSA half alone
    return ed25519.verify(signature.subarray(MLDSA65_SIGNATURE), m, publicKey.subarray(MLDSA65_PUBLIC), { zip215: false });
  } catch { return false; }
}
