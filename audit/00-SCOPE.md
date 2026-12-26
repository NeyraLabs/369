# 00 · Scope

## Commit pin

| Item | Value |
|---|---|
| Source repository | DRIVE369 monorepo (private), exported to this repository |
| Commit | the one in [`SOURCE_COMMIT`](../SOURCE_COMMIT); pre-freeze review snapshot of 2026-12-26, pinned again at code freeze. Line counts below were taken at this commit |
| Export list | [`tools/manifest.txt`](../tools/manifest.txt) (export script: `tools/export.sh`) |
| Path convention | Every file keeps its monorepo path, so a `path:line` here equals the same `path:line` in the monorepo at the pinned commit |

**Code freeze:** _to be filled in when the audit dates are agreed: "No change to in-scope files after
<date> except fixes requested by the auditors, each referenced to a finding id."_

## What this audit is

This is an audit of the **technology**: the software that records information on chain 6290369 and the guarantees it
gives. It covers the smart contracts, the post-quantum signature code, the zero-knowledge circuits and tooling, the
Bitcoin anchoring code, and the consensus configuration of the stock client. It does not cover how or where the
reference testnet is run.

## Audit goals

The audit should answer, with evidence:

1. **Contracts.** Can any role, or any outside account, move, mint, burn or freeze value or governance weight beyond
   what [04-CONTRACTS.md](04-CONTRACTS.md) states? Do the stated invariants hold?
2. **Signatures.** Are the EIP-712 signed paths (`SignedActions`, `RegistryAnchor`, faucet, `TestDRIVE369` permit)
   free of replay across contracts, chains and nonces?
3. **ZK checkpoints.** Do the circuits prove what [05-ZK-CHECKPOINTS.md](05-ZK-CHECKPOINTS.md) says, and are the
   off-circuit checks that verifiers must run complete and correctly implemented?
4. **Post-quantum signatures.** Is the composite ML-DSA-65 + Ed25519 construction implemented as specified, are key
   binding and the downgrade rule sound, and is domain separation from the classical Ed25519 use adequate?
5. **Bitcoin anchoring.** Do the statement stamped and the verification described give exactly the guarantee stated
   in [07-BITCOIN-ANCHORING.md](07-BITCOIN-ANCHORING.md), no more?
6. **Consensus configuration.** Are the genesis and node configuration in [03-CONSENSUS-AND-CONFIG.md](03-CONSENSUS-AND-CONFIG.md)
   consistent with the stated finality, fault tolerance, permissioning and gas model?
7. **Write gateway.** Do the leaf-request format and the gateway's checks prevent forged, replayed or over-quota
   leaves?

## In-scope files

LOC = physical lines. nSLOC = non-blank, non-comment lines (approximate, computed with a simple comment stripper).
Status labels as defined in [README.md](README.md).

### A. Solidity contracts (priority 1), solc 0.8.28, viaIR, optimizer 200

| Path | LOC | nSLOC | EVM target | Status |
|---|---:|---:|---|---|
| `packages/contracts/contracts/credits/AgencyCreditsV2.sol` | 574 | 411 | shanghai | Live |
| `packages/contracts/contracts/governance/SignedActions.sol` | 44 | 28 | shanghai (via inheritors) | Live (base contract) |
| `packages/contracts/contracts/governance/Voice369.sol` | 141 | 100 | shanghai | Live |
| `packages/contracts/contracts/governance/VoiceMinterV2.sol` | 332 | 265 | shanghai | Live |
| `packages/contracts/contracts/economy/KernelBoardV5.sol` | 793 | 647 | shanghai | Live |
| `packages/contracts/contracts/RegistryAnchor.sol` | 224 | 173 | cancun (repo default) | Built · tested, deployed, 0 checkpoints |
| `packages/contracts/contracts/credits/AgencyCredits.sol` | 294 | 212 | shanghai | Deprecated, still callable |
| `packages/contracts/contracts/governance/VoiceMinter.sol` | 198 | 147 | shanghai | Deprecated |
| `packages/contracts/contracts/economy/KernelBoardV4.sol` | 790 | 647 | shanghai | Deprecated, still callable (differs from V5 at one line) |
| `packages/contracts/contracts/governance/FoundingKernel.sol` | 130 | 102 | shanghai | Voting closed 2026-12-14 |
| `packages/contracts/contracts/testnet/drive369/TestDRIVE369.sol` | 48 | 31 | shanghai | Live (test unit, no value) |
| `packages/contracts/contracts/testnet/drive369/TestDriveFaucet369.sol` | 72 | 51 | shanghai | Live (test unit, no value) |
| `packages/contracts/contracts/anchors/EpochLeaves.sol` | 82 | 47 | shanghai | Built · tested, not deployed |
| `packages/contracts/contracts/anchors/EpochAnchor.sol` | 305 | 203 | cancun | Built · tested, not deployed (designed for Base) |
| **Total** | **4,027** | **≈3,064** | | |

#### A2. Successor contracts

The registry pair is deployed since 2026-12-24. The others are built, tested, not deployed and under final review; they
replace or retire contracts in the table above when deployed, and their deployment rows follow then
([10-DEPLOYMENTS.md](10-DEPLOYMENTS.md)).

| Path | LOC | nSLOC | EVM target | Status |
|---|---:|---:|---|---|
| `packages/contracts/contracts/credits/AgencyCreditsV3.sol` | 788 | 536 | shanghai | Built · tested, not deployed (replaces AgencyCreditsV2) |
| `packages/contracts/contracts/credits/RetiredRole.sol` (`RetiredRole`, `RetiredGuardian`) | 73 | 36 | shanghai | Built · tested, not deployed (retires v1/v2 issuer and guardian roles) |
| `packages/contracts/contracts/governance/VoiceMinterV3.sol` | 506 | 379 | shanghai | Built · tested, not deployed (replaces VoiceMinterV2) |
| `packages/contracts/contracts/economy/KernelBoardV6.sol` | 888 | 705 | shanghai | Built · tested, not deployed (replaces KernelBoardV5) |
| `packages/contracts/contracts/RegistryAnchorV3.sol` | 312 | 228 | shanghai | Built · tested, deployed 2026-12-24, 0 checkpoints (replaces RegistryAnchor) |
| `packages/contracts/contracts/governance/RegistryTimelock.sol` | 34 | 19 | shanghai | Live since 2026-12-24 (72 h admin of RegistryAnchorV3) |
| **Total** | **2,601** | **≈1,903** | | |

Their deployment and switch scripts (priority 2): `scripts/deploy-credits-v3-drive369.ts` (435 / 316),
`scripts/deploy-registry-v3-drive369.ts` (221 / 162),
`scripts/registry-v3-admin.ts` (168 / 117), `scripts/rehearse-registry-v3.ts` (211 / 161), and the libraries
`scripts/lib/shanghai.ts` (opcode and size guard, 116 / 67), `scripts/lib/registryV3.ts` (139 / 94),
`scripts/lib/importV2.ts` (40 / 23), `scripts/lib/signedSteps.ts` (171 / 121), all under `packages/contracts/`.
The script that moves the DAO to `VoiceMinterV3` and `KernelBoardV6` is published once that move is done; an auditor gets it
on request. `contracts/test/SafeMock.sol` is a test stand-in, not in scope.

Compiler settings: `packages/contracts/hardhat.config.ts:11-40` (default `cancun`; every contract for chain 6290369 except the
first `RegistryAnchor` is overridden to `shanghai`). Hardhat 3, OpenZeppelin Contracts 5.6.1 (`packages/contracts/package.json`).

Deployment and role-switch scripts (priority 2; they define what was deployed and with which parameters):

| Path | LOC | nSLOC |
|---|---:|---:|
| `packages/contracts/scripts/deploy-credits-drive369.ts` | 93 | 66 |
| `packages/contracts/scripts/deploy-credits-v2-drive369.ts` | 197 | 147 |
| `packages/contracts/scripts/deploy-dao-drive369.ts` | 121 | 91 |
| `packages/contracts/scripts/deploy-kernel-drive369.ts` | 56 | 44 |
| `packages/contracts/scripts/deploy-registry-drive369.ts` | 120 | 90 |
| `packages/contracts/scripts/deploy-test-drive-drive369.ts` | 105 | 80 |
| `packages/contracts/scripts/switch-board-v5.ts` | 80 | 63 |
| `packages/contracts/scripts/switch-voice-minter-v2.ts` | 156 | 122 |
| `packages/contracts/scripts/registry-publish.ts` | 105 | 66 |
| `packages/contracts/scripts/registry-set-publishers.ts` | 42 | 30 |
| `packages/contracts/scripts/lib/signing.ts` | 105 | 85 |
| `packages/contracts/deployments/6290369-*.json` (6 records) | — | — |

### B. Post-quantum signatures on origin records (TypeScript)

| Path | LOC | nSLOC | Role |
|---|---:|---:|---|
| `packages/protocol/src/composite.ts` | 130 | 83 | Composite ML-DSA-65 + Ed25519 sign/verify |
| `packages/protocol/src/pqKey.ts` | 71 | 43 | `pq_key` binding record |
| `packages/protocol/src/signed.ts` | 233 | 134 | Signed envelope v1 (Ed25519) and v2 (composite) |
| `packages/protocol/src/identity.ts` | 256 | 158 | Ghost ID key derivation, incl. ML-DSA seed |
| `packages/protocol/src/leafRequest.ts` | 135 | 93 | Signed leaf requests for the write gateway |
| `fleet/chainPq.ts` | 84 | 60 | Validator PQ key roster: row format, signing, verification |
| `fleet/chain-pq-keys.ts` | 47 | 35 | Roster CLI (`verify`) |
| `config/chain-pq-roster.json` | 145 | — | Roster (data). Not in the public repository (its signed rows name hosts): private audit pack, sha256 in [`withheld.sha256`](withheld.sha256) |
| `docs/test-vectors/composite-mldsa65-ed25519.json`, `docs/test-vectors/signed-v2.json` | — | — | Test vectors |

Added to the export for the downgrade rule and its tests: `packages/protocol/src/origin.ts` (426 / 248, the origin
log's PQ binding and downgrade rule) and `receipts.ts` (171 / 126, canonical JSON and classical signatures it uses).

Supporting protocol files exported because the files above import them (priority 3): `cid.ts` (220 / 169),
`crypto.ts` (454 / 292), `messages.ts` (542 / 324), `padding.ts` (93 / 43), `blockstore.ts` (215 / 167),
`commonsItem.ts` (75 / 57) and `index.ts` (17 / 15) in `packages/protocol/src/`.
`index.ts` is in the repository but not in the manifest (it is written by `tools/protocol-index.ts`).

### C. Zero-knowledge checkpoints (TypeScript, o1js 2.15.0)

| Path | LOC | nSLOC | Role |
|---|---:|---:|---|
| `src/components/zk/RegistryV2Program.ts` | 144 | 90 | Registry v2 circuit |
| `src/components/zk/registryV2.ts` | 172 | 125 | Prove, resume, verify checkpoint |
| `src/components/zk/registryBatch.ts` | 166 | 113 | Batch checks before proving |
| `src/components/zk/registryEntries.ts` | 73 | 47 | Entry hash binding to a board proposal |
| `src/components/zk/registryCommittee.ts` | 83 | 61 | Committee cards and hash |
| `src/components/zk/registryAnchorAbi.ts` | 76 | 54 | Anchor ABI, signer checks, stale endorsement guard |
| `src/components/zk/registryAnchor.ts` | 30 | 21 | Field encoding and off-chain checks of the checkpoint chain |
| `src/components/zk/anchorClient.ts` | 212 | 147 | Light client |
| `src/components/zk/AnchorLightClient.tsx` | 70 | 60 | Light client UI |
| `src/components/zk/RewardBatchProgram.ts` | 152 | 103 | Reward batch circuit |
| `src/components/zk/rewardBatch.ts` | 93 | 74 | Reward batch driver |
| `src/components/zk/commonsItem.ts` | 154 | 117 | Commons entry text (folded as an entry hash) |
| `src/components/zk/RegistryZkProgram.ts`, `registryTrust.ts` | 62 + 71 | 39 + 50 | v1 circuit, legacy (no production consumer) |
| `src/components/zk/*-vk.json` (3) | — | — | Pinned verification keys |
| `scripts/registry-batch.ts` | 123 | 90 | Batch CLI |
| `scripts/registry-vk.ts` | 32 | 19 | VK pinning |
| `scripts/registry-evaluator/evaluator.mjs` | 319 | 244 | Evaluator kit |
| `config/registry-committee.json`, `config/registry-publishers.json`, `config/registry/manifest.json` | — | — | Committee, publishers, manifest (data). In the public repository the committee file is a test fixture made with throwaway keys and the publishers file carries the same addresses under neutral names; the originals are in the private audit pack; the committee file's sha256 is in [`withheld.sha256`](withheld.sha256), the publishers file's only in the pack (its public copy differs from it only in short labels and a note) |

### D. Consensus configuration

| Path | LOC | Language |
|---|---:|---|
| `network/genesis.json` | 8 | JSON (genesis of chain 6290369; not in the manifest) |
| `network/config.validator.example.toml` | 24 | TOML (reference node configuration, placeholders; not in the manifest) |

### E. Bitcoin anchoring (OpenTimestamps)

| Path | LOC | nSLOC | Role |
|---|---:|---:|---|
| `fleet/origin-ots.sh` | 102 | 60 | Writes the statement and stamps it; upgrades pending proofs |
| `packages/protocol/src/ots.ts` | 381 | 253 | Parses a proof, evaluates its operations, checks the attestation against Bitcoin block headers |
| `fleet/ots-mirror.mjs` | 266 | 196 | Append-only copy of the stamps to another host; refuses changed statements, and replaces a proof only with one whose Bitcoin attestation it has verified; a new proof is stored after structure and digest checks |
| `deploy/explorer/pq.src.mjs`, `deploy/explorer/build-pq.mjs` | 22 + 64 | 11 + 42 | The explorer's crypto bundle and its reproducible build (hash pinned in `pq.mjs.sha256`) |
| `deploy/explorer/chain.mjs` (stamp checks `:289-440`; registry checks `:893-1081`; public read method list `:475-494`) | 1,405 | 965 | Explorer read-side verification |

### F. Write gateway

| Path | LOC | nSLOC | Role |
|---|---:|---:|---|
| `fleet/leaf-gateway-core.ts` | 359 | 263 | Judgement of leaf requests: role, kinds, signature, clock, replay, quota |
| `packages/contracts/contracts/anchors/EpochLeaves.sol` | 82 | 47 | On-chain sink (listed in A) |

## Out of scope

| Item | Why |
|---|---|
| Hyperledger Besu client | Stock upstream release 26.11.0, unmodified and hash-verified ([01](01-WHAT-WE-BUILT.md#0--the-client-is-stock-and-anyone-can-check-it)). Client bugs go to the Besu project |
| Deployment and operations | How many nodes run, where, by whom, and how they are maintained. Operational tooling (host inventories, rollout scripts, service units) is not exported to this repository and is not part of this audit |
| The Ghostdrive application | Desktop and web apps, storage nodes and other application services. Exception: the Proof of Origin log logic that enforces the PQ downgrade rule is relevant to section B: `packages/protocol/src/origin.ts` is in this snapshot (section B); the node-side files `packages/node/src/origin.ts` and `packages/node/src/ledger.ts` are in the DRIVE369 monorepo only and can be added on request |
| Explorer server and web UI other than `deploy/explorer/chain.mjs` | Presentation |
| Contracts on other chains (Base, Base Sepolia) | Different chain; not exported |
| Third-party libraries (OpenZeppelin, o1js, `@noble/*`, viem, opentimestamps-client) | Out of scope as code; their **use** is in scope |
