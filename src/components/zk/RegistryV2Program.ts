/**
 * Golden registry v2 (white paper v2.2, §9.2): recursive proof over admitted entries.
 *
 *   head_i = Poseidon(head_{i−1}, H(entry_i), level_i)                                   (Eq. 2)
 *
 * Public state: head, count, base (head/count of the previous checkpoint), committee hash, and the declared
 * evidence threshold minLevel (E0–E6, Table 8), fixed for the history like the committee.
 *   genesis   empty registry for a committee and a threshold (head = count = base = 0)
 *   addEntry  folds one entry: verifies the previous proof, the admission predicate (85 ≤ LEAN score ≤ 100 and
 *             minLevel ≤ level ≤ 6), and Schnorr signatures (Pasta curve, native to o1js) from at least QUORUM of the
 *             COMMITTEE_SIZE evaluators over (domain, chain, committeeHash, index, entryHash, score, level), where
 *             index is the entry's position in the registry and must equal the folded count so far. The score is a
 *             private input: the proof shows it passed the threshold without publishing it; the level is folded
 *             into the head.
 *   rebase    marks a checkpoint boundary: base := current head/count. Every later proof carries that base, so
 *             a checkpoint proves its history passes through the previous one, and an anchored registry
 *             cannot be rewritten.
 *
 * Entry uniqueness and order (audit REG-4/REG-5): an evaluator signs an entry FOR ONE POSITION (index n, 0-based), and
 * the circuit folds a signature only at position n = count. So one signed attestation can be folded once and only
 * at its own place: folding it a second time needs index n+1, which nobody signed, and a reordered list puts
 * attestations at positions they were not signed for. What the circuit cannot stop is the quorum itself signing the
 * same entry for two positions; that is the committee's decision, and the kit refuses it (the public manifest holds
 * no entry hash twice, and an evaluator signs only the position the manifest gives the proposal).
 * The committee hash and the chain id are inside the signed message too, so a signature made for one committee (one
 * registry) on one chain cannot be replayed into a registry of another committee, even one that shares evaluators.
 * The anchor address is not in the message (evaluators may sign before the anchor exists), so a committee must never be
 * reused for a second registry: a new registry gets a new committee (at least one new key), hence a new committee hash.
 *
 * Any change here changes the verification key: re-run scripts/registry-vk.mjs (registry-v2-vk.json).
 */
import { Bool, Field, Poseidon, Provable, PublicKey, SelfProof, Signature, Struct, ZkProgram } from 'o1js';

export const GOLDEN_THRESHOLD = 85;
export const MAX_SCORE = 100;
export const COMMITTEE_SIZE = 3;
export const QUORUM = 2;
/** The highest evidence level (E6 settled, Table 8). */
export const MAX_LEVEL = 6;
/**
 * Domain tag inside every evaluator signature, so a signature cannot be replayed into another protocol. 0x369_0002
 * was the first registry v2 message (entry, score, level only); 0x369_0003 is the reward nullifier domain; this
 * message version (chain, committee, index) is 0x369_0004, so no signature of the old form verifies here.
 */
export const ATTESTATION_DOMAIN = Field(0x369_0004n);
/** DRIVE 369 Network: the chain whose RegistryAnchor orders the checkpoints, inside every entry signature. */
export const REGISTRY_CHAIN_ID = Field(6290369n);

export class Committee extends Struct({ keys: Provable.Array(PublicKey, COMMITTEE_SIZE) }) {
  hash(): Field {
    return Poseidon.hash(this.keys.flatMap((k) => k.toFields()));
  }
}

export class Attestation extends Struct({
  signatures: Provable.Array(Signature, COMMITTEE_SIZE),
  present: Provable.Array(Bool, COMMITTEE_SIZE),
}) {}

export class RegistryV2State extends Struct({
  head: Field,
  count: Field,
  baseHead: Field,
  baseCount: Field,
  committeeHash: Field,
  minLevel: Field,
}) {}

/** What each evaluator signs for one entry: the entry at position `index` of the registry of `committeeHash`. */
export function attestationMessage(committeeHash: Field, index: Field, entryHash: Field, score: Field, level: Field): Field[] {
  return [ATTESTATION_DOMAIN, REGISTRY_CHAIN_ID, committeeHash, index, entryHash, score, level];
}

export const RegistryV2Program = ZkProgram({
  name: 'drive-golden-registry-v2',
  publicInput: RegistryV2State,

  methods: {
    genesis: {
      privateInputs: [],
      async method(s: RegistryV2State) {
        s.head.assertEquals(Field(0));
        s.count.assertEquals(Field(0));
        s.baseHead.assertEquals(Field(0));
        s.baseCount.assertEquals(Field(0));
        s.minLevel.assertLessThanOrEqual(Field(MAX_LEVEL));
      },
    },

    addEntry: {
      privateInputs: [SelfProof, Field, Field, Field, Committee, Attestation],
      async method(
        s: RegistryV2State,
        prev: SelfProof<RegistryV2State, void>,
        entryHash: Field,
        score: Field,
        level: Field,
        committee: Committee,
        attestation: Attestation,
      ) {
        prev.verify();
        const p = prev.publicInput;

        committee.hash().assertEquals(p.committeeHash);
        s.committeeHash.assertEquals(p.committeeHash);
        s.minLevel.assertEquals(p.minLevel);

        // The admission predicate: LEAN score and evidence level, both attested by the committee.
        score.assertGreaterThanOrEqual(Field(GOLDEN_THRESHOLD));
        score.assertLessThanOrEqual(Field(MAX_SCORE));
        level.assertGreaterThanOrEqual(p.minLevel);
        level.assertLessThanOrEqual(Field(MAX_LEVEL));

        // index = p.count: the signature names the position this entry takes, so it folds once and only there
        const msg = attestationMessage(p.committeeHash, p.count, entryHash, score, level);
        let valid = Field(0);
        for (let i = 0; i < COMMITTEE_SIZE; i++) {
          const ok = (attestation.signatures[i] as Signature).verify(committee.keys[i] as PublicKey, msg).and(attestation.present[i] as Bool);
          valid = valid.add(Provable.if(ok, Field(1), Field(0)));
        }
        valid.assertGreaterThanOrEqual(Field(QUORUM));

        s.head.assertEquals(Poseidon.hash([p.head, entryHash, level]));
        s.count.assertEquals(p.count.add(1));
        s.baseHead.assertEquals(p.baseHead);
        s.baseCount.assertEquals(p.baseCount);
      },
    },

    rebase: {
      privateInputs: [SelfProof],
      async method(s: RegistryV2State, prev: SelfProof<RegistryV2State, void>) {
        prev.verify();
        const p = prev.publicInput;
        s.head.assertEquals(p.head);
        s.count.assertEquals(p.count);
        s.baseHead.assertEquals(p.head);
        s.baseCount.assertEquals(p.count);
        s.committeeHash.assertEquals(p.committeeHash);
        s.minLevel.assertEquals(p.minLevel);
      },
    },
  },
});
