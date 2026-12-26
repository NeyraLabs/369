/**
 * What the explorer reads out of DRIVE 369 Network's blocks (Hyperledger Besu, QBFT): the validator set and round from a
 * block's extra data, and what a transaction's calldata is (a vault seal, a Proof of Origin anchor, a credits call, or other). Pure
 * functions, no I/O, so they are tested on their own (__tests__/chain.test.ts).
 */
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

/** Calldata of a vault seal (protocol ledgerAnchor.ts): "IDL1" · kind byte · 32-byte root, to the inert address. */
export const SEAL_TO = '0x00000000000000000000000000000000000a4c00';
const SEAL_TAG = '49444c31';
const SEAL_KINDS = { '01': 'consent-log' };
/** Calldata of a Proof of Origin anchor (protocol origin.ts): "ghostdrive/origin/v1" · 8-byte count · 32-byte head. */
export const ORIGIN_TO = '0x000000000000000000000000000000000000dead';
const ORIGIN_TAG = Buffer.from('ghostdrive/origin/v1').toString('hex');

/** Pilot Credits (AgencyCredits, packages/contracts/deployments/6290369-credits.json): service credits for agencies. */
export const CREDITS_TO = '0x813ca7ac5eb806feed2facb0bf9bdf53f83bd166';
/**
 * Every Pilot Credits contract the explorer reads: v1 above, and the ones CREDITS_ADDRESSES names (comma list, the
 * service's environment), so v2 is read once it is deployed, and v1's history stays readable.
 */
/** AgencyCreditsV2, live since 2026-11-15 (block 89781); v1 above holds nothing since its credits moved here. */
export const CREDITS_V2 = '0x5c94f630fb2e34607baca8ed3664da111a326b38';
export const CREDITS_ADDRESSES = new Set([CREDITS_TO, CREDITS_V2, ...String(globalThis.process?.env?.CREDITS_ADDRESSES ?? '').toLowerCase().split(',').map((a) => a.trim()).filter((a) => /^0x[0-9a-f]{40}$/.test(a))]);
/** Selector → what the call does, and which 32-byte argument word holds its amount (null: none). */
const CREDITS_CALLS = {
  f00e929d: ['issue', 2], '987ff31c': ['move', 1], '68817ba0': ['reclaim', 2], eef88e12: ['consume', 1],
  fa50303d: ['revoke', 2], '9e6975bd': ['refund', 1], '62643465': ['createAgency', null], '91cb5e36': ['setAgencyAdmin', null],
  '2d101671': ['inviteMember', null], f97248b9: ['withdrawInvite', null], '33b0d363': ['acceptInvite', null],
  '9a737486': ['removeMember', null], '5f37c3c6': ['setMeter', null], '3b615ead': ['offerIssuer', null], '60e01bc0': ['acceptIssuer', null],
  // v2 (AgencyCreditsV2): pause, delayed changes and their cancellation
  '8456cb59': ['pause', null], '3f4ba83a': ['unpause', null], a5c6e863: ['proposeMeter', null], c304555f: ['proposeGuardian', null],
  b35ce427: ['proposeLimits', null], c8cfd3c2: ['proposeAgencyAdmin', null], '8a0dac4a': ['setGuardian', null], c4590d3f: ['setLimits', null],
  '5449b798': ['cancelChange', null], '82f46939': ['proposeIssuer', null], '82deb86e': ['approveIssuer', null], '8e071af4': ['cancelIssuer', null], '2ac14c7b': ['clearInvite', null], 'a555c06f': ['declineInvite', null],
};

const HEX = /^0x[0-9a-f]*$/i;

/**
 * Decodes one RLP item at `at` of a byte array: a byte string (Uint8Array) or a list (array). Throws on anything
 * malformed or longer than the input, so a strange block is skipped, never misread.
 */
export function rlpDecode(bytes, at = 0) {
  const need = (n) => { if (at + n > bytes.length) throw new RangeError('rlp: runs past the end'); };
  need(1);
  const b = bytes[at];
  const lenOf = (from, size) => {
    need(1 + size);
    let n = 0;
    for (let i = 0; i < size; i++) n = n * 256 + bytes[from + i];
    return n;
  };
  if (b < 0x80) return { item: bytes.subarray(at, at + 1), end: at + 1 };
  if (b <= 0xb7) { const n = b - 0x80; need(1 + n); return { item: bytes.subarray(at + 1, at + 1 + n), end: at + 1 + n }; }
  if (b <= 0xbf) {
    const size = b - 0xb7; const n = lenOf(at + 1, size); const s = at + 1 + size;
    if (s + n > bytes.length) throw new RangeError('rlp: runs past the end');
    return { item: bytes.subarray(s, s + n), end: s + n };
  }
  let start; let n;
  if (b <= 0xf7) { n = b - 0xc0; start = at + 1; } else { const size = b - 0xf7; n = lenOf(at + 1, size); start = at + 1 + size; }
  if (start + n > bytes.length) throw new RangeError('rlp: runs past the end');
  const items = [];
  let p = start;
  while (p < start + n) { const r = rlpDecode(bytes.subarray(0, start + n), p); items.push(r.item); p = r.end; }
  return { item: items, end: start + n };
}

const hexOf = (u8) => '0x' + Buffer.from(u8).toString('hex');
const numOf = (u8) => { let n = 0; for (const x of u8) n = n * 256 + x; return n; };

/**
 * QBFT extra data: RLP([vanity, [validators], vote, round, [committed seals]]). Returns the validator addresses (lower
 * case), the round the block was decided in (0 = first try; higher = a proposer was missing) and how many committed
 * seals it carries; null when the data is not QBFT.
 */
export function qbftExtra(extraData) {
  if (typeof extraData !== 'string' || !HEX.test(extraData) || extraData.length < 4) return null;
  try {
    const { item } = rlpDecode(Buffer.from(extraData.slice(2), 'hex'));
    if (!Array.isArray(item) || item.length < 4 || !Array.isArray(item[1])) return null;
    const validators = item[1].map((v) => { if (!(v instanceof Uint8Array) || v.length !== 20) throw new Error('not an address'); return hexOf(v); });
    const round = item[3] instanceof Uint8Array ? numOf(item[3]) : 0;
    const seals = Array.isArray(item[4]) ? item[4].length : 0;
    return { validators, round, seals };
  } catch { return null; }
}

/** RLP of a byte string or a (nested) list of them: the inverse of rlpDecode, for re-encoding a header. */
export function rlpEncode(x) {
  const head = (n, off) => {
    if (n < 56) return Buffer.from([off + n]);
    const len = Buffer.from(n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, '0'), 'hex');
    return Buffer.concat([Buffer.from([off + 55 + len.length]), len]);
  };
  if (Array.isArray(x)) { const body = Buffer.concat(x.map(rlpEncode)); return Buffer.concat([head(body.length, 0xc0), body]); }
  const b = Buffer.from(x);
  if (b.length === 1 && b[0] < 0x80) return b;
  return Buffer.concat([head(b.length, 0x80), b]);
}

// ── who made a block's commit seals (audit 2026-12-10, EXP-10) ───────────────────────────────────────────────────
// Node has no keccak-256 or secp256k1 recovery, so they come from pq.mjs (the explorer's crypto bundle, README), handed in
// by server.mjs. Without them the explorer only counts seals, and says so.
let sealCrypto = null;
/** { keccak256(bytes) → 32 bytes, recoverAddress(digest32, sig65) → '0x…' lower case } from pq.mjs. */
export function setSealCrypto(c) { sealCrypto = c && typeof c.keccak256 === 'function' && typeof c.recoverAddress === 'function' ? c : null; }

const bytesOf = (h) => { const x = String(h ?? '').replace(/^0x/i, ''); if (!/^[0-9a-f]*$/i.test(x)) throw new Error('not hex'); return Buffer.from(x.length % 2 ? `0${x}` : x, 'hex'); };
/** A header quantity as RLP wants it: big-endian, no leading zero bytes, zero as the empty string. */
const qty = (h) => { const v = BigInt(h); if (v < 0n) throw new Error('negative'); return v === 0n ? Buffer.alloc(0) : bytesOf(v.toString(16)); };

/**
 * The header fields of a block as JSON-RPC serves it, in header order, with `extraData` replaced: the London, Shanghai,
 * Cancun and Prague fields are included exactly when the block carries them (a fork adds them at the end).
 */
function headerFields(b, extraData) {
  const f = [bytesOf(b.parentHash), bytesOf(b.sha3Uncles), bytesOf(b.miner), bytesOf(b.stateRoot), bytesOf(b.transactionsRoot), bytesOf(b.receiptsRoot), bytesOf(b.logsBloom),
    qty(b.difficulty), qty(b.number), qty(b.gasLimit), qty(b.gasUsed), qty(b.timestamp), extraData, bytesOf(b.mixHash), bytesOf(b.nonce)];
  if (b.baseFeePerGas !== undefined) f.push(qty(b.baseFeePerGas));
  if (b.withdrawalsRoot !== undefined) f.push(bytesOf(b.withdrawalsRoot));
  if (b.blobGasUsed !== undefined) f.push(qty(b.blobGasUsed), qty(b.excessBlobGas));
  if (b.parentBeaconBlockRoot !== undefined) f.push(bytesOf(b.parentBeaconBlockRoot));
  if (b.requestsHash !== undefined) f.push(bytesOf(b.requestsHash));
  return f;
}

/**
 * Checks who made a QBFT block's commit seals. Besu's block hash is keccak-256 of the header whose extra data has an
 * empty seal list, and each commit seal is a secp256k1 signature (r ‖ s ‖ recovery id) over that hash. So: the header
 * served must hash to the block's own hash (otherwise the seals cannot be checked against it), each seal's signer is
 * recovered, and the block counts as committed when at least ceil(2n/3) distinct signers are in the validator set the
 * block names. Besu writes into block N's extra data the set that validates N (the votes up to N-1 applied), so the
 * block's own list is the sealing set. That list comes from the same node as the seals: this proves the seals match the
 * set the block names, not that the set itself descends from genesis (replaying the votes from genesis is not done here).
 * Returns null without the crypto bundle; otherwise { ok, signers, valid, quorum, n, problem }.
 */
export function qbftSealCheck(b) {
  if (!sealCrypto || !b || typeof b.extraData !== 'string') return null;
  try {
    const { item } = rlpDecode(bytesOf(b.extraData));
    if (!Array.isArray(item) || item.length !== 5 || !Array.isArray(item[1]) || !Array.isArray(item[4])) return { ok: false, signers: [], valid: 0, quorum: 0, n: 0, problem: 'not QBFT extra data' };
    const validators = item[1].map((v) => hexOf(v));
    const n = validators.length;
    const quorum = Math.ceil((2 * n) / 3);
    const unsealed = rlpEncode([item[0], item[1], item[2], item[3], []]);
    const digest = sealCrypto.keccak256(rlpEncode(headerFields(b, unsealed)));
    if (`0x${Buffer.from(digest).toString('hex')}` !== String(b.hash).toLowerCase()) return { ok: false, signers: [], valid: 0, quorum, n, problem: 'the header does not hash to the block hash' };
    const signers = item[4].map((seal) => {
      if (Array.isArray(seal) || seal.length !== 65) return null;
      try { return String(sealCrypto.recoverAddress(digest, new Uint8Array(seal))).toLowerCase(); } catch { return null; }
    });
    const valid = new Set(signers.filter((a) => a && validators.includes(a))).size;
    const strangers = signers.filter((a) => !a || !validators.includes(a)).length;
    const problem = valid < quorum ? `${valid} of the ${quorum} seals needed are from distinct validators` : strangers ? `${strangers} seal(s) not from a validator` : null;
    return { ok: valid >= quorum && !strangers, signers, valid, quorum, n, problem };
  } catch { return { ok: false, signers: [], valid: 0, quorum: 0, n: 0, problem: 'the block could not be read' }; }
}

/** What a transaction is, from its recipient and calldata. */
export function classifyTx(to, input) {
  const t = String(to ?? '').toLowerCase();
  const d = String(input ?? '').toLowerCase().replace(/^0x/, '');
  if (t === SEAL_TO && d.length === 8 + 2 + 64 && d.startsWith(SEAL_TAG)) {
    const kind = SEAL_KINDS[d.slice(8, 10)];
    if (kind) return { type: 'seal', kind, root: d.slice(10) };
  }
  if (t === ORIGIN_TO && d.length === ORIGIN_TAG.length + 16 + 64 && d.startsWith(ORIGIN_TAG)) {
    return { type: 'origin', count: parseInt(d.slice(ORIGIN_TAG.length, ORIGIN_TAG.length + 16), 16), head: d.slice(ORIGIN_TAG.length + 16) };
  }
  if (CREDITS_ADDRESSES.has(t) && d.length >= 8) {
    const call = CREDITS_CALLS[d.slice(0, 8)];
    if (call) {
      const [action, word] = call;
      const w = word == null ? '' : d.slice(8 + word * 64, 8 + (word + 1) * 64);
      // whole credits; a word too long for a safe integer is shown as unknown rather than rounded
      const amount = /^[0-9a-f]{64}$/.test(w) && /^0{50}/.test(w) ? parseInt(w, 16) : null;
      return { type: 'credits', action, ...(word == null ? {} : { amount }) };
    }
  }
  return { type: 'other' };
}

/** What a search box string asks for: a block number, a transaction or block hash, an address, or nothing. */
export function searchKind(q) {
  const s = String(q ?? '').trim();
  if (/^\d{1,12}$/.test(s)) return { kind: 'block', value: Number(s) };
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return { kind: 'hash', value: s.toLowerCase() };
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return { kind: 'address', value: s.toLowerCase() };
  return null;
}

/**
 * Whether the state kept on disk still belongs to the chain the node serves (a restarted RPC
 * node can come back a few blocks short of the explorer's last kept block and answer null for it; that alone must not
 * throw away the index and the uptime record).
 * 'same': carry on from the kept head. 'reset': another chain, or the kept block is gone or has another hash on a node
 * that has reached it. 'wait': the node has not reached the kept block yet (just restarted, still syncing): ask again.
 */
export function keptStateVerdict({ keptChainId, chainId, kept, top, block }) {
  if (keptChainId !== chainId) return 'reset';
  if (!kept) return 'same';
  if (block?.hash) return block.hash === kept.hash ? 'same' : 'reset';
  return top < kept.n ? 'wait' : 'reset';
}

/**
 * How healthy the chain has been over the last day the explorer kept (blocks oldest first, each { n, ts, round, sig }):
 * time with no block for more than 6 s counts as down (a block is due every 2 s), including a stall that began before
 * the window; the share of blocks decided at the first round; the share committed by a full quorum (Besu keeps the
 * commit seals that reached quorum, ceil(2n/3)). The genesis block's time is whatever its file said, so it is left out.
 */
export function chainHealth({ blocks, n, now, firstBlockAt = 0, head = -1, tail = true, since = 0 }) {
  // `since`: the operator's measurement start (EXPLORER_STATUS_SINCE); nothing before it counts
  const from = Math.max(now - 86_400, since);
  // the genesis block carries whatever time its file was given: health starts at block 1
  const chain = blocks[0]?.n === 0 ? blocks.slice(1) : blocks;
  const i0 = chain.findIndex((b) => b.ts >= from);
  const bs = i0 < 0 ? [] : chain.slice(i0);
  // the window starts a day ago, or at the first block the explorer holds if that is later
  const start = chain.length ? Math.max(from, chain[0].ts) : now;
  const window = Math.max(0, now - start);
  // every gap over 6 s counts as stalled (a block is due every 2 s), including one that began before the window
  let stalled = 0; let longest = 0; let prevTs = i0 > 0 ? chain[i0 - 1].ts : null;
  for (const b of bs) {
    if (prevTs != null) {
      // with a measurement start, a gap that began before it counts only from it
      const dt = b.ts - (since > now - 86_400 ? Math.max(prevTs, start) : prevTs); longest = Math.max(longest, dt);
      if (dt > 6) stalled += Math.max(0, b.ts - Math.max(prevTs, start) - 2);
    }
    prevTs = b.ts;
  }
  const lastTs = chain.at(-1)?.ts;
  // the time since the last block counts only when the explorer can see the chain's head (`tail`): an explorer that
  // lost its node, or is still reading the chain, does not know the chain is stalled
  if (tail && lastTs != null && now - lastTs > 6) stalled += Math.max(0, now - Math.max(lastTs, start) - 2);
  // Besu's QBFT quorum: ceil(2n/3) commit seals
  const quorum = n ? Math.ceil((2 * n) / 3) : null;
  const recent = blocks.slice(-120).filter((b) => b.sig != null && b.n > 0);
  return {
    window: Math.round(window), uptime: window > 0 ? Math.max(0, Math.min(1, 1 - Math.max(0, stalled) / window)) : null, longestGap: longest,
    firstTry: bs.length ? bs.filter((b) => !b.round).length / bs.length : null,
    // Besu keeps the commit seals that reached quorum, so a healthy block shows the quorum, not every validator
    quorumMet: recent.length && quorum ? recent.filter((b) => b.sig >= quorum).length / recent.length : null,
    quorum, firstBlockAt: firstBlockAt || null, totalBlocks: head + 1,
  };
}

/** Public checkpoints of the network on Base (checkpoint.src.mjs): "D369" · 01 · chain id · block number · block hash. */
export const CHECKPOINT_TO = '0x0000000000000000000000000000000000036900';
const CHECKPOINT_TAG = '4433363901';
export function checkpointData(chainId, n, hash) {
  if (!Number.isSafeInteger(chainId) || chainId < 0 || !Number.isSafeInteger(n) || n < 0 || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new RangeError('checkpoint needs a chain id, a block number and a 32-byte hash');
  return `0x${CHECKPOINT_TAG}${chainId.toString(16).padStart(16, '0')}${n.toString(16).padStart(16, '0')}${hash.slice(2).toLowerCase()}`;
}
/**
 * Whether a checkpoint holds (audit 2026-12-03, CH-12): the transaction read on Base (`tx`, and `second` when a second
 * Base RPC is configured), this chain's block read from the chain RPC (`ours`), and the entry of the checkpoint file
 * (`cp`, whose writer is `fileWriter`) must all agree. The writer is the one pinned in the explorer's own configuration
 * (`pinnedWriter`, CHECKPOINT_WRITER), never what the file says: with no pinned writer the answer is "unverified",
 * never ok, and a file that names another writer fails. Returns { ok, why } (and `unverified` when nothing could be
 * checked against a pin) with a plain reason.
 */
export function checkpointVerdict({ tx, second, ours, cp, chainId, fileWriter, pinnedWriter }) {
  const low = (a) => (typeof a === 'string' ? a.toLowerCase() : '');
  const writer = low(pinnedWriter);
  if (!writer) return { ok: false, unverified: true, why: 'unverified: the checkpoint writer is not pinned on this explorer' };
  if (fileWriter && low(fileWriter) !== writer) return { ok: false, why: 'the checkpoint file names another writer than the one this explorer pins' };
  if (!tx) return { ok: false, why: 'the transaction is not on Base' };
  if (second !== undefined) {
    const same = (k) => low(second?.[k]) === low(tx[k]);
    if (!second || !same('from') || !same('to') || !same('input') || !same('blockHash')) return { ok: false, why: 'two Base RPCs disagree about the transaction' };
  }
  if (low(tx.to) !== CHECKPOINT_TO) return { ok: false, why: 'the transaction went elsewhere' };
  if (low(tx.input) !== checkpointData(chainId, cp.n, cp.hash).toLowerCase()) return { ok: false, why: 'the transaction holds other data' };
  if (low(tx.from) !== writer) return { ok: false, why: 'another account wrote it' };
  if (!ours) return { ok: false, why: 'this chain’s block could not be read' };
  if (low(ours.hash) !== low(cp.hash)) return { ok: false, why: 'the checkpoint file and this chain disagree on the block hash' };
  return { ok: true, why: `read on Base${second !== undefined ? ' (two RPCs)' : ''}: the writer, the address and the block hash match this chain` };
}
export function parseCheckpointData(data) {
  const d = String(data ?? '').toLowerCase().replace(/^0x/, '');
  if (d.length !== 10 + 16 + 16 + 64 || !d.startsWith(CHECKPOINT_TAG)) return null;
  return { chainId: parseInt(d.slice(10, 26), 16), n: parseInt(d.slice(26, 42), 16), hash: `0x${d.slice(42)}` };
}

/**
 * History timestamped in Bitcoin (plan 043 step 1): fleet/origin-ots.sh `block` stamps, each hour, this exact statement
 * for the newest block with OpenTimestamps. The network sends no transaction anywhere: the ots client gives the public
 * calendars only a salted digest, and they fold many digests into one Bitcoin transaction of their own. A block hash
 * commits to every block before it, so one stamp whose Bitcoin attestation holds (bitcoinStampRow: checked against the
 * block's header) shows the history up to that block existed by that Bitcoin block's time.
 */
export function blockStatement(chainId, n, hash) {
  if (!Number.isSafeInteger(chainId) || chainId < 0 || !Number.isSafeInteger(n) || n < 0 || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new RangeError('a block statement needs a chain id, a block number and a 32-byte hash');
  return `drive369 block\nchain ${chainId}\nnumber ${n}\nhash ${hash.toLowerCase()}\n`;
}
/** The statement's fields when it is byte for byte what blockStatement writes, else null. */
export function parseBlockStatement(text) {
  const m = /^drive369 block\nchain (0|[1-9]\d{0,15})\nnumber (0|[1-9]\d{0,15})\nhash (0x[0-9a-f]{64})\n$/.exec(String(text ?? ''));
  if (!m) return null;
  const chainId = Number(m[1]); const n = Number(m[2]);
  return Number.isSafeInteger(chainId) && Number.isSafeInteger(n) ? { chainId, n, hash: m[3] } : null;
}
/** A detached OpenTimestamps proof starts with this magic, version 1, then the file's hash op (0x08 = SHA-256). */
const OTS_MAGIC = [0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00, 0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94];
/** The SHA-256 (hex) a detached .ots proof is for, read from its header; null when it is not a SHA-256 proof. */
export function otsFileDigest(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : null;
  const at = OTS_MAGIC.length;
  if (!b || b.length < at + 2 + 32 || OTS_MAGIC.some((x, i) => b[i] !== x) || b[at] !== 0x01 || b[at + 1] !== 0x08) return null;
  return Array.from(b.subarray(at + 2, at + 34), (x) => x.toString(16).padStart(2, '0')).join('');
}
/**
 * Whether one stamp holds: `name` is the block number from the file name, `statement` the .txt, `ots` the proof's
 * bytes, `ours` this chain's block hash at that number (read from the chain, never from the file), `chainId` this
 * chain's id. Returns { ok, why }; `retry` marks a check that could not be made yet (the block could not be read).
 */
export function bitcoinStampVerdict({ name, statement, ots, ours, chainId }) {
  const st = parseBlockStatement(statement);
  if (!st) return { ok: false, why: 'the statement is not in the stamped format' };
  if (st.n !== name) return { ok: false, why: 'the statement names another block than its file' };
  if (st.chainId !== chainId) return { ok: false, why: 'the statement is for another chain' };
  // the ots client creates the proof file before it writes it: a proof shorter than its header is still being written
  if (!(ots instanceof Uint8Array) || ots.length < OTS_MAGIC.length + 34) return { ok: false, retry: true, why: 'the proof is still being written' };
  const digest = otsFileDigest(ots);
  if (!digest) return { ok: false, why: 'the proof file is not an OpenTimestamps SHA-256 proof' };
  if (digest !== createHash('sha256').update(String(statement), 'utf8').digest('hex')) return { ok: false, why: 'the proof is for other bytes than the statement' };
  if (ours === undefined) return { ok: false, retry: true, why: 'this chain’s block could not be read yet' };
  if (!ours) return { ok: false, why: 'this chain has no block at that number' };
  if (String(ours).toLowerCase() !== st.hash) return { ok: false, why: 'the stamped hash and this chain’s block hash differ: the history was changed after it was stamped' };
  return { ok: true, why: 'the statement matches this chain’s block, and the proof is for the statement' };
}

/**
 * One stamp's Bitcoin side, joined to its chain verdict (pre-audit fix #19, OTS-1). `btc` is the protocol's
 * bitcoinStampCheck on the proof (the operations evaluated from the statement's digest, each Bitcoin attestation
 * compared with its block's header as two sources gave it), or null when this explorer has no checker (pq.mjs missing).
 * Only 'verified' makes a stamp attested. A proof whose attestation does not hold, or that is not a proof at all, makes
 * the stamp fail like a hash mismatch would; 'retry' (a header not obtained yet) claims nothing either way.
 */
export function bitcoinStampRow(chain, btc) {
  if (!chain.ok) return { ok: false, why: chain.why, ...(chain.retry ? { retry: true } : {}), attested: false, btcHeight: null, btcState: 'not checked', btcWhy: null };
  if (!btc) return { ok: true, why: chain.why, attested: false, btcHeight: null, btcState: 'unchecked', btcWhy: 'this explorer has no OpenTimestamps checker (pq.mjs missing)' };
  if (btc.state === 'failed' || btc.state === 'malformed') return { ok: false, why: btc.why, attested: false, btcHeight: null, btcState: btc.state, btcWhy: btc.why };
  const verified = btc.state === 'verified';
  return { ok: true, why: chain.why, attested: verified, btcHeight: verified ? btc.height : null, ...(verified ? { btcTime: btc.time } : {}), btcState: btc.state, btcWhy: btc.why };
}

/**
 * The append-only list of every stamp this explorer has seen (pre-audit fix #19): one JSON line per stamp,
 * { n, s, t, h }, with s the SHA-256 of its statement (the .ots changes when `ots upgrade` adds Bitcoin, the statement
 * never does), t when it was first seen (not hashed), and h a hash chain over every line before it. A stamp file that disappears,
 * or a statement whose bytes change, stays visible against this list. It catches deletion by anyone who cannot also
 * rewrite this file; the host's own user can. The head is published (/api/bitcoin, /api/bitcoin/index): the
 * stamping host's head is recorded off that host by fleet/ots-mirror.mjs, which alerts when an earlier head is no longer
 * a prefix; the public explorer's own head is kept only by whoever reads and saves it.
 */
export const STAMP_INDEX_GENESIS = '0'.repeat(64);
export function stampIndexEntry(prevHead, { n, s, t }) {
  if (!Number.isSafeInteger(n) || n < 0 || !/^[0-9a-f]{64}$/.test(s) || !Number.isSafeInteger(t) || !/^[0-9a-f]{64}$/.test(prevHead)) throw new RangeError('a stamp index entry needs a number, a statement hash, a time and the previous head');
  // the time is kept but not hashed: a line lost in a crash and written again later gives the same head
  return { n, s, t, h: createHash('sha256').update(`drive369/ots-index/v1\n${prevHead}\n${n}\n${s}`, 'utf8').digest('hex') };
}
/**
 * The list read back: entries in order, the head, and `broken` (the 1-based line where the chain or a line fails;
 * entries stop before it). `torn` instead of `broken` when only the last line fails and has no newline after it: an
 * append cut by a crash, which the explorer drops (nothing it vouched for was in that line).
 */
export function readStampIndex(text) {
  const entries = []; let head = STAMP_INDEX_GENESIS; let broken = null;
  const raw = String(text ?? '');
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) { if (i === lines.length - 1) break; broken = i + 1; break; }
    let e = null;
    try { const j = JSON.parse(line); e = stampIndexEntry(head, j); if (e.h !== j.h) e = null; } catch { e = null; }
    if (!e) {
      if (i === lines.length - 1 && !raw.endsWith('\n')) return { entries, head, broken: null, torn: true };
      broken = i + 1; break;
    }
    entries.push(e); head = e.h;
  }
  // a whole last line with its newline cut off is kept, but the file needs that newline before the next append
  if (!broken && raw && !raw.endsWith('\n')) return { entries, head, broken: null, torn: true };
  return { entries, head, broken };
}

/**
 * Which Bitcoin headers to ask for this round (pre-audit fix #19): the heights stamps wait on, not yet held, newest
 * first, at most `max`, leaving out heights still backing off (`wait`: height → { fails, next }). A height that cannot
 * be had (above the tip, or sources that keep disagreeing) so never holds up the others.
 */
export function headersToFetch(rows, held, wait, now, max) {
  const heights = new Set(rows.filter((r) => r.btcState === 'retry' && r.btcClaim != null && !held.has(r.btcClaim)).map((r) => r.btcClaim));
  return [...heights].filter((h) => (wait.get(h)?.next ?? 0) <= now).sort((a, b) => b - a).slice(0, max);
}
/** After a failed fetch: wait 2, 4, 8 … minutes, at most 6 hours. */
export function headerBackoff(prev, now) {
  const fails = (prev?.fails ?? 0) + 1;
  return { fails, next: now + Math.min(6 * 3600_000, 60_000 * 2 ** fails) };
}
/** `ots stamp` and `ots upgrade` write a proof in place: one changed in the last two minutes that does not read may still be being written. */
export const proofMayBeWriting = (mtimeMs, now) => Number.isFinite(mtimeMs) && now - mtimeMs < 120_000;

/**
 * How current the stamps are (pre-audit fix #19): `rows` the checked stamps in block order, each `at` the stamped
 * block's own chain timestamp (never the file's time, which a copy resets). An alert when the newest stamp is older than
 * `alertS` (the hourly job stopped or its copies stopped arriving), or the newest stamp checked against Bitcoin older
 * than `verifiedAlertS` (attestations normally follow within a few hours). `holes` are stretches between consecutive
 * stamps longer than `alertS`: history that has no stamp of its own (the next stamp still covers it, later).
 */
export function bitcoinGap(rows, now, { alertS = 3 * 3600, verifiedAlertS = 12 * 3600 } = {}) {
  const dated = rows.filter((r) => r.ok && Number.isFinite(r.at));
  const newest = dated.at(-1) ?? null;
  const verified = dated.filter((r) => r.attested).at(-1) ?? null;
  const holes = [];
  for (let i = 1; i < dated.length; i++) {
    const seconds = dated[i].at - dated[i - 1].at;
    if (seconds > alertS) holes.push({ from: dated[i - 1].n, to: dated[i].n, seconds });
  }
  const stampAgeS = newest ? Math.max(0, now - newest.at) : null;
  const verifiedAgeS = verified ? Math.max(0, now - verified.at) : null;
  const why = [];
  if (newest && stampAgeS > alertS) why.push(`no new stamp for ${Math.round(stampAgeS / 60)} min`);
  if (newest && (verifiedAgeS == null || verifiedAgeS > verifiedAlertS)) why.push(verified ? `the newest stamp checked against Bitcoin is ${Math.round(verifiedAgeS / 3600)} h old` : 'no stamp has been checked against Bitcoin yet');
  return {
    newestStampAt: newest?.at ?? null, stampAgeS, newestVerifiedAt: verified?.at ?? null, verifiedAgeS, alertAfterS: alertS, verifiedAlertAfterS: verifiedAlertS,
    alert: why.length > 0, why: why.join('; ') || null, holeCount: holes.length, holes: holes.slice(-10).reverse(),
  };
}

/**
 * The one word for the stamps. After a start the files are read first: until the first round over them ends, a stamp not
 * read yet is neither missing nor late, and the state is 'starting'. A stamp that was read and does not hold, or a broken
 * index, is a mismatch at once. A first round that has not ended after `limitMs` excuses nothing any more.
 */
export function stampsStarting(firstRoundDone, sinceStartMs, limitMs = 5 * 60_000) {
  return !firstRoundDone && sinceStartMs < limitMs;
}
export function bitcoinState({ failures, broken, late, starting }) {
  return failures || broken ? 'mismatch' : starting ? 'starting' : late ? 'stale' : 'running';
}

/**
 * The seconds without a block, by hour (unix hour → seconds), for a gap from one block's time to the next: a block is
 * due every 2 s, so a gap over 6 s counts as down from 2 s after the earlier block until the later one, split over the
 * hours it covers (a halt across midnight belongs to both days).
 */
export function stallByHour(fromTs, toTs) {
  const out = {};
  if (!(toTs - fromTs > 6)) return out;
  let t = fromTs + 2;
  while (t < toTs) {
    const hour = Math.floor(t / 3600);
    const end = Math.min(toTs, (hour + 1) * 3600);
    out[hour] = (out[hour] ?? 0) + (end - t);
    t = end;
  }
  return out;
}

/**
 * Daily uptime for the status page: for each of the last `days` days, the share of its measured time (from the first
 * block or the day's start, to now or the day's end) with blocks coming. `stall` maps unix hours to seconds down.
 * The 30-day figure weighs each day by its measured seconds, so a partial first day or today counts for what it is.
 */
export function dailyUptime({ stall, firstTs, now, days = 90 }) {
  const today = Math.floor(now / 86_400);
  const out = [];
  let up = 0; let total = 0;
  for (let d = today - days + 1; d <= today; d++) {
    const start = Math.max(d * 86_400, firstTs); const end = Math.min((d + 1) * 86_400, now);
    if (!firstTs || end <= start) { out.push({ d, uptime: null }); continue; }
    let s = 0;
    for (let k = 0; k < 24; k++) s += stall[d * 24 + k] ?? 0;
    s = Math.min(s, end - start);
    out.push({ d, uptime: 1 - s / (end - start), stall: Math.round(s) });
    if (d > today - 30) { up += end - start - s; total += end - start; }
  }
  return { days: out, uptime30: total > 0 ? up / total : null };
}

/** Methods the public RPC passes to the node: reads of blocks, transactions, receipts, accounts, contract calls and logs. */
export const PUBLIC_RPC_METHODS = new Set(['eth_chainId', 'net_version', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getTransactionCount', 'eth_getBalance', 'eth_getCode', 'eth_getBlockTransactionCountByNumber', 'eth_gasPrice', 'eth_syncing', 'net_peerCount', 'web3_clientVersion', 'eth_call', 'eth_getLogs']);

/**
 * Gas one public eth_call may use, and what it gets when it names none (the node would allow the whole block gas limit).
 * 5 million: a contract's views take far less, and a few calls at the whole block's limit would keep a shared node busy.
 */
export const PUBLIC_CALL_GAS = 5_000_000;
/** Blocks one public eth_getLogs may cover: about 2.8 hours of 2-second blocks. */
export const PUBLIC_LOG_RANGE = 5000;
/** Logs one public eth_getLogs may return; a larger answer asks for a smaller range. */
export const PUBLIC_LOG_MAX = 2000;

/** Checks one JSON-RPC call for the public RPC: null when it may go to the node, else the JSON-RPC error to answer. */
export function rpcCallError(call) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return { code: -32600, message: 'invalid request' };
  if (typeof call.method !== 'string' || !PUBLIC_RPC_METHODS.has(call.method)) return { code: -32601, message: 'method not offered: this RPC only reads' };
  const params = call.params ?? [];
  // a contract call carries calldata, so it may be longer; the whole request stays under 4 KB
  if (!Array.isArray(params) || JSON.stringify(params).length > (call.method === 'eth_call' ? 3072 : 1024)) return { code: -32602, message: 'invalid params' };
  return null;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH32 = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const TAGS = new Set(['latest', 'safe', 'finalized', 'earliest']);
const invalid = (message) => ({ error: { code: -32602, message } });
/** a string that matches: arrays and other shapes never pass a pattern by being turned into text */
const is = (re, v) => typeof v === 'string' && re.test(v);

/**
 * The params a public eth_call or eth_getLogs goes to the node with, or the error to answer (other methods pass as they are).
 * eth_call: one call to a contract (from, to, data or input, gas, value 0) at a block tag or number, no state overrides;
 * gas at most PUBLIC_CALL_GAS and set to it when absent. eth_getLogs: one filter by blockHash, or by a range of at most
 * PUBLIC_LOG_RANGE blocks, with at most 10 addresses and 4 topic positions. The filter goes to the node unchanged, so the
 * node resolves "latest" and answers a range past its head as it would anywhere. head (the node's head as last seen, or
 * -1 when not recent) only sizes a range with a tag at one end; it is taken 2 blocks high, since the node may be ahead.
 */
export function publicParams(method, params, head) {
  if (method === 'eth_call') {
    if (params.length < 1 || params.length > 2) return invalid('eth_call takes a call and a block; state overrides are not offered');
    const [c, block = 'latest'] = params;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return invalid('the call must be an object');
    for (const k of Object.keys(c)) if (!['from', 'to', 'data', 'input', 'gas', 'value'].includes(k)) return invalid(`call field "${k}" is not offered: from, to, data, input, gas, value`);
    if (!is(ADDRESS, c.to)) return invalid('to: a contract address');
    if (c.from !== undefined && !is(ADDRESS, c.from)) return invalid('from: an address');
    for (const k of ['data', 'input']) if (c[k] !== undefined && !is(DATA, c[k])) return invalid(`${k}: hex bytes`);
    if (c.data !== undefined && c.input !== undefined && c.data !== c.input) return invalid('data and input differ');
    if (c.value !== undefined && !(is(QUANTITY, c.value) && BigInt(c.value) === 0n)) return invalid('value: 0, nothing is sent');
    if (c.gas !== undefined && !(is(QUANTITY, c.gas) && BigInt(c.gas) <= BigInt(PUBLIC_CALL_GAS))) return invalid(`gas: at most ${PUBLIC_CALL_GAS}`);
    if (!(TAGS.has(block) || is(QUANTITY, block))) return invalid('block: latest, safe, finalized, earliest or a number');
    return { params: [{ ...c, gas: c.gas ?? '0x' + PUBLIC_CALL_GAS.toString(16) }, block] };
  }
  if (method === 'eth_getLogs') {
    if (params.length !== 1) return invalid('eth_getLogs takes one filter');
    const f = params[0];
    if (!f || typeof f !== 'object' || Array.isArray(f)) return invalid('the filter must be an object');
    for (const k of Object.keys(f)) if (!['fromBlock', 'toBlock', 'address', 'topics', 'blockHash'].includes(k)) return invalid(`filter field "${k}" is not offered`);
    const addresses = f.address === undefined ? [] : Array.isArray(f.address) ? f.address : [f.address];
    if (addresses.length > 10 || (Array.isArray(f.address) && !addresses.length) || !addresses.every((a) => is(ADDRESS, a))) return invalid('address: one address or a list of up to 10');
    if (f.topics !== undefined) {
      if (!Array.isArray(f.topics) || f.topics.length > 4) return invalid('topics: up to 4 positions');
      for (const t of f.topics) {
        const ok = t === null || is(HASH32, t) || (Array.isArray(t) && t.length >= 1 && t.length <= 4 && t.every((x) => is(HASH32, x)));
        if (!ok) return invalid('topics: each position null, a 32-byte hash or a list of up to 4');
      }
    }
    if (f.blockHash !== undefined) {
      if (!is(HASH32, f.blockHash) || f.fromBlock !== undefined || f.toBlock !== undefined) return invalid('blockHash: a block hash, without fromBlock or toBlock');
      return { params: [f] };
    }
    const tagged = (v) => v === undefined || v === 'latest' || v === 'safe' || v === 'finalized';
    const end = (v) => (v === 'earliest' ? 0 : is(QUANTITY, v) ? parseInt(v, 16) : NaN);
    for (const v of [f.fromBlock, f.toBlock]) if (!tagged(v) && !Number.isSafeInteger(end(v))) return invalid('fromBlock, toBlock: latest, safe, finalized, earliest or a number');
    if ((tagged(f.fromBlock) || tagged(f.toBlock)) && !(Number.isSafeInteger(head) && head >= 0)) return { error: { code: -32005, message: 'the newest block is not known yet, retry shortly' } };
    const from = tagged(f.fromBlock) ? head + 2 : end(f.fromBlock);
    const to = tagged(f.toBlock) ? head + 2 : end(f.toBlock);
    if (!tagged(f.fromBlock) && !tagged(f.toBlock) && from > to) return invalid('fromBlock is after toBlock');
    if (to - from + 1 > PUBLIC_LOG_RANGE) return invalid(`a range of at most ${PUBLIC_LOG_RANGE} blocks: ask in steps, or by blockHash`);
    return { params: [f] };
  }
  return { params };
}

/**
 * A read whose answer never changes once it exists: by hash, or at a block number below head (QBFT blocks are final).
 * head is the node's head as last seen, -1 when not recent: then nothing numbered counts as final.
 */
export function rpcImmutable(method, params = [], head = -1) {
  const below = (v) => is(QUANTITY, v) && head > 0 && parseInt(v, 16) < head;
  return method === 'eth_getBlockByHash' || method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt'
    || (method === 'eth_getBlockByNumber' && is(/^0x[0-9a-f]+$/i, params[0]))
    || (method === 'eth_call' && below(params[1]))
    || (method === 'eth_getLogs' && (params[0]?.blockHash !== undefined || below(params[0]?.toBlock)));
}

/** What a public RPC request costs against a visitor's 300 a minute: a contract call 2, a logs query 5, anything else 1. */
const RPC_COST = new Map([['eth_call', 2], ['eth_getLogs', 5]]);
export function rpcCost(calls) {
  return calls.reduce((s, c) => s + (RPC_COST.get(c && typeof c === 'object' ? c.method : undefined) ?? 1), 0);
}

/**
 * The HTTP status of a single (not batched) public RPC answer. Contract calls and logs always answer 200 with a JSON-RPC
 * error, as ethers and viem expect (they turn other statuses into transport errors and retry a 503); the older methods
 * keep the statuses they had.
 */
export function rpcHttpStatus(answer, method) {
  if (!answer.error || method === 'eth_call' || method === 'eth_getLogs') return 200;
  const c = answer.error.code;
  return c === -32601 ? 403 : c === -32602 || c === -32600 ? 400 : c === -32005 ? 503 : 502;
}

/** An origin anchor transaction's log length and head, when it is one (to the origin address, origin calldata). */
export function parseOriginAnchor(to, input) {
  const k = classifyTx(to, input);
  return k.type === 'origin' ? { count: k.count, head: k.head } : null;
}

// ---------- the Proof of Origin log, checked here (the same rules as packages/protocol: origin.ts, signed.ts) ----------

/** Canonical JSON: sorted keys, no spaces, safe integers only (protocol signed.ts canonicalJson). */
export function canonicalJson(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new Error('canonical JSON allows safe integers only'); return String(v); }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v !== 'object') throw new Error('not JSON');
  return `{${Object.keys(v).sort().map((k) => { if (v[k] === undefined) throw new Error(`undefined value at "${k}"`); return `${JSON.stringify(k)}:${canonicalJson(v[k])}`; }).join(',')}}`;
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** A Ghost ID's Ed25519 public key (base32, RFC 4648, lower case, 52 characters), or null when it is not one. */
export function ghostIdKey(id) {
  if (typeof id !== 'string' || id.length !== 52 || id !== id.toLowerCase()) return null;
  const out = []; let bits = 0; let value = 0;
  for (const ch of id) { const i = B32.indexOf(ch); if (i < 0) return null; value = (value << 5) | i; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; } }
  // the 4 bits left over must be zero, or another spelling of the same key would pass (protocol: ghostIdOf(key) === signer)
  if (out.length !== 32 || (value & ((1 << bits) - 1)) !== 0) return null;
  return Buffer.from(out);
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const SIGNED_DOMAIN = 'drive369/v3/signed/';

/** True when a signed object (kind, body, signer, sig) holds: Ed25519 over domain ‖ kind ‖ NUL ‖ canonical body. */
export function signedHolds(o) {
  try {
    // an envelope version this check does not know is refused by name, never tried as Ed25519 (docs/FORMATS.md)
    if (o?.v !== undefined) return false;
    const key = ghostIdKey(o?.signer);
    // a 64-byte Ed25519 signature in canonical base64url (86 characters, no padding), as the protocol decodes it
    if (!key || typeof o.kind !== 'string' || typeof o.sig !== 'string' || !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(o.sig)) return false;
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI, key]), format: 'der', type: 'spki' });
    return edVerify(null, Buffer.from(`${SIGNED_DOMAIN}${o.kind}\0${canonicalJson(o.body)}`, 'utf8'), pub, Buffer.from(o.sig, 'base64url'));
  } catch { return false; }
}

// ── post-quantum records (plan 042): composite ML-DSA-65 + Ed25519, RFC 10073 ───────────────────────────────────
// Node 22 has no ML-DSA, so the composite check comes from pq.mjs, an esbuild bundle of packages/protocol/src/
// composite.ts made at deploy time (README); server.mjs hands it in. Without it, a post-quantum claim does not hold here.
let compositeVerify = null;
/** (publicKey, message, signature, ctx) → boolean: protocol composite.ts compositeVerify. */
export function setCompositeVerify(fn) { compositeVerify = typeof fn === 'function' ? fn : null; }
const SIGNED_V2_DOMAIN = 'drive369/v3/signed-v2/';
const SIGNED_V2_CTX = Buffer.from('drive369/v3/signed-v2', 'utf8');
const COMPOSITE_PUBLIC_KEY = 1984;

/** A `v: 2` signed object (signed.ts verifyHybrid): `key` is the composite key its signer bound. */
export function hybridHolds(o, key) {
  try {
    if (!compositeVerify || o?.v !== 2 || typeof o.pqk !== 'string' || !/^[0-9a-f]{64}$/.test(o.pqk) || typeof o.sig !== 'string') return false;
    const ed = ghostIdKey(o.signer);
    const k = key ? Buffer.from(key) : null;
    if (!ed || !k || k.length !== COMPOSITE_PUBLIC_KEY) return false;
    if (createHash('sha256').update(k).digest('hex') !== o.pqk) return false;
    if (!k.subarray(COMPOSITE_PUBLIC_KEY - 32).equals(ed)) return false;
    // only the spelling the protocol writes (base64urlDecode): no padding, no other characters, canonical last bits
    const sig = Buffer.from(o.sig, 'base64url');
    if (!/^[A-Za-z0-9_-]+$/.test(o.sig) || sig.toString('base64url') !== o.sig) return false;
    const msg = Buffer.from(`${SIGNED_V2_DOMAIN}${o.kind}\0${o.pqk}\0${canonicalJson(o.body)}`, 'utf8');
    return compositeVerify(new Uint8Array(k), new Uint8Array(msg), new Uint8Array(sig), new Uint8Array(SIGNED_V2_CTX)) === true;
  } catch { return false; }
}

/** The key a `pq_key` binding publishes, or null when it does not hold (pqKey.ts pqKeyProblem, at the binding's time). */
export function bindingKey(r) {
  try {
    const b = r?.body;
    if (r?.kind !== 'pq_key' || r.v !== 2 || !b || b.v !== 1 || b.alg !== 'mldsa65-ed25519' || typeof b.pk !== 'string' || Object.keys(b).length !== 4 || !Number.isSafeInteger(b.at)) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(b.pk)) return null;
    const k = Buffer.from(b.pk, 'base64url');
    if (k.length !== COMPOSITE_PUBLIC_KEY || k.toString('base64url') !== b.pk) return null;
    return hybridHolds(r, k) ? k : null;
  } catch { return null; }
}

const GENESIS = '0'.repeat(64);
/** An origin log entry's hash, from its own content (protocol origin.ts originEntryHash). */
export function originEntryHash(e) {
  return createHash('sha256').update(`ghostdrive/origin/v1\0${canonicalJson({ seq: e.seq, claim: e.claim, receivedAt: e.receivedAt, prev: e.prev })}`, 'utf8').digest('hex');
}

/** One entry on its own: its hash is its content's, and its claim is an origin claim its signer signed. */
/**
 * One entry on its own. `keys`: signer → { key, seq } of its binding (protocol OriginKeyInfo). A post-quantum claim
 * holds only with a binding placed before it.
 */
export function originEntryHolds(e, keys = new Map()) {
  try {
    if (e.hash !== originEntryHash(e)) return false;
    if (e?.claim?.kind === 'pq_key') return bindingKey(e.claim) !== null;
    if (e?.claim?.kind !== 'origin_claim') return false;
    if (e.claim.v === undefined) return signedHolds(e.claim);
    const k = keys.get(e.claim.signer);
    return !!k && k.seq < e.seq && hybridHolds(e.claim, k.key);
  } catch { return false; }
}
/** A classical claim made after its signer had bound a post-quantum key: what a forger of Ed25519 would send. */
export function originDowngrade(e, keys = new Map()) {
  const k = keys.get(e?.claim?.signer);
  return e?.claim?.kind === 'origin_claim' && e.claim.v === undefined && !!k && k.seq < e.seq;
}
/** A binding entry from the log's /origin/key: its own hash and the binding hold. { key, seq, hash } or null. */
export function bindingInfo(e, signer) {
  try {
    if (e?.claim?.kind !== 'pq_key' || e.claim.signer !== signer || !Number.isSafeInteger(e.seq) || typeof e.hash !== 'string' || e.hash !== originEntryHash(e)) return null;
    const key = bindingKey(e.claim);
    return key ? { key, seq: e.seq, hash: e.hash } : null;
  } catch { return null; }
}
/** A binding's place: the log from it to an anchored head links and hashes (protocol verifyBindingRun). */
export function bindingRunProblem(run, info, anchorCount, anchorHead) {
  const head = run[0];
  if (!head || head.seq !== info.seq || head.hash !== info.hash || head?.claim?.kind !== 'pq_key') return 'the key binding is not in the log as given';
  if (head.hash !== originEntryHash(head) || !bindingKey(head.claim)) return 'the key binding does not hold';
  let prev = head;
  for (const e of run.slice(1).filter((x) => x.seq < anchorCount)) {
    if (e.seq !== prev.seq + 1 || e.prev !== prev.hash || e.receivedAt < prev.receivedAt || e.hash !== originEntryHash(e)) return `entry ${e.seq}: does not link`;
    prev = e;
  }
  if (prev.seq !== anchorCount - 1) return 'the log did not give the stretch up to the anchor';
  return prev.hash === String(anchorHead).toLowerCase() ? null : 'the log does not end at the anchored head';
}
/** A key binding entry, not a claim: never listed, counted or looked up as one. */
export const isBindingEntry = (e) => e?.claim?.kind === 'pq_key';

/** A run of entries after `first` (protocol verifyOriginRun): each in sequence, linked, in time, hashed and signed. Returns the problem or null. */
export function originRunProblem(run, first, keys = new Map(), opts = {}) {
  let prev = first;
  for (const e of run) {
    if (e.seq !== (prev ? prev.seq + 1 : 0)) return `entry ${e.seq}: out of sequence`;
    if (e.prev !== (prev ? prev.hash : GENESIS)) return `entry ${e.seq}: does not link to the one before`;
    if (prev && e.receivedAt < prev.receivedAt) return `entry ${e.seq}: time goes back`;
    // a proof (opts.pqOutsideRun 'links'): a post-quantum claim whose signer's binding is not in the run is checked by
    // hash and link only, as protocol verifyOriginProof does
    // ... and a binding in a proof run is checked by hash only and teaches no key, so a proof never depends on pq.mjs
    const linksOnly = opts.pqOutsideRun === 'links' && (isBindingEntry(e) || (e?.claim?.kind === 'origin_claim' && e.claim.v !== undefined && !keys.has(e.claim.signer)));
    if (linksOnly ? e.hash !== originEntryHash(e) : !originEntryHolds(e, keys)) return `entry ${e.seq}: its hash or signature does not hold`;
    if (isBindingEntry(e) && !linksOnly) {
      if (keys.has(e.claim.signer)) return `entry ${e.seq}: a second post-quantum key for this Ghost ID`;
      keys.set(e.claim.signer, { key: bindingKey(e.claim), seq: e.seq, hash: e.hash });
    }
    prev = e;
  }
  return null;
}

/**
 * One claim as the explorer shows it. v2 claims state an intent (signed, approved, rejected) and may answer a request
 * (envelope); v1 claims only registered. The signer's title is never passed on: the public view shows a document by its
 * SHA-256 only, so nobody's words are published here (12 Dec 2026, after an explicit title reached the public feed).
 */
export function originStatement(e) {
  const b = e?.claim?.body ?? {};
  return {
    seq: e.seq, receivedAt: e.receivedAt, signer: e.claim?.signer, at: b.at, kind: b.kind, size: b.size, sha256: b.sha256,
    intent: b.v === 2 && ['signed', 'approved', 'rejected', 'registered'].includes(b.intent) ? b.intent : 'registered',
    envelope: b.v === 2 && /^[0-9a-f]{32}$/.test(b.envelope ?? '') ? b.envelope : '',
  };
}

/** Entries of the log's tail the feed reads in one request (the relay serves up to 500 a page): the list and today's figures. */
export const ORIGIN_FEED_WINDOW = 500;
/** Entries the feed answers with at most, and by default. */
export const ORIGIN_FEED_MAX = 100;
export const ORIGIN_FEED_DEFAULT = 30;

/**
 * The latest signed claims of the Proof of Origin log, newest first, from a run of its tail (`entries`, as the relay
 * gave them). Nothing is taken on the relay's word:
 *   - an entry whose hash or signature does not hold is dropped and counted (`refused`);
 *   - an entry is `anchored` only by an anchor read on this chain (`chainAnchors`: { count, head, tx, block, at } from
 *     the explorer's own index): the first one with count > seq whose head is the hash of entry count-1, with every
 *     entry from this one to that one linked to the one before. That entry is always inside the run: the run is the
 *     log's tail, and an anchor never covers more than the log holds;
 *   - `relayAnchored` (the relay's /origin/stats anchoredLedger) only says the relay reports the entry anchored when
 *     this chain's index could not show it (the ledger is away, or the explorer is still catching up). It is shown as
 *     the log's word, never with a block.
 * Times are the log's own (receivedAt, ms). Today is the UTC day of `now`; `partial` when the run does not reach back
 * to its start, so the figures are a lower bound.
 */
export function originFeed({ entries, chainAnchors = [], relayAnchored = 0, labels = {}, now = Date.now(), keys = new Map() }) {
  const seen = new Set();
  const run = (Array.isArray(entries) ? entries : [])
    .filter((e) => Number.isSafeInteger(e?.seq) && e.seq >= 0 && !seen.has(e.seq) && seen.add(e.seq))
    .sort((a, b) => a.seq - b.seq);
  // keys learnt in log order: a binding in the window teaches its key from its own place on; a second one does not
  // hold; keys bound before the window come from the caller (the log's /origin/key), placed before it
  const holds = run.map((e) => {
    if (!isBindingEntry(e)) return originEntryHolds(e, keys);
    // without the composite check (pq.mjs not deployed) a binding is taken by its hash and teaches no key: it is not a
    // row, and the feed must not count it as refused
    if (!compositeVerify) return e.hash === originEntryHash(e);
    if (keys.has(e.claim.signer) || !originEntryHolds(e, keys)) return false;
    keys.set(e.claim.signer, { key: bindingKey(e.claim), seq: e.seq, hash: e.hash });
    return true;
  });
  const refused = holds.filter((x) => !x).length;
  // an anchor read on this chain, by the last entry it covers (seq count-1): only one whose head is that entry's hash
  // (an anchor with another head cannot hide the right one), and of two that match, the earlier block
  const hashAt = new Map(run.map((e) => [e.seq, e.hash]));
  const at = new Map();
  for (const a of chainAnchors) {
    if (!Number.isSafeInteger(a?.count) || a.count < 1 || typeof a.head !== 'string') continue;
    const k = a.count - 1;
    if (a.head.toLowerCase() !== hashAt.get(k)) continue;
    if (!at.has(k) || (a.block ?? Infinity) < (at.get(k).block ?? Infinity)) at.set(k, a);
  }
  const rows = [];
  // newest to oldest: the anchor carried down is the earliest that covers the entry, while every link holds
  let cover = null;
  for (let i = run.length - 1; i >= 0; i--) {
    const e = run[i];
    const a = at.get(e.seq);
    if (holds[i] && a && a.head.toLowerCase() === e.hash) cover = a;
    if (holds[i] && !isBindingEntry(e)) {
      const s = originStatement(e);
      rows.push({
        ...s, signerLabel: typeof labels[s.signer] === 'string' ? labels[s.signer] : null, hash: e.hash, anchored: !!cover, pq: e.claim.v === 2, downgrade: originDowngrade(e, keys),
        anchor: cover ? { block: cover.block ?? null, tx: cover.tx ?? null, at: cover.at ?? null, count: cover.count } : null,
        relayAnchored: !cover && e.seq < relayAnchored,
      });
    }
    const before = run[i - 1];
    if (!(holds[i] && before && holds[i - 1] && e.seq === before.seq + 1 && e.prev === before.hash && e.receivedAt >= before.receivedAt)) cover = null;
  }
  const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
  const today = rows.filter((r) => r.receivedAt >= dayStart);
  const oldest = run[0];
  return {
    entries: rows, refused, logLength: run.length ? run.at(-1).seq + 1 : 0,
    today: {
      since: dayStart, claims: today.length, signers: new Set(today.map((r) => r.signer)).size,
      approved: today.filter((r) => r.intent === 'approved').length, rejected: today.filter((r) => r.intent === 'rejected').length,
      partial: !!oldest && oldest.seq > 0 && oldest.receivedAt >= dayStart,
    },
  };
}

/**
 * Reads the log's tail from the relay and makes the feed of it (originFeed). The I/O is passed in, so it is tested with
 * a fake relay: get(path) answers the relay's JSON or throws (the caller bounds the time). Two requests, one after the
 * other: /origin/stats for the log's length, then that tail of /origin/log. A relay that does not answer, or answers
 * nonsense, gives an empty list and the reason, never an error.
 */
export async function readOriginFeed({ get, chainAnchors = () => [], labels = {}, now = () => Date.now(), window = ORIGIN_FEED_WINDOW, keyOf = async () => null }) {
  const away = (reason) => ({ reachable: false, reason, entries: [], refused: 0, logLength: null, today: null });
  let stats; let page;
  try {
    stats = await get('/origin/stats');
    // the log's length: `entries` once bindings are in it (they are not claims), `claims` from a relay before that
    const total = Number.isSafeInteger(stats?.entries) ? stats.entries : stats?.claims;
    if (!Number.isSafeInteger(total) || total < 0) return away('the log answered without its length');
    if (total === 0) return { ...originFeed({ entries: [], now: now() }), reachable: true, reason: null };
    page = await get(`/origin/log?from=${Math.max(0, total - window)}&limit=${window}`);
  } catch { return away('the Proof of Origin log did not answer'); }
  if (!Array.isArray(page?.entries)) return away('the log answered without entries');
  const relayAnchored = Number.isSafeInteger(stats.anchoredLedger) ? stats.anchoredLedger : 0;
  const entries = page.entries.slice(0, window);
  const keys = new Map();
  // bindings made before the window, for every signer in it whose binding is not inside it (asked in parallel): classical
  // signers too, or a classical claim from a signer bound before the window would never show as a downgrade
  const inWindow = new Set(entries.filter((e) => e?.claim?.kind === 'pq_key').map((e) => e.claim.signer));
  const first = entries[0]?.seq ?? 0;
  await Promise.all([...new Set(entries.filter((e) => e?.claim?.kind === 'origin_claim' && typeof e.claim.signer === 'string' && !inWindow.has(e.claim.signer)).map((e) => e.claim.signer))].map(async (signer) => {
    const k = await keyOf(signer).catch(() => null);
    if (k && k.seq < first) keys.set(signer, k);
  }));
  return { ...originFeed({ entries, chainAnchors: chainAnchors(), relayAnchored, labels, now: now(), keys }), reachable: true, reason: null };
}

// ---------- zero-knowledge registry anchor (plan 044 step 5) ----------
/**
 * RegistryAnchor's read functions (packages/contracts/contracts/RegistryAnchor.sol), by selector: the explorer has no
 * ABI library, and a test keeps these equal to the compiled ABI.
 */
export const REGISTRY_SELECTORS = { vkHash: '0x4fe840f5', committeeHash: '0x609d4544', checkpointCount: '0x1f618cd2', checkpointAt: '0xff9536db' };
export function checkpointAtData(i) {
  if (!Number.isSafeInteger(i) || i < 0) throw new RangeError('a checkpoint index');
  return `${REGISTRY_SELECTORS.checkpointAt}${i.toString(16).padStart(64, '0')}`;
}
const word = (hex, i) => hex.slice(2 + i * 64, 2 + (i + 1) * 64);
/** One `checkpointAt(i)` answer (a static struct: eight words), or null when it is not one. */
export function decodeRegistryCheckpoint(hex) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]{512}$/.test(hex)) return null;
  const h = hex.toLowerCase();
  const n = (i) => Number(BigInt(`0x${word(h, i)}`));
  return {
    head: `0x${word(h, 0)}`, count: n(1), baseHead: `0x${word(h, 2)}`, baseCount: n(3), proofHash: `0x${word(h, 4)}`,
    blockNumber: n(5), timestamp: n(6), publisher: `0x${word(h, 7).slice(24)}`,
  };
}
/**
 * What does not hold about an anchor (empty when it holds): its verification key and committee must be the ones this
 * explorer pins (another deployment, or another circuit, otherwise), and its checkpoints one chain from zero, each
 * extending the one before with a larger count.
 */
export function registryProblems({ vkHash, committeeHash, checkpoints, pinnedVk, pinnedCommittee }) {
  const out = [];
  const low = (x) => String(x ?? '').toLowerCase();
  if (low(vkHash) !== low(pinnedVk)) out.push('the anchor’s verification key is not the pinned registry v2 key');
  if (low(committeeHash) !== low(pinnedCommittee)) out.push('the anchor’s committee is not the pinned committee');
  let head = `0x${'0'.repeat(64)}`; let count = 0;
  for (const [i, c] of checkpoints.entries()) {
    if (low(c.baseHead) !== head || c.baseCount !== count) { out.push(`checkpoint ${i} does not extend the one before it`); break; }
    if (!(c.count > count)) { out.push(`checkpoint ${i} does not add entries`); break; }
    head = low(c.head); count = c.count;
  }
  return out;
}
/** The CIDv1 (raw, sha2-256, base32) of a block whose SHA-256 is `proofHash`: where the proof is fetched from. */
export function proofCid(proofHash) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(proofHash)) throw new RangeError('a 32-byte hash');
  const bytes = [0x01, 0x55, 0x12, 0x20, ...proofHash.slice(2).match(/../g).map((x) => parseInt(x, 16))];
  let bits = 0; let v = 0; let s = '';
  for (const b of bytes) { v = (v << 8) | b; bits += 8; while (bits >= 5) { s += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) s += B32[(v << (5 - bits)) & 31];
  return `b${s}`;
}
/** The evidence level every registry checkpoint must declare (registryV2.ts DEFAULT_MIN_LEVEL). */
export const REGISTRY_MIN_LEVEL = 2;
const FIELD_DEC = /^\d{1,78}$/;
const asWord = (dec) => {
  if (typeof dec !== 'string' || !FIELD_DEC.test(dec)) return null;
  const hex = BigInt(dec).toString(16);
  return hex.length > 64 ? null : `0x${hex.padStart(64, '0')}`;
};
/**
 * Why a fetched proof is not the anchored checkpoint's (null when it is). A proof file hashing to the anchored
 * proofHash only shows these are the anchored bytes; its public input (o1js proof JSON: head, count, base head, base
 * count, committee hash, evidence level, as decimal field elements) must also state that checkpoint, the pinned
 * committee and level E2. The SNARK itself is not verified here.
 */
export function proofInputProblem(body, checkpoint, pinnedCommittee) {
  let json;
  try { json = JSON.parse(typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { return 'the proof file is not a proof (not JSON)'; }
  const input = json && typeof json === 'object' ? json.publicInput : null;
  if (!Array.isArray(input) || input.length !== 6 || input.some((v) => asWord(v) === null)) return 'the proof file has no registry public input';
  const [head, count, baseHead, baseCount, committee, minLevel] = input;
  const low = (x) => String(x ?? '').toLowerCase();
  if (asWord(head) !== low(checkpoint.head) || asWord(count) !== asWord(String(checkpoint.count))) return 'the proof states another head or count than the anchored checkpoint';
  if (asWord(baseHead) !== low(checkpoint.baseHead) || asWord(baseCount) !== asWord(String(checkpoint.baseCount))) return 'the proof states another base than the anchored checkpoint';
  if (asWord(committee) !== low(pinnedCommittee)) return 'the proof is for another committee than the pinned one';
  if (minLevel !== String(REGISTRY_MIN_LEVEL)) return `the proof declares evidence level E${minLevel}, not E${REGISTRY_MIN_LEVEL}`;
  return null;
}
/**
 * The registry's state, from what was configured and what was read (plan 044 step 5), so the page never says more
 * than was checked: off (not configured), broken (a configured value is malformed, or the anchor does not hold),
 * unread (never read since start, or no contract at the address), stale (read before, not for STALE_S), empty (read,
 * no checkpoint), unproven (newest proof not fetched and hashed, or the roles not read yet), running (all of it
 * checked). `proof` is true when the newest proof was fetched, hashed and states that checkpoint (proofInputProblem),
 * false or null when it was not fetched, or the problem's text when it was fetched and states something else: then the
 * anchor does not hold. `roles` is null until the anchor's admin, signers, thresholds and publishers were read, else
 * { problems } from registryRoleProblems: any problem reads broken.
 */
export const REGISTRY_STALE_S = 600;
const BYTES32 = /^0x[0-9a-f]{64}$/;
export function registryState({ anchorEnv, vkPin, committeePin, read, error, readAt, now, proof, roles }) {
  if (!anchorEnv) return { state: 'off', problems: [] };
  const bad = [];
  if (!/^0x[0-9a-fA-F]{40}$/.test(anchorEnv)) bad.push('REGISTRY_ANCHOR is not an address');
  if (!BYTES32.test(String(vkPin ?? '').toLowerCase())) bad.push('REGISTRY_VK_HASH is not set to a 32-byte hash');
  if (!BYTES32.test(String(committeePin ?? '').toLowerCase())) bad.push('REGISTRY_COMMITTEE_HASH is not set to a 32-byte hash');
  if (bad.length) return { state: 'broken', problems: bad };
  if (!read) return { state: 'unread', problems: [], reason: error ?? 'the explorer has just started' };
  const problems = registryProblems({ vkHash: read.vkHash, committeeHash: read.committeeHash, checkpoints: read.checkpoints, pinnedVk: vkPin, pinnedCommittee: committeePin });
  if (problems.length) return { state: 'broken', problems };
  // who can change the anchor (REG-1): a difference from the record is shown, and the point is never Live with it
  if (roles?.problems?.length) return { state: 'broken', problems: roles.problems };
  if (error && now - readAt > REGISTRY_STALE_S) return { state: 'stale', problems: [], reason: error };
  if (!read.checkpoints.length) return { state: 'empty', problems: [] };
  if (typeof proof === 'string') return { state: 'broken', problems: [proof] };
  if (!roles) return { state: 'unproven', problems: [], reason: 'the anchor’s signers and publishers have not been read yet' };
  return { state: proof === true ? 'running' : 'unproven', problems: [] };
}
/** A 32-byte word as an eth_call answers it, or null (no contract answers "0x"). */
export function readBytes32(answer) {
  const a = String(answer ?? '').toLowerCase();
  return BYTES32.test(a) ? a : null;
}
/** A response body read up to `max` bytes; null when it is longer (it is never held whole beyond that). */
export async function readCapped(response, max) {
  const len = Number(response.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(len) && len > max) return null;
  if (!response.body) return null;
  const chunks = []; let size = 0;
  for await (const c of response.body) {
    size += c.length;
    if (size > max) { try { await response.body.cancel?.(); } catch { /* gone */ } return null; }
    chunks.push(c);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

// ---------- who may change the registry anchor (REG-1) ----------
/**
 * RegistryAnchor's admin can replace the signer committee, the publishers and both thresholds in one transaction each,
 * with no delay (RegistryAnchor.sol setSigners, setPublisher, setPublisherThreshold). The pinned key and committee hash
 * do not show that, so the explorer also reads who holds these roles now and compares them with the record:
 * packages/contracts/deployments/6290369-registry-v3.json and config/registry-publishers.json. A test keeps this copy
 * equal to both files; when the owner moves a role (docs/ops/REGISTRY-ADMIN.md), both change in the same pull request.
 */
export const REGISTRY_ROLES = {
  anchor: '0xf0dfb18a77c2a195a03760282b13225d0717e3c3',
  block: 1753522,
  admin: '0xb1d789896de4f5f296a253fb6e3895f900bb951a',
  signers: ['0x63454a8e40d603a6fa0a5064299a9bf72b557602', '0xbace41fae32326e70c1e27a4da45049f30cde17a', '0xe4730dc780cfe9ae9ab9c8674766a98e7e292db4'],
  threshold: 2,
  publisherThreshold: 2,
  publishers: ['0x2ec38869756981ff6dae85e00e43a58586aa9307', '0x8b517ad8c61238af370c24a26b6f3b639d5018f9'],
};
/** The role reads, by selector (a test keeps them equal to the compiled functions). */
export const REGISTRY_ROLE_SELECTORS = { signers: '0x46f0975a', threshold: '0x42cde4e8', publisherThreshold: '0x07716ab8', admin: '0xf851a440', pendingAdmin: '0x26782247', publishers: '0x0a4d85cd' };
/** keccak256("PublisherSet(address,bool)"): the only record of who was made or unmade a publisher (a mapping has no list). */
export const PUBLISHER_SET_TOPIC = '0x7caa8f8f06897e1155bc1f07edd62aa5b0c96ea5f16f620688d633a9769ff4b8';
const ADDRESS_WORD = /^0x0{24}([0-9a-f]{40})$/;
/** `publishers(address)`'s calldata: asked of each recorded publisher, so that check does not rest on the logs alone. */
export function publishersData(address) {
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new RangeError('a lower-case address');
  return `${REGISTRY_ROLE_SELECTORS.publishers}${address.slice(2).padStart(64, '0')}`;
}
/** An address as an eth_call answers it (one word, the top 12 bytes zero), or null. */
export function readAddress(answer) {
  const m = ADDRESS_WORD.exec(String(answer ?? '').toLowerCase());
  return m ? `0x${m[1]}` : null;
}
/** A small whole number as an eth_call answers it (one word), or null. */
export function readUint(answer) {
  const a = String(answer ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(a)) return null;
  const n = BigInt(a);
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}
/** `signers()`'s answer, an ABI-encoded address[] (offset 32, length, then one word each, nothing after), or null. */
export function readAddressArray(answer) {
  const a = String(answer ?? '').toLowerCase();
  if (!/^0x([0-9a-f]{64})+$/.test(a)) return null;
  const words = a.slice(2).match(/.{64}/g);
  if (words.length < 2 || BigInt(`0x${words[0]}`) !== 32n) return null;
  const n = BigInt(`0x${words[1]}`);
  if (n > 64n || BigInt(words.length) !== 2n + n) return null;
  const out = words.slice(2).map((w) => readAddress(`0x${w}`));
  return out.every(Boolean) ? out : null;
}
/**
 * The publishers that `PublisherSet` logs leave set, replayed in chain order onto `start` (a Set of lower-case
 * addresses). A log that is not one (wrong address, topic or data) makes the whole answer unusable: null.
 */
export function replayPublisherSet(start, logs, anchor) {
  const out = new Set(start);
  const sorted = [...logs].sort((x, y) => Number(BigInt(x.blockNumber) - BigInt(y.blockNumber)) || Number(BigInt(x.logIndex) - BigInt(y.logIndex)));
  for (const l of sorted) {
    if (String(l.address).toLowerCase() !== anchor || String(l.topics?.[0]).toLowerCase() !== PUBLISHER_SET_TOPIC) return null;
    const who = readAddress(l.topics?.[1]);
    const allowed = readUint(l.data);
    if (!who || (allowed !== 0 && allowed !== 1)) return null;
    if (allowed) out.add(who); else out.delete(who);
  }
  return out;
}
/**
 * How the anchor's roles differ from the record (empty when they match): the admin, a pending admin, the signers
 * (as a set) and the threshold, the publisher threshold, and the publishers the logs leave set.
 */
export function registryRoleProblems(read, rec = REGISTRY_ROLES) {
  const out = [];
  const same = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
  if (read.admin !== rec.admin) out.push(`the anchor’s admin is ${read.admin ?? 'unreadable'}, not the recorded ${rec.admin}`);
  if (read.pendingAdmin !== `0x${'0'.repeat(40)}`) out.push(`an admin handover to ${read.pendingAdmin ?? 'an unreadable address'} is pending`);
  if (!read.signers || !same(read.signers, rec.signers)) out.push('the anchor’s checkpoint signers are not the recorded committee');
  if (read.threshold !== rec.threshold) out.push(`the anchor needs ${read.threshold ?? '?'} committee signatures, not the recorded ${rec.threshold}`);
  if (read.publisherThreshold !== rec.publisherThreshold) out.push(`the anchor needs ${read.publisherThreshold ?? '?'} publishers, not the recorded ${rec.publisherThreshold}`);
  if (!read.publishers) out.push('the anchor’s publishers could not be read');
  else {
    const extra = [...read.publishers].filter((p) => !rec.publishers.includes(p));
    const missing = rec.publishers.filter((p) => !read.publishers.has(p));
    if (extra.length) out.push(`${extra.length === 1 ? 'an address that is' : `${extra.length} addresses that are`} not a recorded publisher can publish`);
    if (missing.length) out.push(`${missing.length === 1 ? 'a recorded publisher is' : 'the recorded publishers are'} not set on the anchor`);
  }
  // asked of the anchor directly, not only replayed from its logs
  if (read.recordedSet && rec.publishers.some((p) => read.recordedSet[p] !== true) && !out.some((x) => /recorded publisher/.test(x))) out.push('the anchor does not answer that every recorded publisher is set, though its logs say so');
  return out;
}

// ---------- the overview's network figures (server.mjs readNet) ----------
/** Devices and kept bytes are sampled every 5 minutes; a day of samples is kept. */
export const NET_SAMPLE_EVERY = 300_000;
export const NET_SAMPLES = 288;
const DAY_MS = 86_400_000;
const count = (x) => { const n = Number(x); return Number.isFinite(n) && n >= 0 ? n : null; };

/** The relay's /pulse/stats as the overview shows it; anything not a finite count reads as unknown (null). */
export function pulseFrom(v, now) {
  if (!v || typeof v !== 'object') return null;
  const byHour = Array.isArray(v.recent?.byHour) ? v.recent.byHour.slice(-24).map((x) => count(x) ?? 0) : [];
  return { at: now, online: count(v.online), nodes: count(v.nodes), joined: count(v.joined?.total), joinedToday: count(v.joined?.today), byHour };
}
/** The storage broker's /storage/stats as the overview shows it. */
export function storageFrom(v, now) {
  if (!v || typeof v !== 'object') return null;
  return { at: now, keptBytes: count(v.keptBytes), segments: count(v.segments), waitingBlocks: count(v.waitingBlocks) };
}
/** Adds a sample when the last one is about an interval old, keeping at most NET_SAMPLES. Returns whether it added. */
export function addSample(samples, s, now) {
  if (samples.length && now - samples.at(-1).t < NET_SAMPLE_EVERY - 5_000) return false;
  samples.push({ t: now, ...s });
  if (samples.length > NET_SAMPLES) samples.splice(0, samples.length - NET_SAMPLES);
  return true;
}
/** The samples of the last `ms` (a day by default). */
export const samplesWithin = (samples, now, ms = DAY_MS) => (samples ?? []).filter((x) => x && x.t >= now - ms && x.t <= now);

/**
 * One round of the overview's network reads (server.mjs readNet): `pulse` and `storage` are Promise.allSettled
 * results. A source that answered replaces its figures; one that is down keeps its last answer (with its own time).
 * A sample is taken only of what answered in this round.
 */
export function applyNetRound(net, samples, { pulse, storage }, now) {
  const p = pulse?.status === 'fulfilled' ? pulseFrom(pulse.value, now) : null;
  const st = storage?.status === 'fulfilled' ? storageFrom(storage.value, now) : null;
  if (p) net.pulse = p;
  if (st) net.storage = st;
  if (p || st) addSample(samples, { online: p?.online ?? null, nodes: p?.nodes ?? null, kept: st?.keptBytes ?? null }, now);
  return net;
}

/** The relay's own /origin/stats: whether its post-quantum mode is on, and how many Ghost IDs bound a key. */
export function originStatsFrom(v, now) {
  if (!v || typeof v !== 'object') return null;
  return { at: now, on: v.pq === 1 || v.pq === true, keys: count(v.pqKeys), claims: count(v.claims), entries: count(v.entries) };
}

/** An empty tally of the Proof of Origin log. */
export const newTally = () => ({ next: 0, lastHash: '', logCount: 0, keys: 0, hybrid: 0, classical: 0, firstPqAt: 0, since: { hybrid: 0, classical: 0 }, days: new Map(), readAt: 0 });
/**
 * Adds a page of the Proof of Origin log to the tally `t`, in order from t.next. A claim counts as hybrid when the log
 * writes it as the composite ML-DSA-65 + Ed25519 envelope (v 2); `since` counts claims after the log's first
 * post-quantum key, by place in the log. `logCount` and `logHead` are the count and head hash the log's checkpoint
 * states (the head is the hash of its last entry).
 *  - 'ok': the page was added;
 *  - 'gap': an entry is not the next one (the page started elsewhere): nothing after it is added;
 *  - 'reset': the log is not the one tallied (it is shorter than the tally, of the same length with another head, or
 *    an entry does not chain to the last one counted): the tally starts over from 0 and the caller reads again.
 */
export function tallyOrigin(t, entries, logCount, logHead) {
  if (Number.isSafeInteger(logCount) && logCount < t.next) { Object.assign(t, newTally()); return 'reset'; }
  if (logCount === t.next && t.next > 0 && t.lastHash && typeof logHead === 'string' && logHead && logHead !== t.lastHash) { Object.assign(t, newTally()); return 'reset'; }
  if (Number.isSafeInteger(logCount)) t.logCount = logCount;
  for (const e of entries) {
    if (!Number.isSafeInteger(e?.seq) || e.seq !== t.next) return 'gap';
    if (t.next > 0 && t.lastHash && e.prev !== t.lastHash) { Object.assign(t, newTally()); return 'reset'; }
    t.next++; t.lastHash = typeof e.hash === 'string' ? e.hash : '';
    const c = e.claim ?? {};
    const at = Number(e.receivedAt);
    if (c.kind === 'pq_key') { t.keys++; if (!t.firstPqAt && Number.isFinite(at)) t.firstPqAt = at; continue; }
    if (c.kind !== 'origin_claim') continue;
    const pq = c.v === 2;
    t[pq ? 'hybrid' : 'classical']++;
    if (t.keys > 0) t.since[pq ? 'hybrid' : 'classical']++;
    if (Number.isFinite(at)) {
      const d = Math.floor(at / DAY_MS);
      const x = t.days.get(d) ?? { hybrid: 0, classical: 0 };
      x[pq ? 'hybrid' : 'classical']++; t.days.set(d, x);
    }
  }
  return 'ok';
}
/** The tally as the overview shows it, with the last 14 UTC days. */
export function tallyView(t, now) {
  const today = Math.floor(now / DAY_MS);
  const days = [];
  for (let d = today - 13; d <= today; d++) days.push({ d, ...(t.days.get(d) ?? { hybrid: 0, classical: 0 }) });
  // counting: the tally has not reached the end of the log yet (a first read, or one after a restart of the log)
  return { at: t.readAt, length: t.next, logCount: Math.max(t.logCount, t.next), counting: t.logCount > t.next, keys: t.keys, hybrid: t.hybrid, classical: t.classical, firstPqAt: t.firstPqAt || null, since: { ...t.since }, days };
}

// ---------- 369 Commons (plans/045-commons-route-b.md) ----------
/**
 * The Commons page reads two published files and the anchor. The manifest (config/registry/manifest.json) lists the
 * entries in fold order; the anchor on chain fixes only their number and the head. Each entry hash and the head are
 * Poseidon over Pasta fields (o1js), which this dependency-free explorer cannot compute: it checks the files' shape and
 * compares the manifest's length with the anchored count, and says so ("count only"). A file that does not hold is
 * shown as broken with no items, never half-read.
 */
export const COMMONS_CHAIN_ID = 6290369;
/** KernelBoard v5 (src/components/zk/registryEntries.ts KERNELBOARD_V5). */
export const COMMONS_BOARD = '0x4ce0495cf9b6b925ee37623a14c262a46f14395f';
/** Items the page lists, newest first (so also the Origin lookups a round makes), and memory blocks it lists. */
export const COMMONS_ITEMS_MAX = 20;
export const COMMONS_BLOCKS_MAX = 50;
const C_HEX64 = /^[0-9a-f]{64}$/;
/** A canonical Ghost ID (src/components/zk/commonsItem.ts): 52 lowercase base32 letters, the last a or q. */
const C_GHOST = /^[a-z2-7]{51}[aq]$/;
/** An entry hash as the manifest writes it: a Pasta field element in decimal (Field.toString()). */
const C_FIELD = /^(0|[1-9]\d{0,77})$/;
const cLevel = (x) => Number.isInteger(x) && x >= 2 && x <= 6;
const cSeq = (x) => Number.isSafeInteger(x) && x >= 0;
const cHex = (x) => typeof x === 'string' && C_HEX64.test(x);

/**
 * A manifest of version 1 or 2 read into rows of named fields only (nothing else a file holds is passed on), with what
 * does not hold. Shape only: the entry hashes are not recomputed here (no Poseidon).
 */
export function commonsManifest(m) {
  const problems = []; const entries = [];
  if (!m || typeof m !== 'object' || Array.isArray(m) || !Array.isArray(m.entries)) return { entries, problems: ['not a manifest (version, chainId, board, entries[])'] };
  if (m.version !== 1 && m.version !== 2) problems.push('version must be 1 or 2');
  if (m.chainId !== COMMONS_CHAIN_ID) problems.push(`not a manifest for chain ${COMMONS_CHAIN_ID}`);
  if (m.board !== COMMONS_BOARD) problems.push('the board is not KernelBoard v5');
  const hashes = new Set(); const items = new Set(); const proposals = new Set();
  for (const [i, e] of m.entries.entries()) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) { problems.push(`entry ${i}: not an entry`); continue; }
    // a version 1 manifest's entries carry no v: they are all version 1
    const v = m.version === 1 ? 1 : e.v;
    if (m.version === 1 && e.v !== undefined) { problems.push(`entry ${i}: a version 1 manifest's entries carry no v`); continue; }
    if (typeof e.entryHash !== 'string' || !C_FIELD.test(e.entryHash)) { problems.push(`entry ${i}: entryHash is not a field element`); continue; }
    if (hashes.has(e.entryHash)) problems.push(`entry ${i}: entryHash twice`);
    hashes.add(e.entryHash);
    if (!cLevel(e.level)) problems.push(`entry ${i}: level outside E2–E6`);
    if (v === 1) {
      if (!cSeq(e.proposal) || !cHex(e.contentHash)) { problems.push(`entry ${i}: a version 1 entry needs a proposal id and a content hash`); continue; }
      if (proposals.has(e.proposal)) problems.push(`entry ${i}: a proposal twice`);
      proposals.add(e.proposal);
      entries.push({ v: 1, proposal: e.proposal, contentHash: e.contentHash, entryHash: e.entryHash, level: e.level });
    } else if (v === 2) {
      if (!cHex(e.item) || !cSeq(e.originSeq) || !cHex(e.originHash) || typeof e.author !== 'string' || !C_GHOST.test(e.author) || !cHex(e.prefilter)) {
        problems.push(`entry ${i}: a version 2 entry needs item, originSeq, originHash, author and prefilter`); continue;
      }
      if (items.has(e.item)) problems.push(`entry ${i}: item twice`);
      items.add(e.item);
      entries.push({ v: 2, item: e.item, originSeq: e.originSeq, originHash: e.originHash, author: e.author, prefilter: e.prefilter, entryHash: e.entryHash, level: e.level });
    } else problems.push(`entry ${i}: v must be 1 or 2`);
  }
  return { entries, problems };
}

/**
 * The withdrawn list (config/registry/withdrawn.json): [{entryHash, reason, at, record}]. Only the entry hashes are
 * kept; a list that does not hold is reported, and the page then serves no item at all: a withdrawn item must never
 * show because its list could not be read.
 */
export function commonsWithdrawn(list) {
  const hashes = new Set(); const problems = [];
  if (!Array.isArray(list)) return { hashes, problems: ['the withdrawn list is not a list'] };
  for (const [i, w] of list.entries()) {
    if (!w || typeof w !== 'object' || typeof w.entryHash !== 'string' || !C_FIELD.test(w.entryHash)) { problems.push(`withdrawn ${i}: no entryHash`); continue; }
    if (!['revoked', 'notice', 'appeal'].includes(w.reason)) problems.push(`withdrawn ${i}: reason must be revoked, notice or appeal`);
    hashes.add(w.entryHash);
  }
  return { hashes, problems };
}

/** The SHA-256 whose Origin record the page looks up for an entry: the item record (v2) or the content hash (v1). */
export const commonsSealHash = (e) => (e.v === 2 ? e.item : e.contentHash);

/**
 * What the Origin log says about an entry's record, from the notary's own answer (server.mjs originView: signatures
 * and entry hashes checked, the log recomputed to an anchor read on this chain). Only what holds data is returned:
 * null when the log did not answer, or for v1 with no claim (its content hash is of a proposal's text, not of a sealed
 * file). For v2 the earliest claim must be the manifest's Origin entry (seq) by its author; the Origin entry hash is
 * not compared (the notary's answer does not carry it).
 * The manifest's entry must be signed (intent), by the author, and the earliest claim must be the author's too.
 */
export function commonsSeal(view, e) {
  if (!view || !view.reachable) return null;
  const sha256 = commonsSealHash(e);
  const claims = Array.isArray(view.claims) ? view.claims : [];
  if (!claims.length) return e.v === 2 ? { sha256, claims: 0 } : null;
  const first = claims[0];
  const out = { sha256, claims: claims.length, first: { seq: first.seq, signer: first.signer, intent: first.intent } };
  // the notary keeps at most 50 claims: when the manifest's own entry is not among them, nothing is said either way
  if (e.v === 2) {
    const own = claims.find((c) => c.seq === e.originSeq);
    if (own) out.matches = own.signer === e.author && own.intent === 'signed' && first.signer === e.author;
    // refused claims count too: the relay's list of 50 may have been cut before the check dropped any
    else if (claims.length + (view.refused ?? 0) < 50) out.matches = false;
  }
  if (view.proven) { out.block = view.proven.block; out.at = view.proven.at; }
  if (view.broken) out.broken = view.broken;
  return out;
}

const COMMONS_SOURCE = {
  manifest: 'a published file read by this explorer, not read from the chain',
  verified: 'count only',
  why: 'Entry hashes and the head are Poseidon hashes (o1js). This explorer computes no Poseidon: it checks the manifest’s shape and compares its entry count with the count anchored on chain; it does not recompute the head.',
};

/**
 * The /api/commons answer. `on`: COMMONS_PAGE=on and a manifest path set; otherwise exactly {state: "off"}.
 * `manifest`: {json} or {error}; `withdrawn`: null (no list configured), {json} or {error}; `registry`: the explorer's
 * registrySummary(); `checkpoints`: the anchored checkpoints, oldest first; `seals`: SHA-256 → the notary's answer.
 * Admitted items are the manifest's first `anchored` entries (fold order): the anchor decides how many, the file only
 * names them. Entries past the anchored count are only counted. A withdrawn entry is its position and "withdrawn".
 */
export function commonsView({ on, manifest, withdrawn, registry, checkpoints = [], seals = new Map() }) {
  if (!on) return { state: 'off' };
  const problems = [];
  const m = !manifest || manifest.error ? { entries: [], problems: [manifest?.error ?? 'the manifest could not be read'] } : commonsManifest(manifest.json);
  problems.push(...m.problems);
  const w = !withdrawn ? { hashes: new Set(), problems: [] } : withdrawn.error ? { hashes: new Set(), problems: [withdrawn.error] } : commonsWithdrawn(withdrawn.json);
  problems.push(...w.problems);
  if (problems.length) return { state: 'broken', problems: problems.slice(0, 20), source: COMMONS_SOURCE };
  const total = m.entries.length;
  const out = { state: 'on', source: COMMONS_SOURCE, counts: { manifest: total } };
  if (registry && registry.state !== 'off') out.anchor = { state: registry.state, ...(registry.address ? { address: registry.address } : {}), checkpoints: registry.count ?? 0, ...(registry.latest ? { head: registry.latest.head, block: registry.latest.blockNumber } : {}) };
  // only an anchor that holds (key, committee and one chain of checkpoints, read recently) says how many are admitted
  if (!registry || !['running', 'unproven', 'empty'].includes(registry.state)) {
    out.reason = !registry || registry.state === 'off' ? 'the registry anchor is not configured on this explorer' : `the registry anchor reads ${registry.state}`;
    return out;
  }
  const anchored = registry.entries ?? 0;
  out.counts.anchored = anchored;
  out.counts.match = total === anchored ? 'equal' : total > anchored ? 'manifest ahead: entries waiting for a checkpoint' : 'manifest behind: the published file lacks anchored entries';
  const admitted = m.entries.slice(0, Math.min(anchored, total));
  out.admitted = anchored;
  out.withdrawn = admitted.filter((e) => w.hashes.has(e.entryHash)).length;
  out.pending = Math.max(0, total - anchored);
  out.blocks = checkpoints.map((c, index) => ({ index, head: c.head, count: c.count, block: c.blockNumber, at: c.timestamp, proofHash: c.proofHash })).slice(-COMMONS_BLOCKS_MAX).reverse();
  out.items = admitted.map((e, position) => ({ e, position })).slice(-COMMONS_ITEMS_MAX).reverse().map(({ e, position }) => {
    if (w.hashes.has(e.entryHash)) return { position, withdrawn: true };
    const row = { position, v: e.v, level: `E${e.level}` };
    if (e.v === 1) { row.proposal = e.proposal; row.contentHash = e.contentHash; } else { row.item = e.item; row.author = e.author; row.originSeq = e.originSeq; }
    const seal = commonsSeal(seals.get(commonsSealHash(e)), e);
    if (seal) row.seal = seal;
    return row;
  });
  return out;
}
/** The SHA-256s to look up in the Origin log for the listed items, newest first; withdrawn items never. */
export function commonsLookups(view) {
  return (view?.items ?? []).filter((x) => !x.withdrawn).map((x) => x.item ?? x.contentHash).filter((x) => cHex(x));
}

// ---------- visitors (audit 2026-12-10, EXP-5, EXP-7, M-2) ----------
/** The eight 16-bit groups of an IPv6 address node:net accepts (zone and brackets removed first), or null. */
function ipv6Groups(s) {
  let text = s;
  // a trailing dotted IPv4 (::ffff:1.2.3.4) is two groups
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === null ? [] : Array(8 - left.length - right.length).fill('0');
  const groups = [...left, ...fill, ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}
/**
 * The rate-limit keys of one visitor's address, from the parsed address so every way of writing it gives the same key:
 * `key` is the IPv4 address or the IPv6 /64 (one home or phone gets a whole /64, and rotating inside it must not reset
 * the count), `wide` the IPv6 /48 the /64 sits in (one site's prefix, capped as a whole), null for IPv4. An IPv4-mapped
 * IPv6 address is its IPv4. Anything that is not an address shares one key; it never throws.
 */
export function visitorKeys(ip) {
  const s = String(ip ?? '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (isIPv4(s)) return { key: s, wide: null };
  const g = isIPv6(s) ? ipv6Groups(s) : null;
  if (!g) return { key: 'unknown', wide: null };
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return { key: [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.'), wide: null };
  const hex = (xs) => xs.map((x) => x.toString(16)).join(':');
  return { key: `${hex(g.slice(0, 4))}::/64`, wide: `${hex(g.slice(0, 3))}::/48` };
}
/** A caller on the explorer's own machine, which reaches /rpc with no proxy header. */
export function isLoopback(addr) {
  const s = String(addr ?? '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (/^127\./.test(visitorKeys(s).key)) return true;
  const g = isIPv6(s) ? ipv6Groups(s) : null;
  return !!g && g.slice(0, 7).every((x) => x === 0) && g[7] === 1;
}
/**
 * Requests per key per minute, in a table of at most `max` keys. A key seen again moves to the newest end, and a new
 * key when the table is full pushes out the one unseen longest (least recently used): new visitors are never refused
 * because the table is full, and nothing scans the table. A pushed-out key starts again from zero when it returns.
 */
export class RateTable {
  constructor({ limit, max = 50_000, windowMs = 60_000 }) { this.limit = limit; this.max = max; this.windowMs = windowMs; this.map = new Map(); }
  /** Counts `cost` against `key` and says whether the key is still within its limit for this minute. */
  take(key, cost = 1, now = Date.now()) {
    let b = this.map.get(key);
    if (b) this.map.delete(key);
    else if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    if (!b || now - b.at > this.windowMs) b = { n: 0, at: now };
    b.n += cost;
    this.map.set(key, b);
    return b.n <= this.limit;
  }
  get size() { return this.map.size; }
}
/**
 * At most `per` requests of one visitor at a time on the paths that go to the node or the relay, so one visitor cannot
 * hold the shared slots that every other visitor's block, transaction and notary lookups wait for. `run` refuses with
 * `busy()` past that; the count is released when the request ends, however it ends.
 */
export class PerVisitor {
  constructor(per, busy) { this.per = per; this.busy = busy; this.map = new Map(); }
  async run(key, fn) {
    const n = this.map.get(key) ?? 0;
    if (n >= this.per) throw this.busy();
    this.map.set(key, n + 1);
    try { return await fn(); } finally {
      const left = (this.map.get(key) ?? 1) - 1;
      if (left > 0) this.map.set(key, left); else this.map.delete(key);
    }
  }
}
