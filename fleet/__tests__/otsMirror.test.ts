import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { headsProblem, makeVerifier, mirrorRound, stampProblem } from '../ots-mirror.mjs';
import * as ots from '../../packages/protocol/src/ots';

// fleet/ots-mirror.mjs (pre-audit fix #19): an additive copy of the stamps, from a stub source holding
// real block stamps (packages/protocol fixtures). It adds, upgrades a pending proof, never replaces a statement, and
// raises an alert for anything deleted or rewritten upstream.
const FX = join(__dirname, '..', '..', 'packages', 'protocol', 'src', '__tests__', 'fixtures', 'ots');
const st = (n: number) => readFileSync(join(FX, `${n}.txt`), 'utf8');
const pr = (n: number) => readFileSync(join(FX, `${n}.txt.ots`));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ots-mirror-')); dirs.push(d); return d; };
const quiet = () => {};
const BITCOIN = '0588960d73d71901';
const PENDING = '83dfe30d2ef90c8e';

// two header sources (esplora and BlockCypher stubs) serving the real header of block 980881 when `net.up`
const SOURCES = ots.parseBitcoinHeaderSources('esplora:https://e.example/api,blockcypher:https://c.example/v1');
const HDRS = JSON.parse(readFileSync(join(FX, 'headers.json'), 'utf8')) as { height: number; hash: string; header: string }[];
const CYPHER = readFileSync(join(FX, 'blockcypher-980881.json'), 'utf8');
function headerSources(net: { up: boolean }) {
  return async (url: string) => {
    const reply = (body: string | null) => (body == null || !net.up ? { ok: false, text: async () => '' } : { ok: true, text: async () => body });
    const h = HDRS.find((x) => x.height === 980881)!;
    if (url === 'https://e.example/api/block-height/980881') return reply(h.hash);
    if (url === `https://e.example/api/block/${h.hash}/header`) return reply(h.header);
    if (url === 'https://c.example/v1/blocks/980881?txstart=0&limit=1') return reply(CYPHER);
    return reply(null);
  };
}

/** A block source: an explorer index with a hash chain stand-in, and the stamps it serves. */
function blockSource(stamps: Map<number, { statement: string; proof: Buffer; attested?: boolean }>, entries: { n: number; h: string }[], present = [...stamps.keys()]) {
  return async (url: string) => {
    if (url.endsWith('/api/bitcoin/index')) return { count: entries.length, head: entries.at(-1)?.h ?? '0'.repeat(64), broken: null, present, entries };
    const n = Number(/\/api\/bitcoin\/(\d+)$/.exec(url)?.[1]);
    const s = stamps.get(n);
    if (!s) throw new Error('404');
    return { n, statement: s.statement, ots: s.proof.toString('base64'), attested: !!s.attested };
  };
}

describe('the OpenTimestamps mirror', () => {
  it('copies block stamps; with no checker, a Bitcoin tag at the source is no upgrade', async () => {
    const dir = tmp();
    const stamps = new Map([[1575351, { statement: st(1575351), proof: pr(1575351), attested: true }], [1573475, { statement: st(1573475), proof: pr(1573475) }]]);
    const entries = [{ n: 1573475, h: 'a'.repeat(64) }, { n: 1575351, h: 'b'.repeat(64) }];
    const first = await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, entries), log: quiet });
    expect(first).toMatchObject({ added: 2, upgraded: 0, alerts: [] });
    expect(readFileSync(join(dir, '1575351.txt'), 'utf8')).toBe(st(1575351));
    // the source "upgrades" 1573475: its last pending branch turned into a Bitcoin one; the tree still reads to the end
    const up = pr(1573475);
    const lastPending = up.lastIndexOf(Buffer.from('0083dfe30d2ef90c8e', 'hex'));
    const upgraded = Buffer.concat([up.subarray(0, lastPending), Buffer.from([0x00]), Buffer.from(BITCOIN, 'hex'), Buffer.from([1, 1])]);
    stamps.set(1573475, { statement: st(1573475), proof: upgraded, attested: true });
    const second = await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, entries), log: quiet });
    expect(second).toMatchObject({ added: 0, upgraded: 0, alerts: [] });
    expect(readFileSync(join(dir, '1573475.txt.ots')).equals(pr(1573475))).toBe(true);
    // the heads it saw are kept
    expect(readFileSync(join(dir, '.mirror-heads.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('replaces a pending proof only with one verified against Bitcoin headers, keeps the first pending, and asks until then', async () => {
    const dir = tmp();
    // a pending proof for block 1575351's statement (a calendar's promise on its digest), as the stamping host first has it
    const url = Buffer.from('https://a.pool.opentimestamps.org');
    const pending = Buffer.concat([pr(1575351).subarray(0, 65), Buffer.from([0x00]), Buffer.from(PENDING, 'hex'), Buffer.from([url.length + 1, url.length]), url]);
    // the OTS-1 forgery: a Bitcoin attestation put straight on the digest; it reads, carries the tag, names a real block
    const forged = Buffer.concat([pr(1575351).subarray(0, 65), Buffer.from([0x00]), Buffer.from(BITCOIN, 'hex'), Buffer.from([3, 0x91, 0xef, 0x3b])]);
    expect(ots.otsBitcoinClaims(ots.parseOtsProof(forged))).toEqual([{ height: 980881, root: expect.any(String) }]);
    const stamps = new Map([[1575351, { statement: st(1575351), proof: pending }]]);
    const entries = [{ n: 1575351, h: 'b'.repeat(64) }];
    let asked = 0;
    const source = blockSource(stamps, entries);
    const fetchJson = async (u: string) => { if (/\/api\/bitcoin\/\d+$/.test(u)) asked++; return source(u); };
    const net = { up: false };
    let clock = 1_000_000;
    const verify = makeVerifier({ ots, sources: SOURCES, cacheFile: join(dir, '.btc-headers.json'), maxFetches: 10, log: quiet, fetchImpl: headerSources(net), now: () => clock });
    expect(await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson, verify, log: quiet })).toMatchObject({ added: 1 });
    // the source serves the forgery: the headers cannot be had yet, so it waits (no verdict, not taken, asked again)
    stamps.set(1575351, { statement: st(1575351), proof: forged, attested: true });
    expect(await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson, verify, log: quiet })).toMatchObject({ upgraded: 0, alerts: [] });
    // headers available, but the height failed a moment ago: it waits (15 min) and is not asked within that
    net.up = true;
    expect(await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson, verify, log: quiet })).toMatchObject({ upgraded: 0, alerts: [] });
    expect(readFileSync(join(dir, '.btc-headers.json.wait'), 'utf8')).toMatch(/980881/);
    // after the wait: the forgery's root is not block 980881's merkle root: refused, the pending proof kept
    clock += 16 * 60_000;
    expect(await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson, verify, log: quiet })).toMatchObject({ upgraded: 0, alerts: [expect.stringMatching(/^REFUSED block stamp 1575351 .* does not hold/)] });
    expect(readFileSync(join(dir, '1575351.txt.ots')).equals(pending)).toBe(true);
    // the real upgrade: verified, taken; the pending proof kept beside it
    stamps.set(1575351, { statement: st(1575351), proof: pr(1575351), attested: true });
    expect(await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson, verify, log: quiet })).toMatchObject({ upgraded: 1, alerts: [] });
    expect(readFileSync(join(dir, '1575351.txt.ots')).equals(pr(1575351))).toBe(true);
    expect(readFileSync(join(dir, '1575351.txt.ots.pending')).equals(pending)).toBe(true);
    // verified here: the source is not asked again for it, whatever it serves now
    const before = asked;
    stamps.set(1575351, { statement: st(1575351), proof: forged, attested: true });
    expect(await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson, verify, log: quiet })).toMatchObject({ upgraded: 0, alerts: [] });
    expect(asked).toBe(before);
    // the header is cached: a new verifier reads it back without the network
    const offline = makeVerifier({ ots, sources: SOURCES, cacheFile: join(dir, '.btc-headers.json'), log: quiet, fetchImpl: headerSources({ up: false }) });
    expect((await offline(pr(1575351))).state).toBe('verified');
  });

  it('a height that cannot be judged (far past Bitcoin\'s tip) costs no header fetch from the round\'s budget', async () => {
    const dir = tmp();
    let asks = 0;
    const net = headerSources({ up: true });
    const verify = makeVerifier({ ots, sources: SOURCES, cacheFile: join(dir, '.btc-headers.json'), maxFetches: 2, log: quiet, fetchImpl: async (u: string) => { asks++; return net(u); } });
    // a junk height as a compromised source could name it (varuint of 2,000,000)
    const far = Buffer.concat([pr(1575351).subarray(0, 65), Buffer.from([0x00]), Buffer.from(BITCOIN, 'hex'), Buffer.from([3, 0x80, 0x89, 0x7a])]);
    for (let i = 0; i < 3; i++) expect((await verify(far)).state).toBe('retry');
    expect(asks).toBe(0);
    expect((await verify(pr(1575351))).state).toBe('verified');
  });

  it('a proof here that only carries an unconfirmed Bitcoin tag (taken by an older mirror) is replaced once the source has a verified one', async () => {
    const dir = tmp();
    const forged = Buffer.concat([pr(1575351).subarray(0, 65), Buffer.from([0x00]), Buffer.from(BITCOIN, 'hex'), Buffer.from([3, 0x91, 0xef, 0x3b])]);
    writeFileSync(join(dir, '1575351.txt'), st(1575351));
    writeFileSync(join(dir, '1575351.txt.ots'), forged);
    const stamps = new Map([[1575351, { statement: st(1575351), proof: pr(1575351), attested: true }]]);
    const verify = makeVerifier({ ots, sources: SOURCES, cacheFile: join(dir, '.btc-headers.json'), log: quiet, fetchImpl: headerSources({ up: true }) });
    expect(await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, [{ n: 1575351, h: 'b'.repeat(64) }]), verify, log: quiet })).toMatchObject({ upgraded: 1, alerts: [] });
    expect(readFileSync(join(dir, '1575351.txt.ots')).equals(pr(1575351))).toBe(true);
  });

  it('does not take junk that carries the Bitcoin tag as an upgrade, and still takes the real one later', async () => {
    const dir = tmp();
    const stamps = new Map([[1573475, { statement: st(1573475), proof: pr(1573475) }]]);
    const entries = [{ n: 1573475, h: 'a'.repeat(64) }];
    await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, entries), log: quiet });
    const junk = Buffer.concat([pr(1573475).subarray(0, 65), Buffer.from('ff000588960d73d71901deadbeef', 'hex')]);
    stamps.set(1573475, { statement: st(1573475), proof: junk, attested: true });
    const r = await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, entries), log: quiet });
    expect(r).toMatchObject({ upgraded: 0, alerts: [expect.stringMatching(/^REFUSED block stamp 1573475 .* would read/)] });
    expect(readFileSync(join(dir, '1573475.txt.ots')).equals(pr(1573475))).toBe(true);
    // a pending attestation relabelled as Bitcoin (its URL payload kept) reads as a tree but not as a Bitcoin payload
    const relabelled = Buffer.from(pr(1573475));
    const at = relabelled.lastIndexOf(Buffer.from('83dfe30d2ef90c8e', 'hex'));
    Buffer.from('0588960d73d71901', 'hex').copy(relabelled, at);
    stamps.set(1573475, { statement: st(1573475), proof: relabelled, attested: true });
    expect((await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, entries), log: quiet })).alerts).toEqual([expect.stringMatching(/^REFUSED/)]);
    // the source serves the pending proof again: nothing to refuse, nothing replaced, and the stamp is still asked for
    stamps.set(1573475, { statement: st(1573475), proof: pr(1573475) });
    expect((await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, entries), log: quiet })).alerts).toEqual([]);
  });

  it('alerts on a stamp deleted upstream, and keeps its own copy', async () => {
    const dir = tmp();
    const stamps = new Map([[1575351, { statement: st(1575351), proof: pr(1575351), attested: true }]]);
    const entries = [{ n: 1575351, h: 'b'.repeat(64) }];
    await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, entries), log: quiet });
    const r = await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(new Map(), entries, []), log: quiet });
    expect(r.alerts).toEqual(expect.arrayContaining([expect.stringMatching(/MISSING upstream: block stamp 1575351 is in the source's index/), expect.stringMatching(/MISSING upstream: block stamp 1575351 is here/)]));
    expect(existsSync(join(dir, '1575351.txt.ots'))).toBe(true);
  });

  it('alerts when the source’s index was rewritten below a head it saw', async () => {
    const dir = tmp();
    const stamps = new Map([[1575351, { statement: st(1575351), proof: pr(1575351), attested: true }]]);
    await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, [{ n: 1575351, h: 'b'.repeat(64) }]), log: quiet });
    const r = await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, [{ n: 1575351, h: 'c'.repeat(64) }]), log: quiet });
    expect(r.alerts).toEqual([expect.stringMatching(/^INDEX the source's index changed below entry 1/)]);
    expect(headsProblem([{ count: 2, head: 'x' }], [{ h: 'x' }])).toMatch(/shorter/);
  });

  it('never replaces a statement it holds, and refuses a proof for other bytes', async () => {
    const dir = tmp();
    writeFileSync(join(dir, '1575351.txt'), st(1575351).replace(/hash 0x./, 'hash 0x0'));
    const stamps = new Map([[1575351, { statement: st(1575351), proof: pr(1575351), attested: true }], [1573475, { statement: st(1573475), proof: pr(1575351) }]]);
    const r = await mirrorRound({ kind: 'block', from: 'http://src', dir, fetchJson: blockSource(stamps, [{ n: 1573475, h: 'a'.repeat(64) }, { n: 1575351, h: 'b'.repeat(64) }]), log: quiet });
    expect(r.alerts).toEqual(expect.arrayContaining([expect.stringMatching(/^CONFLICT block stamp 1575351/), expect.stringMatching(/^REFUSED block stamp 1573475 from the source: the proof is not for the statement/)]));
    expect(existsSync(join(dir, '1575351.txt.ots'))).toBe(false);
    expect(existsSync(join(dir, '1573475.txt'))).toBe(false);
    expect(stampProblem('block', 1575351, st(1573475), pr(1573475))).toMatch(/format/);
  });

  it('mirrors the relay’s checkpoint stamps the same way', async () => {
    const dir = tmp();
    // a checkpoint statement and a proof put on its digest (the relay's files have this shape)
    const statement = `ghostdrive origin checkpoint\ncount 7\nhead ${'e'.repeat(64)}\n`;
    const proof = Buffer.from(pr(1573475));
    (await import('node:crypto')).createHash('sha256').update(statement).digest().copy(proof, 33);
    const fetchJson = async (url: string) => {
      if (url === 'https://relay.example/origin/ots') return { counts: [7] };
      if (url === 'https://relay.example/origin/ots/7') return { count: 7, statement, ots: proof.toString('base64'), attested: false };
      throw new Error('404');
    };
    expect(await mirrorRound({ kind: 'origin', from: 'https://relay.example/origin/', dir, fetchJson, log: quiet })).toMatchObject({ added: 1, alerts: [] });
    expect(readFileSync(join(dir, '7.txt'), 'utf8')).toBe(statement);
  });
});
