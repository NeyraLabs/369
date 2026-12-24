/**
 * Reproduces the checkpoint-forgery exploit on real o1js and proves the fix. Slow (compiles two circuits):
 *   npm run test:zk
 */
import { describe, expect, it } from 'vitest';
import { Field, Poseidon, SelfProof, Struct, ZkProgram, verify } from 'o1js';
import { RegistryProgram, RegistryState } from '../RegistryZkProgram';
import { PINNED_VK, checkCheckpoint } from '../registryTrust';

class ForgedState extends Struct({ head: Field, count: Field }) {}

/** Same shape as the registry circuit, minus the quality gate: what an attacker would compile. */
const ForgedProgram = ZkProgram({
  name: 'drive-golden-registry',
  publicInput: ForgedState,
  methods: {
    init: { privateInputs: [], async method(s: ForgedState) { s.count.assertEquals(Field(0)); } },
    addEntry: {
      privateInputs: [SelfProof, Field, Field],
      async method(s: ForgedState, prev: SelfProof<ForgedState, void>, entryHash: Field, score: Field) {
        prev.verify();
        s.head.assertEquals(Poseidon.hash([prev.publicInput.head, entryHash, score]));
        s.count.assertEquals(prev.publicInput.count.add(1));
      },
    },
  },
});

function unwrap<T>(r: T | { proof: T }): T {
  return r !== null && typeof r === 'object' && 'proof' in r ? r.proof : r;
}

describe('registry checkpoint forgery', () => {
  it('a forged circuit proves a score-10 entry; the old check accepts it, the pinned key rejects it', async () => {
    const { verificationKey: forgedVk } = await ForgedProgram.compile();
    let state = new ForgedState({ head: Field(0), count: Field(0) });
    let proof = unwrap(await ForgedProgram.init(state));
    const head = Poseidon.hash([Field(0), Field(42), Field(10)]);
    state = new ForgedState({ head, count: Field(1) });
    proof = unwrap(await ForgedProgram.addEntry(state, proof, Field(42), Field(10)));
    const json = proof.toJSON();

    // The hole: verifying against the key that came with the checkpoint passes.
    expect(await verify(json, forgedVk)).toBe(true);
    // The fix: the pinned registry key rejects it, and so does the record check.
    expect(await verify(json, { data: PINNED_VK.data, hash: Field(PINNED_VK.hash) })).toBe(false);
    const check = checkCheckpoint({ head: head.toString(), count: 1, proof_json: JSON.stringify(json), vk_hash: forgedVk.hash.toString() });
    expect(check.problems).toContain('foreign-circuit');
  }, 600_000);

  it('an honest registry proof still verifies against the pinned key', async () => {
    const { verificationKey } = await RegistryProgram.compile();
    expect(verificationKey.hash.toString()).toBe(PINNED_VK.hash);
    let state = new RegistryState({ head: Field(0), count: Field(0) });
    let proof = unwrap(await RegistryProgram.init(state));
    const head = Poseidon.hash([Field(0), Field(7), Field(90)]);
    state = new RegistryState({ head, count: Field(1) });
    proof = unwrap(await RegistryProgram.addEntry(state, proof, Field(7), Field(90)));
    const json = proof.toJSON();
    expect(await verify(json, { data: PINNED_VK.data, hash: Field(PINNED_VK.hash) })).toBe(true);
    expect(checkCheckpoint({ head: head.toString(), count: 1, proof_json: JSON.stringify(json), vk_hash: PINNED_VK.hash }).ok).toBe(true);
  }, 600_000);
});
