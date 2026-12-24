import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  bitcoinBitsProblem, bitcoinDifficultyAnchors, bitcoinHeightCeiling, BITCOIN_DIFFICULTY_PINS, bitcoinDifficultyKnown, bitcoinHeaderFromFields, bitcoinStampCheck, bitcoinTarget,
  fetchBitcoinHeader, otsBitcoinClaims, parseBitcoinHeader, parseBitcoinHeaderSources, parseOtsProof, BITCOIN_POW_LIMIT, OTS_BITCOIN_TAG,
} from '../ots.js';

// Real proofs (pre-audit fix #19): three block stamps of DRIVE 369 Network as the public explorer served them on
// 2026-12-20 (statement and proof), and the explorer's older fixture; Bitcoin headers as mempool.space served them.
// The expected merkle roots are what the reference client (opentimestamps-client 0.7.2, `ots info`) prints for each
// proof, byte-reversed as Bitcoin prints hashes: the evaluator is held to the reference client, not to itself.
const dir = join(__dirname, 'fixtures', 'ots');
const bytes = (name: string) => new Uint8Array(readFileSync(join(dir, name)));
const text = (name: string) => readFileSync(join(dir, name), 'utf8');
const headers = new Map((JSON.parse(text('headers.json')) as { height: number; header: string }[]).map((h) => [h.height, Uint8Array.from(Buffer.from(h.header, 'hex'))]));
const headerAt = (h: number) => headers.get(h);
const reversed = (displayHex: string) => Buffer.from(displayHex, 'hex').reverse().toString('hex');
type CypherFields = { ver: number; prev_block: string; mrkl_root: string; time: string; bits: number; nonce: number };
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

describe('parsing and evaluating an OpenTimestamps proof', () => {
  it('reproduces the merkle roots the reference client computes', () => {
    const cases: [string, number, string][] = [
      ['1575351.txt.ots', 980881, '8355f2fbee7ea39771cb5908c22a1da1cccc40814d36688a72a0baa1ee5966ec'],
      ['1468177.txt.ots', 980564, 'b10cbc86206d37288e8021c475f811180e95dff390a446c48d806ca468e16306'],
      ['upgraded.ots', 977801, '284b5538d7a286aee2a905b6e8f0edcc24f2c15bda0149ae9c9ad0c351fd6a26'],
    ];
    for (const [file, height, root] of cases) expect(otsBitcoinClaims(parseOtsProof(bytes(file)))).toEqual([{ height, root: reversed(root) }]);
  });

  it('reads the file digest from the header, and it is the statement’s SHA-256', () => {
    expect(parseOtsProof(bytes('1575351.txt.ots'))?.fileDigest).toBe(sha(text('1575351.txt')));
  });

  it('finds only calendar promises in a proof still pending', () => {
    const p = parseOtsProof(bytes('1573475.txt.ots'));
    expect(p?.attestations.length).toBeGreaterThan(0);
    expect(p?.attestations.every((a) => a.kind === 'pending')).toBe(true);
    expect(otsBitcoinClaims(p)).toEqual([]);
  });

  it('refuses cut, padded and foreign bytes', () => {
    const ok = bytes('1575351.txt.ots');
    expect(parseOtsProof(ok.subarray(0, ok.length - 1))).toBeNull();
    expect(parseOtsProof(new Uint8Array([...ok, 0]))).toBeNull();
    expect(parseOtsProof(new Uint8Array(64))).toBeNull();
    expect(parseOtsProof(null)).toBeNull();
    const unknownOp = Uint8Array.from(ok); unknownOp[65] = 0x99;
    expect(parseOtsProof(unknownOp)).toBeNull();
  });

  it('does not count a Bitcoin tag that only sits inside an operation’s argument', () => {
    const head = Array.from(bytes('1573475.txt.ots').subarray(0, 31 + 2 + 32));
    const tag = Array.from(Buffer.from(OTS_BITCOIN_TAG, 'hex'));
    const arg = [0x00, ...tag, 0x01, 0x05];
    const uri = Array.from(Buffer.from('https://a.example'));
    const forged = new Uint8Array([...head, 0xf0, arg.length, ...arg, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, uri.length + 1, uri.length, ...uri]);
    expect(otsBitcoinClaims(parseOtsProof(forged))).toEqual([]);
  });

  it('evaluates keccak256, ripemd160, sha1, reverse and hexlify as the reference client does', () => {
    // file digest = 32 zero bytes; then op, then a pending attestation, one proof per op
    const head = Array.from(bytes('1573475.txt.ots').subarray(0, 31 + 2));
    const uri = Array.from(Buffer.from('https://a.example'));
    const pendingTail = [0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, uri.length + 1, uri.length, ...uri];
    const zero = new Uint8Array(32);
    const run = (op: number) => Buffer.from(parseOtsProof(new Uint8Array([...head, ...zero, op, ...pendingTail]))!.attestations[0]!.commitment).toString('hex');
    expect(run(0x67)).toBe('290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563'); // keccak256(32 zero bytes)
    expect(run(0x03)).toBe(createHash('ripemd160').update(zero).digest('hex'));
    expect(run(0x02)).toBe(createHash('sha1').update(zero).digest('hex'));
    expect(run(0xf3)).toBe(Buffer.from('00'.repeat(32)).toString('hex'));
  });
});

describe('checking a proof against Bitcoin headers', () => {
  it('verifies real proofs against the real headers', () => {
    expect(bitcoinStampCheck(parseOtsProof(bytes('1575351.txt.ots')), headerAt)).toMatchObject({ state: 'verified', height: 980881, time: 1797744566 });
    expect(bitcoinStampCheck(parseOtsProof(bytes('upgraded.ots')), headerAt)).toMatchObject({ state: 'verified', height: 977801 });
  });

  it('fails a proof whose operation argument was changed', () => {
    const t = bytes('1575351.txt.ots');
    expect(t[65]).toBe(0xf0); // append, 16 bytes
    t[67] = t[67]! ^ 0x01;
    expect(bitcoinStampCheck(parseOtsProof(t), headerAt)).toMatchObject({ state: 'failed', height: 980881 });
  });

  it('fails a proof whose attested height was changed to another real block', () => {
    const t = bytes('1575351.txt.ots');
    const at = Buffer.from(t).indexOf(Buffer.from(OTS_BITCOIN_TAG, 'hex'));
    // payload: length 3, then 980881 as a varuint; 980564 also takes three bytes
    expect(Array.from(t.subarray(at + 8, at + 12))).toEqual([3, ...varuint(980881)]);
    t.set(varuint(980564), at + 9);
    expect(bitcoinStampCheck(parseOtsProof(t), headerAt)).toMatchObject({ state: 'failed', height: 980564 });
  });

  it('fails a Bitcoin attestation put straight on the file digest (the OTS-1 forgery)', () => {
    const head = Array.from(bytes('1575351.txt.ots').subarray(0, 31 + 2 + 32));
    const forged = new Uint8Array([...head, 0x00, ...Buffer.from(OTS_BITCOIN_TAG, 'hex'), 3, ...varuint(980881)]);
    expect(otsBitcoinClaims(parseOtsProof(forged))).toHaveLength(1);
    expect(bitcoinStampCheck(parseOtsProof(forged), headerAt).state).toBe('failed');
  });

  it('fails against a header whose proof of work does not hold', () => {
    const bad = Uint8Array.from(headers.get(980881)!); bad[79] = bad[79]! ^ 0x01; // the nonce
    expect(parseBitcoinHeader(bad, 980881)).toBeNull();
    expect(bitcoinStampCheck(parseOtsProof(bytes('1575351.txt.ots')), () => bad)).toMatchObject({ state: 'failed' });
  });

  it('waits (retry) while a header is missing, and says pending or malformed for those', () => {
    expect(bitcoinStampCheck(parseOtsProof(bytes('1575351.txt.ots')), () => undefined)).toMatchObject({ state: 'retry', height: 980881 });
    expect(bitcoinStampCheck(parseOtsProof(bytes('1573475.txt.ots')), headerAt).state).toBe('pending');
    expect(bitcoinStampCheck(parseOtsProof(new Uint8Array(70)), headerAt).state).toBe('malformed');
  });
});

describe('Bitcoin headers', () => {
  it('parses a real header and refuses an easy or malformed target', () => {
    expect(parseBitcoinHeader(headers.get(980881)!, 980881)).toMatchObject({ hash: '0000000000000000000106dbfc4b07a1933c84567912af28c8b1df6ad1cd040e', merkleRoot: reversed('8355f2fbee7ea39771cb5908c22a1da1cccc40814d36688a72a0baa1ee5966ec') });
    expect(bitcoinTarget(0x1d00ffff)).toBe(BITCOIN_POW_LIMIT); // the genesis target: the easiest a mainnet header has
    expect(bitcoinTarget(0x1d80ffff)).toBeNull(); // negative
    expect(bitcoinTarget(0x1d000000)).toBeNull(); // zero
    expect(parseBitcoinHeader(headers.get(980881)!.subarray(0, 79), 980881)).toBeNull();
    // the same real header named as another height: one in its retarget period still holds; one far away cannot be judged
    expect(parseBitcoinHeader(headers.get(980881)!, 981000)).not.toBeNull();
    expect(parseBitcoinHeader(headers.get(980881)!, 1_100_000)).toBeNull();
  });

  // compact bits for a target (Bitcoin's GetCompact), to state targets in the difficulty tests
  const compact = (t: bigint): number => {
    let size = Math.ceil(t.toString(16).length / 2);
    let mant = size <= 3 ? Number(t << BigInt(8 * (3 - size))) : Number(t >> BigInt(8 * (size - 3)));
    if (mant & 0x00800000) { mant >>= 8; size += 1; }
    return (size << 24) | mant;
  };
  // heights later than today's tip are judged at a time they can exist (the wall-clock ceiling): 120 days after the pin
  const LATER = 1_797_059_800 + 120 * 86_400;
  const pinned = bitcoinTarget(0x17021709)!; // retarget period 486 (blocks 979,776 to 981,791), read from two sources

  it('judges a header\'s difficulty by Bitcoin\'s retarget rule from pinned difficulties, not by a fixed floor', () => {
    // in a pinned period the bits are exactly the pinned ones
    expect(bitcoinBitsProblem(980881, 0x17021709)).toBeNull();
    expect(bitcoinBitsProblem(980881, 0x17021708)).toMatch(/differ/);
    // an easy target with its own proof of work (what the 2^192 floor let through, about 2^64 hashes) is refused
    expect(bitcoinBitsProblem(980881, compact(2n ** 191n))).toMatch(/differ/);
    expect(bitcoinBitsProblem(980881, 0x1d00ffff)).toMatch(/differ/);
    expect(bitcoinBitsProblem(980881, 0x1d01ffff)).toMatch(/not a valid mainnet target/); // easier than the limit
    // one retarget later (block 981,792 on): at most 4× either way
    expect(bitcoinBitsProblem(982_000, compact(pinned * 3n), [], LATER)).toBeNull();
    expect(bitcoinBitsProblem(982_000, compact(pinned / 3n), [], LATER)).toBeNull();
    expect(bitcoinBitsProblem(982_000, compact(pinned * 5n), [], LATER)).toMatch(/4\^1/);
    expect(bitcoinBitsProblem(982_000, compact(pinned / 5n), [], LATER)).toMatch(/4\^1/);
    // two retargets: 16×; three: not judged at all
    expect(bitcoinBitsProblem(984_000, compact(pinned * 15n), [], LATER)).toBeNull();
    expect(bitcoinBitsProblem(986_000, 0x17021709, [], LATER)).toMatch(/cannot be judged/);
    expect(bitcoinDifficultyKnown(986_000, [], LATER)).toBe(false);
  });

  it('holds heights under a wall-clock ceiling, so far-future heights cannot walk the difficulty down at once', () => {
    const pin = BITCOIN_DIFFICULTY_PINS.at(-1)!;
    expect(pin.hash).toMatch(/^[0-9a-f]{64}$/);
    const day = 86_400;
    expect(bitcoinHeightCeiling(pin.time)).toBe(pin.height + 288);
    expect(bitcoinHeightCeiling(pin.time + 14 * day)).toBe(pin.height + 2520 + 288);
    // two retargets ahead of the pin, named the day the pin was mined: not judged, however plausible its bits
    expect(bitcoinBitsProblem(pin.height + 4032, 0x17021709, [], pin.time + day)).toMatch(/above the highest height/);
    expect(bitcoinDifficultyKnown(pin.height + 4032, [], pin.time + day)).toBe(false);
    // a month later the same height can exist
    expect(bitcoinBitsProblem(pin.height + 4032, 0x17021709, [], pin.time + 30 * day)).toBeNull();
  });

  it('carries trust forward through headers already accepted (the explorer\'s cache), never a header for itself', () => {
    const accepted = bitcoinDifficultyAnchors([[984_000, Object.assign(new Uint8Array(80), { 72: 0x09, 73: 0x17, 74: 0x02, 75: 0x17 })]]);
    expect(accepted).toEqual([{ height: 984_000, bits: 0x17021709 }]);
    expect(bitcoinDifficultyKnown(986_000, accepted, LATER)).toBe(true);
    expect(bitcoinBitsProblem(986_000, 0x17021709, accepted, LATER)).toBeNull();
    // an anchor at the height judged is ignored: a header cannot vouch for its own bits
    expect(bitcoinBitsProblem(990_000, 0x17021709, [{ height: 990_000, bits: 0x17021709 }], LATER)).toMatch(/cannot be judged/);
  });

  it('rebuilds the same 80 bytes from BlockCypher’s fields', () => {
    const f = JSON.parse(text('blockcypher-980881.json')) as CypherFields;
    expect(Buffer.from(bitcoinHeaderFromFields(f)!).toString('hex')).toBe(Buffer.from(headers.get(980881)!).toString('hex'));
  });

  it('reads the source list, dropping what is not https (plain http only to this machine)', () => {
    expect(parseBitcoinHeaderSources('esplora:http://127.0.0.1:8080/api,esplora:http://127.0.0.1.example/api')).toEqual([{ kind: 'esplora', url: 'http://127.0.0.1:8080/api' }]);
    expect(parseBitcoinHeaderSources('esplora:https://mempool.space/api/, blockcypher:https://api.blockcypher.com/v1/btc/main,esplora:http://x,ftp:https://y')).toEqual([
      { kind: 'esplora', url: 'https://mempool.space/api' }, { kind: 'blockcypher', url: 'https://api.blockcypher.com/v1/btc/main' },
    ]);
  });
});

describe('fetching a header from two sources', () => {
  const h = headers.get(980881)!;
  const hexH = Buffer.from(h).toString('hex');
  const hash = '0000000000000000000106dbfc4b07a1933c84567912af28c8b1df6ad1cd040e';
  const cypher = readFileSync(join(dir, 'blockcypher-980881.json'), 'utf8');
  const sources = parseBitcoinHeaderSources('esplora:https://e.example/api,blockcypher:https://c.example/v1');
  const reply = (body: string | null) => Promise.resolve(body == null ? { ok: false, text: async () => '' } : { ok: true, text: async () => body });
  const fake = (over: Record<string, string | null> = {}) => (url: string) => {
    if (url in over) return reply(over[url]!);
    if (url === 'https://e.example/api/block-height/980881') return reply(hash);
    if (url === `https://e.example/api/block/${hash}/header`) return reply(hexH);
    if (url === 'https://c.example/v1/blocks/980881?txstart=0&limit=1') return reply(cypher);
    return reply(null);
  };

  it('gives the header when both agree', async () => {
    const r = await fetchBitcoinHeader(980881, sources, fake());
    expect(r.state).toBe('ok');
    expect(r.state === 'ok' && Buffer.from(r.header).toString('hex')).toBe(hexH);
  });

  it('retries when one source is down or only one is configured', async () => {
    expect((await fetchBitcoinHeader(980881, sources, fake({ 'https://c.example/v1/blocks/980881?txstart=0&limit=1': null }))).state).toBe('retry');
    expect((await fetchBitcoinHeader(980881, sources.slice(0, 1), fake())).state).toBe('retry');
  });

  it('retries when the sources disagree, and never takes a header whose work fails', async () => {
    const other = JSON.parse(cypher) as CypherFields; other.nonce += 1;
    // a changed nonce breaks the hash the source itself named, so that source counts as not answering
    expect((await fetchBitcoinHeader(980881, sources, fake({ 'https://c.example/v1/blocks/980881?txstart=0&limit=1': JSON.stringify(other) }))).state).toBe('retry');
    const forged = Uint8Array.from(h); forged[79] = forged[79]! ^ 1;
    expect((await fetchBitcoinHeader(980881, sources, fake({ [`https://e.example/api/block/${hash}/header`]: Buffer.from(forged).toString('hex') }))).state).toBe('retry');
    // two different headers, each valid, for one height (a source lying with a real header of another block)
    const three = [...sources, { kind: 'esplora' as const, url: 'https://f.example/api' }];
    const h2 = headers.get(980564)!;
    const r = await fetchBitcoinHeader(980881, three, fake({
      'https://f.example/api/block-height/980881': parseBitcoinHeader(h2, 980564)!.hash,
      [`https://f.example/api/block/${parseBitcoinHeader(h2, 980564)!.hash}/header`]: Buffer.from(h2).toString('hex'),
    }));
    expect(r.state).toBe('retry');
    expect(r.state === 'retry' && r.why).toMatch(/disagree/);
  });

  it('does not even ask about a height whose difficulty cannot be judged yet', async () => {
    let asked = 0;
    const r = await fetchBitcoinHeader(1_100_000, sources, (u: string) => { asked++; return fake()(u); });
    expect(r.state).toBe('retry');
    expect(r.state === 'retry' && r.why).toMatch(/cannot be judged/);
    expect(asked).toBe(0);
  });
});

function varuint(n: number): number[] {
  const out: number[] = [];
  for (;;) { const b = n & 0x7f; n = Math.floor(n / 128); if (n) out.push(b | 0x80); else { out.push(b); return out; } }
}
