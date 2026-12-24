/**
 * Registry v2 on real o1js: evaluator quorum enforced inside the proof, checkpoints chained by base, anchor
 * rules. Slow (real proving): `npm run test:zk`.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { PrivateKey } from 'o1js';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  PINNED_V2_VK, RegistryV2Prover, checkAnchorChain, entryHashOf, fieldToBytes32, makeAttestation, makeCommittee,
  signEntry, verifyCheckpointV2, type AnchorRecord, type CheckpointV2,
} from '../registryV2';

const evaluators = [PrivateKey.random(), PrivateKey.random(), PrivateKey.random()];
const committee = makeCommittee(evaluators.map((k) => k.toPublicKey()));
const committeeHash = committee.hash().toString();

/** Signatures over an entry for position `index` of the registry of `forCommittee` (this test's committee by default). */
function attest(text: string, score: number, signers: number[], level = 4, index = 0, keys = evaluators, forCommittee = committee) {
  const h = entryHashOf(text);
  return { h, att: makeAttestation(keys.map((k, i) => (signers.includes(i) ? signEntry(k, forCommittee.hash(), index, h, score, level) : null))) };
}

const anchorOf = (cp: CheckpointV2): AnchorRecord => ({
  head: fieldToBytes32(cp.head), count: BigInt(cp.count), baseHead: fieldToBytes32(cp.baseHead), baseCount: BigInt(cp.baseCount), proofHash: `0x${cp.proofHash}`,
});

beforeAll(async () => {
  const { hash } = await RegistryV2Prover.compile();
  expect(hash).toBe(PINNED_V2_VK.hash); // the pinned key matches a fresh compile
}, 600_000);

describe('registry v2', () => {
  let cp1: CheckpointV2;
  let cp2: CheckpointV2;

  it('folds 2-of-3 attested entries and chains checkpoints through their base', async () => {
    const prover = await RegistryV2Prover.genesis(committee);
    const a = attest('dataset: medical-qa v1', 91, [0, 1]);
    await prover.addEntry(a.h, 91, 4, a.att);
    const b = attest('dataset: legal-clauses v3', 88, [1, 2], 4, 1);
    await prover.addEntry(b.h, 88, 4, b.att);
    cp1 = await prover.checkpoint();
    expect(cp1.count).toBe('2');
    expect(cp1.baseCount).toBe('0');
    expect(await verifyCheckpointV2(cp1, committeeHash, cp1.proofHash)).toEqual([]);

    const c = attest('model card: neyra-8b lora r3', 95, [0, 1, 2], 5, 2);
    await prover.addEntry(c.h, 95, 5, c.att);
    cp2 = await prover.checkpoint();
    expect(cp2.baseHead).toBe(cp1.head);
    expect(cp2.baseCount).toBe(cp1.count);
    expect(await verifyCheckpointV2(cp2, committeeHash)).toEqual([]);
    expect(checkAnchorChain([anchorOf(cp1), anchorOf(cp2)])).toBe(true);
    // Real checkpoints for the RegistryAnchor contract test (packages/contracts); refresh with WRITE_FIXTURES=1.
    if (process.env.WRITE_FIXTURES !== '1') return;
    const dir = new URL('../../../../packages/contracts/test/fixtures/', import.meta.url);
    mkdirSync(dir, { recursive: true });
    const plain = (cp: CheckpointV2) => { const a = anchorOf(cp); return { ...a, count: a.count.toString(), baseCount: a.baseCount.toString() }; };
    writeFileSync(new URL('registry-v2-checkpoints.json', dir), JSON.stringify({
      vkHash: fieldToBytes32(PINNED_V2_VK.hash), committeeHash: fieldToBytes32(committeeHash), committeeHashField: committeeHash, checkpoints: [plain(cp1), plain(cp2)],
      proofs: [cp1, cp2],
    }, null, 2) + '\n');
  }, 900_000);

  it('cannot prove an entry with only one evaluator signature', async () => {
    const prover = await RegistryV2Prover.genesis(committee);
    const a = attest('unreviewed dump', 99, [2]);
    await expect(prover.addEntry(a.h, 99, 4, a.att)).rejects.toThrow();
  }, 600_000);

  it('cannot prove a score below 85, or a score the evaluators did not sign', async () => {
    const prover = await RegistryV2Prover.genesis(committee);
    const low = attest('mediocre set', 84, [0, 1]);
    await expect(prover.addEntry(low.h, 84, 4, low.att)).rejects.toThrow();
    const signed90 = attest('borderline set', 90, [0, 1]);
    await expect(prover.addEntry(signed90.h, 97, 4, signed90.att)).rejects.toThrow();
  }, 600_000);

  it('cannot prove an evidence level below the declared threshold, or a level the evaluators did not sign', async () => {
    const prover = await RegistryV2Prover.genesis(committee); // threshold E2
    const e1 = attest('valid but never admitted', 92, [0, 1], 1);
    await expect(prover.addEntry(e1.h, 92, 1, e1.att)).rejects.toThrow();
    const signedE2 = attest('admitted only', 92, [0, 1], 2);
    await expect(prover.addEntry(signedE2.h, 92, 4, signedE2.att)).rejects.toThrow(); // claims E4, signed E2
    const e7 = attest('no such level', 92, [0, 1], 7);
    await expect(prover.addEntry(e7.h, 92, 7, e7.att)).rejects.toThrow();
    await prover.addEntry(signedE2.h, 92, 2, signedE2.att);
    expect(prover.state.minLevel.toString()).toBe('2');
  }, 900_000);

  it('a history rewritten from genesis cannot extend the anchored chain; a tampered head is caught', async () => {
    const forger = await RegistryV2Prover.genesis(committee);
    const x = attest('replacement entry', 92, [0, 1]);
    await forger.addEntry(x.h, 92, 4, x.att);
    const forged = await forger.checkpoint();
    expect(checkAnchorChain([anchorOf(cp1), anchorOf(forged)])).toBe(false); // its base is genesis, not cp1
    expect(await verifyCheckpointV2({ ...cp2, head: forged.head }, committeeHash)).toContain('public-input-mismatch');
    expect(await verifyCheckpointV2(cp2, committeeHash, `0x${'0'.repeat(64)}`)).toContain('proof-hash-mismatch');
    expect(await verifyCheckpointV2(cp2, '12345')).toContain('wrong-committee');
  }, 900_000);

  it('cannot fold an entry signed for another committee, even one that shares two of the three evaluators', async () => {
    // committee B: evaluators 0 and 1 of this committee, and a third key of its own
    const keysB = [evaluators[0]!, evaluators[1]!, PrivateKey.random()];
    const committeeB = makeCommittee(keysB.map((k) => k.toPublicKey()));
    const forA = attest('signed for committee A', 93, [0, 1], 4, 0, keysB, committee);
    const proverB = await RegistryV2Prover.genesis(committeeB);
    await expect(proverB.addEntry(forA.h, 93, 4, forA.att)).rejects.toThrow();
    // the same two people signing for B fold in B: only the committee in the message differed
    const forB = attest('signed for committee A', 93, [0, 1], 4, 0, keysB, committeeB);
    await proverB.addEntry(forB.h, 93, 4, forB.att);
    expect(proverB.state.count.toString()).toBe('1');
  }, 900_000);

  it('cannot fold one attestation twice, or at a position it was not signed for', async () => {
    const prover = await RegistryV2Prover.genesis(committee);
    const a = attest('dataset: once only', 90, [0, 2], 4, 0);
    await prover.addEntry(a.h, 90, 4, a.att);
    await expect(prover.addEntry(a.h, 90, 4, a.att)).rejects.toThrow(); // second fold would be position 1
    const late = attest('dataset: signed for position 5', 90, [0, 2], 4, 5);
    await expect(prover.addEntry(late.h, 90, 4, late.att)).rejects.toThrow();
    expect(prover.state.count.toString()).toBe('1');
  }, 900_000);

  it('the light-client check refuses a checkpoint built for another evidence threshold (O7-06)', async () => {
    const lax = await RegistryV2Prover.genesis(committee, 0);
    const e0 = attest('evidence level E0', 90, [0, 1], 0, 0);
    await lax.addEntry(e0.h, 90, 0, e0.att);
    const cp = await lax.checkpoint();
    expect(cp.minLevel).toBe('0');
    // the proof itself is sound for minLevel 0; a client pinned to E2 (the default) refuses it, one pinned to E0 takes it
    expect(await verifyCheckpointV2(cp, committeeHash, cp.proofHash)).toEqual(['wrong-min-level']);
    expect(await verifyCheckpointV2(cp, committeeHash, cp.proofHash, 0)).toEqual([]);
  }, 900_000);
});
