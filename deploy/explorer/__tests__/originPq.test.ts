/**
 * The explorer reads post-quantum origin records (plan 042 step 3): a binding entry is checked and never listed as a
 * claim, a hybrid claim holds only with its signer's bound key and only when the composite check is loaded, a
 * classical signature relabelled v2 does not hold, and a log run across a binding and a hybrid claim holds.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Identity, appendOrigin, compositeVerify, signObject, signObjectHybrid, signPqKey, type OriginClaim, type OriginEntry } from '@ghostdrive/protocol';
// @ts-expect-error plain JavaScript module, deployed as is
import { bindingInfo, bindingKey, bindingRunProblem, hybridHolds, originDowngrade, originEntryHolds, originFeed, originRunProblem, setCompositeVerify, signedHolds } from '../chain.mjs';

const T = 1_764_000_000_000;
const anna = await Identity.fromSeed(new Uint8Array(32).fill(1));
const bob = await Identity.fromSeed(new Uint8Array(32).fill(2));
const body = (n: number) => ({ v: 1 as const, sha256: n.toString(16).padStart(64, '0'), size: 10, kind: 'work' as const, title: `doc ${n}`, at: T });
async function log(records: readonly unknown[]): Promise<OriginEntry[]> {
  const out: OriginEntry[] = [];
  for (const r of records) out.push(await appendOrigin(out.at(-1) ?? null, r as OriginClaim, T + out.length));
  return out;
}

afterEach(() => { setCompositeVerify(null); });

describe('the explorer and post-quantum origin records', () => {
  it('a hybrid claim holds with its bound key once the composite check is loaded, and not before', async () => {
    const run = await log([await signPqKey(anna, T), await signObjectHybrid(anna, 'origin_claim', body(1))]);
    const keys = new Map([[anna.ghostId, { key: Buffer.from((await anna.pqPublicKey())), seq: 0 }]]);
    expect(originEntryHolds(run[1], keys)).toBe(false);
    setCompositeVerify(compositeVerify);
    expect(originEntryHolds(run[1], keys)).toBe(true);
    expect(originEntryHolds(run[1], new Map())).toBe(false);
    expect(bindingKey(run[0]!.claim)?.equals(Buffer.from((await anna.pqPublicKey())))).toBe(true);
  });

  it('a classical signature relabelled v2 holds under neither check', async () => {
    setCompositeVerify(compositeVerify);
    const c = await signObject(anna, 'origin_claim', body(2));
    const relabelled = { ...c, v: 2, pqk: 'a'.repeat(64) };
    expect(signedHolds(c)).toBe(true);
    expect(signedHolds(relabelled)).toBe(false);
    expect(hybridHolds(relabelled, Buffer.from((await anna.pqPublicKey())))).toBe(false);
  });

  it('a run across a binding and a hybrid claim holds; a second binding breaks it', async () => {
    setCompositeVerify(compositeVerify);
    const run = await log([await signObject(bob, 'origin_claim', body(3)), await signPqKey(anna, T), await signObjectHybrid(anna, 'origin_claim', body(4))]);
    expect(originRunProblem(run.slice(1), run[0], new Map())).toBeNull();
    const twice = await log([await signPqKey(anna, T), await signPqKey(anna, T + 5)]);
    expect(originRunProblem(twice.slice(1), twice[0], new Map([[anna.ghostId, { key: Buffer.from((await anna.pqPublicKey())), seq: 0 }]]))).toBe('entry 1: a second post-quantum key for this Ghost ID');
  });

  it('a hybrid claim needs a binding placed before it; a classical one after a binding is a downgrade', async () => {
    setCompositeVerify(compositeVerify);
    const run = await log([await signObject(anna, 'origin_claim', body(7)), await signPqKey(anna, T), await signObjectHybrid(anna, 'origin_claim', body(8)), await signObject(anna, 'origin_claim', body(9))]);
    const info = bindingInfo(run[1], anna.ghostId);
    expect(info?.seq).toBe(1);
    const keys = new Map([[anna.ghostId, info]]);
    expect(originEntryHolds(run[2], keys)).toBe(true);
    expect(originEntryHolds(run[2], new Map([[anna.ghostId, { ...info, seq: 5 }]]))).toBe(false);
    expect([originDowngrade(run[0], keys), originDowngrade(run[3], keys)]).toEqual([false, true]);
    expect(bindingInfo({ ...run[1], seq: 9 }, anna.ghostId)).toBeNull(); // a moved binding no longer hashes
    expect(bindingInfo(null, anna.ghostId)).toBeNull();
  });

  it('a proof run leaves a post-quantum claim whose binding is outside the run to the hash chain', async () => {
    setCompositeVerify(compositeVerify);
    const run = await log([await signPqKey(anna, T), await signObject(bob, 'origin_claim', body(20)), await signObjectHybrid(anna, 'origin_claim', body(21))]);
    expect(originRunProblem(run.slice(2), run[1], new Map())).toBe('entry 2: its hash or signature does not hold');
    expect(originRunProblem(run.slice(2), run[1], new Map(), { pqOutsideRun: 'links' })).toBeNull();
    expect(originRunProblem([{ ...run[2], receivedAt: run[2]!.receivedAt + 1 }], run[1], new Map(), { pqOutsideRun: 'links' })).toBe('entry 2: its hash or signature does not hold');
  });

  it('without pq.mjs a proof across a binding still holds, and the feed does not count the binding as refused (round 4)', async () => {
    setCompositeVerify(null);
    const run = await log([await signObject(bob, 'origin_claim', body(30)), await signPqKey(anna, T), await signObject(bob, 'origin_claim', body(31))]);
    expect(originRunProblem(run.slice(1), run[0], new Map(), { pqOutsideRun: 'links' })).toBeNull();
    const feed = originFeed({ entries: run, now: T + 10 });
    expect(feed.refused).toBe(0);
    expect(feed.entries.map((r: { seq: number }) => r.seq)).toEqual([2, 0]);
  });

  it('a binding is proven to its anchor; a wrong head or a gap is refused', async () => {
    setCompositeVerify(compositeVerify);
    const run = await log([await signPqKey(anna, T), await signObject(bob, 'origin_claim', body(10)), await signObject(bob, 'origin_claim', body(11))]);
    const info = bindingInfo(run[0], anna.ghostId);
    expect(bindingRunProblem(run, info, 3, run[2]!.hash)).toBeNull();
    expect(bindingRunProblem(run, info, 3, 'f'.repeat(64))).toBe('the log does not end at the anchored head');
    expect(bindingRunProblem([run[0], run[2]], info, 3, run[2]!.hash)).toBe('entry 2: does not link');
  });

  it('a v2 signature spelled other than canonical base64url does not hold', async () => {
    setCompositeVerify(compositeVerify);
    const c = await signObjectHybrid(anna, 'origin_claim', body(12));
    const key = Buffer.from((await anna.pqPublicKey()));
    expect(hybridHolds(c, key)).toBe(true);
    expect(hybridHolds({ ...c, sig: `${c.sig}=` }, key)).toBe(false);
  });

  it('the feed learns keys in log order: a second binding does not hold, a claim before its binding does not hold', async () => {
    setCompositeVerify(compositeVerify);
    const run = await log([await signPqKey(anna, T), await signPqKey(anna, T + 1), await signObject(anna, 'origin_claim', body(13))]);
    const feed = originFeed({ entries: run, now: T + 10 });
    expect(feed.refused).toBe(1);
    expect(feed.entries.map((r: { seq: number; downgrade: boolean }) => [r.seq, r.downgrade])).toEqual([[2, true]]);
  });

  it('the feed lists claims, marks the post-quantum one, and never lists a binding', async () => {
    setCompositeVerify(compositeVerify);
    const run = await log([await signObject(bob, 'origin_claim', body(5)), await signPqKey(anna, T), await signObjectHybrid(anna, 'origin_claim', body(6))]);
    const feed = originFeed({ entries: run, now: T + 10 });
    expect(feed.refused).toBe(0);
    expect(feed.entries.map((r: { seq: number; pq: boolean }) => [r.seq, r.pq])).toEqual([[2, true], [0, false]]);
  });
});
