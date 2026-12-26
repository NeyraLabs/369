/**
 * Messages between Ghost IDs. A person's mailbox is derived from the vault root (so every device can open what the
 * person receives); the sender seals a message to it and signs the envelope with their Ghost ID key. Relays and nodes
 * carry ciphertext only.
 *
 * v2, post-quantum hybrid (the default): the mailbox key (`boxKey`) is an X-Wing public key, X25519 + ML-KEM-768
 * (draft-connolly-cfrg-xwing-kem, @noble/post-quantum `ml_kem768_x25519`). A message stays private unless BOTH X25519
 * and ML-KEM-768 are broken, so ciphertext recorded today is not opened by a quantum computer later; file
 * capabilities shared in messages are covered too.
 *
 *   (kem, shared) = X-Wing.Encapsulate(recipient boxKey)
 *   key     = HKDF-SHA256(shared, salt "drive369/v3/msg-salt", info "drive369/v3/msg-pq")   → AES-256-GCM
 *   ct      = AES-GCM(key, iv, body JSON, aad = "v2" ‖ to ‖ from ‖ kem ‖ id)
 *   sig     = Ed25519(sender, aad ‖ iv ‖ ct)
 *
 * v1, X25519 only: still opened, and still sent to a 32-byte boxKey (contacts saved before v2).
 *
 *   shared  = X25519(ephemeral, recipient mailbox)
 *   key     = HKDF-SHA256(shared, salt "drive369/v3/msg-salt", info "drive369/v3/msg")   → AES-256-GCM
 *   ct      = AES-GCM(key, iv, body JSON, aad = to ‖ from ‖ eph ‖ id)
 *   sig     = Ed25519(sender, to ‖ from ‖ eph ‖ id ‖ iv ‖ ct)
 *
 * An identity record is what a peer answers when asked who a Ghost ID is: the mailbox key, the alias claim and
 * a timestamp, signed by the Ghost ID key. It is self-authenticating because the Ghost ID is the public key.
 */
import { ml_kem768_x25519 as XWing } from '@noble/post-quantum/hybrid.js';
import { base32Decode, base32Encode, cidFromDigest, sha256 } from './cid.js';
import type { Identity} from './identity.js';
import { IdentityError, publicKeyOf, taggedBytes, verifySignature } from './identity.js';
import { PaddedFormatError, padPayload, paddedWrites, unpadPayload } from './padding.js';

const te = new TextEncoder();
const td = new TextDecoder();
/** Same string as crypto.ts PROTOCOL_DOMAIN; not imported, because crypto.ts imports this module (KeyRing.mailbox). */
const PROTOCOL_DOMAIN = 'drive369/v3';
const X = { name: 'X25519' } as const;
const PKCS8_X25519 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const MSG_SALT = te.encode(`${PROTOCOL_DOMAIN}/msg-salt`);
const MSG_INFO = te.encode(`${PROTOCOL_DOMAIN}/msg`);
const MSG_INFO_PQ = te.encode(`${PROTOCOL_DOMAIN}/msg-pq`);
/** Its own key label: a v3 key never opens a v2 envelope's bytes, nor the other way round. */
const MSG_INFO_PQ_V3 = te.encode(`${PROTOCOL_DOMAIN}/msg-pq-sealed-sender`);
const XWING_SEED_DOMAIN = te.encode(`${PROTOCOL_DOMAIN}/mailbox-xwing`);
/** Bytes of an X-Wing public key (boxKey v2) and ciphertext. */
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;
const X25519_KEY_BYTES = 32;
export const MAX_MESSAGE_BYTES = 64 * 1024;
const MSG_TAG_BYTES = 16;
/** A padded message never grows past this (the 64 KiB bucket plus room for the padding marker). */
const MAX_SEALED_MESSAGE = MAX_MESSAGE_BYTES + 64;

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function importX25519Private(seed: Uint8Array): Promise<{ priv: CryptoKey; pub: Uint8Array }> {
  const pkcs8 = concat(PKCS8_X25519, seed);
  try {
    const priv = await crypto.subtle.importKey('pkcs8', pkcs8 as BufferSource, X, true, ['deriveBits']);
    const jwk = await crypto.subtle.exportKey('jwk', priv);
    if (!jwk.x) throw new Error('no public key');
    const sealed = await crypto.subtle.importKey('pkcs8', await crypto.subtle.exportKey('pkcs8', priv), X, false, ['deriveBits']);
    return { priv: sealed, pub: b64urlToBytes(jwk.x) };
  } catch (err) {
    throw new IdentityError(`X25519 is not available here: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    pkcs8.fill(0);
  }
}

async function messageKey(priv: CryptoKey, peerPublic: Uint8Array): Promise<CryptoKey> {
  const pub = await crypto.subtle.importKey('raw', peerPublic as BufferSource, X, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: pub }, priv, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: MSG_SALT as BufferSource, info: MSG_INFO as BufferSource }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function aesFromShared(shared: Uint8Array, info: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', shared as BufferSource, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: MSG_SALT as BufferSource, info: info as BufferSource }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/**
 * The mailbox of a vault: derived from the root, so every device of the person can open their mail. It holds an
 * X-Wing key pair (v2, what `boxKey` advertises) and the X25519 key pair of v1 (to open older messages).
 */
export class Mailbox {
  private constructor(
    private readonly publicKeyBytes: Uint8Array,
    private readonly priv: CryptoKey,
    private readonly pqPublicKeyBytes: Uint8Array,
    private readonly pqSecret: Uint8Array,
  ) {}

  /** X25519 public key (v1), a copy: mutating it cannot change the key this mailbox advertises. */
  get publicKey(): Uint8Array { return this.publicKeyBytes.slice(); }

  /** X-Wing public key (v2), a copy: mutating it cannot change the key this mailbox advertises. */
  get pqPublicKey(): Uint8Array { return this.pqPublicKeyBytes.slice(); }

  static async fromSeed(seed: Uint8Array): Promise<Mailbox> {
    if (seed.length !== 32) throw new IdentityError('seed must be 32 bytes');
    const { priv, pub } = await importX25519Private(seed);
    const pqSeed = await sha256(concat(XWING_SEED_DOMAIN, seed));
    const { publicKey, secretKey } = XWing.keygen(pqSeed);
    pqSeed.fill(0);
    return new Mailbox(pub, priv, publicKey, secretKey);
  }

  /** base32 of the X-Wing public key, as carried in identity records, message bodies and contact cards. */
  get boxKey(): string { return base32Encode(this.pqPublicKeyBytes); }

  /** base32 of the v1 X25519 key: for peers that cannot read v2 yet. */
  get legacyBoxKey(): string { return base32Encode(this.publicKeyBytes); }

  /** @internal */
  key(ephemeralPublic: Uint8Array): Promise<CryptoKey> { return messageKey(this.priv, ephemeralPublic); }

  /** @internal the key of a sealed-sender envelope (v3): its own label, never a v2 key */
  sealedKey(kemCiphertext: Uint8Array): Promise<CryptoKey> {
    return aesFromShared(XWing.decapsulate(kemCiphertext, this.pqSecret), MSG_INFO_PQ_V3);
  }

  /** @internal */
  pqKey(kemCiphertext: Uint8Array): Promise<CryptoKey> {
    return aesFromShared(XWing.decapsulate(kemCiphertext, this.pqSecret), MSG_INFO_PQ);
  }
}

/** Which envelope version a boxKey takes: 2 for an X-Wing key, 1 for an X25519 key; throws otherwise. */
export function boxKeyVersion(boxKey: string): 1 | 2 {
  const n = base32Decode(boxKey).length;
  if (n === XWING_PUBLIC_KEY_BYTES) return 2;
  if (n === X25519_KEY_BYTES) return 1;
  throw new IdentityError(`a mailbox key is ${XWING_PUBLIC_KEY_BYTES} (X-Wing) or ${X25519_KEY_BYTES} (X25519) bytes, not ${n}`);
}

// ── identity records ───────────────────────────────────────────────────────

export interface IdentityRecord {
  readonly v: 1;
  readonly ghostId: string;
  /** base32 X25519 public key of the mailbox. */
  readonly boxKey: string;
  readonly alias?: string;
  /** Multiaddrs or peer ids where this person's node or devices can be reached (hints, not proof). */
  readonly reach?: readonly string[];
  readonly at: number;
  readonly sig: string;
  /**
   * What this mailbox also understands, signed apart from the record (`extSig`, tag `identity-ext`) so readers from
   * before it verify the record as they always did and ignore it. `seal` lists the envelope versions it opens beyond
   * 1 and 2 (3: sealed sender). A sender trusts it only when `extSig` verifies under the Ghost ID's own key.
   */
  readonly ext?: { readonly v: 1; readonly seal: readonly number[]; readonly at: number };
  readonly extSig?: string;
}

/** The extension's signed bytes: bound to the mailbox key and the record's time, so it cannot ride on another record. */
const extBytes = (r: Pick<IdentityRecord, 'ghostId' | 'boxKey' | 'at'>, ext: NonNullable<IdentityRecord['ext']>): Uint8Array =>
  taggedBytes('identity-ext', te.encode(JSON.stringify({ v: 1, ghostId: r.ghostId.toLowerCase(), boxKey: r.boxKey, recordAt: r.at, seal: [...ext.seal], at: ext.at })));

/**
 * Whether this record (its own signature checked here too) says its mailbox opens sealed-sender envelopes (v3). The
 * flag is the word of the device that signed this record; another device of the same Ghost ID may run older software.
 */
export async function acceptsSealedSender(r: IdentityRecord): Promise<boolean> {
  try {
    if (!r.ext || r.ext.v !== 1 || !Array.isArray(r.ext.seal) || !r.ext.seal.includes(3) || typeof r.extSig !== 'string') return false;
    if (boxKeyVersion(r.boxKey) !== 2) return false; // sealed sender rides on the post-quantum key only
    if (!(await verifyIdentityRecord(r))) return false;
    return await verifySignature(publicKeyOf(r.ghostId), extBytes(r, r.ext), base32Decode(r.extSig));
  } catch { return false; }
}

/**
 * Whether senders seal new messages as v3 yet. Off until the nodes and desktop builds that open v3 are out: a Ghost ID's
 * devices update one by one, and an older one refuses v3 without a signed answer (so the outbox could not tell a refusal
 * from an absence). Receivers open v3 now. GHOSTDRIVE_SEALED_SENDER=1 turns sending on for a node or a test.
 */
export const sealedSenderSending = ((): boolean => {
  try { return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.GHOSTDRIVE_SEALED_SENDER === '1'; } catch { return false; }
})();

function recordBytes(r: Omit<IdentityRecord, 'sig'>): Uint8Array {
  return te.encode(JSON.stringify({ v: 1, ghostId: r.ghostId, boxKey: r.boxKey, alias: r.alias ?? null, reach: [...(r.reach ?? [])], at: r.at }));
}

export async function signIdentityRecord(id: Identity, mailbox: Mailbox, extra: { alias?: string; reach?: readonly string[]; at?: number } = {}): Promise<IdentityRecord> {
  const body: Omit<IdentityRecord, 'sig' | 'ext' | 'extSig'> = {
    v: 1, ghostId: id.ghostId, boxKey: mailbox.boxKey, at: extra.at ?? Date.now(),
    ...(extra.alias ? { alias: extra.alias } : {}), ...(extra.reach && extra.reach.length > 0 ? { reach: [...extra.reach] } : {}),
  };
  const sig = base32Encode(await id.sign(recordBytes(body)));
  // a post-quantum mailbox says it opens sealed-sender envelopes, signed apart so older readers are unaffected
  if (boxKeyVersion(mailbox.boxKey) !== 2) return { ...body, sig };
  const ext = { v: 1 as const, seal: [3], at: body.at };
  return { ...body, sig, ext, extSig: base32Encode(await id.sign(extBytes(body, ext))) };
}

/** True when the record is signed by the key the Ghost ID names. */
export async function verifyIdentityRecord(r: IdentityRecord): Promise<boolean> {
  try {
    if (r.v !== 1 || typeof r.ghostId !== 'string' || typeof r.boxKey !== 'string' || typeof r.sig !== 'string') return false;
    boxKeyVersion(r.boxKey);
    return await verifySignature(publicKeyOf(r.ghostId), recordBytes(r), base32Decode(r.sig));
  } catch { return false; }
}

// ── no downgrade to a key without the post-quantum layer ───────────────────

/**
 * How recent a record with a v1 mailbox key (X25519 only, no ML-KEM) must be to be taken (plans/055 M4). Every app since
 * 16 Oct 2026 publishes an X-Wing key and signs its record anew when asked, so a v1 record signed long ago is either
 * from someone who updated since, replayed to make a first-contact sender seal without the post-quantum layer
 * ("harvest now, decrypt later"), or from someone whose device has been off for that long. Someone still on an old app
 * signs a fresh v1 record whenever they are online, and that one is taken.
 */
export const V1_RECORD_FRESH_MS = 7 * 24 * 60 * 60_000;

/** True for a record whose mailbox key is v1 and whose signature is older than V1_RECORD_FRESH_MS. */
export function staleV1Record(r: Pick<IdentityRecord, 'boxKey' | 'at'>, now = Date.now()): boolean {
  let v: 1 | 2;
  try { v = boxKeyVersion(r.boxKey); } catch { return false; }
  return v === 1 && !(typeof r.at === 'number' && Number.isFinite(r.at) && now - r.at <= V1_RECORD_FRESH_MS);
}

// ── no going back to an older record ───────────────────────────────────────

/**
 * What a client keeps of the newest identity record it has seen for a Ghost ID: its time, and a mark of what it said
 * (the mailbox key and the envelope versions it opens). A signed record verifies for ever, so without this anyone
 * holding an old one (an earlier mailbox key, or one from before the mailbox opened sealed-sender envelopes) could
 * hand it over as today's.
 */
export interface SeenIdentity { readonly at: number; readonly mark: string }

/**
 * How far behind the newest record seen another one may be and still count. Every device of a Ghost ID signs its own
 * record with its own clock when asked, so two honest devices are never in exact order; a replayed record is older
 * than this by days.
 */
export const IDENTITY_CLOCK_SLACK_MS = 10 * 60_000;

/**
 * A short mark of what a record says that a sender acts on: the mailbox key, and whether it opens sealed-sender
 * envelopes. The second is read the way a sender reads it (acceptsSealedSender, the extension's own signature
 * checked): the extension sits outside the record's signed bytes, so its bare presence is anyone's to add.
 */
export async function identityMark(r: IdentityRecord): Promise<string> {
  return base32Encode(await sha256(te.encode(`${r.boxKey}|${(await acceptsSealedSender(r)) ? '3' : ''}`))).slice(0, 26);
}

/**
 * True when `r` must not be taken: it is older than the newest record seen for this Ghost ID (by more than the clock
 * slack) and says something else. An older record that says the same is the same statement and does no harm (a second
 * device with a slow clock); a newer one that says something else is the Ghost ID changing its mind, which is its right.
 */
export async function identityRolledBack(seen: SeenIdentity | undefined, r: IdentityRecord): Promise<boolean> {
  if (!seen || typeof r.at !== 'number' || !Number.isFinite(r.at)) return !!seen;
  return r.at < seen.at - IDENTITY_CLOCK_SLACK_MS && (await identityMark(r)) !== seen.mark;
}

/**
 * What to keep after taking `r` (one that identityRolledBack let through): the newer of the two. A record dated ahead
 * of this clock counts as of now, so one device with a wrong clock cannot shut the others out.
 */
export async function seenIdentityAfter(seen: SeenIdentity | undefined, r: IdentityRecord, now = Date.now()): Promise<SeenIdentity> {
  const at = Math.min(r.at, now);
  return seen && seen.at > at ? seen : { at, mark: await identityMark(r) };
}

/** The DHT rendezvous for a Ghost ID: whoever can receive for it provides this CID. Public, deterministic. */
export async function identityCid(ghostId: string): Promise<string> {
  return cidFromDigest(await sha256(te.encode(`${PROTOCOL_DOMAIN}/identity-rendezvous/${ghostId.toLowerCase()}`)));
}

// ── envelopes ──────────────────────────────────────────────────────────────

export interface MessageBody {
  readonly text: string;
  readonly at: number;
  /** The sender's mailbox key and alias claim, so the recipient can reply without a lookup. */
  readonly boxKey: string;
  readonly alias?: string;
  /** Read capability of a file in the sender's vault shared with this message. */
  readonly cap?: string;
  /** An invite to a group: its id, name and root. Only the addressee's mailbox can open it. */
  readonly group?: { readonly id: string; readonly name: string; readonly root: string };
  // ── identifiers reserved for products built on the protocol ──────────────────────────────────────────────────
  /**
   * A product's exchange between two agents (a request to countersign, the countersigned reply). Opaque here: the product
   * checks every field and every signature in it before anything counts. The field name is a wire constant.
   */
  readonly city?: { readonly kind: string; readonly [k: string]: unknown };
  /**
   * A product's item share with this Ghost ID, or taking a share back. Typed here, but a stranger's
   * input all the same: the product reads it only through its own parser, and saves nothing without the person's yes.
   * The field name is a wire constant.
   */
  readonly pass?:
    | { readonly v: 1; readonly kind: 'share'; readonly shareId: string; readonly item: unknown; readonly expires?: number }
    | { readonly v: 1; readonly kind: 'revoke'; readonly shareId: string };
  /**
   * A Ghost Mail letter (mail.ts): subject, thread and the rest of its fields; `text` is its body. Opaque here: the
   * product rebuilds it with parseMailLetter before anything is kept. The field name is a wire constant.
   */
  readonly mail?: { readonly v: 1; readonly [k: string]: unknown };
  /**
   * A request to join a group through a one-time link (joinLinks.ts): its id and the link's token. Checked by the
   * owner's app against the token's hash it kept; anything else is ignored. The field name is a wire constant.
   */
  readonly join?: { readonly v: 1; readonly group: string; readonly token: string };
  /**
   * Written by an AI agent, not typed by a person: who runs it ("test agent run by the Drive 369 team").
   * The sender says so about itself, so it only ever sorts a conversation apart (Agents), never grants anything. The
   * field name is a wire constant.
   */
  readonly agent?: { readonly v: 1; readonly by: string };
  /**
   * A request to sign a document (envelope.ts): the addressee's own signer link (its fragment: envelope id, key, their
   * slot's token), the title and deadline to show. A stranger's input all the same: the product opens the envelope it
   * names and keeps the request only when the envelope is signed by this message's sender and names the addressee's
   * Ghost ID in that slot. The field name is a wire constant.
   */
  readonly sign?: { readonly v: 1; readonly kind: 'request'; readonly link: string; readonly title?: string; readonly expires?: number };
  /**
   * A calendar invitation, its cancel, or a guest's answer (the product's calendar invites, plan 041 phase 2): `kind`
   * 'invite' | 'cancel' | 'reply', the event's `uid` and `seq`, and for an invite the event's fields. Opaque here: a
   * stranger's input, rebuilt by the product's own parser before anything is kept. The field name is a wire constant.
   */
  readonly cal?: { readonly v: 1; readonly kind: string; readonly [k: string]: unknown };
  // ── end of the identifiers reserved for products built on the protocol ─────────────────────────────────────────
}

interface EnvelopeBase {
  /** Random id (base32, 16 bytes), also the AAD binding. */
  readonly id: string;
  readonly to: string;
  readonly from: string;
  readonly iv: string;
  readonly ct: string;
  readonly sig: string;
}
export interface EnvelopeV1 extends EnvelopeBase {
  readonly v: 1;
  /** base32 ephemeral X25519 public key. */
  readonly eph: string;
}
export interface EnvelopeV2 extends EnvelopeBase {
  readonly v: 2;
  /** base32 X-Wing ciphertext. */
  readonly kem: string;
}
/**
 * Sealed sender: only the addressee, the id, the X-Wing ciphertext and the sealed bytes are outside. The sender, their
 * signature and the body are inside, so a carrier (any peer that offers to receive for the addressee) learns who is
 * written to, not by whom. The addressee's mailbox opens it and checks the sender's signature before keeping it.
 */
export interface EnvelopeV3 {
  readonly v: 3;
  readonly id: string;
  readonly to: string;
  readonly kem: string;
  readonly iv: string;
  readonly ct: string;
}
export type Envelope = EnvelopeV1 | EnvelopeV2 | EnvelopeV3;
/** The sender of an envelope when it is outside (v1, v2); a sealed-sender envelope (v3) shows none until opened. */
export const envelopeSender = (e: Envelope): string | null => (e.v === 3 ? null : e.from);

const GHOST_ID_FORMAT = /^[a-z2-7]{52}$/;
const BASE32 = /^[a-z2-7]+$/;

type Head = { v: 1; to: string; from: string; eph: string; id: string } | { v: 2; to: string; from: string; kem: string; id: string };
const aad = (e: Head): Uint8Array => te.encode(e.v === 2 ? `v2|${e.to}|${e.from}|${e.kem}|${e.id}` : `${e.to}|${e.from}|${e.eph}|${e.id}`);
const signed = (e: Head & { iv: string; ct: string }): Uint8Array => concat(aad(e), base32Decode(e.iv), base32Decode(e.ct));

export interface Recipient { readonly ghostId: string; readonly boxKey: string }

const V3_AAD = (e: Pick<EnvelopeV3, 'to' | 'kem' | 'id'>): Uint8Array => te.encode(`v3|${e.to}|${e.kem}|${e.id}`);
/** What the sender signs inside a sealed-sender envelope: the addressee, the KEM ciphertext, the id and the body. */
const v3Signed = async (e: Pick<EnvelopeV3, 'to' | 'kem' | 'id'>, body: Uint8Array): Promise<Uint8Array> =>
  taggedBytes('sealed-sender', concat(V3_AAD(e), te.encode('|'), await sha256(body)));
/** Room inside a v3 envelope for the sender line ({from, sig} and a newline) ahead of the body. */
const V3_OVERHEAD = 1024;
const V3_PLAIN_MAX = MAX_SEALED_MESSAGE + V3_OVERHEAD;

/**
 * Seals to `to.boxKey`: hybrid post-quantum (v2) for an X-Wing key, X25519 (v1) for an older 32-byte key; with
 * `sealedSender` (only for an X-Wing key whose record says it opens v3: acceptsSealedSender), a v3 envelope that keeps
 * the sender inside.
 */
export async function sealMessage(sender: Identity, senderMailbox: Mailbox, to: Recipient, body: Omit<MessageBody, 'boxKey'> & { boxKey?: string }, opts: { pad?: boolean; sealedSender?: boolean } = {}): Promise<Envelope> {
  const json = te.encode(JSON.stringify({ ...body, boxKey: body.boxKey ?? senderMailbox.boxKey }));
  if (json.length > MAX_MESSAGE_BYTES) throw new IdentityError(`message over ${MAX_MESSAGE_BYTES} bytes`);
  // a Ghost ID typed in its groups of four (formatGhostId) names the same person: the envelope carries the one spelling
  const recipient = to.ghostId.replace(/\s+/g, '').toLowerCase();
  if (opts.sealedSender && boxKeyVersion(to.boxKey) === 2) {
    const id = base32Encode(crypto.getRandomValues(new Uint8Array(16)));
    const { cipherText, sharedSecret } = XWing.encapsulate(base32Decode(to.boxKey));
    const key = await aesFromShared(sharedSecret, MSG_INFO_PQ_V3);
    sharedSecret.fill(0);
    const head = { to: recipient, kem: base32Encode(cipherText), id };
    // the sender line, a newline, then the body's own bytes (not re-quoted inside more JSON: its size stays its size)
    const line = te.encode(`${JSON.stringify({ from: sender.ghostId, sig: base32Encode(await sender.sign(await v3Signed(head, json))) })}\n`);
    const inner = concat(line, json);
    // always padded: the length of a sealed-sender envelope says only its bucket
    const plain = padPayload(inner, MSG_TAG_BYTES, V3_PLAIN_MAX);
    if (plain.length + MSG_TAG_BYTES > V3_PLAIN_MAX) throw new IdentityError(`message over ${MAX_MESSAGE_BYTES} bytes`);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: V3_AAD(head) as BufferSource }, key, plain as BufferSource));
    return { v: 3, id, to: head.to, kem: head.kem, iv: base32Encode(iv), ct: base32Encode(ct) };
  }
  // the length a relay sees is one size bucket (padding.ts); the 16-byte tag is the only overhead in `ct`
  const plain = (opts.pad ?? paddedWrites.mail) ? padPayload(json, MSG_TAG_BYTES, MAX_SEALED_MESSAGE) : json;
  const id = base32Encode(crypto.getRandomValues(new Uint8Array(16)));
  if (boxKeyVersion(to.boxKey) === 2) {
    const { cipherText, sharedSecret } = XWing.encapsulate(base32Decode(to.boxKey));
    const key = await aesFromShared(sharedSecret, MSG_INFO_PQ);
    sharedSecret.fill(0);
    const head = { v: 2 as const, id, to: recipient, from: sender.ghostId, kem: base32Encode(cipherText) };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(head) as BufferSource }, key, plain as BufferSource));
    const partial = { ...head, iv: base32Encode(iv), ct: base32Encode(ct) };
    return { ...partial, sig: base32Encode(await sender.sign(signed(partial))) };
  }
  const seed = crypto.getRandomValues(new Uint8Array(32));
  let eph: { priv: CryptoKey; pub: Uint8Array };
  try { eph = await importX25519Private(seed); } finally { seed.fill(0); }
  const key = await messageKey(eph.priv, base32Decode(to.boxKey));
  const head = { v: 1 as const, id, to: recipient, from: sender.ghostId, eph: base32Encode(eph.pub) };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(head) as BufferSource }, key, plain as BufferSource));
  const partial = { ...head, iv: base32Encode(iv), ct: base32Encode(ct) };
  return { ...partial, sig: base32Encode(await sender.sign(signed(partial))) };
}

/**
 * Checks the sender's signature; says nothing about whether we can open it. A sealed-sender envelope (v3) has none
 * outside: this checks its shape only, and its sender is checked when the addressee opens it (openMessage).
 */
export async function verifyEnvelope(e: Envelope): Promise<boolean> {
  try {
    if (e.v === 3) {
      for (const k of ['id', 'to', 'kem', 'iv', 'ct'] as const) if (typeof e[k] !== 'string') return false;
      if (!GHOST_ID_FORMAT.test(e.to) || !BASE32.test(e.id) || base32Decode(e.id).length !== 16) return false;
      if (!BASE32.test(e.kem) || base32Decode(e.kem).length !== XWING_CIPHERTEXT_BYTES) return false;
      if (!BASE32.test(e.iv) || base32Decode(e.iv).length !== 12) return false;
      return BASE32.test(e.ct) && e.ct.length <= Math.ceil((V3_PLAIN_MAX * 8) / 5);
    }
    if (e.v !== 1 && e.v !== 2) return false;
    for (const k of ['id', 'to', 'from', 'iv', 'ct', 'sig'] as const) if (typeof e[k] !== 'string') return false;
    if (e.v === 1 ? typeof e.eph !== 'string' : typeof e.kem !== 'string' || base32Decode(e.kem).length !== XWING_CIPHERTEXT_BYTES) return false;
    // every field of the signed bytes in its one spelling and length: the `|`-joined head and the iv/ct bytes then
    // split one way only, so a carrier cannot re-cut a signed envelope into variants that verify
    if (!GHOST_ID_FORMAT.test(e.to) || !GHOST_ID_FORMAT.test(e.from) || !BASE32.test(e.id) || base32Decode(e.id).length !== 16) return false;
    if (!BASE32.test(e.iv) || base32Decode(e.iv).length !== 12) return false;
    if (e.v === 1 && (!BASE32.test(e.eph) || base32Decode(e.eph).length !== 32)) return false;
    if (e.ct.length > MAX_MESSAGE_BYTES * 2) return false;
    // the ciphertext and the signature too: the decoder reads capitals as the same bytes, so "Abc…" verified as
    // "abc…" did (found by a test that failed one run in thirty-two)
    if (!BASE32.test(e.ct) || !BASE32.test(e.sig)) return false;
    return await verifySignature(publicKeyOf(e.from), signed(e), base32Decode(e.sig));
  } catch { return false; }
}

export interface OpenedMessage {
  readonly from: string;
  readonly id: string;
  readonly body: MessageBody;
  /** True when the envelope was hybrid post-quantum (v2). */
  readonly pq: boolean;
}

/** Opens an envelope addressed to this mailbox. Throws when it is not for us, forged or unreadable. */
export async function openMessage(e: Envelope, me: { ghostId: string; mailbox: Mailbox }): Promise<OpenedMessage> {
  if (!e || typeof e !== 'object' || typeof e.to !== 'string') throw new IdentityError('not an envelope');
  if (e.to.toLowerCase() !== me.ghostId.toLowerCase()) throw new IdentityError('not addressed to this Ghost ID');
  if (!(await verifyEnvelope(e))) throw new IdentityError('envelope signature does not verify');
  if (e.v === 3) return openSealedSender(e, me.mailbox);
  let key: CryptoKey;
  try {
    key = e.v === 2 ? await me.mailbox.pqKey(base32Decode(e.kem)) : await me.mailbox.key(base32Decode(e.eph));
  } catch { throw new IdentityError('could not open the message (wrong mailbox or damaged)'); }
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base32Decode(e.iv) as BufferSource, additionalData: aad(e) as BufferSource }, key, base32Decode(e.ct) as BufferSource);
  } catch { throw new IdentityError('could not open the message (wrong mailbox or damaged)'); }
  let payload: Uint8Array;
  try { payload = unpadPayload(new Uint8Array(plain)); } catch (err) {
    if (err instanceof PaddedFormatError) throw new IdentityError('could not open the message (bad padding)');
    throw err;
  }
  // a sender signs and seals whatever it likes: the body is read as carefully as anything else from outside
  let body: MessageBody | null;
  try { body = JSON.parse(td.decode(payload)) as MessageBody | null; } catch { throw new IdentityError('malformed message body'); }
  if (!body || typeof body !== 'object' || typeof body.text !== 'string' || typeof body.at !== 'number' || typeof body.boxKey !== 'string') throw new IdentityError('malformed message body');
  return { from: e.from, id: e.id, body: typedBody(body), pq: e.v === 2 };
}

/**
 * The body with its plain optional fields of the type they are named with: an `alias` or `cap` of any other type is left
 * out (the message itself still counts). A sender's wrong type must never make every reader throw on it again and again.
 */
function typedBody(body: MessageBody): MessageBody {
  const b = body as unknown as Record<string, unknown>;
  if (b.alias === undefined || typeof b.alias === 'string') { if (b.cap === undefined || typeof b.cap === 'string') return body; }
  const { alias, cap, ...rest } = b;
  return { ...rest, ...(typeof alias === 'string' ? { alias } : {}), ...(typeof cap === 'string' ? { cap } : {}) } as unknown as MessageBody;
}

/** Opens a sealed-sender envelope and checks the sender's signature inside it. */
async function openSealedSender(e: EnvelopeV3, mailbox: Mailbox): Promise<OpenedMessage> {
  let plain: ArrayBuffer;
  try {
    const key = await mailbox.sealedKey(base32Decode(e.kem));
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base32Decode(e.iv) as BufferSource, additionalData: V3_AAD(e) as BufferSource }, key, base32Decode(e.ct) as BufferSource);
  } catch { throw new IdentityError('could not open the message (wrong mailbox or damaged)'); }
  let head: { from?: unknown; sig?: unknown };
  let bodyBytes: Uint8Array;
  try {
    const payload = unpadPayload(new Uint8Array(plain));
    const nl = payload.indexOf(0x0a);
    if (nl < 0) throw new Error('no sender line');
    head = JSON.parse(td.decode(payload.subarray(0, nl))) as typeof head;
    bodyBytes = payload.subarray(nl + 1);
  } catch { throw new IdentityError('could not open the message (malformed)'); }
  if (typeof head.from !== 'string' || !GHOST_ID_FORMAT.test(head.from) || typeof head.sig !== 'string') throw new IdentityError('malformed sealed-sender message');
  if (!(await verifySignature(publicKeyOf(head.from), await v3Signed(e, bodyBytes), base32Decode(head.sig)))) throw new IdentityError('the sender\'s signature inside does not verify');
  let body: MessageBody | null;
  try { body = JSON.parse(td.decode(bodyBytes)) as MessageBody | null; } catch { throw new IdentityError('malformed message body'); }
  if (!body || typeof body !== 'object' || typeof body.text !== 'string' || typeof body.at !== 'number' || typeof body.boxKey !== 'string') throw new IdentityError('malformed message body');
  return { from: head.from, id: e.id, body: typedBody(body), pq: true };
}
