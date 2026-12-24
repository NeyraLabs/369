/**
 * Reward batch proof (white paper v2, §6 "Reward circuit / zk proof", §8.1, P4): a recursive proof that one epoch's
 * allocation from the shadow ledger (packages/protocol ledger.ts) obeys its rules, without revealing which
 * contribution got what.
 *
 * Public state:
 *   eligibleRoot   Merkle root (height ELIGIBLE_HEIGHT) of leaves Poseidon(commitment, weight), committed before the batch
 *   budget, totalWeight
 *   nullifierRoot  MerkleMap root of every contribution ever paid (carried across epochs)
 *   startNullifierRoot  the nullifierRoot this batch opened from, fixed for the batch (audit O7-07): a verifier checks
 *                  it equals the previous epoch's final nullifierRoot, so a contribution paid in an earlier epoch
 *                  cannot be paid again by opening from an older or empty map
 *   allocated, weightSum, count, allocHead  running totals and a Poseidon fold of (commitment, amount)
 *   closed         true only after `close`, which requires allocated = budget and weightSum = totalWeight
 *
 *   open      starts a batch: totals zero, nullifierRoot = the root left by the previous epoch
 *   allocate  one contribution: its leaf is in eligibleRoot; its nullifier Poseidon(NULLIFIER_DOMAIN, commitment) is
 *             absent from nullifierRoot and is inserted; amount is its proportional share within rounding:
 *             (amount − 1)·W ≤ B·w < (amount + 1)·W, the band a largest-remainder split stays inside
 *   close     budget conserved and every unit of committed weight accounted for
 *
 * What it does not prove: that the weights are right (curator and evaluator receipts, E5), which remainder got the
 * extra unit, or anything about who the contributors are (§7: pseudonymity, not anonymity).
 *
 * Any change here changes the verification key.
 */
import { Bool, Field, MerkleMapWitness, MerkleWitness, Poseidon, Provable, SelfProof, Struct, UInt64, ZkProgram } from 'o1js';

export const ELIGIBLE_HEIGHT = 12;
export class EligibleWitness extends MerkleWitness(ELIGIBLE_HEIGHT) {}
/** Domain tag of reward nullifiers, so they cannot collide with any other Poseidon use. */
export const NULLIFIER_DOMAIN = Field(0x369_0003n);

export class RewardBatchState extends Struct({
  eligibleRoot: Field,
  budget: Field,
  totalWeight: Field,
  nullifierRoot: Field,
  allocated: Field,
  weightSum: Field,
  count: Field,
  allocHead: Field,
  closed: Bool,
  // last, so the public-input positions of the fields above stay what verify-reward-proof.ts reads
  startNullifierRoot: Field,
}) {}

const TWO64 = 1n << 64n;

/**
 * Asserts 0 ≤ x < 2^128 by splitting it into two range-checked 64-bit limbs. Amounts and budgets are in wei: one day
 * of a vault is about 6.9 · 10^21 wei, well past 64 bits, and 2^128 wei is 3.4 · 10^20 DRIVE, far above the supply.
 */
export function assertUint128(x: Field): void {
  const lo = Provable.witness(UInt64, () => UInt64.from(x.toBigInt() % TWO64));
  const hi = Provable.witness(UInt64, () => UInt64.from(x.toBigInt() / TWO64));
  hi.value.mul(Field(TWO64)).add(lo.value).assertEquals(x);
}

export const nullifierOf = (commitment: Field): Field => Poseidon.hash([NULLIFIER_DOMAIN, commitment]);
export const eligibleLeaf = (commitment: Field, weight: Field): Field => Poseidon.hash([commitment, weight]);

export const RewardBatchProgram = ZkProgram({
  name: 'drive-reward-batch-v1',
  publicInput: RewardBatchState,

  methods: {
    open: {
      privateInputs: [],
      async method(s: RewardBatchState) {
        s.allocated.assertEquals(Field(0));
        s.weightSum.assertEquals(Field(0));
        s.count.assertEquals(Field(0));
        s.allocHead.assertEquals(Field(0));
        s.closed.assertFalse();
        s.startNullifierRoot.assertEquals(s.nullifierRoot);
        // Bounded inputs keep every product below the field size.
        assertUint128(s.budget);
        UInt64.check(UInt64.Unsafe.fromField(s.totalWeight));
        s.totalWeight.assertGreaterThan(Field(0));
      },
    },

    allocate: {
      privateInputs: [SelfProof, Field, UInt64, Field, EligibleWitness, MerkleMapWitness],
      async method(
        s: RewardBatchState,
        prev: SelfProof<RewardBatchState, void>,
        commitment: Field,
        weight: UInt64,
        amount: Field,
        eligible: EligibleWitness,
        nullifierPath: MerkleMapWitness,
      ) {
        prev.verify();
        const p = prev.publicInput;
        p.closed.assertFalse();
        s.closed.assertFalse();
        s.eligibleRoot.assertEquals(p.eligibleRoot);
        s.budget.assertEquals(p.budget);
        s.totalWeight.assertEquals(p.totalWeight);
        s.startNullifierRoot.assertEquals(p.startNullifierRoot);

        // Committed eligibility, with the weight it was committed with.
        eligible.calculateRoot(eligibleLeaf(commitment, weight.value)).assertEquals(p.eligibleRoot);
        weight.value.assertGreaterThan(Field(0));

        // Never paid before, in this epoch or any earlier one; mark it paid.
        const n = nullifierOf(commitment);
        const [rootBefore, keyBefore] = nullifierPath.computeRootAndKey(Field(0)) as [Field, Field];
        rootBefore.assertEquals(p.nullifierRoot);
        keyBefore.assertEquals(n);
        const [rootAfter] = nullifierPath.computeRootAndKey(Field(1)) as [Field, Field];
        s.nullifierRoot.assertEquals(rootAfter);

        assertUint128(amount);
        // Proportional within rounding: (amount − 1)·W ≤ B·w < (amount + 1)·W.
        const bw = p.budget.mul(weight.value);
        const aw = amount.mul(p.totalWeight);
        aw.assertLessThanOrEqual(bw.add(p.totalWeight));
        bw.assertLessThan(aw.add(p.totalWeight));

        s.allocated.assertEquals(p.allocated.add(amount));
        s.weightSum.assertEquals(p.weightSum.add(weight.value));
        s.count.assertEquals(p.count.add(1));
        s.allocHead.assertEquals(Poseidon.hash([p.allocHead, commitment, amount]));
        s.allocated.assertLessThanOrEqual(p.budget);
      },
    },

    close: {
      privateInputs: [SelfProof],
      async method(s: RewardBatchState, prev: SelfProof<RewardBatchState, void>) {
        prev.verify();
        const p = prev.publicInput;
        p.closed.assertFalse();
        p.allocated.assertEquals(p.budget);
        p.weightSum.assertEquals(p.totalWeight);
        s.eligibleRoot.assertEquals(p.eligibleRoot);
        s.budget.assertEquals(p.budget);
        s.totalWeight.assertEquals(p.totalWeight);
        s.nullifierRoot.assertEquals(p.nullifierRoot);
        s.allocated.assertEquals(p.allocated);
        s.weightSum.assertEquals(p.weightSum);
        s.count.assertEquals(p.count);
        s.allocHead.assertEquals(p.allocHead);
        s.startNullifierRoot.assertEquals(p.startNullifierRoot);
        s.closed.assertTrue();
      },
    },
  },
});
