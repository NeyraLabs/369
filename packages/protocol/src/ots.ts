/**
 * OpenTimestamps proofs, checked without the reference client (pre-audit fix #19: OTS-1, OTS-4).
 *
 * A detached proof (`<file>.ots`, written by `ots stamp` and grown by `ots upgrade`) is a tree of operations that
 * starts at the file's SHA-256. Each path ends in an attestation: "pending at calendar X", or "the message here is the
 * merkle root of Bitcoin block H". This module parses the format of python-opentimestamps (core/timestamp.py, op.py,
 * notary.py, serialize.py) and evaluates every operation, so each Bitcoin attestation comes out with the 32 bytes it
 * claims are block H's merkle root. Whether they are is a question for Bitcoin: `bitcoinStampCheck` compares them with
 * block headers the caller obtained (two independent sources, header proof of work checked here, `fetchBitcoinHeader`).
 *
 * Written here rather than taken from the JavaScript port of the client (javascript-opentimestamps): that package is
 * LGPL-3.0 and pulls in a Bitcoin library and an HTTP stack, while the format is small and fixed, and the explorer it is
 * bundled into is deployed by copying files. Pure and synchronous apart from `fetchBitcoinHeader`; noble hashes only,
 * so it runs the same on Node 22 (whose OpenSSL has no Keccak) and in a browser.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ripemd160, sha1 } from '@noble/hashes/legacy.js';

/** "\x00OpenTimestamps\x00\x00Proof\x00\xbf\x89\xe2\xe8\x84\xe8\x92\x94": the start of every detached proof. */
const MAGIC = Uint8Array.from([0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00, 0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94]);
/** The attestation tag of a Bitcoin block header; its payload is the block height. */
export const OTS_BITCOIN_TAG = '0588960d73d71901';
/** The attestation tag of a calendar that has not reached Bitcoin yet; its payload is the calendar's URL. */
export const OTS_PENDING_TAG = '83dfe30d2ef90c8e';
/** The reference client's limits (op.py MAX_MSG_LENGTH / MAX_RESULT_LENGTH, notary.py MAX_PAYLOAD_SIZE). */
const MAX_MSG = 4096;
const MAX_PAYLOAD = 8192;
const MAX_DEPTH = 256;
const MAX_STEPS = 10_000;

export interface OtsAttestation {
  /** 'bitcoin': `commitment` is claimed to be block `height`'s merkle root; 'pending': a calendar's promise; 'other': a chain this code does not check (Litecoin, Ethereum). */
  readonly kind: 'bitcoin' | 'pending' | 'other';
  readonly tag: string;
  readonly height?: number;
  readonly calendar?: string;
  /** The message the operations produce at this attestation. */
  readonly commitment: Uint8Array;
}
export interface OtsProof {
  /** The SHA-256 (hex) of the file the proof is for, from its header. */
  readonly fileDigest: string;
  readonly attestations: readonly OtsAttestation[];
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (s: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})*$/i.test(s)) throw new RangeError('not hex');
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
};
const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

/**
 * Parses a detached SHA-256 proof and evaluates every operation in it. Null for bytes the reference client would not
 * read: another magic or version, another file hash, an unknown operation, a message or argument over the limits, a
 * malformed attestation, bytes left over or missing. A proof with no attestation at all is null too (nothing to check).
 */
export function parseOtsProof(bytes: Uint8Array | null | undefined): OtsProof | null {
  if (!(bytes instanceof Uint8Array) || bytes.length < MAGIC.length + 2 + 32) return null;
  if (MAGIC.some((x, i) => bytes[i] !== x) || bytes[MAGIC.length] !== 0x01 || bytes[MAGIC.length + 1] !== 0x08) return null;
  let p = MAGIC.length + 2;
  const take = (n: number): Uint8Array => { if (p + n > bytes.length) throw new RangeError('ots: runs past the end'); p += n; return bytes.subarray(p - n, p); };
  const byte = (): number => take(1)[0]!;
  // unsigned LEB128, as serialize.py writes lengths and heights
  const varuint = (read: () => number): number => {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      if (shift > 49) throw new RangeError('ots: number too long');
      const x = read();
      n += (x & 0x7f) * 2 ** shift;
      if (!(x & 0x80)) return n;
    }
  };
  const varbytes = (max: number, min = 0): Uint8Array => { const n = varuint(byte); if (n > max || n < min) throw new RangeError('ots: bad length'); return take(n); };
  const fileDigest = take(32);
  const attestations: OtsAttestation[] = [];
  let steps = 0;

  const attestation = (msg: Uint8Array): OtsAttestation => {
    const tag = hex(take(8));
    const payload = varbytes(MAX_PAYLOAD);
    let q = 0;
    const inner = (): number => { if (q >= payload.length) throw new RangeError('ots: short attestation'); return payload[q++]!; };
    if (tag === OTS_BITCOIN_TAG) {
      // the payload is the height, itself a varuint, and nothing else (notary.py BitcoinBlockHeaderAttestation)
      const height = varuint(inner);
      if (q !== payload.length) throw new RangeError('ots: malformed Bitcoin attestation');
      return { kind: 'bitcoin', tag, height, commitment: msg };
    }
    if (tag === OTS_PENDING_TAG) {
      const n = varuint(inner);
      if (n > 1000 || q + n !== payload.length) throw new RangeError('ots: malformed pending attestation');
      const calendar = new TextDecoder().decode(payload.subarray(q));
      // the reference client allows these characters only (notary.py PendingAttestation.check_uri)
      if (!/^[A-Za-z0-9.\-_/:]*$/.test(calendar)) throw new RangeError('ots: bad calendar URL');
      return { kind: 'pending', tag, calendar, commitment: msg };
    }
    return { kind: 'other', tag, commitment: msg };
  };

  // one operation applied to msg (op.py); throws where the reference client would
  const apply = (tag: number, msg: Uint8Array): Uint8Array => {
    if (msg.length > MAX_MSG) throw new RangeError('ots: message too long');
    let out: Uint8Array;
    switch (tag) {
      case 0xf0: out = concat(msg, varbytes(MAX_MSG, 1)); break; // append
      case 0xf1: out = concat(varbytes(MAX_MSG, 1), msg); break; // prepend
      case 0xf2: out = Uint8Array.from(msg).reverse(); break; // reverse (deprecated, still read)
      case 0xf3: out = new TextEncoder().encode(hex(msg)); break; // hexlify
      case 0x02: out = sha1(msg); break;
      case 0x03: out = ripemd160(msg); break;
      case 0x08: out = sha256(msg); break;
      case 0x67: out = keccak_256(msg); break;
      default: throw new RangeError('ots: unknown operation');
    }
    if (out.length > MAX_MSG) throw new RangeError('ots: result too long');
    return out;
  };

  // a tag: an attestation (0x00), or an operation followed by the timestamp of its result
  const tagOrAttestation = (tag: number, msg: Uint8Array, depth: number): void => {
    if (++steps > MAX_STEPS || depth >= MAX_DEPTH) throw new RangeError('ots: proof too deep');
    if (tag === 0x00) { attestations.push(attestation(msg)); return; }
    timestamp(apply(tag, msg), depth + 1);
  };
  // a timestamp: any number of 0xff-marked branches, then its last branch
  const timestamp = (msg: Uint8Array, depth: number): void => {
    let tag = byte();
    while (tag === 0xff) { tagOrAttestation(byte(), msg, depth); tag = byte(); }
    tagOrAttestation(tag, msg, depth);
  };
  try {
    timestamp(fileDigest, 0);
    if (p !== bytes.length) return null;
  } catch { return null; }
  return attestations.length ? { fileDigest: hex(fileDigest), attestations } : null;
}

/** What each Bitcoin attestation in a proof claims: { height, root } with root the 32 bytes in header (internal) order, hex. Sorted by height, without repeats. */
export function otsBitcoinClaims(proof: OtsProof | null): { height: number; root: string }[] {
  if (!proof) return [];
  const seen = new Map<string, { height: number; root: string }>();
  for (const a of proof.attestations) {
    if (a.kind !== 'bitcoin' || a.height == null) continue;
    // a commitment that is not 32 bytes can never be a merkle root: kept, so the check fails it rather than skips it
    const root = hex(a.commitment);
    seen.set(`${a.height}:${root}`, { height: a.height, root });
  }
  return [...seen.values()].sort((x, y) => x.height - y.height || (x.root < y.root ? -1 : 1));
}

/**
 * Difficulty. A header's own proof of work only shows that its hash meets the target its `bits` state, and the header
 * chooses those bits. So the bits are checked against Bitcoin's own rule: the target changes only at heights that are
 * multiples of 2016 (a retarget), and then by at most 4× either way. Starting from difficulties pinned here (read from
 * two independent sources), a header's bits must equal the pinned ones in a pinned retarget period, and be within 4^k
 * of the nearest trusted difficulty k retargets away, for k at most BITCOIN_MAX_RETARGETS. "Trusted" is the pins plus
 * headers the caller already accepted this way (bitcoinDifficultyAnchors), so the explorer's header cache carries the
 * trust forward as new stamps arrive.
 *
 * A height is also held under a ceiling from the wall clock: no more than 1.25 × the blocks ten-minute spacing allows
 * since the newest pin, plus two days of blocks (bitcoinHeightCeiling), so no one can name heights far in Bitcoin's
 * future and walk the difficulty down through them at once.
 *
 * What is left (the residual): a forged header must still carry real proof of work at a target within 4^k of the real
 * one. At k ≤ 2 that is at least 1/16 of the work of a real block at today's difficulty (about 2^74 hashes), and the
 * forger must also make both header sources serve it (fetchBitcoinHeader wants two that agree). This is not a check
 * of the header chain's linkage or of cumulative work: a forger who controls both sources can still walk the
 * difficulty down 4× per retarget through headers accepted one after another, as far ahead as the ceiling lets them
 * name heights. The ceiling's 25% headroom grows with the time since the newest pin: a week after it, about 540
 * heights past the real tip (at most one retarget ahead); a year after, about 13,000 (some six retargets, so a walk
 * of up to 4^6 at once). Hence a fresh pin with every release; accepted forgeries then stay as anchors in the header cache,
 * and real headers of those periods would be refused (honest stamps stuck in "retry", visible, until the cache is
 * reset). A height more than BITCOIN_MAX_RETARGETS retargets from anything trusted, or above the ceiling, is not
 * judged ('retry': add a pin, or let a nearer stamp's header be accepted first).
 */
export const BITCOIN_RETARGET_INTERVAL = 2016;
export const BITCOIN_MAX_RETARGETS = 2;
/** Mainnet's proof-of-work limit (the genesis target, bits 0x1d00ffff): no valid header has an easier target. */
export const BITCOIN_POW_LIMIT = 0xffffn << 208n;
export interface BitcoinDifficultyAnchor { readonly height: number; readonly bits: number }
export interface BitcoinPin extends BitcoinDifficultyAnchor { readonly hash: string; readonly time: number }
/**
 * Retarget periods whose bits were read on 2026-12-20 from mempool.space and BlockCypher (both agreeing): the start
 * height of each period, its bits. Every block in a period has these bits on mainnet. Add a newer pin with each release.
 */
export const BITCOIN_DIFFICULTY_PINS: readonly BitcoinPin[] = [
  { height: 977_760, bits: 0x1701f0a3, time: 1_795_756_640, hash: '0000000000000000000141189eb49e8b217f8e8dc9871358c4661d9f13f345cc' },
  { height: 979_776, bits: 0x17021709, time: 1_797_059_800, hash: '00000000000000000000c067ef208d790c0c7412a13491415298d39117cb8324' },
];

/** The highest Bitcoin height that can exist at `nowSec`: 1.25 × ten-minute spacing since the newest pin, plus 288 blocks. */
export function bitcoinHeightCeiling(nowSec: number = Math.floor(Date.now() / 1000)): number {
  const pin = BITCOIN_DIFFICULTY_PINS[BITCOIN_DIFFICULTY_PINS.length - 1]!;
  return pin.height + Math.floor(Math.max(0, nowSec - pin.time) * 1.25 / 600) + 288;
}

export interface BitcoinHeader {
  /** The block hash as explorers print it (byte-reversed double SHA-256). */
  readonly hash: string;
  readonly prevHash: string;
  /** The merkle root in header (internal) byte order, the order an OpenTimestamps commitment has. */
  readonly merkleRoot: string;
  readonly time: number;
  readonly bits: number;
}

const u32le = (b: Uint8Array, at: number): number => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
/** The target a header's compact `bits` encodes, or null for a negative, zero or overflowing one (as bitcoind refuses). */
export function bitcoinTarget(bits: number): bigint | null {
  const exp = bits >>> 24;
  const mant = bits & 0x007fffff;
  if (bits & 0x00800000 || mant === 0) return null;
  const t = exp <= 3 ? BigInt(mant >>> (8 * (3 - exp))) : BigInt(mant) << BigInt(8 * (exp - 3));
  return t > 0n && t < 2n ** 256n ? t : null;
}

/** The trusted difficulty nearest to `height` in retargets (an anchor at `height` itself excluded), or null beyond BITCOIN_MAX_RETARGETS. */
function nearestDifficulty(height: number, anchors: readonly BitcoinDifficultyAnchor[], nowSec?: number): { k: number; a: BitcoinDifficultyAnchor } | null {
  if (!Number.isSafeInteger(height) || height < 0 || height > bitcoinHeightCeiling(nowSec)) return null;
  const period = Math.floor(height / BITCOIN_RETARGET_INTERVAL);
  let best: { k: number; a: BitcoinDifficultyAnchor } | null = null;
  for (const a of [...BITCOIN_DIFFICULTY_PINS, ...anchors]) {
    if (a.height === height || bitcoinTarget(a.bits) == null) continue;
    const k = Math.abs(Math.floor(a.height / BITCOIN_RETARGET_INTERVAL) - period);
    if (!best || k < best.k) best = { k, a };
  }
  return best && best.k <= BITCOIN_MAX_RETARGETS ? best : null;
}

/** Whether a header at `height` can be judged at all (some trusted difficulty is near enough). */
export const bitcoinDifficultyKnown = (height: number, anchors: readonly BitcoinDifficultyAnchor[] = [], nowSec?: number): boolean => nearestDifficulty(height, anchors, nowSec) != null;

/**
 * Why `bits` cannot be block `height`'s on mainnet, or null when they can: judged against the nearest trusted
 * difficulty (the pins, plus `anchors` the caller accepted before; an anchor at `height` itself is not used, so a header
 * never vouches for itself). See BITCOIN_DIFFICULTY_PINS for the rule and what it leaves open.
 */
export function bitcoinBitsProblem(height: number, bits: number, anchors: readonly BitcoinDifficultyAnchor[] = [], nowSec?: number): string | null {
  const target = bitcoinTarget(bits);
  if (target == null || target > BITCOIN_POW_LIMIT) return `bits ${bits.toString(16)} are not a valid mainnet target`;
  if (!Number.isSafeInteger(height) || height < 0) return 'not a block height';
  if (height > bitcoinHeightCeiling(nowSec)) return `block ${height} is above the highest height Bitcoin can have reached yet: its bits cannot be judged yet`;
  const best = nearestDifficulty(height, anchors, nowSec);
  if (!best) return `block ${height} is more than ${BITCOIN_MAX_RETARGETS} retargets from any difficulty this code trusts: its bits cannot be judged yet`;
  if (best.k === 0) return bits === best.a.bits ? null : `block ${height}'s bits ${bits.toString(16)} differ from ${best.a.bits.toString(16)}, which every block of its retarget period has`;
  const ref = bitcoinTarget(best.a.bits)!;
  const f = 4n ** BigInt(best.k);
  // at most 4× per retarget either way; the lower side allows the compact encoding's truncation (under 1 part in 2^15)
  if (target > ref * f || target * f * 32_768n < ref * 32_767n) return `block ${height}'s target is more than 4^${best.k} away from the difficulty ${best.k} retarget(s) from it: not a mainnet header`;
  return null;
}

/** The difficulty anchors a set of accepted headers gives (height → 80 bytes), for bitcoinBitsProblem and the checks that take `anchors`. */
export function bitcoinDifficultyAnchors(headers: Iterable<readonly [number, Uint8Array]>): BitcoinDifficultyAnchor[] {
  return [...headers].filter(([, b]) => b instanceof Uint8Array && b.length === 80).map(([height, b]) => ({ height, bits: u32le(b, 72) }));
}

/**
 * An 80-byte header's fields, or null when it is not 80 bytes, its hash does not meet the target its `bits` state, or
 * those bits cannot be block `height`'s (bitcoinBitsProblem, against the pins and `anchors`).
 */
export function parseBitcoinHeader(header: Uint8Array, height: number, anchors: readonly BitcoinDifficultyAnchor[] = []): BitcoinHeader | null {
  if (!(header instanceof Uint8Array) || header.length !== 80) return null;
  const digest = sha256(sha256(header));
  const display = Uint8Array.from(digest).reverse();
  const bits = u32le(header, 72);
  const target = bitcoinTarget(bits);
  if (target == null || BigInt(`0x${hex(display)}`) > target || bitcoinBitsProblem(height, bits, anchors) != null) return null;
  return {
    hash: hex(display),
    prevHash: hex(Uint8Array.from(header.subarray(4, 36)).reverse()),
    merkleRoot: hex(header.subarray(36, 68)),
    time: u32le(header, 68),
    bits,
  };
}

/** An 80-byte header rebuilt from the fields block explorers print (BlockCypher's JSON: ver, prev_block, mrkl_root, time, bits, nonce; hashes in display order). */
export function bitcoinHeaderFromFields(f: { ver: number; prev_block: string; mrkl_root: string; time: number | string; bits: number; nonce: number }): Uint8Array | null {
  try {
    const time = typeof f.time === 'number' ? f.time : Math.floor(Date.parse(f.time) / 1000);
    const nums = [f.ver, time, f.bits, f.nonce];
    if (nums.some((n) => !Number.isSafeInteger(n) || n < -(2 ** 31) || n >= 2 ** 32)) return null;
    const prev = fromHex(f.prev_block).reverse();
    const root = fromHex(f.mrkl_root).reverse();
    if (prev.length !== 32 || root.length !== 32) return null;
    const out = new Uint8Array(80);
    const put = (at: number, n: number) => { const v = n >>> 0; out[at] = v & 0xff; out[at + 1] = (v >>> 8) & 0xff; out[at + 2] = (v >>> 16) & 0xff; out[at + 3] = (v >>> 24) & 0xff; };
    put(0, f.ver); out.set(prev, 4); out.set(root, 36); put(68, time); put(72, f.bits); put(76, f.nonce);
    return out;
  } catch { return null; }
}

/** Where a Bitcoin header is read from: an Esplora API (mempool.space, Blockstream) or BlockCypher's. */
export interface BitcoinHeaderSource { readonly kind: 'esplora' | 'blockcypher'; readonly url: string }
/** "esplora:https://…,blockcypher:https://…" → sources; unknown kinds and URLs that are not https are dropped (plain http only to this machine, for a local stub or a header cache of one's own). */
export function parseBitcoinHeaderSources(spec: string): BitcoinHeaderSource[] {
  return spec.split(',').map((s) => s.trim()).map((s) => /^(esplora|blockcypher):(https:\/\/[^\s,]+?|http:\/\/127\.0\.0\.1(?::\d{1,5})?(?:\/[^\s,]*?)?)\/?$/.exec(s)).filter((m): m is RegExpExecArray => !!m).map((m) => ({ kind: m[1] as 'esplora' | 'blockcypher', url: m[2]! }));
}
/** Two operators, two code bases: the default when nothing is configured. */
export const DEFAULT_BITCOIN_HEADER_SOURCES = 'esplora:https://mempool.space/api,blockcypher:https://api.blockcypher.com/v1/btc/main';

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; text(): Promise<string> }>;
/** One source's 80 bytes for `height`, or null when it did not answer usefully (it is never trusted further than that). */
async function headerFrom(src: BitcoinHeaderSource, height: number, fetchImpl: FetchLike, timeoutMs: number, anchors: readonly BitcoinDifficultyAnchor[]): Promise<Uint8Array | null> {
  const get = async (url: string): Promise<string | null> => {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
    if (!r || !r.ok) return null;
    const t = await r.text().catch(() => null);
    return t != null && t.length <= 64_000 ? t : null;
  };
  if (src.kind === 'esplora') {
    const hash = (await get(`${src.url}/block-height/${height}`))?.trim();
    if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
    const h = (await get(`${src.url}/block/${hash}/header`))?.trim();
    if (!h || !/^[0-9a-f]{160}$/.test(h)) return null;
    const header = fromHex(h);
    // the header must be the block the height named
    return parseBitcoinHeader(header, height, anchors)?.hash === hash ? header : null;
  }
  const body = await get(`${src.url}/blocks/${height}?txstart=0&limit=1`);
  if (!body) return null;
  try {
    const j = JSON.parse(body) as { height?: unknown; hash?: unknown; ver: number; prev_block: string; mrkl_root: string; time: string; bits: number; nonce: number };
    if (j.height !== height || typeof j.hash !== 'string') return null;
    const header = bitcoinHeaderFromFields(j);
    return header && parseBitcoinHeader(header, height, anchors)?.hash === j.hash ? header : null;
  } catch { return null; }
}

/**
 * Bitcoin block `height`'s header, as every answering source gives it: 'ok' needs at least two sources to answer with
 * the same 80 bytes and none to answer differently, and the header's proof of work and difficulty to hold
 * (parseBitcoinHeader, with `anchors`). A source that does not answer, or answers with a header that does not hold, is
 * left out; two that disagree, or fewer than two answers, give 'retry' (never 'ok', and never a verdict against the
 * proof: the sources, not the proof, are in doubt).
 */
export async function fetchBitcoinHeader(height: number, sources: readonly BitcoinHeaderSource[], fetchImpl: FetchLike = fetch, timeoutMs = 10_000, anchors: readonly BitcoinDifficultyAnchor[] = []): Promise<{ state: 'ok'; header: Uint8Array } | { state: 'retry'; why: string }> {
  if (!Number.isSafeInteger(height) || height < 0) return { state: 'retry', why: 'not a block height' };
  if (sources.length < 2) return { state: 'retry', why: 'fewer than two Bitcoin header sources are configured' };
  if (!bitcoinDifficultyKnown(height, anchors)) return { state: 'retry', why: `block ${height} is above Bitcoin's possible height now, or more than ${BITCOIN_MAX_RETARGETS} retargets from any difficulty trusted so far: its header cannot be judged yet (a nearer stamp's header first, or a newer pin)` };
  const got = await Promise.all(sources.map((s) => headerFrom(s, height, fetchImpl, timeoutMs, anchors).catch(() => null)));
  const answers = got.filter((x): x is Uint8Array => !!x);
  if (answers.length < 2) return { state: 'retry', why: `only ${answers.length} of ${sources.length} Bitcoin header sources answered for block ${height} with a header whose proof of work and difficulty hold` };
  const first = hex(answers[0]!);
  if (answers.some((a) => hex(a) !== first)) return { state: 'retry', why: `Bitcoin header sources disagree about block ${height}` };
  return { state: 'ok', header: answers[0]! };
}

/**
 * Whether a proof's Bitcoin attestations hold against block headers: `headerAt(height)` gives a header already
 * obtained as fetchBitcoinHeader requires, or undefined when none could be had yet; `anchors` are the difficulties the
 * caller trusts beyond the pins (its accepted headers, bitcoinDifficultyAnchors).
 *   verified  every Bitcoin attestation's commitment is its block's merkle root (at least one; `height` is the lowest)
 *   failed    one is not: the proof names a Bitcoin block that does not contain it
 *   retry     a header is still missing; nothing is claimed either way
 *   pending   no Bitcoin attestation yet (only calendars' promises)
 *   malformed the bytes are not a proof the reference client would read
 */
export type BitcoinStampCheck =
  | { state: 'verified'; height: number; time: number; why: string }
  | { state: 'failed' | 'retry' | 'pending' | 'malformed'; height?: number; why: string };
export function bitcoinStampCheck(proof: OtsProof | null, headerAt: (height: number) => Uint8Array | undefined, anchors: readonly BitcoinDifficultyAnchor[] = []): BitcoinStampCheck {
  if (!proof) return { state: 'malformed', why: 'the proof is not an OpenTimestamps proof the reference client would read' };
  const claims = otsBitcoinClaims(proof);
  if (!claims.length) return { state: 'pending', why: 'the proof has no Bitcoin attestation yet' };
  let missing: number | null = null;
  for (const c of claims) {
    const raw = headerAt(c.height);
    // a header whose difficulty cannot be judged yet is no verdict either way: like one not had yet
    if (!raw || !bitcoinDifficultyKnown(c.height, anchors)) { missing ??= c.height; continue; }
    const h = parseBitcoinHeader(raw, c.height, anchors);
    if (!h) return { state: 'failed', height: c.height, why: `the header given for Bitcoin block ${c.height} is not a valid header (proof of work, or a difficulty block ${c.height} cannot have)` };
    if (h.merkleRoot !== c.root) return { state: 'failed', height: c.height, why: `the proof names Bitcoin block ${c.height}, but what its operations produce is not that block's merkle root` };
  }
  if (missing != null) return { state: 'retry', height: missing, why: `Bitcoin block ${missing}'s header could not be obtained from two sources yet` };
  const lowest = claims[0]!.height;
  return { state: 'verified', height: lowest, time: parseBitcoinHeader(headerAt(lowest)!, lowest, anchors)!.time, why: `the proof's operations lead from the statement to Bitcoin block ${lowest}'s merkle root, in a header two independent sources gave, whose proof of work holds at a difficulty that block can have` };
}
