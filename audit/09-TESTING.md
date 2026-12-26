# 09 · Testing

## 1. Requirements

- Node.js 22.12 or later in the 22 line, 24, or 26 and later (Vitest needs these).
- For the ZK suite: about 7 minutes on an idle machine and several GB of RAM (`vitest.zk.config.ts`).
- No access to chain 6290369 is needed; every test runs locally.

## 2. Commands

From the repository root:

```sh
npm ci
npm run typecheck
npx vitest run            # fast suite: PQ signatures, origin rules, OTS proofs, explorer checks, ZK tooling without compiles
npm run test:zk           # slow suite: real o1js compiles and proofs (vitest.zk.config.ts)
```

Contracts (Hardhat 3, own lockfile). Run the root `npm ci` first: `test/TestDrive369.ts` imports a file of the root
package.

```sh
cd packages/contracts
npm ci
npx hardhat build
npx hardhat test nodejs \
  test/AgencyCredits.ts test/AgencyCreditsV2.ts test/AgencyCreditsV3.ts test/ChainInvariants.ts test/DaoChain.ts test/DaoInvariants.ts test/DaoV3.ts \
  test/EpochAnchor.ts test/FoundingKernel.ts test/KernelBoardV4.ts test/KernelBoardV6.ts \
  test/OrganizationKeys.ts test/RegistryAnchor.ts \
  test/RegistryAnchorV3.ts test/Run5F4Credits.ts test/ShanghaiGuard.ts test/SignatureDomains.ts test/SignedSteps.ts \
  test/TestDrive369.ts test/VoiceMinterV2.ts

# The live board is KernelBoardV5; test/KernelBoardV4.ts tests it when BOARD is set:
BOARD=KernelBoardV5 npx hardhat test nodejs test/KernelBoardV4.ts
```

`DaoChain.ts`, `KernelBoardV4.ts` and `VoiceMinterV2.ts` select the board contract from the `BOARD` environment
variable and default to KernelBoardV4 (`packages/contracts/test/DaoChain.ts:6-7`).

## 3. Results on this snapshot (2026-12-26)

Run in this repository; the ZK suite was last run on 2026-12-24 (its code has not changed since):

| Suite | Result |
|---|---|
| `npm run typecheck` | no errors |
| `npx vitest run` (fast) | 24 files, 198 tests, all passed |
| Hardhat, the 20 files above | 383 passing |
| `BOARD=KernelBoardV5`, `test/KernelBoardV4.ts` | 25 passing |
| `npm run test:zk` | 7 files, 22 tests, all passed (the two of `verifyCheckpoint.zk.test.ts` in a separate run). On a heavily loaded machine one reward-batch test first ran past its 15-minute limit; it passed in a separate run with a longer limit |

On a heavily loaded machine a test that starts child processes can exceed its 60 s limit; run it alone before treating it
as a failure.

ZK suite files: `registryV2.zk.test.ts`, `registryBatch.zk.test.ts`, `registryKit.zk.test.ts`,
`anchorClient.zk.test.ts`, `forgery.zk.test.ts`, `rewardBatch.zk.test.ts`, `verifyCheckpoint.zk.test.ts` (all in `src/components/zk/__tests__/`).
The light-client test uses fixtures from `packages/contracts/test/fixtures/registry-v2-checkpoints.json`, not
chain-6290369 data.

What the less obvious contract suites are for: `ShanghaiGuard.ts` checks that no contract built for this chain contains
an opcode the chain lacks, and that the guard does catch the first `RegistryAnchor`, which contains one (`MCOPY`, reached by
`eip712Domain()`; that call reverts on the chain, and checkpoint publishing does not use it); `SignatureDomains.ts` tries to replay signatures across contracts, versions and chains;
`Run5F4Credits.ts` covers findings of an internal audit of the credits contracts; `OrganizationKeys.ts` plays an
organisation's setup with the real Safe 1.4.1 code (3 of 5 administrators, 2 of 3 overseers, loss and theft of keys);
`SignedSteps.ts` checks that a deployment that stopped half way never sends a step twice.

**Rehearsal.** One script plays a whole move on a local Shanghai chain, refusals and interruptions included; it passes. Start
`npx hardhat node --network drive369Local` afresh before it, from `packages/contracts`. The DAO's own rehearsal passes too and is
published with its switch script, once the DAO has moved:

| Script | What it plays |
|---|---|
| `npx tsx scripts/local/rehearse-credits-v3.ts` | Credits move from v1 and v2 to v3; a payment is minted once, partly used and refunded; the minter is dropped |

## 4. Coverage (contracts)

Hardhat 3 built-in coverage over the 20 files, default board (2026-12-26). Two size and gas checks fail
under coverage only (in `DaoV3.ts` and `ShanghaiGuard.ts`), because the measuring code makes contracts larger and dearer:

| Contract | Line % | Statement % |
|---|---:|---:|
| SignedActions | 100 | 100 |
| EpochLeaves | 100 | 100 |
| RegistryAnchorV3 | 100 | 100 |
| RetiredRole, RetiredGuardian | 100 | 100 |
| VoiceMinterV3 | 100 | 100 |
| AgencyCreditsV3 | 98.67 | 99.01 |
| EpochAnchor | 96.47 | 97.46 |
| AgencyCredits | 92.92 | 94.90 |
| KernelBoardV6 | 92.74 | 94.77 |
| Voice369 | 83.33 | 87.50 |
| RegistryTimelock | 83.33 | 88.89 |
| KernelBoardV4 | 82.94 | 86.54 |
| VoiceMinterV2 | 81.94 | 85.49 |
| FoundingKernel | 78.72 | 83.08 |
| VoiceMinter | 78.38 | 80.21 |
| AgencyCreditsV2 | 76.92 | 82.48 |
| RegistryAnchor | 71.64 | 75.58 |
| KernelBoardV5 (measured with `BOARD=KernelBoardV5` over its three suites) | 82.94 | 86.54 |

KernelBoardV5 differs from V4 at one line; its row comes from a separate run of `KernelBoardV4.ts`, `DaoChain.ts` and
`VoiceMinterV2.ts` with `BOARD=KernelBoardV5`. `TestDRIVE369` (77.78 line %) and its faucet (90.48 line %) were measured in a separate run of
`test/TestDrive369.ts`. The first `RegistryAnchor` is replaced by `RegistryAnchorV3`. No coverage figures are collected
for the TypeScript suites.

## 5. Hardfork used by the tests

`AgencyCredits.ts`, `AgencyCreditsV2.ts`, `AgencyCreditsV3.ts`, `Run5F4Credits.ts`, `DaoV3.ts`, `RegistryAnchorV3.ts`,
`SignatureDomains.ts`, `OrganizationKeys.ts`, `ChainInvariants.ts`, `DaoInvariants.ts` and `TestDrive369.ts` run on a Shanghai EVM, matching the chain (`SignatureDomains.ts` also uses the default hardfork). The other DAO suites,
`RegistryAnchor.ts` and `EpochAnchor.ts` run on Hardhat's default hardfork; `ShanghaiGuard.ts` checks the bytecode of
the contracts built for Shanghai. It does not cover `EpochAnchor`, which is built for Cancun and is not meant for this chain.

## 6. Static analysis and fuzzing

| Tool | Status |
|---|---|
| Slither 0.11.4 | Run on 2026-12-20 over the deployed contracts and the epoch anchors: 140 findings, each triaged. Both findings it rated High are false positives. Run again on 2026-12-26 over the successor contracts and `Voice369`: 202 findings, each triaged, none a defect. Of the four rated High, three are false positives and one is the timelock running what was scheduled, by design. The triage is shared with the audit firm |
| Property-based tests | Two sets of 12 seeded random sequences against the credits recovery procedure (`Run5F4Credits.ts`) |
| Invariant tests | `ChainInvariants.ts`: seeded random sequences of valid and invalid calls on `RegistryAnchorV3` and `AgencyCreditsV3`, each accepted or refused exactly as a model written apart from the contracts says, with the state compared after every step. 6 sequences of 200 calls per contract by default. `DaoInvariants.ts` does the same for `Voice369`, `VoiceMinterV3` and `KernelBoardV6` together (6 sequences of 400 calls): joining, ladder, stake mirror, dormancy, proposals, review, votes, results and rewards; 21 rules were broken one at a time on 2026-12-26 and the tests failed for every one. To check the first two themselves, thirteen rules were broken in the contracts one at a time on 2026-12-24. The tests failed for twelve; the thirteenth, a removed check in `refund`, changes nothing, because the subtraction after it reverts anyway. Joining an agency, role handovers, admin settings and limit changes are not modelled |
| Coverage-guided fuzzing (e.g. Echidna, Foundry, Medusa) | **Not present** |
| Formal verification | Not present |
| TypeScript type check | `npm run typecheck` |

## 7. Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request: the type check and the fast suite; the 20 Hardhat files and the `BOARD=KernelBoardV5` run; and a secret scan of the whole git history. The
ZK suite runs on a manual dispatch with the `zk` input.

## 8. Other verifications

| Check | Command | Result |
|---|---|---|
| Validator PQ key roster signatures (roster file in the private audit pack; sha256 in `withheld.sha256`) | `npx tsx fleet/chain-pq-keys.ts verify <pack>/config/chain-pq-roster.json` | Every row signed by its secp256k1 address and its ML-DSA-65 key; no role or ML-DSA-65 key repeated |
| Committee hash vs record | `committeeOf` over the real committee file from the private audit pack (`src/components/zk/registryCommittee.ts`); the `config/registry-committee.json` in this repository is a test fixture and does **not** match | matches `6290369-registry.json` |
| Pinned VKs vs fresh compile | asserted inside the ZK suite | pass |
| Genesis file | `shasum -a 256 network/genesis.json` | `90932697…3689` |
