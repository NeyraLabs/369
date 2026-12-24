# 05 · Zero-knowledge checkpoints

**Status: Built · tested, 0 checkpoints.** The current anchor is `RegistryAnchorV3`, deployed on chain 6290369 on
2026-12-24 at `0xf0DfB18A77c2A195a03760282b13225D0717E3C3` (block 1,753,522). The explorer and the registry
tools read it (`packages/contracts/deployments/6290369-registry-v3.json`). The first anchor, `RegistryAnchor`, at
`0x2a197f75f4E0a7d8E10A93176b36d62ff7A67888` (block 1,164,153) pins the previous version of the registry circuit and is retired;
`checkpointCount()` returned 0 on both on 2026-12-24. The current circuit, described here, has a new verification key, which
`RegistryAnchorV3` pins. The public
manifest `config/registry/manifest.json` lists one entry, proposal 4, which no evaluator has signed yet. The reward-batch circuit is **Built · tested** with no on-chain
component.

**Who holds the keys.** All three committee keys are held by the core team, so today the quorum protects against the loss
or theft of one key, not against the team acting together.

**Rehearsed on the network's nodes (2026-12-24).** One node ran the whole path with real proofs, a local chain and
throwaway keys (`packages/contracts/scripts/rehearse-registry-v3.ts`): a proof of two entries in 37 s, two evaluator
signatures, two publishers and the light client. The entries were made up and one script played every role. Several nodes then each verified that proof on their own with
`scripts/verify-checkpoint.ts` (about 8 s each), and refused an altered copy and another committee. Nothing of this was
written to chain 6290369.

**What the first real checkpoint waits for.** The DAO has adopted its first proposal (number 4), so there is an entry to
record. Two evaluators now have to score it and sign, each on their own device with the evaluator kit. Then come the proof, two
checkpoint signatures and two publishers. No service signs with these keys on its own.

## 1. Proof system

- **o1js 2.15.0** (Pickles recursion, Kimchi, Pasta curves, Poseidon, Schnorr over Pallas). Pinned exactly in this
  repository's `package.json` and in the evaluator kit (`scripts/registry-evaluator/package.json:7`).
- Two recursive circuits: the golden registry v2 (`src/components/zk/RegistryV2Program.ts`) and the reward batch
  (`src/components/zk/RewardBatchProgram.ts`). A v1 registry circuit (`RegistryZkProgram.ts`, `registryTrust.ts`) is
  legacy, kept for a forgery test, with no production consumer.

## 2. Pinned verification keys

`scripts/registry-vk.ts` compiles each circuit and writes `{circuit, o1js, hash, data}`. Clients trust only these.

| File | Circuit | VK hash |
|---|---|---|
| `src/components/zk/registry-v2-vk.json` | `drive-golden-registry-v2`, current | `0x090a820a6cbd9b30741df69affeadeef5c89e24071db44d4b046a118edf89054` (the file holds it in decimal) |
| first `RegistryAnchor.vkHash` | `drive-golden-registry-v2`, previous version, never used for a checkpoint | `0x1c85abe0940221b30c9f1b6443bebe1361f4ed0e6a06058dcef4a4ea1c86925c` |
| `src/components/zk/reward-batch-vk.json` | `drive-reward-batch-v1` | decimal `20889259009272240665606883351906434149669531462356150429349619811398651049961` |
| `src/components/zk/registry-vk.json` | `drive-golden-registry` (v1, legacy) | `0x12e6fdfa…ea7c` |

The two registry hashes differ on purpose. The first anchor's immutable `vkHash` (also in
`packages/contracts/deployments/6290369-registry.json:3`) belongs to the circuit before entry positions were added to the
signed message. `packages/contracts/scripts/deploy-registry-v3-drive369.ts` took the hash for `RegistryAnchorV3` from the
pinned file and read it back after deployment. Tests assert pinned = fresh compile
(`src/components/zk/__tests__/registryBatch.zk.test.ts:30`, `registryKit.zk.test.ts:25`, `rewardBatch.zk.test.ts:30-31`,
`forgery.zk.test.ts:52-53`). The batch refuses to prove if the compiled key differs from the pinned one
(`src/components/zk/registryBatch.ts:97-98`).

## 3. Registry v2 circuit

Public state `[head, count, baseHead, baseCount, committeeHash, minLevel]` (`RegistryV2Program.ts:60-67`).
Constants: `GOLDEN_THRESHOLD 85`, `MAX_SCORE 100`, `COMMITTEE_SIZE 3`, `QUORUM 2`, `MAX_LEVEL 6`,
`ATTESTATION_DOMAIN 0x3690004`, `REGISTRY_CHAIN_ID 6290369` (`:34-47`).

| Method | Checks |
|---|---|
| `genesis` (`:79-88`) | head = count = base = 0; `minLevel ≤ 6`. `committeeHash` is a free input: verifiers compare it with the pinned committee hash |
| `addEntry` (`:90-128`) | verifies the previous proof; `committee.hash() == committeeHash`; committeeHash and minLevel unchanged; `85 ≤ score ≤ 100`; `minLevel ≤ level ≤ 6`; ≥ 2 present, valid Schnorr signatures over `[0x3690004, 6290369, committeeHash, index, entryHash, score, level]` with `index` = the previous proof's `count`; `head' = Poseidon(head, entryHash, level)`, `count' = count + 1` |
| `rebase` (`:130-142`) | base := (head, count); marks a checkpoint boundary |

### What a valid proof states

There is a sequence of `count` (entryHash, level) pairs, starting from an empty registry, that folds to `head`. For
the pair at position i, at least 2 of the 3 keys committed in `committeeHash` signed `(0x3690004, 6290369,
committeeHash, i, entryHash, score, level)` for some score in [85, 100], and each level is in [minLevel, 6]. So a
signature folds once, only at the position it was made for, and only in its own committee's registry. The history passes through (baseHead, baseCount). The
score is a private witness.

### What the circuit does not prove (checked off-circuit)

| # | Property | Where it is enforced instead |
|---|---|---|
| 1 | The committee does not sign one entry for two positions | The circuit refuses a repeated or reordered signature (tested in `src/components/zk/__tests__/registryBatch.zk.test.ts:77`, `registryV2.zk.test.ts:115`), but it cannot stop a quorum from signing the same entry twice. The public manifest may hold no proposal and no entry hash twice: `src/components/zk/registryEntries.ts:55-66`, `registryBatch.ts:33-53`, `scripts/registry-evaluator/evaluator.mjs:291-303`, `packages/contracts/scripts/registry-publish.ts:54-57` |
| 2 | `entryHash` names a real Adopted KernelBoardV5 proposal with this content | Off-circuit binding of (chain, board, proposal id, content hash) in `registryEntries.ts:32-41` and `evaluator.mjs`; re-checked against the chain by the batch (`registryBatch.ts:87-92`) |
| 3 | The three committee keys are distinct | `committeeOf` refuses duplicate names, Pasta or EVM keys (`registryCommittee.ts:77-79`) |
| 4 | The score follows the rubric | Not provable; the proof only shows ≥ 2 evaluators signed some score ≥ 85 |
| 5 | `minLevel == 2` | Verifier job: checked by `resume` (`registryV2.ts:99-100`), `registry-publish.ts:63`, the light client (`anchorClient.ts:200`) and the explorer (`deploy/explorer/chain.mjs:939`) |
| 6 | A committee is used for one registry only | The signed message binds the chain and the committee, not the anchor address (`RegistryV2Program.ts:20-29, 69-72`). A new registry must use a new committee (at least one new key) |
| 7 | Score privacy against brute force | A score is one of 16 values, so a published signature reveals it; signatures are treated as private (`registryEntries.ts:10-12`) |
| 8 | Witness hiding of the proof | Relies on o1js / Pickles; not separately tested in this repository |

Compared with the previous circuit, positions (uniqueness and order), `committeeHash` and the chain id moved from
off-circuit checks into the signed message and the proof.

## 4. On-chain versus off-chain

Line references in this table are to the first anchor, `RegistryAnchor.sol`; `RegistryAnchorV3.publish` enforces the same
rules, with admin changes behind a 72 h timelock.

| Property | Enforced |
|---|---|
| Checkpoint order, append-only, block timestamp | On chain (`RegistryAnchor.sol:164-166, 190-196`) |
| 2-of-3 committee approval of the checkpoint arguments | On chain, ECDSA, signer set changeable by the anchor admin (`:121-123, 168-181`) |
| 2 publishers agree on the same arguments | On chain, publisher set and threshold changeable by the admin (`:116-127, 183-188`) |
| `vkHash`, `committeeHash` | Stored immutable (`:35-37`); not used by any on-chain check |
| SNARK validity | **Off chain only**: each publisher before endorsing (`registry-publish.ts:54-65`), the batch on resume, the app light client |
| Each signature folded once, at its own position | In the circuit |
| No entry listed twice in the manifest | Off chain only |
| Proposal Adopted with this content | Off chain only (RPC reads of KernelBoardV5) |
| `minLevel == 2` | Off chain: publisher, resume, explorer |

The EIP-712 `Checkpoint` covers `proofHash`, and the proof's public input contains `committeeHash` and `minLevel`.
Evaluators signing a checkpoint (`evaluator.mjs:283-310`) check the manifest fold and sign the `proofHash` they are
given; SNARK verification is done by the publishers.

The explorer's ZK status ("Deployed on chain" today) compares anchor pins and roles with the deployment record,
fetches the newest proof by its hash and checks its public input; it does not run SNARK verification itself, and the
explorer page says so.

**What the light client trusts.** Four different questions:

| Question | Answered by |
|---|---|
| Is the proof valid? | The client itself, against the pinned verification key |
| Is this the right anchor? | The address the application was built with |
| Is this the right committee? | `committeeHash` read from that anchor through RPC |
| Is this the newest checkpoint? | The RPC answers. Two defaults must agree, but the project runs both. Add your own node to remove that trust |

## 5. Data flow

```
KernelBoardV5 proposal (Adopted)
  -> config/registry/manifest.json      public; order = fold order (one entry today); the entry is listed first
  -> evaluator.mjs sign-entry           each evaluator, for that position; Pasta Schnorr; private output
  -> scripts/registry-batch.ts          prover; checks committee cards and anchor VK against the deployment record,
                                        proposals, compiled VK against the pinned file; resume; fold; rebase
  -> evaluator.mjs sign-checkpoint      EIP-712 Checkpoint(head,count,baseHead,baseCount,proofHash), chain 6290369
  -> registry-publish.ts (x2)           SNARK verify vs pinned key, manifest fold, minLevel 2, simulate
  -> RegistryAnchorV3.publish           2 signer sigs + 2 publisher endorsements -> appended
  -> explorer / light client            pins, continuity, fetch proof by hash
```

Resource figures from the project: proving ~2.5 GB and ~24 s per entry on 6 cores; verifying ~1.3 GB and ~2 s.
The batch is run by hand, with memory and CPU caps (`scripts/registry-batch.ts:1-4`).

## 6. Committee and publishers

| Role | Key type | What it does | Source |
|---|---|---|---|
| Evaluators (3) | Pasta Schnorr key + EVM key each | Sign entries (2 of 3 in the circuit) and checkpoints (2 of 3 on chain) | `config/registry-committee.json` |
| Publishers (2) | EVM key each | Verify the SNARK, then endorse with the anchor's `publish`; threshold 2 | `config/registry-publishers.json` |
| Prover | none | Folds entries into the recursive proof; sees private scores | `scripts/registry-batch.ts` |
| Anchor admin | `RegistryTimelock`, driven by a Safe | `setSigners`, `setPublisher`, `setPublisherThreshold`, each after at least 72 h | [10](10-DEPLOYMENTS.md) (the first anchor's admin is one EVM key: `6290369-registry.json`) |

Committee hash `0x002adfd07e8d2293a8427fc545d9fc4c47cf536f9d522b0d0b3c7c2ef22c1eb8`. Recomputing it from the three
evaluator cards (`committeeOf`, `src/components/zk/registryCommittee.ts`) matches the deployment record, and all three
cards verify. (The real cards are in the private audit pack; `config/registry-committee.json` here is a test fixture
and must never be used for a deployment.) `committeeOf` refuses duplicate names, Pasta keys or EVM keys (`registryCommittee.ts:77-79`).

**Rotation.** The Pasta committee is fixed in the circuit state and in the anchor's immutable `committeeHash`.
Rotating it needs a new registry genesis proof and a new anchor contract (no chain genesis change). The anchor admin
can change the EVM signers with `setSigners`, and the deployment record that the publishing tools check signatures against
must be updated with it; the link between EVM signers and Pasta keys is kept off chain in the
cards. `RegistryAnchorV3` puts admin actions behind a timelock with a 72 h minimum delay.

## 7. Reward-batch circuit (Built · tested, no on-chain component)

Public input `[eligibleRoot, budget, totalWeight, nullifierRoot, allocated, weightSum, count, allocHead, closed,
startNullifierRoot]` (`RewardBatchProgram.ts:34-46`).

- `open` (`:68-82`): totals zero, `budget < 2^128`, `0 < totalWeight < 2^64`.
- `allocate` (`:84-129`): leaf `Poseidon(commitment, weight)` in `eligibleRoot` (height 12, ≤ 2,048 leaves);
  nullifier `Poseidon(0x3690003, commitment)` absent then set; `(amount−1)·W ≤ B·w < (amount+1)·W`.
- `close` (`:131-150`): `allocated == budget`, `weightSum == totalWeight`.

Proves: each paid commitment is in the committed eligible set with its committed weight, paid at most once relative
to the starting nullifier root, proportional within ±1 unit, whole budget used. Does not prove: that the weights are
right, which remainder got the extra unit, or identity. Each proof
states the nullifier root it opened from (`startNullifierRoot`); that it equals the previous epoch's final root is checked
by the verifier, `scripts/verify-reward-proof.ts`, not by the circuit
(`docs/REWARD-PROOF.md`). No claim contract exists.

## 8. Tests

`npm run test:zk` (real compiles and proofs): 6 files, 20 tests, all passed (2026-12-24; see the note in 09 on one time limit). See
[09-TESTING.md](09-TESTING.md).

## 9. Questions for the auditors

1. Is the circuit sound for the statement in section 3, given o1js 2.15.0?
2. Are the off-circuit checks in section 3 complete, and does every party that must run them actually run them?
3. Is the EIP-712 `Checkpoint` digest and the endorsement keying in `RegistryAnchor` free of replay and
   cross-checkpoint mixing?
4. Should SNARK verification move into the explorer or an independent watcher before any status reads "Live"?
5. Does binding the position, committee and chain into the entry signature give uniqueness and order as claimed?
