#!/usr/bin/env node
/**
 * OpenTimestamps stamp mirror (pre-audit fix #19): copies stamps from where they are made to another
 * host, adding only. One round per run; a user timer runs it (fleet/ots-mirror-*.service/.timer).
 *
 *   node ots-mirror.mjs --kind block  --from <explorer base URL> --dir <dir>
 *       block stamps, from an explorer's /api/bitcoin/index and /api/bitcoin/<n> (the stamping host's explorer, over a
 *       private network): the public explorer's stamp directory is fed this way, and the same run is an off-host copy.
 *   node ots-mirror.mjs --kind origin --from <relay origin URL> --dir <dir>
 *       the relay's checkpoint stamps, from /origin/ots and /origin/ots/<count>: an off-host copy.
 *
 * Rules, so a bad or compromised source cannot spoil the copy:
 *   - nothing is ever deleted here;
 *   - a statement already here is never replaced; one the source now serves differently is reported (CONFLICT);
 *   - a statement must have the stamped format and name the number it is filed under, and the proof must be for its
 *     bytes (the SHA-256 in the proof's header);
 *   - a proof here is replaced only by one that is checked against Bitcoin: its operations evaluated from the statement's
 *     digest to a merkle root, and that root found in the Bitcoin block header it names, as two independent header
 *     sources give it, with valid proof of work at a difficulty that block can have (the OpenTimestamps checker of
 *     packages/protocol/src/ots.ts, bundled in the explorer's pq.mjs, which sits next to this file on the explorer
 *     host; --checker names another path). A proof that only carries a Bitcoin tag is no upgrade. Until a proof here is
 *     verified, every round asks the source again (an upgrade the headers cannot confirm yet is tried next round). The
 *     first proof replaced is kept beside it (<name>.ots.pending), never overwritten. Without the checker nothing is
 *     upgraded (new stamps are still added; the explorer checks them).
 *   Headers are cached in <dir>/.btc-headers.json; --headers <file> adds a cache to read (the explorer's
 *   btc-headers.json), and at most --header-fetches (default 2) are fetched a round (BlockCypher's free tier is small).
 * Alerts, exit code 3 (the unit shows failed): a stamp here that the source no longer has (deleted upstream), a
 * conflict, or (block) a source index whose earlier head is no longer where it was (the list was rewritten). The heads
 * seen are appended to <dir>/.mirror-heads.jsonl, so the source's index head is kept off its host.
 * Node 22, no dependencies.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** "\x00OpenTimestamps\x00\x00Proof\x00…", version 1, SHA-256: what every stamp's proof starts with. */
const OTS_MAGIC = Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e892940108', 'hex');
/** The Bitcoin block attestation tag. */
const BITCOIN_TAG = '0588960d73d71901';
const PENDING_TAG = '83dfe30d2ef90c8e';
const FORMATS = {
  block: (n) => new RegExp(`^drive369 block\\nchain 6290369\\nnumber ${n}\\nhash 0x[0-9a-f]{64}\\n$`),
  origin: (n) => new RegExp(`^ghostdrive origin checkpoint\\ncount ${n}\\nhead [0-9a-f]{64}\\n$`),
};

export const sha256 = (b) => createHash('sha256').update(b).digest('hex');
/** The SHA-256 a proof is for, or null when it is not a detached SHA-256 OpenTimestamps proof. */
export function proofDigest(proof) {
  return proof.length >= OTS_MAGIC.length + 32 && proof.subarray(0, OTS_MAGIC.length).equals(OTS_MAGIC) ? proof.subarray(OTS_MAGIC.length, OTS_MAGIC.length + 32).toString('hex') : null;
}
/**
 * Whether a proof reads as the reference client would read it (its tree walked to the last byte: operations, their
 * argument lengths, attestations; the hashes are not computed, the explorer does that), and whether one of its
 * branches ends in a Bitcoin block attestation. { ok: false } for anything else, so junk carrying the tag is no upgrade.
 */
export function proofShape(proof) {
  if (proofDigest(proof) == null) return { ok: false, bitcoin: false };
  let p = OTS_MAGIC.length + 32; let steps = 0; let bitcoin = false;
  const take = (n) => { if (p + n > proof.length) throw new RangeError('short'); p += n; return proof.subarray(p - n, p); };
  const varuint = () => { let n = 0; for (let shift = 0; ; shift += 7) { if (shift > 49) throw new RangeError('long'); const x = take(1)[0]; n += (x & 0x7f) * 2 ** shift; if (!(x & 0x80)) return n; } };
  const varbytes = (max, min = 0) => { const n = varuint(); if (n > max || n < min) throw new RangeError('length'); return take(n); };
  const branch = (tag, depth) => {
    if (++steps > 10_000 || depth >= 256) throw new RangeError('deep');
    if (tag === 0x00) {
      // the payloads as the reference client reads them: a Bitcoin height is one varuint and nothing else, a calendar
      // URL is a length and allowed characters; anything else is no upgrade
      const kind = take(8).toString('hex'); const payload = varbytes(8192);
      if (kind === BITCOIN_TAG) { let q = 0; for (;;) { if (q >= payload.length || q > 7) throw new RangeError('height'); if (!(payload[q++] & 0x80)) break; } if (q !== payload.length) throw new RangeError('height'); bitcoin = true; }
      if (kind === PENDING_TAG) { const n = payload[0]; if (n == null || n > 127 || n + 1 !== payload.length || !/^[A-Za-z0-9.\-_/:]*$/.test(payload.subarray(1).toString('latin1'))) throw new RangeError('calendar'); }
      return;
    }
    if (tag === 0xf0 || tag === 0xf1) varbytes(4096, 1);
    else if (![0x02, 0x03, 0x08, 0x67, 0xf2, 0xf3].includes(tag)) throw new RangeError('op');
    timestamp(depth + 1);
  };
  const timestamp = (depth) => { let tag = take(1)[0]; while (tag === 0xff) { branch(take(1)[0], depth); tag = take(1)[0]; } branch(tag, depth); };
  try { timestamp(0); return { ok: p === proof.length, bitcoin: p === proof.length && bitcoin }; } catch { return { ok: false, bitcoin: false }; }
}
export const hasBitcoin = (proof) => proofShape(proof).bitcoin;
/** Why a fetched stamp is refused, or null: the statement's format and number, the proof's digest and its shape. */
export function stampProblem(kind, n, statement, proof) {
  if (!FORMATS[kind](n).test(statement)) return 'the statement is not in the stamped format for this number';
  if (proofDigest(proof) !== sha256(Buffer.from(statement, 'utf8'))) return 'the proof is not for the statement';
  if (!proofShape(proof).ok) return 'the proof is not one the OpenTimestamps client would read';
  return null;
}

/** The index head check: every head this mirror saw before must still sit at its count in the source's index. */
export function headsProblem(seen, entries) {
  for (const s of seen) {
    if (s.count === 0) continue;
    if (entries.length < s.count) return `the source's index is shorter (${entries.length}) than it was (${s.count})`;
    if (entries[s.count - 1].h !== s.head) return `the source's index changed below entry ${s.count}`;
  }
  return null;
}

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

const HEADER_HEX = /^[0-9a-f]{160}$/;
/**
 * A proof checker over the OpenTimestamps module `ots` (pq.mjs: parseOtsProof, bitcoinStampCheck, fetchBitcoinHeader,
 * parseBitcoinHeader, and the difficulty anchors): `verify(proof)` → { state, why }, as bitcoinStampCheck answers, after
 * fetching the headers it still lacks (at most `maxFetches` in all). Accepted headers are cached in `cacheFile`.
 */
export function makeVerifier({ ots, sources, cacheFile, seedFiles = [], maxFetches = 2, log = console.log, fetchImpl, now = Date.now }) {
  const headers = new Map();
  const anchors = () => (ots.bitcoinDifficultyAnchors ? ots.bitcoinDifficultyAnchors(headers) : []);
  // cached headers are judged again, nearest to the pinned difficulties first, as the explorer reads its own
  const saved = [];
  for (const f of [cacheFile, ...seedFiles]) {
    try { for (const [h, x] of Object.entries(JSON.parse(readFileSync(f, 'utf8')))) if (typeof x === 'string' && HEADER_HEX.test(x)) saved.push([Number(h), x]); } catch { /* none there */ }
  }
  saved.sort((a, b) => a[0] - b[0]);
  for (let progress = true; progress && saved.length;) {
    progress = false;
    for (let i = 0; i < saved.length; i++) {
      const [h, x] = saved[i];
      if (ots.bitcoinDifficultyKnown && !ots.bitcoinDifficultyKnown(h, anchors())) continue;
      const b = new Uint8Array(Buffer.from(x, 'hex'));
      if (!headers.has(h) && ots.parseBitcoinHeader(b, h, anchors())) headers.set(h, b);
      saved.splice(i--, 1); progress = true;
    }
  }
  let fetches = 0;
  // heights whose header could not be had wait 15, 30, 60 … minutes (at most 6 h), kept across runs, so a height that
  // cannot be had (sources that disagree, one a source made up) does not take every round's budget
  const waitFile = `${cacheFile}.wait`;
  let wait = {};
  try { wait = JSON.parse(readFileSync(waitFile, 'utf8')) ?? {}; } catch { /* none yet */ }
  const saveWait = () => { try { writeFileSync(waitFile, JSON.stringify(wait)); } catch { /* best effort */ } };
  const save = () => {
    try { writeFileSync(`${cacheFile}.tmp`, JSON.stringify(Object.fromEntries([...headers].map(([h, b]) => [h, Buffer.from(b).toString('hex')])))); renameSync(`${cacheFile}.tmp`, cacheFile); } catch (e) { log(`ots-mirror: headers not cached: ${e.message}`); }
  };
  return async (proof) => {
    const parsed = ots.parseOtsProof(new Uint8Array(proof));
    const check = () => ots.bitcoinStampCheck(parsed, (h) => headers.get(h), anchors());
    let r = check();
    const tried = new Set();
    while (r.state === 'retry' && r.height != null && !tried.has(r.height) && fetches < maxFetches) {
      const h = r.height;
      tried.add(h);
      // not asked at all (and not counted): a height whose difficulty cannot be judged yet, or one still waiting
      if (ots.bitcoinDifficultyKnown && !ots.bitcoinDifficultyKnown(h, anchors())) break;
      if ((wait[h]?.next ?? 0) > now()) break;
      fetches++;
      const got = await ots.fetchBitcoinHeader(h, sources, fetchImpl, undefined, anchors());
      if (got.state !== 'ok') {
        const fails = (wait[h]?.fails ?? 0) + 1;
        wait[h] = { fails, next: now() + Math.min(6 * 3600_000, 15 * 60_000 * 2 ** (fails - 1)) }; saveWait();
        log(`ots-mirror: Bitcoin header ${h}: ${got.why}`);
        break;
      }
      if (wait[h]) { delete wait[h]; saveWait(); }
      headers.set(h, got.header); save();
      r = check();
    }
    return r;
  };
}

/** The checker from the explorer's bundle next to this file (or `path`), or null when it is not there or too old. */
export async function loadVerifier({ path, dir, seedFiles, maxFetches, log = console.log }) {
  const file = path ?? join(dirname(fileURLToPath(import.meta.url)), 'pq.mjs');
  let ots = null;
  try { ots = existsSync(file) ? await import(pathToFileURL(file).href) : null; } catch (e) { log(`ots-mirror: ${file}: ${e.message}`); }
  if (!ots || typeof ots.bitcoinStampCheck !== 'function' || typeof ots.fetchBitcoinHeader !== 'function') return null;
  // an older bundle (before the difficulty rule) would check headers more weakly: not used, and said so
  if (typeof ots.bitcoinDifficultyKnown !== 'function') { log(`ots-mirror: ${file} is older than the Bitcoin difficulty rule: not used as the checker`); return null; }
  const sources = ots.parseBitcoinHeaderSources(process.env.BTC_HEADER_SOURCES || ots.DEFAULT_BITCOIN_HEADER_SOURCES);
  return makeVerifier({ ots, sources, cacheFile: join(dir, '.btc-headers.json'), seedFiles, maxFetches, log });
}

/**
 * One round. `fetchJson` is the network (tests pass a stub); `verify` checks a proof against Bitcoin (makeVerifier;
 * null: no checker, so nothing is upgraded). Returns { added, upgraded, alerts }.
 */
export async function mirrorRound({ kind, from, dir, fetchJson = getJson, verify = null, now = () => new Date().toISOString(), log = console.log }) {
  if (!FORMATS[kind]) throw new Error('--kind is block or origin');
  mkdirSync(dir, { recursive: true });
  const base = from.replace(/\/+$/, '');
  const alerts = [];
  let added = 0; let upgraded = 0;
  let names; let one;
  if (kind === 'block') {
    const idx = await fetchJson(`${base}/api/bitcoin/index`);
    if (!Array.isArray(idx?.entries) || !Array.isArray(idx?.present)) throw new Error('the source did not answer an index');
    const headsFile = join(dir, '.mirror-heads.jsonl');
    const seen = existsSync(headsFile) ? readFileSync(headsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const bad = headsProblem(seen.slice(-50), idx.entries);
    if (bad) alerts.push(`INDEX ${bad}`);
    else appendFileSync(headsFile, `${JSON.stringify({ at: now(), count: idx.entries.length, head: idx.head })}\n`);
    if (idx.broken) alerts.push(`INDEX the source reports its own index broken at line ${idx.broken}`);
    const present = new Set(idx.present);
    for (const e of idx.entries) if (!present.has(e.n)) alerts.push(`MISSING upstream: block stamp ${e.n} is in the source's index but its files are gone there`);
    names = idx.present.filter((n) => Number.isSafeInteger(n) && n >= 0);
    one = async (n) => { const j = await fetchJson(`${base}/api/bitcoin/${n}`); return { statement: j.statement, proof: Buffer.from(j.ots, 'base64'), attested: !!j.attested }; };
  } else {
    const j = await fetchJson(`${base}/ots`);
    if (!Array.isArray(j?.counts)) throw new Error('the source did not answer a list of stamps');
    names = j.counts.filter((n) => Number.isSafeInteger(n) && n >= 0);
    one = async (n) => { const s = await fetchJson(`${base}/ots/${n}`); return { statement: s.statement, proof: Buffer.from(s.ots, 'base64'), attested: !!s.attested }; };
  }
  const upstream = new Set(names);
  for (const f of readdirSync(dir)) {
    const n = /^(0|[1-9]\d{0,11})\.txt\.ots$/.exec(f)?.[1];
    if (n != null && !upstream.has(Number(n))) alerts.push(`MISSING upstream: ${kind} stamp ${n} is here but the source no longer lists it`);
  }
  // newest first, as the explorer fetches headers: the newest stamps are nearest the trusted difficulties and the tip
  for (const n of [...names].sort((a, b) => b - a)) {
    const txt = join(dir, `${n}.txt`); const ots = join(dir, `${n}.txt.ots`);
    const have = existsSync(txt) && existsSync(ots);
    // a proof here that is verified against Bitcoin is complete: nothing to ask. Anything less (pending, a Bitcoin tag
    // the headers do not confirm yet, or no checker to tell) is asked for again every round
    let localState = null;
    if (have) {
      const local = readFileSync(ots);
      localState = verify ? (await verify(local)).state : null;
      if (verify ? localState === 'verified' : hasBitcoin(local)) continue;
    }
    let got;
    try { got = await one(n); } catch (e) { log(`ots-mirror: ${kind} stamp ${n}: ${e.message}`); continue; }
    const problem = typeof got.statement === 'string' ? stampProblem(kind, n, got.statement, got.proof) : 'no statement';
    if (problem) { alerts.push(`REFUSED ${kind} stamp ${n} from the source: ${problem}`); continue; }
    if (existsSync(txt)) {
      if (readFileSync(txt, 'utf8') !== got.statement) { alerts.push(`CONFLICT ${kind} stamp ${n}: the source serves another statement than the one kept here`); continue; }
    } else {
      writeFileSync(`${txt}.tmp`, got.statement); renameSync(`${txt}.tmp`, txt);
    }
    if (!existsSync(ots)) { writeFileSync(`${ots}.tmp`, got.proof); renameSync(`${ots}.tmp`, ots); added++; continue; }
    if (got.proof.equals(readFileSync(ots))) {
      // the same proof as here; one whose Bitcoin attestation fails is said, not passed over
      if (localState === 'failed') alerts.push(`FAILED ${kind} stamp ${n}: the proof here (the same as the source's) names a Bitcoin block that does not contain it`);
      continue;
    }
    if (!hasBitcoin(got.proof)) continue; // still pending at the source
    if (!verify) { log(`ots-mirror: ${kind} stamp ${n}: the source has a Bitcoin attestation, but no checker is here to verify it: kept pending`); continue; }
    const v = await verify(got.proof);
    if (v.state === 'failed') { alerts.push(`REFUSED ${kind} stamp ${n} from the source: its Bitcoin attestation does not hold (${v.why})`); continue; }
    if (v.state !== 'verified') { log(`ots-mirror: ${kind} stamp ${n}: upgrade not verified yet (${v.why}); asked again next round`); continue; }
    // the first proof replaced is kept, never overwritten by a later replacement
    if (!existsSync(`${ots}.pending`)) writeFileSync(`${ots}.pending`, readFileSync(ots));
    writeFileSync(`${ots}.tmp`, got.proof); renameSync(`${ots}.tmp`, ots); upgraded++;
  }
  log(`ots-mirror: ${kind} from ${base}: ${names.length} listed, ${added} added, ${upgraded} upgraded, ${alerts.length} alert${alerts.length === 1 ? '' : 's'}`);
  for (const a of alerts) log(`ots-mirror: ALERT ${a}`);
  return { added, upgraded, alerts };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const kind = arg('kind'); const from = arg('from'); const dir = arg('dir');
  if (!kind || !from || !dir) { console.error('usage: node ots-mirror.mjs --kind block|origin --from <url> --dir <dir> [--checker <pq.mjs>] [--headers <btc-headers.json>] [--header-fetches 2]'); process.exit(2); }
  const fetchesArg = Number(arg('header-fetches') ?? 2);
  const maxFetches = Number.isSafeInteger(fetchesArg) && fetchesArg >= 0 ? fetchesArg : 2;
  mkdirSync(dir, { recursive: true });
  loadVerifier({ path: arg('checker'), dir, seedFiles: arg('headers') ? [arg('headers')] : [], maxFetches })
    .then((verify) => { if (!verify) console.log('ots-mirror: no OpenTimestamps checker (pq.mjs with bitcoinStampCheck) next to the mirror: new stamps are added, none is upgraded'); return mirrorRound({ kind, from, dir, verify }); })
    .then((r) => process.exit(r.alerts.length ? 3 : 0), (e) => { console.error(`ots-mirror: ${e.message}`); process.exit(1); });
}
