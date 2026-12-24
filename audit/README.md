# Drive 369: technology audit pack

This folder is the public material prepared for an external audit of the **Drive 369 blockchain technology**, built
by Drive 369 DAO LLC. It explains how the software works, what it guarantees, what we added to a stock blockchain
client, and how to build and test every piece.

## Scope in one paragraph

We audit the **technology**, not a network deployment. In scope: the consensus configuration of the stock Hyperledger
Besu 26.11.0 client, the smart contracts, post-quantum composite signatures, zero-knowledge checkpoints, Bitcoin
anchoring through OpenTimestamps, and the write gateway. The technology runs on a reference testnet (chain id
6290369), as a reference deployment. How many nodes run it, where and by whom is outside this audit. Exact scope:
[00-SCOPE.md](00-SCOPE.md).

This folder does not list open findings; they are shared with reviewers separately, under NDA. Some source comments and
tests describe limits of the contracts that are live now and that their successors fix: see the header of each `V3` / `V6`
contract, `packages/contracts/test/Run5F4Credits.ts` and `test/DaoV3.ts`.

## Reading order

| # | File | What it covers |
|---|---|---|
| 0 | [00-SCOPE.md](00-SCOPE.md) | Audit goals, in-scope files with sizes, out of scope, commit pin, code freeze |
| 1 | [01-WHAT-WE-BUILT.md](01-WHAT-WE-BUILT.md) | **Start here.** Stock Besu vs what Drive 369 adds, with the precise guarantee and status of each addition |
| 2 | [02-ARCHITECTURE.md](02-ARCHITECTURE.md) | Logical architecture: components, trust boundaries and data flows |
| 3 | [03-CONSENSUS-AND-CONFIG.md](03-CONSENSUS-AND-CONFIG.md) | Genesis, node configuration, QBFT fault tolerance, permissioning, RPC and gas model |
| 4 | [04-CONTRACTS.md](04-CONTRACTS.md) | Every in-scope contract: purpose, status, roles, invariants, timelocks |
| 5 | [05-ZK-CHECKPOINTS.md](05-ZK-CHECKPOINTS.md) | Zero-knowledge registry checkpoints: what is and is not proven |
| 6 | [06-POST-QUANTUM-SIGNATURES.md](06-POST-QUANTUM-SIGNATURES.md) | Composite ML-DSA-65 + Ed25519 signatures, key binding, validator PQ key roster |
| 7 | [07-BITCOIN-ANCHORING.md](07-BITCOIN-ANCHORING.md) | OpenTimestamps anchoring of block hashes: guarantee and limits |
| 8 | [08-THREAT-MODEL.md](08-THREAT-MODEL.md) | Cryptographic, consensus, contract, ZK and anchoring assumptions; questions for the auditors |
| 9 | [09-TESTING.md](09-TESTING.md) | Build and test commands, results, coverage, static analysis, CI |
| 10 | [10-DEPLOYMENTS.md](10-DEPLOYMENTS.md) | Contract addresses on the reference testnet, with status |
| 11 | [11-KEYS-AND-CUSTODY.md](11-KEYS-AND-CUSTODY.md) | Every key: algorithm, powers, storage, replacement, loss and theft |
| 12 | [12-ORGANIZATION-KEYS.md](12-ORGANIZATION-KEYS.md) | An organisation or government with its own keys: how many, who holds them, setup, loss and theft, what is tested |
| — | [GLOSSARY.md](GLOSSARY.md) | Terms and abbreviations |

## Source pin

All `path:line` references in this folder point at this repository. The code here is an export of the DRIVE369
monorepo at the commit in [`../SOURCE_COMMIT`](../SOURCE_COMMIT). It is a **pre-freeze review snapshot** (2026-12-24): the
commit is pinned again at code freeze. Every file keeps its monorepo path, so references transfer 1:1. The list of exported files is
[`../tools/manifest.txt`](../tools/manifest.txt).

Where a statement depends on code that is not in this export, the text says "DRIVE369 monorepo, not in this
snapshot". Places marked `<!-- UPDATE-AFTER-DEPLOY -->` will change when the contracts listed in
[01](01-WHAT-WE-BUILT.md#successor-contracts) are deployed.

## Status labels

Every feature in this folder carries one of these labels:

| Label | Meaning |
|---|---|
| **Live** | Deployed and running on the reference testnet (chain 6290369); in use unless a qualifier says otherwise (for example *deployed, not used yet*) |
| **Built · tested** | Code and tests exist and pass; not on the reference testnet, or deployed there and not in use yet (the text says which) |
| **Planned** | Designed or documented; not built |

Qualifiers such as *deprecated, still callable* or *voting closed* describe deployed contracts that are no longer in
active use; the underlying label for a deployed contract is Live.

## Summary of feature status (2026-12-24)

| Feature | Status |
|---|---|
| Stock Besu 26.11.0, QBFT, 2-second blocks, zero gas, permissioned | **Live** |
| AgencyCreditsV2, Voice369, VoiceMinterV2, KernelBoardV5 | **Live** |
| Composite ML-DSA-65 + Ed25519 signatures on origin records | **Live** (reference relay, since 2026-12-10) |
| OpenTimestamps anchoring of block hashes and origin checkpoints | **Live** (hourly) |
| Validator PQ key roster | **Built · tested** (registration as an origin record pending) |
| Automatic check of each stamp against Bitcoin block headers in the explorer | **Live** (since 2026-12-20) |
| Zero-knowledge registry checkpoints | **Built · tested**, 0 checkpoints. `RegistryAnchorV3` with `RegistryTimelock` is deployed since 2026-12-24 and pins the current circuit |
| Reward-batch ZK circuit | **Built · tested**, no on-chain component |
| EpochLeaves write gateway | **Built · tested**, not deployed |
| `VoiceMinterV3`, `KernelBoardV6`, `AgencyCreditsV3` + `RetiredRole` / `RetiredGuardian` | **Built · tested**, in this snapshot, not deployed; under final review |
| Post-quantum transactions and block seals on chain | **Planned** (needs client support; roles already bound to ML-DSA-65 keys) |

## Contact

Security reports: see [`../SECURITY.md`](../SECURITY.md).
