import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bitcoinGap, bitcoinState, stampsStarting, bitcoinStampRow, headerBackoff, headersToFetch, proofMayBeWriting, bitcoinStampVerdict, readStampIndex, stampIndexEntry, STAMP_INDEX_GENESIS } from '../chain.mjs';
// what server.mjs loads from the pq.mjs bundle, from its source
import { bitcoinStampCheck, parseOtsProof } from '../pq.src.mjs';

// A real block stamp of DRIVE 369 Network (statement and proof as the public explorer served them on 2026-12-20) and
// the Bitcoin header its proof names, as mempool.space served it (pre-audit fix #19, OTS-1).
const fx = join(__dirname, '..', '..', '..', 'packages', 'protocol', 'src', '__tests__', 'fixtures', 'ots');
const statement = readFileSync(join(fx, '1575351.txt'), 'utf8');
const proof = new Uint8Array(readFileSync(join(fx, '1575351.txt.ots')));
const pending = new Uint8Array(readFileSync(join(fx, '1573475.txt.ots')));
const headers = new Map((JSON.parse(readFileSync(join(fx, 'headers.json'), 'utf8')) as { height: number; header: string }[]).map((h) => [h.height, new Uint8Array(Buffer.from(h.header, 'hex'))]));
const ours = /\nhash (0x[0-9a-f]{64})\n$/.exec(statement)![1];
const chain = bitcoinStampVerdict({ name: 1575351, statement, ots: proof, ours, chainId: 6290369 });

describe('a block stamp is attested only once Bitcoin’s header says so (OTS-1)', () => {
  it('attests a real stamp whose proof leads to the real header’s merkle root', () => {
    expect(chain.ok).toBe(true);
    const row = bitcoinStampRow(chain, bitcoinStampCheck(parseOtsProof(proof), (h: number) => headers.get(h)));
    expect(row).toMatchObject({ ok: true, attested: true, btcHeight: 980881, btcState: 'verified' });
  });

  it('does not attest while the header is missing, and does not fail the stamp either', () => {
    const row = bitcoinStampRow(chain, bitcoinStampCheck(parseOtsProof(proof), () => undefined));
    expect(row).toMatchObject({ ok: true, attested: false, btcHeight: null, btcState: 'retry' });
  });

  it('fails a stamp whose proof names a Bitcoin block that does not contain it', () => {
    const tampered = Uint8Array.from(proof); tampered[67] ^= 1;
    const row = bitcoinStampRow(chain, bitcoinStampCheck(parseOtsProof(tampered), (h: number) => headers.get(h)));
    expect(row).toMatchObject({ ok: false, attested: false, btcState: 'failed' });
  });

  it('never attests without a checker, or for a proof still pending', () => {
    expect(bitcoinStampRow(chain, null)).toMatchObject({ ok: true, attested: false, btcState: 'unchecked' });
    expect(bitcoinStampRow(chain, bitcoinStampCheck(parseOtsProof(pending), (h: number) => headers.get(h)))).toMatchObject({ ok: true, attested: false, btcState: 'pending' });
  });

  it('keeps a chain mismatch a failure whatever Bitcoin says', () => {
    const wrong = bitcoinStampVerdict({ name: 1575351, statement, ots: proof, ours: `0x${'1'.repeat(64)}`, chainId: 6290369 });
    expect(bitcoinStampRow(wrong, bitcoinStampCheck(parseOtsProof(proof), (h: number) => headers.get(h)))).toMatchObject({ ok: false, attested: false });
  });
});

describe('the stamp index catches a deleted or changed stamp', () => {
  const s = (c: string) => c.repeat(64);
  const a = stampIndexEntry(STAMP_INDEX_GENESIS, { n: 10, s: s('a'), t: 100 });
  const b = stampIndexEntry(a.h, { n: 20, s: s('b'), t: 200 });
  const text = `${JSON.stringify(a)}\n${JSON.stringify(b)}\n`;

  it('reads back its entries and head', () => {
    expect(readStampIndex(text)).toEqual({ entries: [a, b], head: b.h, broken: null });
    expect(readStampIndex('')).toEqual({ entries: [], head: STAMP_INDEX_GENESIS, broken: null });
  });

  it('marks a removed, edited or reordered line as broken', () => {
    expect(readStampIndex(`${JSON.stringify(b)}\n`).broken).toBe(1);
    expect(readStampIndex(`${JSON.stringify({ ...a, s: s('c') })}\n${JSON.stringify(b)}\n`).broken).toBe(1);
    expect(readStampIndex(`${JSON.stringify(b)}\n${JSON.stringify(a)}\n`).broken).toBe(1);
    expect(readStampIndex(`${JSON.stringify(a)}\n\n${JSON.stringify(b)}\n`)).toMatchObject({ broken: 2, entries: [a] });
    expect(readStampIndex(`${JSON.stringify(a)}\n{"n":20\n`).broken).toBe(2);
  });

  it('reads a cut last line (a crash mid-append) as torn, not broken', () => {
    expect(readStampIndex(`${JSON.stringify(a)}\n{"n":20`)).toEqual({ entries: [a], head: a.h, broken: null, torn: true });
    expect(readStampIndex(`${JSON.stringify(a)}\n${JSON.stringify({ ...b, s: s('c') })}`)).toMatchObject({ torn: true, entries: [a] });
    // whole last line, newline cut: kept, and still marked so the file is rewritten before the next append
    expect(readStampIndex(`${JSON.stringify(a)}\n${JSON.stringify(b)}`)).toEqual({ entries: [a, b], head: b.h, broken: null, torn: true });
  });
});

describe('the gap since the newest stamp', () => {
  const row = (n: number, at: number, attested = true) => ({ n, at, ok: true, attested });
  const now = 1_000_000;

  it('is quiet while stamps are hourly and checked', () => {
    const g = bitcoinGap([row(1, now - 7200), row(2, now - 3600, false)], now);
    expect(g).toMatchObject({ alert: false, stampAgeS: 3600, verifiedAgeS: 7200, holeCount: 0 });
  });

  it('alerts when the newest stamp is over three hours old, and lists the hole', () => {
    const g = bitcoinGap([row(1, now - 30_000), row(2, now - 11_000)], now);
    expect(g.alert).toBe(true);
    expect(g.why).toMatch(/no new stamp for 183 min/);
    expect(g.holes).toEqual([{ from: 1, to: 2, seconds: 19_000 }]);
  });

  it('alerts when nothing recent has been checked against Bitcoin', () => {
    expect(bitcoinGap([row(1, now - 60, false)], now)).toMatchObject({ alert: true, why: 'no stamp has been checked against Bitcoin yet' });
    expect(bitcoinGap([row(1, now - 50_000), row(2, now - 60, false)], now).why).toMatch(/checked against Bitcoin is 14 h old/);
  });

  it('ignores stamps that do not hold', () => {
    expect(bitcoinGap([{ n: 1, at: now, ok: false, attested: false }], now)).toMatchObject({ newestStampAt: null, alert: false });
  });
});

describe('which Bitcoin headers are fetched, and when a proof is still being written', () => {
  const rows = [
    { btcState: 'retry', btcClaim: 900 }, { btcState: 'retry', btcClaim: 800 }, { btcState: 'retry', btcClaim: 800 },
    { btcState: 'verified', btcClaim: 700 }, { btcState: 'retry', btcClaim: 600 }, { btcState: 'pending' },
  ];
  it('asks for waiting heights not held, newest first, at most max', () => {
    expect(headersToFetch(rows, new Map(), new Map(), 0, 5)).toEqual([900, 800, 600]);
    expect(headersToFetch(rows, new Map([[900, new Uint8Array()]]), new Map(), 0, 1)).toEqual([800]);
  });

  it('backs off a height that failed, so it does not hold up the others', () => {
    const wait = new Map([[900, headerBackoff(undefined, 0)]]);
    expect(wait.get(900)).toEqual({ fails: 1, next: 120_000 });
    expect(headersToFetch(rows, new Map(), wait, 60_000, 1)).toEqual([800]);
    expect(headersToFetch(rows, new Map(), wait, 120_000, 1)).toEqual([900]);
    let w = headerBackoff(undefined, 0); for (let i = 0; i < 20; i++) w = headerBackoff(w, 0);
    expect(w.next).toBe(6 * 3600_000);
  });

  it('gives a proof changed in the last two minutes time before calling it malformed', () => {
    expect(proofMayBeWriting(1_000_000, 1_000_000 + 119_000)).toBe(true);
    expect(proofMayBeWriting(1_000_000, 1_000_000 + 121_000)).toBe(false);
    expect(proofMayBeWriting(Number.NaN, 0)).toBe(false);
  });
});

describe('the state right after a start', () => {
  const calm = { failures: 0, broken: false, late: false, starting: false };
  it('reads "starting", not a mismatch or late, while the files are read for the first time', () => {
    expect(bitcoinState({ ...calm, starting: true })).toBe('starting');
    expect(bitcoinState(calm)).toBe('running');
    expect(bitcoinState({ ...calm, late: true })).toBe('stale');
  });
  it('never hides a stamp that does not hold or a broken index', () => {
    expect(bitcoinState({ ...calm, failures: 1, starting: true })).toBe('mismatch');
    expect(bitcoinState({ ...calm, broken: 3, starting: true })).toBe('mismatch');
  });
  it('excuses nothing after the first round, or when that round does not end', () => {
    expect(stampsStarting(false, 1000)).toBe(true);
    expect(stampsStarting(true, 1000)).toBe(false);
    expect(stampsStarting(false, 5 * 60_000)).toBe(false);
  });
});
