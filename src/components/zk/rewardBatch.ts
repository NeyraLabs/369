/**
 * Prover session for RewardBatchProgram: builds the eligible tree and nullifier map from a shadow-ledger batch and
 * proves it allocation by allocation. The nullifier map is the state the operator keeps between epochs; its root is
 * the only part that is public.
 */
import type { MerkleMap} from 'o1js';
import { Field, MerkleTree, Poseidon, UInt64 } from 'o1js';
import {
  ELIGIBLE_HEIGHT, EligibleWitness, RewardBatchProgram, RewardBatchState, eligibleLeaf, nullifierOf,
} from './RewardBatchProgram';

type BatchProof = Awaited<ReturnType<typeof RewardBatchProgram.open>>['proof'];

/** A 32-byte hex commitment as one field element (two 128-bit halves, hashed). */
export function commitmentField(hex: string): Field {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('commitment must be 32-byte hex');
  return Poseidon.hash([Field(BigInt(`0x${hex.slice(0, 32)}`)), Field(BigInt(`0x${hex.slice(32)}`))]);
}

export interface BatchInput {
  readonly budget: bigint;
  /** Every eligible contribution with its committed weight (from the ledger), in a fixed order. */
  readonly eligible: readonly { readonly commitment: string; readonly weight: bigint }[];
}

export class RewardBatchProver {
  private proof: BatchProof | null = null;
  private readonly tree = new MerkleTree(ELIGIBLE_HEIGHT);
  private readonly index = new Map<string, number>();

  private constructor(private readonly input: BatchInput, private readonly paid: MerkleMap) {
    if (input.eligible.length > 2 ** (ELIGIBLE_HEIGHT - 1)) throw new RangeError('too many eligible contributions for one batch');
    input.eligible.forEach((e, i) => {
      this.tree.setLeaf(BigInt(i), eligibleLeaf(commitmentField(e.commitment), Field(e.weight)));
      this.index.set(e.commitment, i);
    });
  }

  static async compile(): Promise<{ hash: string }> {
    const { verificationKey } = await RewardBatchProgram.compile();
    return { hash: verificationKey.hash.toString() };
  }

  /** `paid` is the nullifier map left by earlier epochs (a new MerkleMap for the first one). It is updated in place. */
  static async open(input: BatchInput, paid: MerkleMap): Promise<RewardBatchProver> {
    const p = new RewardBatchProver(input, paid);
    const totalWeight = input.eligible.reduce((a, e) => a + e.weight, 0n);
    const state = new RewardBatchState({
      eligibleRoot: p.tree.getRoot(), budget: Field(input.budget), totalWeight: Field(totalWeight), nullifierRoot: paid.getRoot(),
      allocated: Field(0), weightSum: Field(0), count: Field(0), allocHead: Field(0), closed: RewardBatchState.empty().closed,
      startNullifierRoot: paid.getRoot(),
    });
    p.proof = (await RewardBatchProgram.open(state)).proof;
    return p;
  }

  get state(): RewardBatchState {
    if (!this.proof) throw new Error('no proof yet');
    return this.proof.publicInput;
  }

  async allocate(commitment: string, amount: bigint): Promise<void> {
    const i = this.index.get(commitment);
    if (i === undefined) throw new Error('not in the eligible set');
    const weight = (this.input.eligible[i] as { weight: bigint }).weight;
    const c = commitmentField(commitment);
    const n = nullifierOf(c);
    const before = this.paid.get(n);
    if (before.equals(Field(1)).toBoolean()) throw new Error('already paid in an earlier batch');
    const path = this.paid.getWitness(n);
    const prev = this.state;
    this.paid.set(n, Field(1));
    const next = new RewardBatchState({
      ...prev, nullifierRoot: this.paid.getRoot(), allocated: prev.allocated.add(Field(amount)), weightSum: prev.weightSum.add(Field(weight)),
      count: prev.count.add(1), allocHead: Poseidon.hash([prev.allocHead, c, Field(amount)]),
    });
    try {
      this.proof = (await RewardBatchProgram.allocate(next, this.proof as BatchProof, c, UInt64.from(weight), Field(amount),
        new EligibleWitness(this.tree.getWitness(BigInt(i))), path)).proof;
    } catch (e) {
      this.paid.set(n, before);
      throw e;
    }
  }

  /** Closes the batch: fails unless the budget is fully allocated and every eligible weight was used. */
  async close(): Promise<BatchProof> {
    const prev = this.state;
    const next = new RewardBatchState({ ...prev, closed: prev.closed.not() });
    this.proof = (await RewardBatchProgram.close(next, this.proof as BatchProof)).proof;
    return this.proof;
  }
}
