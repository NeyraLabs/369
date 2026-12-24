import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { encodeAbiParameters, keccak256, parseAbiParameters, type Hex } from 'viem';

/** The design doc's test vectors (docs/ledger/EPOCH-ANCHORS.md), made with @openzeppelin/merkle-tree 1.0.8. */
const vectors = JSON.parse(readFileSync(new URL('../../../docs/ledger/epoch-anchor-vectors.json', import.meta.url), 'utf8')) as {
  encoding: string[]; root: Hex; leaves: { value: string[]; leafHash: Hex; proof: Hex[] }[]; single: { root: Hex; proof: Hex[] };
};

const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const [gov, pub, stranger, pub2, writer] = await viem.getWalletClients();
const ZERO = `0x${'0'.repeat(64)}` as Hex;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const DAY = 24n * 3600n;

async function deploy(firstEpoch = 100n, firstBlock = 1n) {
  return viem.deployContract('EpochAnchor', [6290369n, gov!.account.address, pub!.account.address, firstEpoch, firstBlock]);
}
/** One record, as publishMany and proposeCorrection take it. */
const R = (root: Hex, leafCount: number, firstBlock: bigint, lastBlock: bigint, lastBlockHash: Hex = h(0xb1), fileHash: Hex = h(0xf1)) =>
  ({ root, leafCount, firstBlock, lastBlock, lastBlockHash, fileHash });
const rejects = async (p: Promise<unknown>, name: string) => assert.rejects(p, (e: Error) => e.message.includes(name), name);

describe('EpochAnchor', () => {
  it('appends epochs in order: no gap, no overlap, no rewrite; the publisher only', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account });
    await rejects(a.write.publish([100n, h(2), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account }), 'WrongEpoch'); // rewrite
    await rejects(a.write.publish([102n, h(2), 1, 301n, 600n, h(0xb2), h(0xf2)], { account: pub!.account }), 'WrongEpoch'); // gap
    await rejects(a.write.publish([101n, h(2), 1, 300n, 600n, h(0xb2), h(0xf2)], { account: pub!.account }), 'WrongFirstBlock'); // overlap
    await rejects(a.write.publish([101n, h(2), 1, 302n, 600n, h(0xb2), h(0xf2)], { account: pub!.account }), 'WrongFirstBlock'); // skipped blocks
    await rejects(a.write.publish([101n, h(2), 1, 301n, 600n, h(0xb2), h(0xf2)], { account: stranger!.account }), 'NotPublisher');
    await rejects(a.write.publish([101n, h(2), 1, 301n, 600n, h(0xb2), h(0xf2)], { account: gov!.account }), 'NotPublisher');
    await a.write.publish([101n, h(2), 1, 301n, 600n, h(0xb2), h(0xf2)], { account: pub!.account });
    assert.equal(await a.read.nextEpoch(), 102n);
    assert.equal(await a.read.nextFirstBlock(), 601n);
    const r = await a.read.recordOf([101n]);
    assert.equal(r.root, h(2));
    assert.equal(r.lastBlockHash, h(0xb2));
    await rejects(a.read.recordOf([102n]), 'NotAnchored');
  });

  it('an epoch the chain stood still through has an empty range, no leaves and a zero root', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account });
    await rejects(a.write.publish([101n, h(5), 0, 301n, 300n, h(0xb1), h(0xf2)], { account: pub!.account }), 'EmptyWithLeaves');
    await rejects(a.write.publish([101n, ZERO, 2, 301n, 300n, h(0xb1), h(0xf2)], { account: pub!.account }), 'EmptyWithLeaves');
    await rejects(a.write.publish([101n, ZERO, 0, 301n, 298n, h(0xb1), h(0xf2)], { account: pub!.account }), 'BadRange');
    await a.write.publish([101n, ZERO, 0, 301n, 300n, h(0xb1), h(0xf2)], { account: pub!.account });
    assert.equal(await a.read.nextFirstBlock(), 301n); // the next epoch starts where the stop began
    await a.write.publish([102n, h(3), 1, 301n, 320n, h(0xb3), h(0xf3)], { account: pub!.account });
  });

  it('publishMany catches up in order, at most 36 at once, all or nothing', async () => {
    const a = await deploy();
    const n = 5;
    const col = <T>(f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
    await a.write.publishMany([100n, col((i) => R(h(i + 1), 1, 1n + BigInt(i) * 10n, 10n + BigInt(i) * 10n, h(0xb0 + i), h(0xf0 + i)))], { account: pub!.account });
    assert.equal(await a.read.nextEpoch(), 105n);
    await rejects(a.write.publishMany([106n, [R(h(1), 1, 51n, 60n)]], { account: pub!.account }), 'WrongEpoch');
    const bad = col((i) => R(h(i + 1), 1, (i === 2 ? 99n : 51n + BigInt(i) * 10n), 60n + BigInt(i) * 10n)); // the third tears the run
    await rejects(a.write.publishMany([105n, bad], { account: pub!.account }), 'WrongFirstBlock');
    assert.equal(await a.read.nextEpoch(), 105n); // nothing of the failed batch landed
    await rejects(a.write.publishMany([105n, Array.from({ length: 37 }, (_, i) => R(ZERO, 0, 51n + BigInt(i), 50n + BigInt(i)))], { account: pub!.account }), 'BadBatch');
    await rejects(a.write.publishMany([105n, []], { account: pub!.account }), 'BadBatch');
  });

  it('verifies the design doc’s test vectors on chain, building each leaf from its fields', async () => {
    const a = await deploy();
    await a.write.publish([100n, vectors.root, vectors.leaves.length, 1n, 1500n, h(0xb1), h(0xf1)], { account: pub!.account });
    const params = parseAbiParameters('uint8, uint8, address, bytes32, uint64, bytes32, uint32');
    const fields = (v: string[]) => [Number(v[1]), v[2] as Hex, v[3] as Hex, BigInt(v[4]!), v[5] as Hex, Number(v[6])] as const;
    for (const l of vectors.leaves) {
      const v = l.value;
      const leaf = keccak256(keccak256(encodeAbiParameters(params, [Number(v[0]), Number(v[1]), v[2] as Hex, v[3] as Hex, BigInt(v[4]!), v[5] as Hex, Number(v[6])])));
      assert.equal(leaf, l.leafHash); // the doc's leaf formula, computed here, is the vectors' leaf
      assert.equal(await a.read.leafOf(fields(v)), l.leafHash); // and the contract's
      assert.equal(await a.read.verifyLeaf([100n, ...fields(v), l.proof]), true);
    }
    const v0 = vectors.leaves[0]!;
    assert.equal(await a.read.verifyLeaf([100n, ...fields(v0.value), vectors.leaves[1]!.proof]), false);
    // a block outside the epoch's range is not in it, whatever the proof
    await a.write.publish([101n, vectors.single.root, 1, 1501n, 1600n, h(0xb2), h(0xf2)], { account: pub!.account });
    assert.equal(await a.read.verifyLeaf([101n, ...fields(v0.value), vectors.single.proof]), false);
  });

  it('an inner node or the root never passes for a leaf, and an empty epoch holds nothing', async () => {
    const a = await deploy();
    await a.write.publish([100n, vectors.root, vectors.leaves.length, 1n, 1500n, h(0xb1), h(0xf1)], { account: pub!.account });
    // there is no way to hand verifyLeaf a hash: it builds the leaf; a forged 'leaf' made of a root needs fields hashing to it
    assert.equal(await a.read.verifyLeaf([100n, 1, '0x1111111111111111111111111111111111111111', vectors.root, 1200n, h(0xb1), 0, []]), false);
    await a.write.publish([101n, ZERO, 0, 1501n, 1500n, h(0xb1), h(0xf2)], { account: pub!.account });
    assert.equal(await a.read.verifyLeaf([101n, 1, '0x1111111111111111111111111111111111111111', ZERO, 1501n, ZERO, 0, []]), false);
  });

  it('no epoch before it is over by Base time, and none far ahead', async () => {
    // start of an epoch, so the check never falls inside the clock-skew allowance at its end
    const t0 = BigInt((await publicClient.getBlock()).timestamp);
    await networkHelpers.time.increaseTo((t0 / 600n + 1n) * 600n + 1n);
    const current = (t0 / 600n) + 1n;
    const a = await deploy(current - 1n);
    await a.write.publish([current - 1n, h(1), 1, 1n, 10n, h(1), h(1)], { account: pub!.account }); // ended
    await rejects(a.write.publish([current, h(2), 1, 11n, 20n, h(2), h(2)], { account: pub!.account }), 'EpochNotOver');
    await networkHelpers.time.increase(600n);
    await a.write.publish([current, h(2), 1, 11n, 20n, h(2), h(2)], { account: pub!.account });
  });

  const rec = (root: Hex, leafCount: number, firstBlock: bigint, lastBlock: bigint, lastBlockHash: Hex = h(0xb1), fileHash: Hex = h(0xf1)) =>
    ({ root, leafCount, firstBlock, lastBlock, lastBlockHash, fileHash });

  it('corrections: governance only, applied after 24 hours by anyone; the record in force is unchanged until then', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account });
    await rejects(a.write.proposeCorrection([100n, rec(h(9), 3, 1n, 300n), h(0xee)], { account: pub!.account }), 'NotGovernance');
    await rejects(a.write.proposeCorrection([101n, rec(h(9), 3, 301n, 400n), h(0xee)], { account: gov!.account }), 'NotAnchored');
    await rejects(a.write.proposeCorrection([100n, rec(h(9), 3, 301n, 300n), h(0xee)], { account: gov!.account }), 'EmptyWithLeaves');
    const tx = await a.write.proposeCorrection([100n, rec(h(9), 4, 1n, 300n, h(0xb1), h(0xf9)), h(0xee)], { account: gov!.account });
    const ev = await a.getEvents.CorrectionProposed({}, { blockHash: (await publicClient.getTransactionReceipt({ hash: tx })).blockHash });
    assert.equal(ev[0]!.args.currentRoot, h(1));
    await rejects(a.write.applyCorrection([100n], { account: stranger!.account }), 'TooEarly');
    await networkHelpers.time.increase(DAY);
    const tx2 = await a.write.applyCorrection([100n], { account: stranger!.account });
    const ap = await a.getEvents.CorrectionApplied({}, { blockHash: (await publicClient.getTransactionReceipt({ hash: tx2 })).blockHash });
    assert.equal(ap[0]!.args.supersededRoot, h(1));
    const r = await a.read.recordOf([100n]);
    assert.equal(r.root, h(9));
    assert.equal(r.fileHash, h(0xf9)); // the whole record, the corrected file included
    await rejects(a.write.applyCorrection([100n], { account: stranger!.account }), 'NoCorrection');
  });

  it('a newer proposal waits its own 24 hours while the applied record stays in force; a proposal can be cancelled', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account });
    await a.write.proposeCorrection([100n, rec(h(2), 3, 1n, 300n), h(0xe1)], { account: gov!.account });
    await networkHelpers.time.increase(DAY);
    await a.write.applyCorrection([100n]);
    await a.write.proposeCorrection([100n, rec(h(3), 3, 1n, 300n), h(0xe2)], { account: gov!.account });
    assert.equal((await a.read.recordOf([100n])).root, h(2)); // never back to the original h(1)
    await a.write.cancelCorrection([100n], { account: gov!.account });
    await networkHelpers.time.increase(DAY);
    await rejects(a.write.applyCorrection([100n]), 'NoCorrection');
    assert.equal((await a.read.recordOf([100n])).root, h(2));
  });

  it('a wrong lastBlock that shifted every later epoch is repaired in one run, after a pause stops the publisher', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 1, 1n, 1_000_000n, h(0xb1), h(0xf1)], { account: pub!.account }); // wrong: should be 300
    await a.write.publish([101n, h(2), 1, 1_000_001n, 1_000_100n, h(0xb2), h(0xf2)], { account: pub!.account });
    await a.write.setPaused([true], { account: gov!.account });
    await rejects(a.write.publish([102n, h(3), 1, 1_000_101n, 1_000_200n, h(0xb3), h(0xf3)], { account: pub!.account }), 'IsPaused');
    await a.write.proposeCorrection([100n, rec(h(1), 1, 1n, 300n), h(0xe1)], { account: gov!.account });
    await a.write.proposeCorrection([101n, rec(h(2), 1, 301n, 400n, h(0xb2), h(0xf2)), h(0xe1)], { account: gov!.account });
    await networkHelpers.time.increase(DAY);
    await rejects(a.write.applyCorrection([100n]), 'BreaksContinuity'); // alone it would tear the run
    await a.write.applyCorrections([[100n, 101n]]);
    assert.equal(await a.read.nextFirstBlock(), 401n);
    await a.write.setPaused([false], { account: gov!.account });
    await a.write.publish([102n, h(3), 1, 401n, 500n, h(0xb3), h(0xf3)], { account: pub!.account });
  });

  it('publishMany takes 36 at once', async () => {
    const a = await deploy();
    const c = <T>(f: (i: number) => T) => Array.from({ length: 36 }, (_, i) => f(i));
    await a.write.publishMany([100n, c(() => R(ZERO, 0, 1n, 0n, ZERO, ZERO))], { account: pub!.account });
    assert.equal(await a.read.nextEpoch(), 136n);
  });

  it('refuses a start at the genesis block', async () => {
    await assert.rejects(viem.deployContract('EpochAnchor', [6290369n, gov!.account.address, pub!.account.address, 100n, 0n]), /BadStart/);
  });

  it('publisher rotation takes two steps: governance proposes, the new key accepts', async () => {
    const a = await deploy();
    await rejects(a.write.proposePublisher([pub2!.account.address], { account: pub!.account }), 'NotGovernance');
    await a.write.proposePublisher([pub2!.account.address], { account: gov!.account });
    await rejects(a.write.acceptPublisher({ account: stranger!.account }), 'NotPending');
    await a.write.publish([100n, h(1), 1, 1n, 10n, h(1), h(1)], { account: pub!.account }); // the old key until accepted
    await a.write.acceptPublisher({ account: pub2!.account });
    await rejects(a.write.publish([101n, h(2), 1, 11n, 20n, h(2), h(2)], { account: pub!.account }), 'NotPublisher');
    await a.write.publish([101n, h(2), 1, 11n, 20n, h(2), h(2)], { account: pub2!.account });
    assert.equal(await a.read.pendingPublisher(), '0x0000000000000000000000000000000000000000');
    await a.write.proposePublisher([stranger!.account.address], { account: gov!.account });
    await a.write.proposePublisher(['0x0000000000000000000000000000000000000000'], { account: gov!.account }); // cancelled
    await rejects(a.write.acceptPublisher({ account: stranger!.account }), 'NotPending');
  });
});

describe('EpochAnchor, review round 2', () => {
  const rec = (root: Hex, leafCount: number, firstBlock: bigint, lastBlock: bigint, lastBlockHash: Hex = h(0xb1), fileHash: Hex = h(0xf1)) =>
    ({ root, leafCount, firstBlock, lastBlock, lastBlockHash, fileHash });
  const fields = (v: string[]) => [Number(v[1]), v[2] as Hex, v[3] as Hex, BigInt(v[4]!), v[5] as Hex, Number(v[6])] as const;

  /** Appends `n` epochs from 100 on: 100 covers 1..last0, every later one 100 blocks. */
  async function shifted(a: Awaited<ReturnType<typeof deploy>>, n: number, last0: bigint) {
    const first = (i: number) => (i === 0 ? 1n : last0 + 1n + BigInt(i - 1) * 100n);
    const last = (i: number) => (i === 0 ? last0 : last0 + BigInt(i) * 100n);
    for (let start = 0; start < n; start += 36) {
      const m = Math.min(36, n - start);
      const c = <T>(f: (i: number) => T) => Array.from({ length: m }, (_, j) => f(start + j));
      await a.write.publishMany([100n + BigInt(start), c((i) => R(h(i + 1), 1, first(i), last(i), h(0xb000 + i), h(0xf000 + i)))], { account: pub!.account });
    }
  }

  it('a zero root goes with no leaves and only with no leaves, on a non-empty range too', async () => {
    const a = await deploy();
    await rejects(a.write.publish([100n, ZERO, 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account }), 'RootLeafMismatch');
    await rejects(a.write.publish([100n, h(1), 0, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account }), 'RootLeafMismatch');
    await a.write.publish([100n, ZERO, 0, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account }); // blocks, no leaves
    await rejects(a.write.proposeCorrection([100n, rec(ZERO, 2, 1n, 300n), h(0xe1)], { account: gov!.account }), 'RootLeafMismatch');
  });

  it('a shift of 40 epochs is repaired in one run; more than 128 or a gap in the run is refused', async () => {
    const a = await deploy();
    const n = 40;
    await shifted(a, n, 1_000_000n); // epoch 100 should have ended at 300
    await a.write.setPaused([true], { account: gov!.account });
    for (let i = 0; i < n; i++) {
      const r = i === 0 ? rec(h(1), 1, 1n, 300n, h(0xb000), h(0xf000)) : rec(h(i + 1), 1, 301n + BigInt(i - 1) * 100n, 300n + BigInt(i) * 100n, h(0xb000 + i), h(0xf000 + i));
      await a.write.proposeCorrection([100n + BigInt(i), r, h(0xe1)], { account: gov!.account });
    }
    await networkHelpers.time.increase(DAY);
    await rejects(a.write.applyCorrections([[100n, 102n]]), 'BadBatch'); // not consecutive
    await rejects(a.write.applyCorrections([Array.from({ length: 129 }, (_, i) => 100n + BigInt(i))]), 'BadBatch');
    await rejects(a.write.applyCorrections([Array.from({ length: 36 }, (_, i) => 100n + BigInt(i))]), 'BreaksContinuity'); // a chunk meets an old neighbour
    await a.write.applyCorrections([Array.from({ length: n }, (_, i) => 100n + BigInt(i))]);
    assert.equal(await a.read.nextFirstBlock(), 301n + BigInt(n - 1) * 100n);
    assert.equal((await a.read.recordOf([139n])).lastBlock, 300n + 39n * 100n);
  });

  it('continuity is checked against the epoch before the run, and inside it', async () => {
    const a = await deploy();
    await shifted(a, 3, 300n); // 100: 1..300, 101: 301..400, 102: 401..500
    await a.write.setPaused([true], { account: gov!.account });
    // the left edge: 101 may not start anywhere but 301
    await a.write.proposeCorrection([101n, rec(h(2), 1, 302n, 400n), h(0xe1)], { account: gov!.account });
    // inside the run: 101 ends at 410 but 102 still starts at 401
    await a.write.proposeCorrection([102n, rec(h(3), 1, 401n, 500n), h(0xe1)], { account: gov!.account });
    await networkHelpers.time.increase(DAY);
    await rejects(a.write.applyCorrection([101n]), 'BreaksContinuity');
    await a.write.proposeCorrection([101n, rec(h(2), 1, 301n, 410n), h(0xe1)], { account: gov!.account });
    await networkHelpers.time.increase(DAY);
    await rejects(a.write.applyCorrections([[101n, 102n]]), 'BreaksContinuity');
    assert.equal((await a.read.recordOf([101n])).lastBlock, 400n); // nothing of a failed run lands
  });

  it('a correction lapses 7 days after it became applicable', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account });
    await a.write.proposeCorrection([100n, rec(h(9), 3, 1n, 300n), h(0xee)], { account: gov!.account });
    await networkHelpers.time.increase(DAY + 7n * DAY + 1n);
    await rejects(a.write.applyCorrection([100n]), 'Lapsed');
    await a.write.proposeCorrection([100n, rec(h(9), 3, 1n, 300n), h(0xee)], { account: gov!.account }); // proposed again
    await networkHelpers.time.increase(DAY);
    await a.write.applyCorrection([100n]);
    assert.equal((await a.read.recordOf([100n])).root, h(9));
  });

  it('CorrectionProposed carries the whole proposed record', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account });
    const tx = await a.write.proposeCorrection([100n, rec(h(9), 4, 1n, 299n, h(0xb9), h(0xf9)), h(0xee)], { account: gov!.account });
    const ev = (await a.getEvents.CorrectionProposed({}, { blockHash: (await publicClient.getTransactionReceipt({ hash: tx })).blockHash }))[0]!.args;
    assert.deepEqual([ev.currentRoot, ev.root, ev.leafCount, ev.firstBlock, ev.lastBlock, ev.lastBlockHash, ev.fileHash, ev.reasonHash], [h(1), h(9), 4, 1n, 299n, h(0xb9), h(0xf9), h(0xee)]);
  });

  it('a range correction of the newest epoch proposed without a pause is overtaken by the next publish', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 1, 1n, 1_000n, h(0xb1), h(0xf1)], { account: pub!.account });
    await a.write.proposeCorrection([100n, rec(h(1), 1, 1n, 300n), h(0xe1)], { account: gov!.account });
    await a.write.publish([101n, h(2), 1, 1_001n, 1_100n, h(0xb2), h(0xf2)], { account: pub!.account }); // no pause
    await networkHelpers.time.increase(DAY);
    await rejects(a.write.applyCorrection([100n]), 'BreaksContinuity'); // hence: pause first, correct through nextEpoch - 1
  });

  it('publishMany is refused while paused; the constructor refuses a first epoch in the future', async () => {
    const a = await deploy();
    await a.write.setPaused([true], { account: gov!.account });
    await rejects(a.write.publishMany([100n, [R(h(1), 1, 1n, 10n)]], { account: pub!.account }), 'IsPaused');
    await rejects(a.write.setPaused([false], { account: pub!.account }), 'NotGovernance');
    // the start of an epoch, so the check never falls inside the clock-skew allowance at its end
    const t0 = BigInt((await publicClient.getBlock()).timestamp);
    await networkHelpers.time.increaseTo((t0 / 600n + 1n) * 600n + 1n);
    const now = (t0 / 600n + 1n) * 600n + 1n;
    const deployAt = (e: bigint) => viem.deployContract('EpochAnchor', [6290369n, gov!.account.address, pub!.account.address, e, 1n]);
    await assert.rejects(deployAt((2n ** 64n - 1n) / 600n), /BadStart/);
    await assert.rejects(deployAt(now / 600n + 2n), /BadStart/); // starts well after the next deploy block
    const current = await deployAt(now / 600n); // the epoch under way: published once it ends
    await rejects(current.write.publish([now / 600n, h(1), 1, 1n, 10n, h(1), h(1)], { account: pub!.account }), 'EpochNotOver');
    // the boundary: an epoch starting exactly CLOCK_SKEW after the deploy block is taken, one second further is not
    const next = (now / 600n + 1n) * 600n;
    await networkHelpers.time.setNextBlockTimestamp(next - 120n);
    await deployAt(next / 600n);
    await networkHelpers.time.setNextBlockTimestamp(next + 600n - 121n);
    await assert.rejects(deployAt(next / 600n + 1n), /BadStart/);
  });

  it('a correction may be applied up to exactly 7 days after it became applicable, and records when', async () => {
    const a = await deploy();
    await a.write.publish([100n, h(1), 3, 1n, 300n, h(0xb1), h(0xf1)], { account: pub!.account });
    await a.write.publish([101n, h(2), 3, 301n, 400n, h(0xb2), h(0xf2)], { account: pub!.account });
    assert.equal(await a.read.correctedAt([100n]), 0n);
    await a.write.proposeCorrection([100n, rec(h(9), 3, 1n, 300n), h(0xee)], { account: gov!.account });
    await a.write.proposeCorrection([101n, rec(h(8), 3, 301n, 400n), h(0xee)], { account: gov!.account });
    const at100 = (await a.read.pendingCorrection([100n])).applicableAt;
    await networkHelpers.time.setNextBlockTimestamp(at100 + 7n * DAY);
    const anchored = await a.read.anchoredAt([100n]);
    await a.write.applyCorrection([100n]);
    assert.equal(await a.read.correctedAt([100n]), at100 + 7n * DAY);
    assert.equal(await a.read.anchoredAt([100n]), anchored); // the shared slot keeps the first anchor's time
    const at101 = (await a.read.pendingCorrection([101n])).applicableAt;
    await networkHelpers.time.setNextBlockTimestamp(at101 + 7n * DAY + 1n);
    await rejects(a.write.applyCorrection([101n]), 'Lapsed');
    assert.equal(await a.read.correctedAt([101n]), 0n);
  });

  it('a worst-case run of 128 fits under the 16.7M per-transaction gas cap; 129 is refused', async () => {
    // worst case: every field of every old record is zero (a publisher may have sent zero hashes), every corrected one
    // is not; the run is the longest allowed
    const a = await deploy();
    const n = 128;
    const first = (i: number) => (i === 0 ? 1n : 1_000_001n + BigInt(i - 1) * 100n);
    for (let s0 = 0; s0 < n; s0 += 36) {
      const m = Math.min(36, n - s0);
      await a.write.publishMany([100n + BigInt(s0), Array.from({ length: m }, (_, j) => { const i = s0 + j; return R(ZERO, 0, first(i), i === 0 ? 1_000_000n : 1_000_000n + BigInt(i) * 100n, ZERO, ZERO); })], { account: pub!.account });
    }
    await a.write.setPaused([true], { account: gov!.account });
    for (let i = 0; i < n; i++) {
      await a.write.proposeCorrection([100n + BigInt(i), R(h(0x1000 + i), 7, i === 0 ? 1n : 301n + BigInt(i - 1) * 100n, 300n + BigInt(i) * 100n, h(0xb000 + i), h(0xf000 + i)), h(0xe1)], { account: gov!.account });
    }
    await networkHelpers.time.increase(DAY);
    const run = Array.from({ length: n }, (_, i) => 100n + BigInt(i));
    await rejects(a.write.applyCorrections([[...run, 228n]]), 'BadBatch');
    const gas = await publicClient.estimateContractGas({ address: a.address, abi: a.abi, functionName: 'applyCorrections', args: [run], account: stranger!.account });
    assert.ok(gas < 16_777_216n, `estimate ${gas}`);
    await a.write.applyCorrections([run], { account: stranger!.account, gas });
    assert.equal(await a.read.nextFirstBlock(), 301n + BigInt(n - 1) * 100n);
    assert.equal(await a.read.correctedAt([227n]) > 0n, true);
  });

  it('verifyLeaf holds at exactly lastBlock and not one past it', async () => {
    const leaf = vectors.leaves[4]!; // block 1499
    const atEnd = await deploy();
    await atEnd.write.publish([100n, vectors.root, vectors.leaves.length, 1n, 1499n, h(0xb1), h(0xf1)], { account: pub!.account });
    assert.equal(await atEnd.read.verifyLeaf([100n, ...fields(leaf.value), leaf.proof]), true);
    const before = await deploy();
    await before.write.publish([100n, vectors.root, vectors.leaves.length, 1n, 1498n, h(0xb1), h(0xf1)], { account: pub!.account });
    assert.equal(await before.read.verifyLeaf([100n, ...fields(leaf.value), leaf.proof]), false);
  });
});

describe('EpochLeaves', () => {
  /** A contract where `writer` holds `kinds` (governance proposed, the writer accepted). */
  async function leaves(kinds = 0x0f) {
    const l = await viem.deployContract('EpochLeaves', [gov!.account.address]);
    await l.write.proposeWriter([writer!.account.address, kinds], { account: gov!.account });
    await l.write.acceptWriter({ account: writer!.account });
    return l;
  }

  it('emits one Leaf per commitment with its writer; known kinds only; 1 to 256 per call', async () => {
    const l = await leaves();
    const tx = await l.write.submit([1, [h(1), h(2), h(1)]], { account: writer!.account });
    const ev = await l.getEvents.Leaf({}, { blockHash: (await publicClient.getTransactionReceipt({ hash: tx })).blockHash });
    assert.equal(ev.length, 3);
    assert.equal(ev[2]!.args.writer!.toLowerCase(), writer!.account.address.toLowerCase());
    assert.equal(ev[2]!.args.commitment, h(1));
    await rejects(l.write.submit([0, [h(1)]], { account: writer!.account }), 'UnknownKind');
    await rejects(l.write.submit([5, [h(1)]], { account: writer!.account }), 'UnknownKind');
    await rejects(l.write.submit([1, []], { account: writer!.account }), 'BadCount');
    await rejects(l.write.submit([4, Array.from({ length: 257 }, (_, i) => h(i))], { account: writer!.account }), 'BadCount');
    await l.write.submit([4, Array.from({ length: 256 }, (_, i) => h(i))], { account: writer!.account });
  });

  it('takes leaves only from an admitted writer, and only of its kinds', async () => {
    const l = await leaves(0x07); // 0x01–0x03: the write gateway's kinds, never the public 0x04
    await l.write.submit([3, [h(1)]], { account: writer!.account });
    await rejects(l.write.submit([4, [h(1)]], { account: writer!.account }), 'NotWriter');
    await rejects(l.write.submit([1, [h(1)]], { account: stranger!.account }), 'NotWriter');
    // governance itself is not a writer
    await rejects(l.write.submit([1, [h(1)]], { account: gov!.account }), 'NotWriter');
  });

  it('refuses a zero governance at deploy (it could never admit a writer)', async () => {
    await rejects(viem.deployContract('EpochLeaves', ['0x0000000000000000000000000000000000000000']), 'ZeroAddress');
  });

  it('admits in two steps, removes in one; only governance proposes or removes', async () => {
    const l = await viem.deployContract('EpochLeaves', [gov!.account.address]);
    await rejects(l.write.proposeWriter([writer!.account.address, 1], { account: stranger!.account }), 'NotGovernance');
    await rejects(l.write.proposeWriter([writer!.account.address, 0x10], { account: gov!.account }), 'BadKinds');
    await rejects(l.write.acceptWriter({ account: writer!.account }), 'NotPending');
    await l.write.proposeWriter([writer!.account.address, 1], { account: gov!.account });
    // proposed is not admitted: no leaf until the writer accepts
    await rejects(l.write.submit([1, [h(1)]], { account: writer!.account }), 'NotWriter');
    await rejects(l.write.acceptWriter({ account: stranger!.account }), 'NotPending');
    await l.write.acceptWriter({ account: writer!.account });
    assert.equal(await l.read.kindsOf([writer!.account.address]), 1);
    assert.equal(await l.read.pendingKindsOf([writer!.account.address]), 0);
    await rejects(l.write.acceptWriter({ account: writer!.account }), 'NotPending');
    await l.write.submit([1, [h(1)]], { account: writer!.account });

    await rejects(l.write.removeWriter([writer!.account.address], { account: writer!.account }), 'NotGovernance');
    await l.write.proposeWriter([writer!.account.address, 0x07], { account: gov!.account });
    await l.write.removeWriter([writer!.account.address], { account: gov!.account });
    assert.equal(await l.read.kindsOf([writer!.account.address]), 0);
    // removal drops the pending proposal too, so the writer cannot accept its way back
    await rejects(l.write.acceptWriter({ account: writer!.account }), 'NotPending');
    await rejects(l.write.submit([1, [h(1)]], { account: writer!.account }), 'NotWriter');
  });
});
