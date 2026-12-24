/**
 * The signing machinery every signed object shares: canonical JSON, the hash of a value, the signed envelope with its
 * domain tag, and signing and verifying one. Nothing here knows what any kind of object means; the receipt chain and the files that sign
 * their own objects build on it.
 */

import { sha256, toHex } from './cid.js';
import { base64urlDecode, base64urlEncode } from './crypto.js';
import { ghostIdOf, publicKeyOf, verifySignature } from './identity.js';
import type { HybridSigner, Signer } from './identity.js';
import type * as Composite from './composite.js';
// the composite check (ML-DSA) is loaded on first use, never with every signed object (the app's main chunk; plan 042)
const composite = (): Promise<typeof Composite> => import('./composite.js');

const te = new TextEncoder();

export const RECEIPT_DOMAIN = 'drive369/v3/signed/';

export class ReceiptError extends Error {
  override readonly name = 'ReceiptError';
}

// ── canonical bytes ─────────────────────────────────────────────────────────────────────────────────────────────

export type Json = null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json };

/** JSON with sorted keys and no insignificant whitespace. Rejects undefined, NaN, Infinity and non-integers. */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new ReceiptError('canonical JSON allows safe integers only');
    return String(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value as readonly Json[], (v) => canonicalJson(v)).join(',')}]`;
  if (typeof value !== 'object' || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new ReceiptError('canonical JSON allows plain JSON values only');
  }
  const o = value as { readonly [k: string]: Json };
  const keys = Object.keys(o).sort();
  return `{${keys.map((k) => {
    if (o[k] === undefined) throw new ReceiptError(`undefined value at "${k}"`);
    return `${JSON.stringify(k)}:${canonicalJson(o[k])}`;
  }).join(',')}}`;
}

export const hashOf = async (value: Json): Promise<string> => toHex(await sha256(te.encode(canonicalJson(value))));

// ── signed envelope ─────────────────────────────────────────────────────────────────────────────────────────────

export type SignedKind =
  | 'consent_grant' | 'contribution_manifest' | 'model_manifest' | 'compute_job' | 'compute_receipt' | 'receipt_v1'
  | 'eval_plan' | 'eval_report' | 'consent_record' | 'screening_receipt' | 'key_release' | 'experiment_record'
  | 'network_ai_request' | 'network_ai_answer' | 'consent_revocation' | 'receipt_checkpoint' | 'storage_service'
  /** The one-click testnet faucet (faucet.ts): a Ghost ID asks for test tokens for one wallet. */
  | 'faucet_request'
  /** Wise Office card billing (cardPurchase.ts): the buyer's Ghost ID signs what they buy, so a payment is theirs. */
  | 'card_purchase'
  /** Retrieval probes (retrievalProbe.ts): an owner's daily pass and fail counts per storage provider. */
  | 'probe_report'
  /** Storage for people without a node (storageQuota.ts): keep blocks, release them, read one's own usage. */
  | 'storage_put' | 'storage_drop' | 'storage_usage' | 'storage_buy'
  /** Delegated repair (repairTicket.ts): what a delegate needs to rebuild a pin's lost shard while its owner is away. */
  | 'repair_ticket'
  /** Unlinkable storage credits (storageTokens.ts): a Ghost ID asks for blind-signed tokens; an account redeems them. */
  | 'storage_issue' | 'storage_redeem'
  // ── identifiers reserved for products built on the protocol ──────────────────────────────────────────────────
  // Signed object types that name a product. They are wire constants: a signature commits to the type string, so the
  // values never change. Their schemas and checks live in the product code, not here.
  | 'intake_request' | 'intake_stats' | 'point_award' | 'invite_record' | 'claim_wallet' | 'sos_request'
  /** Referrals (referrals.ts): "I opened Ghostdrive through <inviter>'s link", signed by the person who joined. */
  | 'referral_hello'
  /** Short invite codes (inviteCode.ts): "give my Ghost ID its short invite code", signed by that Ghost ID. */
  | 'invite_code_request'
  | 'city_house' | 'city_visit' | 'city_message' | 'city_place' | 'city_intent' | 'city_lease' | 'city_head'
  | 'city_index' | 'city_search' | 'city_search_result' | 'city_search_far' | 'city_reputation' | 'city_digest'
  | 'city_pass' | 'city_pass_request' | 'city_pass_gift' | 'city_pass_redeem' | 'city_invite_join'
  | 'city_job_pay'
  /** The calendar feed for phones (calendarFeed.ts, plan 041): its text posted, and taken down, by its owner. */
  | 'calendar_feed' | 'calendar_feed_revoke'
  | 'neighbour_proof' | 'note_share' | 'note_share_revoke' | 'note_share_opens' | 'secret_link' | 'secret_link_revoke' | 'secret_link_status'
  | 'a2a_link' | 'origin_claim' | 'origin_checkpoint' | 'agent_mandate' | 'member_contact'
  /** Agency credits (creditUse.ts): one use of a metered service, and a request for the signer's own balance. */
  | 'credit_use' | 'credit_balance_request'
  /** A personal address on a hosted domain (mailClaim.ts): the asker's own claim to name@domain. */
  | 'mail_claim'
  /** Seats of a company membership (seatList.ts): the plan holder's signed list of the members it covers. */
  | 'seat_list'
  /** Signing envelopes (envelope.ts): a document sent to sign, and each thing a signer or the sender does with it. */
  | 'envelope' | 'envelope_event' | 'envelope_claim' | 'sign_post' | 'sign_revoke'
  /** The relay mailbox for vault documents (docMailbox.ts): a write of the newest heads and blocks to a slot. */
  | 'mailbox_put'
  /** Group membership a third party can check (groupMember.ts): a member asks, an admin states it, an admin takes it back. */
  | 'group_member_request' | 'group_member' | 'group_member_revoked'
  /** The agent's shift (shift.ts, plan 031): hours of work under a mandate signed with a device key. */
  | 'shift_mandate'
  /** Channels in a group (channels.ts): a message, its author's later edit or deletion, a reaction. */
  | 'channel_message' | 'channel_edit' | 'channel_reaction'
  /** Wise CRM (src/components/crm/changeLog.ts): who wrote which values of a record, entry by entry. */
  | 'crm_change'
  /** A Ghost ID's post-quantum key (pqKey.ts, plan 042): its composite ML-DSA-65 + Ed25519 public key, bound once. */
  | 'pq_key';

export interface Signed<K extends SignedKind, B extends { readonly [k: string]: Json }> {
  readonly kind: K;
  readonly body: B;
  /** Ghost ID of the signer. */
  readonly signer: string;
  /**
   * Absent: base64url Ed25519 signature over `RECEIPT_DOMAIN + kind + "\0" + canonical(body)`.
   * `v: 2`: base64url composite ML-DSA-65 + Ed25519 signature (RFC 10073) over SIGNED_V2_DOMAIN bytes (below).
   */
  readonly sig: string;
  /** Envelope version (docs/FORMATS.md): absent = Ed25519; 2 = composite ML-DSA-65 + Ed25519 (plan 042). */
  readonly v?: 2;
  /** `v: 2` only: SHA-256 (hex) of the signer's composite public key, as its `pq_key` binding publishes it. */
  readonly pqk?: string;
}

const signingBytes = (kind: SignedKind, body: Json): Uint8Array => te.encode(`${RECEIPT_DOMAIN}${kind}\0${canonicalJson(body)}`);

// ── envelope v2: composite ML-DSA-65 + Ed25519 (plan 042) ─────────────────────────────────────────────────────

/**
 * The bytes a `v: 2` envelope signs: `drive369/v3/signed-v2/<kind>\0<pqk>\0<canonical body>`, under the composite
 * context `drive369/v3/signed-v2`. Its own tag puts the envelope version inside the signed bytes (FORMATS rule 3), and
 * `pqk` is signed, so neither the version nor the key can be swapped.
 */
export const SIGNED_V2_DOMAIN = 'drive369/v3/signed-v2/';
const SIGNED_V2_CTX = te.encode('drive369/v3/signed-v2');
const PQK = /^[0-9a-f]{64}$/;
const signingBytesV2 = (kind: SignedKind, pqk: string, body: Json): Uint8Array => te.encode(`${SIGNED_V2_DOMAIN}${kind}\0${pqk}\0${canonicalJson(body)}`);

/** SHA-256 (hex) of a composite public key: the `pqk` that names it. */
export const pqKeyId = async (publicKey: Uint8Array): Promise<string> => toHex(await sha256(publicKey));

export async function signObjectHybrid<K extends SignedKind, B extends { readonly [k: string]: Json }>(
  id: HybridSigner, kind: K, body: B,
): Promise<Signed<K, B>> {
  // the same snapshot signObject takes, before the first await: a caller mutating its object must not change what is signed
  const snapshot = JSON.parse(canonicalJson(body)) as B;
  const pqk = await pqKeyId(await id.pqPublicKey());
  const sig = await id.signComposite(signingBytesV2(kind, pqk, snapshot), SIGNED_V2_CTX);
  return { kind, body: snapshot, signer: id.ghostId, v: 2, pqk, sig: base64urlEncode(sig) };
}

/**
 * Checks a `v: 2` envelope. `keyFor` returns the composite public key the signer bound under `pqk` (its `pq_key`
 * binding), or null when it has none. Valid only when the key hashes to `pqk`, its Ed25519 half is the signer's own
 * Ghost ID key, and both halves of the composite signature hold.
 */
export async function verifyHybrid(
  obj: Signed<SignedKind, { readonly [k: string]: Json }>, keyFor: (signer: string, pqk: string) => Promise<Uint8Array | null> | Uint8Array | null,
): Promise<boolean> {
  try {
    if (obj.v !== 2 || typeof obj.pqk !== 'string' || !PQK.test(obj.pqk) || typeof obj.sig !== 'string') return false;
    const ed = publicKeyOf(obj.signer);
    if (ghostIdOf(ed) !== obj.signer) return false;
    const key = await keyFor(obj.signer, obj.pqk);
    if (!key || await pqKeyId(key) !== obj.pqk) return false;
    const c = await composite();
    const half = c.compositeEd25519Public(key);
    if (half.length !== ed.length || half.some((b, i) => b !== ed[i])) return false;
    return c.compositeVerify(key, signingBytesV2(obj.kind, obj.pqk, obj.body), base64urlDecode(obj.sig), SIGNED_V2_CTX);
  } catch { return false; }
}

/**
 * A cheap first look at a `v: 2` envelope for a log deciding whether to take it: false when its Ed25519 half does not
 * hold under WebCrypto, so junk copied from a public ML-DSA signature is refused without the ML-DSA verification (pure
 * JS, on the caller's thread; run-5 audit PQO-1). True means only "go on to verifyHybrid". For admission only, never
 * for records already stored: WebCrypto checks Ed25519 without the cofactor and the composite check with it, so a
 * signature whose R carries a small-order part passes verifyHybrid but not this, and an entry a log took before must
 * keep loading.
 */
export async function hybridEd25519Plausible(obj: Signed<SignedKind, { readonly [k: string]: Json }>, key: Uint8Array): Promise<boolean> {
  try {
    if (obj.v !== 2 || typeof obj.pqk !== 'string' || typeof obj.sig !== 'string') return false;
    const c = await composite();
    const sig = base64urlDecode(obj.sig);
    if (sig.length !== c.COMPOSITE_SIGNATURE || key.length !== c.COMPOSITE_PUBLIC_KEY) return false;
    const m = c.compositeMessage(signingBytesV2(obj.kind, obj.pqk, obj.body), SIGNED_V2_CTX);
    return !(await ed25519Refuses(c.compositeEd25519Public(key), m, sig.subarray(c.MLDSA65_SIGNATURE)));
  } catch { return true; }
}

/**
 * True when WebCrypto says this Ed25519 signature does not hold. A platform without WebCrypto Ed25519, or a key it will
 * not import, answers false ("cannot tell"), and the composite check decides alone, as before.
 */
async function ed25519Refuses(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  let ok: boolean;
  try {
    const key = await crypto.subtle.importKey('raw', publicKey as BufferSource, { name: 'Ed25519' }, false, ['verify']);
    ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, signature as BufferSource, message as BufferSource);
  } catch { return false; }
  return !ok;
}

export async function signObject<K extends SignedKind, B extends { readonly [k: string]: Json }>(
  id: Signer, kind: K, body: B,
): Promise<Signed<K, B>> {
  // Snapshot the body: the signature commits to these bytes, so a caller mutating its object afterwards
  // must not rewrite the signed object into one that no longer verifies.
  const snapshot = JSON.parse(canonicalJson(body)) as B;
  return { kind, body: snapshot, signer: id.ghostId, sig: base64urlEncode(await id.sign(signingBytes(kind, snapshot))) };
}

/**
 * Where verifyObject checks a signature. Unset (the default, and always in Node and in workers): right here. A page
 * may hand the work to a worker (setSignedCheck) so a burst of signed messages never stalls a frame; the worker runs
 * this same function with no check set, so the answer is the same.
 */
let signedCheck: ((obj: Signed<SignedKind, { readonly [k: string]: Json }>) => Promise<boolean>) | null = null;

/** Sends every verifyObject in this realm to `check` (null: back to checking here). */
export function setSignedCheck(check: ((obj: Signed<SignedKind, { readonly [k: string]: Json }>) => Promise<boolean>) | null): void { signedCheck = check; }

/** Checks a signature here, whatever setSignedCheck says: what a worker answering for the page runs. */
export async function verifyObjectHere(obj: Signed<SignedKind, { readonly [k: string]: Json }>): Promise<boolean> {
  try {
    // an envelope version this check does not know is refused by name, never tried as Ed25519 (FORMATS rule 2);
    // `v: 2` needs the signer's binding: verifyHybrid
    if ((obj as { v?: unknown }).v !== undefined) return false;
    // the signer as ghostIdOf writes it: another spelling of the same key would count as another signer
    const key = publicKeyOf(obj.signer);
    if (ghostIdOf(key) !== obj.signer) return false;
    return await verifySignature(key, signingBytes(obj.kind, obj.body), base64urlDecode(obj.sig));
  } catch { return false; }
}

export async function verifyObject(obj: Signed<SignedKind, { readonly [k: string]: Json }>): Promise<boolean> {
  return signedCheck ? signedCheck(obj).catch(() => false) : verifyObjectHere(obj);
}
