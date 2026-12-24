/**
 * Proof of Origin: a public, append-only record that a Ghost ID held a file with a given SHA-256 at a given time.
 *
 * The file never leaves the person's device: the browser hashes it and the person signs an `origin_claim` (hash, size,
 * an empty title (plan 054: no free text is published), a kind, the time) with their Ghost ID. The relay's origin log appends every valid claim to
 * a hash chain (each entry commits to the one before it) and signs checkpoints of (count, head); a checkpoint head is
 * what gets anchored on Base, so an entry's place in time can be shown to anyone by recomputing the chain from the
 * entry to an anchored checkpoint.
 *
 * What it proves and what it does not (docs/VERIFICATION.md): that this Ghost ID signed this hash no later than the
 * log accepted it, and in what order claims to the same hash arrived. It does not prove authorship, ownership or
 * copyright: someone can register a file they did not make. An earlier claim is evidence to weigh, not a verdict.
 */
import { sha256, toHex } from './cid.js';
import { canonicalJson, signObject, verifyObject, type Json, type Signed } from './receipts.js';
import type { Signer } from './identity.js';
import { signObjectHybrid, verifyHybrid } from './signed.js';
import { isHybridSigner } from './identity.js';
import type { PqKeyRecord } from './pqKey.js';
import type * as PqKey from './pqKey.js';
// the binding checks (pqKey.ts) are loaded when a binding is met, not with every origin read (the app's main chunk)
const pqKey = (): Promise<typeof PqKey> => import('./pqKey.js');

/**
 * Loads the post-quantum checks (pqKey.ts, composite.ts). A reader calls it before checking post-quantum records:
 * inside the checks a failed load reads as "does not hold" (they fail closed), so a reader that loaded first turns a
 * chunk that could not be fetched into an error it can show or retry, never a genuine claim that silently vanishes or
 * a downgrade warning that silently goes away.
 */
export async function loadPostQuantum(): Promise<void> {
  await Promise.all([pqKey(), import('./composite.js')]);
}

export const ORIGIN_KINDS = ['work', 'paper', 'media', 'music', 'code', 'design', 'other'] as const;
export type OriginKind = (typeof ORIGIN_KINDS)[number];
export const ORIGIN_TITLE_MAX = 120;
/** How far a claim's own time may differ from the log's clock. */
export const ORIGIN_SKEW_MS = 10 * 60_000;
export const ORIGIN_NOT_CLAIMED = ['authorship', 'ownership', 'copyright'] as const;
/**
 * What a claim says about the file (claim v2): held it (`registered`, the only meaning of a v1 claim), signed it,
 * approved it or rejected it. A signature here is a Ghost ID's signed statement anchored in time, not a certified
 * electronic signature.
 */
export const ORIGIN_INTENTS = ['registered', 'signed', 'approved', 'rejected'] as const;
export type OriginIntent = (typeof ORIGIN_INTENTS)[number];
/** An envelope groups the claims made on one request for signatures: 16 random bytes, hex. */
const ENVELOPE = /^[0-9a-f]{32}$/;

export interface OriginClaimBody {
  readonly [k: string]: string | number;
  /** 1: registered only (six fields). 2: adds `intent` and `envelope` (empty when not part of a request). */
  readonly v: 1 | 2;
  /** SHA-256 of the file, lowercase hex. */
  readonly sha256: string;
  readonly size: number;
  readonly kind: OriginKind;
  /** Always empty since plan 054 (12 Dec 2026); older entries may carry the signer's words. */
  readonly title: string;
  readonly at: number;
  readonly intent?: OriginIntent;
  readonly envelope?: string;
}
export type OriginClaim = Signed<'origin_claim', OriginClaimBody>;

/** A claim's intent: a v1 claim only ever said the signer held the file. */
export const originIntent = (b: OriginClaimBody): OriginIntent => (b.v === 2 && b.intent ? b.intent : 'registered');
/** The request a claim answers, or '' when it stands alone. */
export const originEnvelope = (b: OriginClaimBody): string => (b.v === 2 && typeof b.envelope === 'string' ? b.envelope : '');
/** A new request for signatures. */
export function newOriginEnvelope(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

const HEX64 = /^[0-9a-f]{64}$/;
const te = new TextEncoder();

/**
 * `pq`: sign post-quantum (envelope v2, composite ML-DSA-65 + Ed25519, plan 042) with a HybridSigner whose key is
 * already bound in the log; the body is the same either way, so every reader states the claim the same.
 */
export async function signOriginClaim(id: Signer, f: { sha256: string; size: number; kind: OriginKind; /** Ignored: no title is published (plan 054). */ title?: string; intent?: OriginIntent; envelope?: string }, now = Date.now(), opts: { pq?: boolean } = {}): Promise<OriginClaim> {
  // hash only (plan 054, 12 Dec 2026): the public log takes no free text, so a claim's title is always empty; the field
  // stays so every reader and log still checks the claim as before
  const v1 = { sha256: f.sha256.toLowerCase(), size: Math.floor(f.size), kind: f.kind, title: '', at: Math.floor(now) };
  const intent = f.intent ?? 'registered';
  const envelope = (f.envelope ?? '').toLowerCase();
  if (envelope && !ENVELOPE.test(envelope)) throw new Error('an envelope is 32 hex characters');
  // a plain registration stays v1, so a log that predates intents still takes it
  const body: OriginClaimBody = intent === 'registered' && !envelope ? { v: 1, ...v1 } : { v: 2, ...v1, intent, envelope };
  if (opts.pq) {
    if (!isHybridSigner(id)) throw new Error('this signer has no post-quantum key');
    return signObjectHybrid(id, 'origin_claim', body);
  }
  return signObject(id, 'origin_claim', body);
}

/**
 * Why the log refuses a claim, or null. Exact checks only: shape, time window, signature. A post-quantum claim
 * (envelope v2) is checked with its signer's bound key from `keys`; without one it is refused (plan 042).
 */
export async function originClaimProblem(c: unknown, now = Date.now(), keys: PqKeys = new Map()): Promise<string | null> {
  const x = c as OriginClaim | null;
  if (!x || x.kind !== 'origin_claim' || typeof x.signer !== 'string' || typeof x.sig !== 'string' || !x.body) return 'not an origin claim';
  const b = x.body;
  if ((b.v !== 1 && b.v !== 2) || typeof b.sha256 !== 'string' || !HEX64.test(b.sha256)) return 'sha256 must be 64 lowercase hex';
  if (!Number.isSafeInteger(b.size) || b.size < 0) return 'size must be a whole number of bytes';
  if (!(ORIGIN_KINDS as readonly string[]).includes(b.kind)) return 'unknown kind';
  if (typeof b.title !== 'string' || b.title.length > ORIGIN_TITLE_MAX || /[\u0000-\u001f]/.test(b.title)) return `title: up to ${ORIGIN_TITLE_MAX} characters, no control characters`;
  if (!Number.isSafeInteger(b.at) || Math.abs(now - b.at) > ORIGIN_SKEW_MS) return 'claim time is too far from now';
  if (b.v === 1 && Object.keys(b).length !== 6) return 'unexpected fields';
  if (b.v === 2) {
    if (Object.keys(b).length !== 8) return 'unexpected fields';
    if (!(ORIGIN_INTENTS as readonly string[]).includes(b.intent as string)) return 'unknown intent';
    if (typeof b.envelope !== 'string' || (b.envelope !== '' && !ENVELOPE.test(b.envelope))) return 'envelope: empty or 32 lowercase hex';
    // one encoding per statement: a plain registration is a v1 claim
    if (b.intent === 'registered' && b.envelope === '') return 'a plain registration is a v1 claim';
  }
  if (x.v !== undefined) {
    if (x.v !== 2) return 'unknown envelope version';
    if (!keys.has(x.signer)) return 'bind this Ghost ID\u2019s post-quantum key first';
    return (await verifyHybrid(x, (s) => keys.get(s) ?? null)) ? null : 'bad signature';
  }
  if (!(await verifyObject(x))) return 'bad signature';
  return null;
}

export interface OriginEntry {
  readonly seq: number;
  readonly claim: OriginClaim;
  /** When the log accepted it: the time that counts. */
  readonly receivedAt: number;
  /** Hash of the previous entry; 64 zeros for the first. */
  readonly prev: string;
  readonly hash: string;
}

const GENESIS = '0'.repeat(64);

// ── post-quantum keys in the log (plan 042) ─────────────────────────────────────────────────────────────────────

/**
 * An entry of the log that binds a Ghost ID's post-quantum key (pqKey.ts) instead of a claim: same chain, same hash,
 * same anchors, so its time is proven like a claim's. It is not a claim: never counted, listed or looked up as one.
 */
export interface PqKeyEntry {
  readonly seq: number;
  readonly claim: PqKeyRecord;
  readonly receivedAt: number;
  readonly prev: string;
  readonly hash: string;
}
/** Any entry of the log. */
export type OriginLogEntry = OriginEntry | PqKeyEntry;
export const isPqKeyEntry = (e: OriginLogEntry): e is PqKeyEntry => e.claim?.kind === 'pq_key';
export const isClaimEntry = (e: OriginLogEntry): e is OriginEntry => e.claim?.kind === 'origin_claim';

/** Signer → its bound composite public key (the first binding in the log wins). */
export type PqKeys = Map<string, Uint8Array>;

/**
 * A claim's signature, whatever its envelope: Ed25519 (no `v`) or composite (`v: 2`) with the key its signer bound,
 * from `keys`. A v2 claim from a signer with no binding known here does not hold.
 */
export async function originClaimHolds(c: OriginClaim, keys: PqKeys): Promise<boolean> {
  if (c.v === undefined) return verifyObject(c);
  return verifyHybrid(c, (signer) => keys.get(signer) ?? null);
}

/**
 * A downgrade: a classical-only (Ed25519) claim from a signer that had already bound a post-quantum key. The log
 * refuses these (plan 042); a reader that meets one marks it, because it is what a future forger of Ed25519 would send.
 */
export const originDowngrade = (e: OriginEntry, keys: PqKeys): boolean => e.claim.v === undefined && keys.has(e.claim.signer);

/**
 * The key a binding entry from the log publishes, or null when it does not hold: the entry's hash is recomputed here
 * and the binding checked at its own time, so a relay can hand a reader the binding without being trusted for it.
 * (Its place before a claim is proven by the log run, as every entry's is.)
 */
export async function pqKeyFromEntry(e: unknown, signer: string): Promise<Uint8Array | null> {
  try {
    const x = e as PqKeyEntry;
    if (!x || x.claim?.kind !== 'pq_key' || x.claim.signer !== signer || !Number.isSafeInteger(x.seq)) return null;
    if (x.hash !== await originEntryHash(x)) return null;
    const k = await pqKey();
    if (await k.pqKeyProblem(x.claim, x.claim.body?.at)) return null;
    return k.pqKeyOf(x.claim);
  } catch { return null; }
}

/** A Ghost ID's binding as a reader holds it: the key, and the binding entry's place and hash in the log. */
export interface OriginKeyInfo { readonly key: Uint8Array; readonly seq: number; readonly hash: string }

/** pqKeyFromEntry with the entry's place kept, so a proof can start at the binding and tie it into the chain. */
export async function pqBindingFromEntry(e: unknown, signer: string): Promise<OriginKeyInfo | null> {
  const key = await pqKeyFromEntry(e, signer);
  const x = e as PqKeyEntry;
  return key ? { key, seq: x.seq, hash: x.hash } : null;
}

/**
 * What a claim is, given its signer's binding (if any) as the log reports it: 'classical' (Ed25519, signer not bound
 * before it), 'pq' (composite with the key bound before it), 'downgrade' (Ed25519 after the signer bound a key: the log
 * refuses these, so one shown here came from elsewhere or from a log that did not), or 'invalid'. The binding's place is
 * proven only by a proof run that starts at it (verifyOriginProof).
 */
export async function originClaimStatus(e: OriginEntry, info: OriginKeyInfo | null | undefined): Promise<'classical' | 'pq' | 'downgrade' | 'invalid'> {
  const before = !!info && info.seq < e.seq;
  if (e.claim.v === undefined) return (await verifyObject(e.claim)) ? (before ? 'downgrade' : 'classical') : 'invalid';
  if (!before) return 'invalid';
  return (await verifyHybrid(e.claim, () => info.key)) ? 'pq' : 'invalid';
}

/**
 * Checks a proof run for `entry`: `run` is the log's consecutive entries from `entry` up to a checkpoint (exclusive).
 * `entry` must be first and as given. What a proof shows is the entry's place: every later entry links and hashes to
 * the anchored head. Classical signatures in the run are checked as before; a post-quantum one is checked when its
 * signer's binding is inside the run, and otherwise left to the hash chain (its signer's key is not this proof's
 * business, and asking the log for it would put the log's word back on the proof path). `entry`'s own signature is
 * checked where it was found (lookupOrigin), with the one binding that lookup used.
 */
export async function verifyOriginProof(run: readonly OriginLogEntry[], entry: OriginEntry): Promise<string | null> {
  const head = run[0];
  if (!head || head.seq !== entry.seq || head.hash !== entry.hash) return 'the entry is not in the log as given';
  if (head.hash !== await originEntryHash(head)) return `entry ${head.seq}: hash does not match`;
  return verifyOriginRun(run.slice(1), head, new Map(), { pqOutsideRun: 'links' });
}

/**
 * Proves a binding's place in the log, once per signer: `run` is the log from the binding entry up to an anchored
 * head (exclusive end at `anchorCount`), whose last hash must be `anchorHead`. Then the binding is as old as that
 * anchor, which is what a verifier who no longer trusts Ed25519 alone relies on (plan 042, fact 1).
 */
export async function verifyBindingRun(run: readonly OriginLogEntry[], info: OriginKeyInfo, anchorCount: number, anchorHead: string): Promise<string | null> {
  const head = run[0];
  if (!head || head.seq !== info.seq || head.hash !== info.hash || !isPqKeyEntry(head)) return 'the key binding is not in the log as given';
  if (head.hash !== await originEntryHash(head)) return `entry ${head.seq}: hash does not match`;
  if (await (await pqKey()).pqKeyProblem(head.claim, head.claim.body?.at)) return `entry ${head.seq}: the key binding does not hold`;
  const stretch = run.filter((e) => e.seq < anchorCount);
  if (stretch.at(-1)?.seq !== anchorCount - 1) return 'the log did not give the stretch up to the anchor';
  // links and hashes only past the binding: what is proven here is the binding's place, not every later signature
  let prev: OriginLogEntry = head;
  for (const e of stretch.slice(1)) {
    if (e.seq !== prev.seq + 1 || e.prev !== prev.hash || e.receivedAt < prev.receivedAt || e.hash !== await originEntryHash(e)) return `entry ${e.seq}: does not link`;
    prev = e;
  }
  return prev.hash === anchorHead.toLowerCase() ? null : 'the log does not end at the anchored head';
}

/**
 * Bindings found in a run, added to `keys` in log order: the first per signer wins, a later one is a problem. Each
 * binding is checked at its own time (`at`), not today's.
 */
async function bindingProblem(e: PqKeyEntry, keys: PqKeys): Promise<string | null> {
  const k = await pqKey();
  const p = await k.pqKeyProblem(e.claim, e.claim.body?.at);
  if (p) return p;
  if (keys.has(e.claim.signer)) return 'a second post-quantum key for this Ghost ID';
  keys.set(e.claim.signer, k.pqKeyOf(e.claim));
  return null;
}

export async function originEntryHash(e: Omit<OriginLogEntry, 'hash'>): Promise<string> {
  return toHex(await sha256(te.encode(`ghostdrive/origin/v1\0${canonicalJson({ seq: e.seq, claim: e.claim, receivedAt: e.receivedAt, prev: e.prev } as unknown as Json)}`)));
}

/** The next entry after `prev` (null for the first). The caller has already checked the claim. */
export async function appendOrigin(prev: OriginEntry | null, claim: OriginClaim, receivedAt: number): Promise<OriginEntry> {
  const base = { seq: prev ? prev.seq + 1 : 0, claim, receivedAt: Math.max(Math.floor(receivedAt), prev?.receivedAt ?? 0), prev: prev ? prev.hash : GENESIS };
  return { ...base, hash: await originEntryHash(base) };
}

/**
 * Checks a run of consecutive entries: each hash is right, each links to the one before, sequence and time never go
 * back, every claim is signed by its signer. `after` is the entry before the run (null when the run starts the log).
 * Returns the problem, or null.
 */
export async function verifyOriginRun(
  entries: readonly OriginLogEntry[], after: OriginLogEntry | null, keys: PqKeys = new Map(),
  /** 'links': a post-quantum claim whose signer's binding is not known here is checked by hash and link only (proofs). */
  opts: { pqOutsideRun?: 'refuse' | 'links' } = {},
): Promise<string | null> {
  let prev = after;
  for (const e of entries) {
    if (e.seq !== (prev ? prev.seq + 1 : 0)) return `entry ${e.seq}: out of sequence`;
    if (e.prev !== (prev ? prev.hash : GENESIS)) return `entry ${e.seq}: does not link to the one before`;
    if (prev && e.receivedAt < prev.receivedAt) return `entry ${e.seq}: time goes back`;
    if (e.hash !== await originEntryHash(e)) return `entry ${e.seq}: hash does not match`;
    if (isPqKeyEntry(e)) {
      // a proof checks place by hashes and links only: a binding in its run is not checked as a signature, and teaches
      // no key (so a post-quantum claim after it is left to the hash chain too)
      if (opts.pqOutsideRun === 'links') { prev = e; continue; }
      const p = await bindingProblem(e, keys);
      if (p) return `entry ${e.seq}: ${p}`;
    } else if (!isClaimEntry(e)) return `entry ${(e as OriginLogEntry).seq}: claim signature does not hold`;
    else if (opts.pqOutsideRun === 'links' && e.claim.v !== undefined && !keys.has(e.claim.signer)) { /* left to the hash chain */ }
    else if (!(await originClaimHolds(e.claim, keys))) return `entry ${e.seq}: claim signature does not hold`;
    prev = e;
  }
  return null;
}

export interface OriginCheckpointBody {
  readonly [k: string]: string | number;
  readonly count: number;
  /** Hash of entry count − 1 (64 zeros when empty). */
  readonly head: string;
  readonly at: number;
}
export type OriginCheckpoint = Signed<'origin_checkpoint', OriginCheckpointBody>;

export async function signOriginCheckpoint(log: Signer, last: OriginLogEntry | null, now = Date.now()): Promise<OriginCheckpoint> {
  return signObject(log, 'origin_checkpoint', { count: last ? last.seq + 1 : 0, head: last ? last.hash : GENESIS, at: Math.floor(now) });
}

/** Claims to one hash, earliest first: the order the log accepted them. */
export function claimsFor(entries: readonly OriginLogEntry[], hash: string): OriginEntry[] {
  const h = hash.toLowerCase();
  return entries.filter((e): e is OriginEntry => isClaimEntry(e) && e.claim.body.sha256 === h).sort((a, b) => a.seq - b.seq);
}

// ── writers: classical or post-quantum (plan 042 step 5) ─────────────────────────────────────────────────────────

/**
 * How `id` signs its next origin claim on the log at `originUrl` (…/origin): 'pq' once its key is bound there, binding
 * it first when the log takes post-quantum records (`/stats` pq: 1); otherwise 'classical'. A bound Ghost ID always
 * signs 'pq', whatever /stats says, because the log refuses its classical claims from then on. `bound` is true when
 * this call made the binding (the app says once that the person's other devices need the latest version).
 * `conflict` is true when the log holds a valid binding of this Ghost ID to a key this device does not hold: the first
 * binding is final (docs/FORMATS.md, run-5 audit PQO-6), so this Ghost ID can make no origin claim on that log any more,
 * and the reader says so plainly instead of "try again".
 */
export async function originSigning(
  originUrl: string, id: Signer, fetchFn: (url: string, init?: RequestInit) => Promise<Response> = fetch, now = Date.now(),
): Promise<{ mode: 'pq' | 'classical' | 'unreachable'; bound: boolean; conflict?: true }> {
  if (!isHybridSigner(id)) return { mode: 'classical', bound: false };
  const base = originUrl.replace(/\/+$/, '');
  const mine = await id.pqPublicKey();
  const same = (k: Uint8Array | null): boolean => !!k && k.length === mine.length && k.every((b, i) => b === mine[i]);
  // every call bounded: a log that takes the connection and never answers holds nobody's round (review #1038)
  const t = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(10_000) });
  const k = await fetchFn(`${base}/key/${encodeURIComponent(id.ghostId)}`, t()).catch(() => null);
  if (k?.ok) {
    const key = await pqKeyFromEntry(((await k.json().catch(() => ({}))) as { entry?: unknown }).entry, id.ghostId);
    if (same(key)) return { mode: 'pq', bound: false };
    // a valid binding to a key this device does not hold (another seed under this Ghost ID cannot exist): sign nothing
    // new here; an answer that is no binding at all is read as "not bound" (the log itself refuses what it must)
    if (key) return { mode: 'unreachable', bound: false, conflict: true };
  }
  // a log that could not say whether this Ghost ID is bound: try later (a classical claim from a bound Ghost ID would
  // be refused, and a refused claim is not sent again)
  // only "no such key" (404, or 400 from a log without the route) means not bound; no answer, 5xx, 403 or 429 (a proxy,
  // a rate limit) cannot say, so try later: a classical claim from a bound Ghost ID would be refused for good
  if (!k || (!k.ok && k.status !== 404 && k.status !== 400)) return { mode: 'unreachable', bound: false };
  const stats = await fetchFn(`${base}/stats`, t()).then((r) => (r.ok ? r.json() as Promise<{ pq?: unknown }> : null)).catch(() => null);
  if (stats?.pq !== 1) return { mode: 'classical', bound: false };
  const b = await fetchFn(`${base}/bind`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await (await pqKey()).signPqKey(id, now)), ...t() }).catch(() => null);
  if (b && (b.status === 201 || b.status === 200)) return { mode: 'pq', bound: b.status === 201 };
  // a bind with no answer or a 5xx may have landed: try later rather than sign classical (it would then be refused)
  if (!b || b.status >= 500) return { mode: 'unreachable', bound: false };
  // a 429 (the binding budget of this network or of everyone) is refused before anything is written, so this Ghost ID
  // is still not bound, and the log takes classical claims from Ghost IDs that are not: sign classical for now and bind
  // on a later claim, rather than make no claim at all (run-5 audit PQO-4)
  return { mode: 'classical', bound: false };
}

// ── anchoring on Base ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * A checkpoint is anchored by any transaction whose calldata is `originAnchorData(count, head)`, sent to this sink:
 * anyone may pay for it, because the relay accepts an anchor only after checking on-chain that the transaction
 * succeeded and that `head` is its own chain's hash at `count`. The block's time then bounds every entry before it.
 */
export const ORIGIN_ANCHOR_SINK = '0x000000000000000000000000000000000000dEaD';

const ANCHOR_TAG = Array.from(te.encode('ghostdrive/origin/v1'), (b) => b.toString(16).padStart(2, '0')).join('');

export function originAnchorData(count: number, head: string): `0x${string}` {
  if (!Number.isSafeInteger(count) || count < 1 || !HEX64.test(head)) throw new RangeError('anchor needs count ≥ 1 and a 64-hex head');
  return `0x${ANCHOR_TAG}${count.toString(16).padStart(16, '0')}${head}`;
}

export function parseOriginAnchorData(data: string): { count: number; head: string } | null {
  const d = data.toLowerCase().replace(/^0x/, '');
  if (!d.startsWith(ANCHOR_TAG) || d.length !== ANCHOR_TAG.length + 16 + 64) return null;
  const count = parseInt(d.slice(ANCHOR_TAG.length, ANCHOR_TAG.length + 16), 16);
  const head = d.slice(ANCHOR_TAG.length + 16);
  return Number.isSafeInteger(count) && count >= 1 && HEX64.test(head) ? { count, head } : null;
}

export interface OriginAnchor {
  readonly count: number;
  readonly head: string;
  readonly chainId: number;
  readonly tx: string;
  readonly block: number;
  /** The block's timestamp, ms: every entry with seq < count was in the log by then. */
  readonly at: number;
}

/**
 * The two networks a checkpoint can be anchored on. `base`: the public chain anyone can read, where DRIVE and its
 * economy live. `besu`: the private ledger (Hyperledger Besu, QBFT, validators admitted by name, no gas, no token),
 * for records that must stay under the participants' validators. Only fingerprints go on either, never data.
 */
export const PROOF_NETWORKS = {
  base: { chainId: 84532, name: 'Base Sepolia', kind: 'public' },
  besu: { chainId: 6290369, name: 'DRIVE 369 Network', kind: 'private' },
} as const;
export type ProofNetwork = keyof typeof PROOF_NETWORKS;
/** What a person picks in Settings › Proof network: one network or both. */
export type ProofChoice = ProofNetwork | 'both';
export const PROOF_CHOICES: readonly ProofChoice[] = ['base', 'besu', 'both'];

/** Which proof network an anchor's chain id is, or null for one this build does not know. */
export function proofNetworkOf(chainId: number): ProofNetwork | null {
  for (const [k, v] of Object.entries(PROOF_NETWORKS)) if (v.chainId === chainId) return k as ProofNetwork;
  return null;
}

/** The first anchor that covers an entry (count > seq), or null while it waits for the next one; `network` keeps one network's. */
export function anchorFor(anchors: readonly OriginAnchor[], seq: number, network?: ProofNetwork): OriginAnchor | null {
  const chainId = network ? PROOF_NETWORKS[network].chainId : null;
  return [...anchors].filter((a) => a.count > seq && (chainId === null || a.chainId === chainId)).sort((a, b) => a.at - b.at || a.count - b.count)[0] ?? null;
}
