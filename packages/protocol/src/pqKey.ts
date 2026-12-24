/**
 * A Ghost ID's post-quantum key, bound once (plan 042): `pq_key` publishes the composite ML-DSA-65 + Ed25519 public
 * key (RFC 10073, composite.ts) whose Ed25519 half is the Ghost ID itself, signed with that composite key (envelope
 * v2), so the record proves possession of both halves. The origin log appends it and anchors it: a post-quantum
 * signature is worth something later only because its key was bound, publicly and early, before Ed25519 could be
 * forged. First binding per Ghost ID wins and is final; a second is refused (docs/FORMATS.md, run-5 audit PQO-6).
 */
import { base64urlDecode, base64urlEncode } from './crypto.js';
import { COMPOSITE_PUBLIC_KEY, compositeEd25519Public } from './composite.js';
import type { HybridSigner } from './identity.js';
import { publicKeyOf } from './identity.js';
import { pqKeyId, signObjectHybrid, verifyHybrid, type Signed } from './signed.js';

export const PQ_ALG = 'mldsa65-ed25519';
/** How far a binding's own time may differ from the log's clock (as origin claims). */
export const PQ_SKEW_MS = 10 * 60_000;

export interface PqKeyBody {
  readonly [k: string]: string | number;
  readonly v: 1;
  /** COMPSIG-MLDSA65-Ed25519-SHA512 (RFC 10073). */
  readonly alg: typeof PQ_ALG;
  /** base64url of the 1984-byte composite public key: ML-DSA-65 (1952) ‖ Ed25519 (32, the Ghost ID). */
  readonly pk: string;
  readonly at: number;
}
export type PqKeyRecord = Signed<'pq_key', PqKeyBody>;

export async function signPqKey(id: HybridSigner, now = Date.now()): Promise<PqKeyRecord> {
  return signObjectHybrid(id, 'pq_key', { v: 1, alg: PQ_ALG, pk: base64urlEncode(await id.pqPublicKey()), at: Math.floor(now) });
}

/** The composite public key a binding publishes (unchecked: call pqKeyProblem first). */
export const pqKeyOf = (r: PqKeyRecord): Uint8Array => base64urlDecode(r.body.pk);

/**
 * Why a binding is refused, or null. Exact checks: shape, time window, the key's Ed25519 half, the signature. The time
 * window is the log's admission check against `now`; a reader re-checking a stored binding passes the binding's own
 * time (`r.body.at`), as origin.ts does, or every binding older than ten minutes would be refused.
 */
export async function pqKeyProblem(r: unknown, now = Date.now()): Promise<string | null> {
  const shape = await pqKeyShapeProblem(r, now);
  if (shape) return shape;
  const x = r as PqKeyRecord;
  if (!(await verifyHybrid(x, () => base64urlDecode(x.body.pk)))) return 'bad signature';
  return null;
}

/**
 * pqKeyProblem without the signature: every check that costs next to nothing (shape, time, the key's Ed25519 half,
 * pqk). The log spends a network's binding budget only on a record that passes these, so a few unsigned posts from a
 * shared address cannot use up its day (run-5 audit PQO-4).
 */
export async function pqKeyShapeProblem(r: unknown, now = Date.now()): Promise<string | null> {
  const x = r as PqKeyRecord | null;
  if (!x || x.kind !== 'pq_key' || typeof x.signer !== 'string' || typeof x.sig !== 'string' || !x.body) return 'not a post-quantum key record';
  if (x.v !== 2) return 'a key binding is signed with the key it binds (envelope v2)';
  const b = x.body;
  if (b.v !== 1 || b.alg !== PQ_ALG || typeof b.pk !== 'string' || Object.keys(b).length !== 4) return 'unknown key record';
  if (!Number.isSafeInteger(b.at) || Math.abs(now - b.at) > PQ_SKEW_MS) return 'record time is too far from now';
  let key: Uint8Array;
  try { key = base64urlDecode(b.pk); } catch { return 'pk is not base64url'; }
  if (key.length !== COMPOSITE_PUBLIC_KEY) return `pk must be ${COMPOSITE_PUBLIC_KEY} bytes`;
  let ed: Uint8Array;
  try { ed = publicKeyOf(x.signer); } catch { return 'bad signer'; }
  // nobody binds a key to someone else's Ghost ID: the classical half must be the signer's own key
  const half = compositeEd25519Public(key);
  if (half.some((v, i) => v !== ed[i])) return "the key's Ed25519 half is not the signer's Ghost ID";
  if (x.pqk !== await pqKeyId(key)) return 'pqk does not name this key';
  return null;
}
