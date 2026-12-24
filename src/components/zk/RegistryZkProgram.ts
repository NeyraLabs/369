/**
 * RegistryZkProgram: Mina-style recursive zk-SNARK over the golden registry.
 *
 * One constant-size proof attests, for the whole registry:
 *   - every folded entry carries a score ≥ 85 (the "golden" threshold). The score is an input the prover supplies;
 *     binding it to evaluator signatures is registry v2 (docs/REGISTRY-V2.md)
 *   - head is the exact Poseidon fold of all (entry hash, score) pairs
 *   - count equals the number of folded entries
 *
 * proof(N) verifies proof(N-1) inside the circuit, so the final proof covers the whole history.
 * Any change to this circuit changes its verification key: re-run scripts/registry-vk.mjs and update the backend.
 */
import { Field, Poseidon, SelfProof, Struct, ZkProgram } from 'o1js';

export const GOLDEN_THRESHOLD = 85;

/** Public state carried through the recursion. */
export class RegistryState extends Struct({
  head: Field, // Poseidon fold of all entry hashes + scores
  count: Field, // number of entries folded so far
}) {}

export const RegistryProgram = ZkProgram({
  name: 'drive-golden-registry',
  publicInput: RegistryState,

  methods: {
    /** Base case: empty registry. */
    init: {
      privateInputs: [],
      async method(state: RegistryState) {
        state.head.assertEquals(Field(0));
        state.count.assertEquals(Field(0));
      },
    },

    /** Recursive step: fold one entry into the chain. */
    addEntry: {
      privateInputs: [SelfProof, Field, Field],
      async method(newState: RegistryState, prevProof: SelfProof<RegistryState, void>, entryHash: Field, score: Field) {
        prevProof.verify();
        score.assertGreaterThanOrEqual(Field(GOLDEN_THRESHOLD));
        const prev = prevProof.publicInput;
        const expectedHead = Poseidon.hash([prev.head, entryHash, score]);
        newState.head.assertEquals(expectedHead);
        newState.count.assertEquals(prev.count.add(1));
      },
    },
  },
});

export interface RegistryEntryInput {
  hashField: Field;
  score: number;
}

/** Off-circuit mirror of the fold: the public state a proof over these entries must carry. */
export function computeExpectedState(entries: readonly RegistryEntryInput[]): { head: Field; count: Field } {
  let head = Field(0);
  for (const e of entries) head = Poseidon.hash([head, e.hashField, Field(e.score)]);
  return { head, count: Field(entries.length) };
}
