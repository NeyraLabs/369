/**
 * Plan 044 step 4 on real o1js: a batch from genesis, then a second batch resumed from the first one's anchored
 * checkpoint (not from a kept working proof), whose checkpoint extends it; and the refusals that stop a batch early.
 * Slow (real proving): `npm run test:zk` (not run in CI).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Field, PrivateKey } from 'o1js';
import { PINNED_V2_VK, RegistryV2Prover, checkAnchorChain, makeCommittee, signEntry } from '../registryV2';
import { KERNELBOARD_V5, proposalContentHash, proposalEntryHash, type Manifest } from '../registryEntries';
import { attestationFor, checkpointManifestProblems, runBatch, type EntrySignatures } from '../registryBatch';
import { verifyCheckpointV2 } from '../registryV2';

const keys = [PrivateKey.random(), PrivateKey.random(), PrivateKey.random()];
const committeeKeys = keys.map((k) => k.toPublicKey().toBase58());
const committee = makeCommittee(keys.map((k) => k.toPublicKey()));
const records = new Map<string, EntrySignatures>();
const onChain = new Map<number, { adopted: boolean; contentHash: string }>();
const chainOf = async (p: number) => onChain.get(p) ?? null;

/** An adopted proposal, signed by `signers` for manifest position `index` (by default its proposal number). */
async function entry(proposal: number, level: number, score: number, signers: number[], index = proposal) {
  const contentHash = await proposalContentHash({ title: `proposal ${proposal}`, body: 'adopted', link: '' });
  const h = proposalEntryHash({ board: KERNELBOARD_V5, proposal, contentHash });
  records.set(h.toString(), { entryHash: h.toString(), index, score, level, signatures: signers.map((i) => ({ pasta: committeeKeys[i]!, signature: signEntry(keys[i]!, committee.hash(), index, h, score, level).toBase58() })) });
  onChain.set(proposal, { adopted: true, contentHash });
  return { proposal, contentHash, entryHash: h.toString(), level };
}
const manifest = (entries: Manifest['entries']): Manifest => ({ version: 1, chainId: 6290369, board: KERNELBOARD_V5, entries });

beforeAll(async () => { expect((await RegistryV2Prover.compile()).hash).toBe(PINNED_V2_VK.hash); }, 600_000);

describe('registry batches', () => {
  it('resumes from the anchored checkpoint and extends it', async () => {
    const e0 = await entry(0, 3, 91, [0, 1]); const e1 = await entry(1, 4, 88, [1, 2]); const e2 = await entry(2, 2, 95, [0, 2]);
    const b1 = await runBatch({ committee, committeeKeys, manifest: manifest([e0, e1]), anchored: null, anchoredProof: null, privateOf: (h) => records.get(h) ?? null, chainOf });
    expect(b1.folded).toBe(2);
    expect(b1.publishArgs.count).toBe('2');
    // what the anchor would hold after publishing b1
    const anchored = { head: b1.publishArgs.head, count: 2, proofHash: b1.publishArgs.proofHash };
    const b2 = await runBatch({ committee, committeeKeys, manifest: manifest([e0, e1, e2]), anchored, anchoredProof: b1.checkpoint, privateOf: (h) => records.get(h) ?? null, chainOf });
    expect(b2.folded).toBe(1);
    expect(b2.publishArgs.baseHead).toBe(b1.publishArgs.head);
    expect(b2.publishArgs.baseCount).toBe('2');
    const rec = (b: typeof b1) => ({ head: b.publishArgs.head, count: BigInt(b.publishArgs.count), baseHead: b.publishArgs.baseHead, baseCount: BigInt(b.publishArgs.baseCount), proofHash: b.publishArgs.proofHash });
    expect(checkAnchorChain([rec(b1), rec(b2)])).toBe(true);

    // an anchored proof that is not the anchor's, or a manifest rewritten under the anchor, stops the batch
    await expect(runBatch({ committee, committeeKeys, manifest: manifest([e0, e1, e2]), anchored: { ...anchored, proofHash: `0x${'11'.repeat(32)}` }, anchoredProof: b1.checkpoint, privateOf: (h) => records.get(h) ?? null, chainOf })).rejects.toThrow(/does not hold: proof-hash-mismatch/);
    // a proof file that hashes right but states another count than the anchor holds, or another committee
    await expect(runBatch({ committee, committeeKeys, manifest: manifest([e0, e1, e2]), anchored: { ...anchored, count: 1 }, anchoredProof: b1.checkpoint, privateOf: (h) => records.get(h) ?? null, chainOf })).rejects.toThrow(/do not fold|another head or count/);
    const other = makeCommittee([PrivateKey.random(), PrivateKey.random(), PrivateKey.random()].map((k) => k.toPublicKey()));
    await expect(runBatch({ committee: other, committeeKeys, manifest: manifest([e0, e1, e2]), anchored, anchoredProof: b1.checkpoint, privateOf: (h) => records.get(h) ?? null, chainOf })).rejects.toThrow(/wrong-committee/);
    // a manifest entry the chain does not hold as adopted, with that content, stops the batch before any proving
    onChain.set(2, { adopted: false, contentHash: e2.contentHash });
    await expect(runBatch({ committee, committeeKeys, manifest: manifest([e0, e1, e2]), anchored, anchoredProof: b1.checkpoint, privateOf: (h) => records.get(h) ?? null, chainOf })).rejects.toThrow(/proposal 2 is not adopted/);
    onChain.set(2, { adopted: true, contentHash: 'cd'.repeat(32) });
    await expect(runBatch({ committee, committeeKeys, manifest: manifest([e0, e1, e2]), anchored, anchoredProof: b1.checkpoint, privateOf: (h) => records.get(h) ?? null, chainOf })).rejects.toThrow(/not the manifest's/);
    onChain.set(2, { adopted: true, contentHash: e2.contentHash });
    await expect(runBatch({ committee, committeeKeys, manifest: manifest([e1, e0, e2]), anchored, anchoredProof: b1.checkpoint, privateOf: (h) => records.get(h) ?? null, chainOf })).rejects.toThrow(/do not fold to the anchored head/);
  }, 1_200_000);

  it('refuses an entry with one signature, a level that is not the manifest\'s, or no signatures', async () => {
    const ch = committee.hash();
    const lone = await entry(5, 3, 90, [1], 0);
    expect(() => attestationFor(committeeKeys, ch, records.get(lone.entryHash)!, 0, 3)).toThrow(/fewer than two/);
    const two = await entry(6, 3, 90, [0, 1], 0);
    expect(() => attestationFor(committeeKeys, ch, records.get(two.entryHash)!, 0, 4)).toThrow(/not the manifest/);
    // signed for position 0: refused at any other position
    expect(() => attestationFor(committeeKeys, ch, records.get(two.entryHash)!, 1, 3)).toThrow(/signed for position 0/);
    // a signature from someone outside the committee does not count
    const stranger = PrivateKey.random();
    const r = records.get(two.entryHash)!;
    expect(() => attestationFor(committeeKeys, ch, { ...r, signatures: [r.signatures[0]!, { pasta: stranger.toPublicKey().toBase58(), signature: r.signatures[1]!.signature }] }, 0, 3)).toThrow(/fewer than two/);
    await expect(runBatch({ committee, committeeKeys, manifest: manifest([two]), anchored: null, anchoredProof: null, privateOf: () => null, chainOf })).rejects.toThrow(/not two evaluators on one score and level yet/);
  }, 600_000);

  it('the circuit refuses one signed entry folded twice, and signed entries folded out of order (REG-4/5)', async () => {
    const ch = committee.hash();
    const e = await entry(7, 3, 92, [0, 2], 0);
    const rec = records.get(e.entryHash)!;
    // the prover, not the batch (whose manifest check would stop it first): genesis, then the same attestation twice
    const p = await RegistryV2Prover.genesis(committee);
    const att = attestationFor(committeeKeys, ch, rec, 0, e.level);
    await p.addEntry(Field(BigInt(e.entryHash)), rec.score, e.level, att);
    await expect(p.addEntry(Field(BigInt(e.entryHash)), rec.score, e.level, att)).rejects.toThrow();
    expect(p.state.count.toString()).toBe('1');
    // two entries signed for positions 0 and 1: folded 1 first, the proof cannot be made
    const a = await entry(8, 3, 92, [0, 1], 0); const b = await entry(9, 4, 93, [1, 2], 1);
    const [ra, rb] = [records.get(a.entryHash)!, records.get(b.entryHash)!];
    const swapped = await RegistryV2Prover.genesis(committee);
    await expect(swapped.addEntry(Field(BigInt(b.entryHash)), rb.score, b.level, attestationFor(committeeKeys, ch, rb, 1, b.level))).rejects.toThrow();
    // in their order they fold, and the checkpoint is the manifest's
    const inOrder = await RegistryV2Prover.genesis(committee);
    await inOrder.addEntry(Field(BigInt(a.entryHash)), ra.score, a.level, attestationFor(committeeKeys, ch, ra, 0, a.level));
    await inOrder.addEntry(Field(BigInt(b.entryHash)), rb.score, b.level, attestationFor(committeeKeys, ch, rb, 1, b.level));
    const cp = await inOrder.checkpoint();
    expect(await verifyCheckpointV2(cp, ch.toString(), cp.proofHash)).toEqual([]);
    expect(checkpointManifestProblems(manifest([a, b]), cp)).toEqual([]);
  }, 1_200_000);
});
