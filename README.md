# DRIVE 369 Network

**Blockchain technology for proof of origin: which identity signed which content hash, in what order, and by when. An
identity with a bound post-quantum key signs its records with a composite signature, and block history is timestamped in Bitcoin.**

Drive 369 is the integrity layer behind [Ghostdrive](https://ghostdrive.com). Documents,
agents and storage nodes write *hashes* to it, never content. Anyone can check those records independently with the
public [explorer](https://explorer.ghostdrive.com). It runs today on a reference testnet, chain id
`6290369`. (Text that is meant to be public is stored on chain as such: DAO proposals and reviews,
agency labels, credit memos.)

**What a record proves, and what it does not.** It proves that one identity signed one content hash no later than a given
time. It does not prove authorship, ownership or copyright: a person can register a file they did not make. An earlier
record is evidence to weigh, not a verdict.

This repository holds the smart contracts, consensus configuration and cryptography, plus the documentation prepared
for an external audit of the technology.

> **Status of this snapshot (2026-12-24).** A read-only copy for code review, taken from the private DRIVE369 monorepo at
> the commit in [`SOURCE_COMMIT`](SOURCE_COMMIT). It is a pre-freeze snapshot: the contracts marked *not deployed* are
> under final review and may still get small fixes, and the commit is pinned again when the external audit starts.
> This network is a testnet, and no external audit has been completed yet.

**Contents:** [What makes it different](#what-makes-it-different) · [How it works](#how-it-works) ·
[What is live](#what-is-live-and-what-is-not) · [Where to start a review](#where-to-start-a-review) ·
[Repository layout](#repository-layout) · [Build and test](#build-and-test) ·
[Verify it yourself](#verify-it-yourself) · [Security](#security)

| | |
|---|---|
| Client | Hyperledger Besu **26.11.0**, the unmodified upstream release (byte-identical, [how to verify](audit/01-WHAT-WE-BUILT.md)) |
| Consensus | QBFT (Byzantine fault tolerant), **2-second blocks**, immediate finality |
| Permissioning | Allowlisted nodes and accounts; a block needs ⌈2n/3⌉ validator seals |
| EVM | Shanghai, zero gas price (no fee token) |
| Reference testnet | Chain id 6290369, publicly explorable |
| Built by | Drive 369 DAO LLC |

---

## What makes it different

### 1 · Post-quantum signatures on origin records · `Live`

Every origin record ("this identity signed this file hash") can carry a **composite signature: ML-DSA-65
(FIPS 204) together with Ed25519**, following the IETF composite-signature construction. A forger has to break both
algorithms; whoever steals the identity's seed has both keys. An identity can bind its ML-DSA key in the origin log; until it has, its records are signed with
Ed25519 only. The binding is anchored on chain and timestamped in
Bitcoin, so it has a date that a later forger cannot move earlier without detection.
The validators' own post-quantum keys are also bound in advance in a signed roster (format, signing and checks in
`fleet/chainPq.ts`, `Built · tested`; its registration as an origin record is pending). The roster file itself names
hosts, so it is not in this repository: auditors receive it privately, and its sha256 is in
[`audit/withheld.sha256`](audit/withheld.sha256).

> Scope, stated precisely: transactions and block seals on the chain are still secp256k1, because Besu has no
> post-quantum transaction type yet. The post-quantum layer covers **origin records**, not the chain's own signatures.
> See [audit/06-POST-QUANTUM-SIGNATURES.md](audit/06-POST-QUANTUM-SIGNATURES.md).

Code: `packages/protocol/src/composite.ts`, `pqKey.ts`, `signed.ts`, `origin.ts` (the downgrade rule), `fleet/chainPq.ts` · library
`@noble/post-quantum` 0.7.1 · checked against the known-answer vector of the IETF working-group draft.

### 2 · Block history timestamped in Bitcoin · `Live`

Every hour the newest block hash is timestamped with **OpenTimestamps**, which commits it into a Bitcoin block.
A later rewrite of any block up to a stamped one can be detected by anyone who holds the statement and its `.ots`
proof and checks it with `ots verify` against their own Bitcoin node. That check rests on SHA-256, Bitcoin's proof of
work and, from a stamped block back to earlier ones, Keccak-256; not on our validators' keys. It makes a rewrite detectable; it does not prevent one.

For a quick check, `packages/protocol/src/ots.ts` replays a proof's operations and compares the result with the Bitcoin
block header fetched from two public sources, after checking the header's proof of work (`Live`: the explorer and the
stamp mirror use it). The full, independent check remains `ots verify` against your own
Bitcoin node.

Code: `fleet/origin-ots.sh` (stamping), `packages/protocol/src/ots.ts` (proof checks), `fleet/ots-mirror.mjs`
(append-only copy of the stamps), `deploy/explorer/chain.mjs` and `pq.src.mjs` (explorer read side) · details and
exact guarantees in [audit/07-BITCOIN-ANCHORING.md](audit/07-BITCOIN-ANCHORING.md).

### 3 · Zero-knowledge checkpoints · `Built · tested`

A recursive SNARK (o1js / Pickles over the Pasta curves) folds the registry of verified contributions into one
constant-size proof. Each entry needs 2-of-3 evaluator signatures, each made for one position in the registry, so an
entry signature cannot be folded twice or out of order. The proof hides the scores and shows only that each passed the
threshold; the evaluators and the prover do see them. An anchor contract on chain 6290369 fixes the order and hash of each proof, and anyone with the
pinned verification key can check the SNARK.
No checkpoint exists yet. The first anchor (`RegistryAnchor`) pins the previous version of the circuit and is replaced by
`RegistryAnchorV3`, deployed on 2026-12-24 for the current circuit. Its admin is a `RegistryTimelock` (72 h minimum delay) behind a Safe with
one signer today. The DAO has adopted its first proposal, so the first checkpoint now waits for
two evaluators to score and sign that entry. The steps after that have been rehearsed with real proofs, made-up entries and throwaway keys on a local chain: one node of the network made the proof and several
verified it ([audit/05](audit/05-ZK-CHECKPOINTS.md)).

Code: `src/components/zk/`, `scripts/registry-evaluator/`, `packages/contracts/contracts/RegistryAnchor.sol`,
`RegistryAnchorV3.sol` ·
[audit/05-ZK-CHECKPOINTS.md](audit/05-ZK-CHECKPOINTS.md).

### 4 · Fast, final, permissioned · `Live`

QBFT gives finality in one block: while fewer than a third of the validators are faulty, a sealed block is final and is
not reorganised. Only allow-listed nodes
can peer, and a node admits new transactions only from allow-listed accounts. This is each node's configuration, not a
consensus rule; [audit/03](audit/03-CONSENSUS-AND-CONFIG.md#4-permissioning) says what is and is not established.
Details: [audit/03-CONSENSUS-AND-CONFIG.md](audit/03-CONSENSUS-AND-CONFIG.md).

---

## How it works

Applications keep content on the user's side. An origin record holds the content's hash, its size, a kind, a time and the
signature, and optionally an intent and an envelope number, never the content. New records carry no title; older ones may. This is the whole path, from a file
to a date in Bitcoin:

```mermaid
flowchart LR
  U["Person or agent<br/>Ghost ID keys"] -->|"signs a content hash<br/>ML-DSA-65 + Ed25519"| LOG["Proof of Origin log<br/>hash-chained, append-only"]
  LOG -->|"checkpoint: count + head"| CHAIN["DRIVE 369 chain<br/>stock Besu, QBFT, 2 s blocks"]
  DAO["Credits, DAO and<br/>registry contracts"] --- CHAIN
  ZK["ZK registry proof<br/>o1js, 2-of-3 evaluators"] -->|"proof hash<br/>(not live yet)"| CHAIN
  CHAIN -->|"newest block hash, hourly"| OTS["OpenTimestamps"]
  LOG -->|"checkpoint, hourly"| OTS
  OTS --> BTC[("Bitcoin")]
  EXP["Explorer / light client /<br/>your own node"] -.->|"checks seals, signatures,<br/>proofs and stamps"| CHAIN
```

1. **Sign.** A person or an agent signs the hash of a file with a Ghost ID. With a bound post-quantum key, the signature
   is composite: ML-DSA-65 and Ed25519 must both verify. The content itself is not sent.
2. **Log.** The Proof of Origin log appends the record to a hash chain. Once an identity has bound a post-quantum key,
   the log refuses weaker, classical-only records from it (the rule is in `packages/protocol/src/origin.ts`; the log
   server that applies it is not in this repository).
3. **Anchor on chain.** The log's checkpoint (its length and head hash) is written to the DRIVE 369 chain in a zero-fee
   transaction. An allowlisted node admits it, a validator proposes it, and the block is final once ⌈2n/3⌉ validators
   have sealed it.
4. **Date in Bitcoin.** Every hour the newest block hash, and the log's checkpoint, are stamped through OpenTimestamps. A
   block hash commits to every block before it, so one confirmed stamp dates the whole history up to that block.
5. **Verify.** Anyone can check a record: the composite signature, its place in the log, the block's validator seals, and
   the Bitcoin stamp. The explorer does this in public, with code from this repository. It checks a block's seals against
   the validator set that the block itself names; it does not replay the set's changes from genesis.

Beside that path, the same chain runs the **smart contracts** (prepaid service credits, DAO voting) and the anchor for
**zero-knowledge checkpoints**, which prove that every entry of a registry was approved by at least 2 of 3 evaluators
without showing their scores.

What each layer protects against, and what it does not:

| Layer | Protects against | Does not protect against |
|---|---|---|
| QBFT finality | A sealed block being replaced, while at most ⌊(n − 1)/3⌋ validators are faulty | More validators than that colluding |
| Composite signatures | Forged origin records, unless both ML-DSA-65 and Ed25519 are broken | Theft of the identity's seed; forged chain transactions (those are secp256k1) |
| Bitcoin stamps | An undetected rewrite of stamped history, by anyone, validators included | The rewrite itself; blocks newer than the last confirmed stamp (several hours) |
| ZK checkpoints | A registry entry without 2 of 3 approvals; publishing the scores | Two evaluators agreeing on a wrong score; an entry for a proposal that was not adopted (the tools check that, not the circuit) |

More detail, with the data flow of each part: [audit/02-ARCHITECTURE.md](audit/02-ARCHITECTURE.md). Assumptions and
adversaries: [audit/08-THREAT-MODEL.md](audit/08-THREAT-MODEL.md).

### Which keys exist

| Who | Key | Used for | Post-quantum |
|---|---|---|---|
| Person or agent | Ed25519 + ML-DSA-65, both from one seed on their own device | Origin records | **Yes**, composite |
| Person | Wallet key, secp256k1 | DAO proposals and votes | No |
| Validator | secp256k1, one per validator | Block seals, validator votes | No; an ML-DSA-65 key is bound in advance |
| Services and contract roles | secp256k1; one DAO admin key serves four contracts | Transactions | No; the main ones are bound in advance |
| Evaluator | Pasta (Schnorr) + secp256k1 | ZK registry entries and checkpoints | No |

What each key can do, where it is kept, how it is replaced, and what happens if it is lost or stolen:
[audit/11-KEYS-AND-CUSTODY.md](audit/11-KEYS-AND-CUSTODY.md). For a government or another organisation that holds its own
keys, with several people behind each decision: [audit/12-ORGANIZATION-KEYS.md](audit/12-ORGANIZATION-KEYS.md).

## What is live, and what is not

| Part | Status |
|---|---|
| Chain 6290369: stock Besu 26.11.0, QBFT, 2-second blocks, allowlists | **Live** |
| Composite post-quantum signatures on origin records | **Live** |
| Hourly Bitcoin stamps, and the explorer's check of them against Bitcoin block headers | **Live** |
| Contracts `AgencyCreditsV2`, `Voice369`, `VoiceMinterV2`, `KernelBoardV5`, `TestDRIVE369` and its faucet | **Live** |
| ZK registry checkpoints | **Built · tested**, 0 checkpoints; `RegistryAnchorV3` and its `RegistryTimelock` are deployed since 2026-12-24, the first entry waits for its evaluators |
| `VoiceMinterV3`, `KernelBoardV6`, `AgencyCreditsV3`, `RetiredRole`, `RetiredGuardian` | **Built · tested**, not deployed, under final review |
| Write gateway and `EpochLeaves`; `EpochAnchor`; reward-batch circuit | **Built · tested**, not deployed |
| Post-quantum signatures for chain transactions and block seals | **Planned**, needs support in the client |

Addresses and deploy transactions: [audit/10-DEPLOYMENTS.md](audit/10-DEPLOYMENTS.md).

## Where to start a review

Read [audit/01-WHAT-WE-BUILT.md](audit/01-WHAT-WE-BUILT.md) first (15 minutes), then pick a part. For the smart contracts,
start with the one-page map in [packages/contracts/contracts](packages/contracts/contracts/README.md):

| Part | Code | Tests | Document |
|---|---|---|---|
| Consensus configuration | `network/` | `deploy/explorer/__tests__/sealCheck.test.ts` | [03](audit/03-CONSENSUS-AND-CONFIG.md) |
| Contracts, live | `packages/contracts/contracts/` (`credits/AgencyCreditsV2.sol`, `governance/`, `economy/KernelBoardV5.sol`) | `packages/contracts/test/` | [04](audit/04-CONTRACTS.md) |
| Contracts, successors (the registry pair is deployed) | `RegistryAnchorV3.sol`, `governance/RegistryTimelock.sol`, `governance/VoiceMinterV3.sol`, `economy/KernelBoardV6.sol`, `credits/AgencyCreditsV3.sol` | `RegistryAnchorV3.ts`, `DaoV3.ts`, `AgencyCreditsV3.ts`, `Run5F4Credits.ts` | [04](audit/04-CONTRACTS.md#the-successors) |
| Post-quantum signatures | `packages/protocol/src/composite.ts`, `pqKey.ts`, `signed.ts`, `origin.ts` | `packages/protocol/src/__tests__/` | [06](audit/06-POST-QUANTUM-SIGNATURES.md) |
| Zero-knowledge | `src/components/zk/RegistryV2Program.ts`, `scripts/registry-evaluator/` | `src/components/zk/__tests__/` | [05](audit/05-ZK-CHECKPOINTS.md) |
| An organisation's own keys | `packages/contracts/scripts/deploy-registry-v3-drive369.ts` | `packages/contracts/test/OrganizationKeys.ts` | [12](audit/12-ORGANIZATION-KEYS.md) |
| Keys and custody | `packages/protocol/src/identity.ts`, `scripts/registry-evaluator/evaluator.mjs`, `fleet/chainPq.ts` | as above | [11](audit/11-KEYS-AND-CUSTODY.md) |
| Bitcoin stamps | `fleet/origin-ots.sh`, `packages/protocol/src/ots.ts`, `fleet/ots-mirror.mjs` | `ots.test.ts`, `otsMirror.test.ts`, `bitcoinStamp.test.ts` | [07](audit/07-BITCOIN-ANCHORING.md) |

The questions we most want answered are listed at the end of
[audit/08-THREAT-MODEL.md](audit/08-THREAT-MODEL.md#5-questions-for-the-auditors). Scope and code sizes:
[audit/00-SCOPE.md](audit/00-SCOPE.md).

**Giving feedback.** If you received this code as an archive, reply to the person who sent it, for every kind of finding.
On GitHub: security problems privately, see [SECURITY.md](SECURITY.md); everything else as an issue. Code
changes are made in the monorepo and exported here, so pull requests are read as suggestions and not merged directly.

## Repository layout

Paths mirror the Ghostdrive monorepo at the commit in [`SOURCE_COMMIT`](SOURCE_COMMIT). Source files are byte-for-byte the
same, except the package entry file `packages/protocol/src/index.ts` (made for this export), the data files named below, and the pilot
agency's brand, which is a neutral label here in the credits tests, scripts and deployment records.

```
network/                     genesis.json (live, sha256 9093…3689) and a validator config template
packages/contracts/contracts/ every smart contract, with a README that maps them: start there
packages/contracts/          Solidity contracts for chain 6290369, Hardhat tests, deploy and role-switch scripts, deployments/
packages/protocol/src/       composite ML-DSA-65 + Ed25519 signatures, key binding, signed envelopes, origin log rules,
                             OpenTimestamps proof checks, signed leaf requests
src/components/zk/           zero-knowledge registry and reward-batch circuits, light client, pinned verification keys
scripts/registry-*           evaluator kit, batch prover, verification-key tools
config/                      public registry manifest; test fixtures for the committee and publishers (see below)
fleet/                       OpenTimestamps stamping and stamp mirror, validator PQ key roster format, write gateway checks
deploy/explorer/             the explorer's verification code (block seals, Bitcoin stamps, registry, origin records)
docs/                        design notes and test vectors from the monorepo
audit/                       technology audit documentation (start with audit/01-WHAT-WE-BUILT.md)
tools/                       export.sh and its allowlist (manifest.txt), import-closure check
```

Only the technology is exported: [`tools/manifest.txt`](tools/manifest.txt) lists the files copied from the monorepo;
`tools/export.sh` also writes the package entry file and the public registry data files. This README, `audit/`, `tools/`
and `SECURITY.md` are written here. How and where the
reference testnet is operated is not part of this repository.

Data files that would name people or hosts are not published. `config/registry-committee.json` here is a **test
fixture** (three cards made with throwaway keys), not the committee the anchor was deployed with;
`config/registry-publishers.json`, `packages/contracts/deployments/6290369-registry.json` and `6290369-registry-v3.json` carry the recorded
addresses and hashes with neutral labels. The originals go to auditors privately. The sha256 of the roster and of the
committee file are in [`audit/withheld.sha256`](audit/withheld.sha256); the other three differ from their public copies
only in short labels and a note, so their hashes are given to auditors privately, not published (a public hash would confirm a
guess of those labels).

The deploy and switch scripts in `packages/contracts/scripts/` are here to show how each contract was, or will be, set
up. They need keys and access to the network, and some of the older ones read files that are not exported.

## Build and test

Requires Node.js 22.12 or later in the 22 line, 24, or 26 and later.

```bash
npm ci
npm run typecheck                 # TypeScript sources, the monorepo's compiler settings
npx vitest run                    # PQ signatures, origin rules, OTS proofs, explorer checks, ZK tooling   (24 files, 198 tests)
npm run test:zk                   # real circuit compiles and proofs, ~7 min, several GB RAM                (7 files, 22 tests)

cd packages/contracts && npm ci   # after the root npm ci: one test imports a root file and its packages
npx hardhat build
npx hardhat test nodejs test/AgencyCredits.ts test/AgencyCreditsV2.ts test/AgencyCreditsV3.ts \
  test/ChainInvariants.ts test/DaoChain.ts test/DaoInvariants.ts test/DaoV3.ts test/EpochAnchor.ts test/FoundingKernel.ts test/KernelBoardV4.ts \
  test/KernelBoardV6.ts test/OrganizationKeys.ts test/RegistryAnchor.ts test/RegistryAnchorV3.ts test/Run5F4Credits.ts \
  test/ShanghaiGuard.ts test/SignatureDomains.ts test/SignedSteps.ts test/TestDrive369.ts test/VoiceMinterV2.ts   # 383 passing
BOARD=KernelBoardV5 npx hardhat test nodejs test/KernelBoardV4.ts                             # the live board, 25 passing
```

Counts are from 2026-12-26 (Node 26, npm 11); the ZK suite was last run on 2026-12-24. `package-lock.json` keeps one
hand-made entry, as the monorepo's does: o1js names a Windows native package that was never published, and without the
entry `npm ci` on npm 11 refuses the lockfile.

## Verify it yourself

```bash
# The client is stock Besu: compare with the published release checksum
curl -sL https://github.com/besu-eth/besu/releases/download/26.11.0/besu-26.11.0.tar.gz | shasum -a 256
# 9e14f6d9bbfd3f1aaf58c47cfb209d596931b40f4bc2790219328b36ffbcd227

# The genesis of the reference testnet
shasum -a 256 network/genesis.json
# 90932697f884a587107899a89d1ef3b53a1474f1e12c985217b4208b76863689
```

Blocks, validators, origin records, Bitcoin stamps and the state of the ZK registry are visible on
[explorer.ghostdrive.com](https://explorer.ghostdrive.com).

## Status labels

We use these labels everywhere:

- **Live**: running on the reference testnet (chain 6290369) and checkable today.
- **Built · tested**: the code and tests are complete, but it is not switched on yet.
- **Planned**: designed, not built.

## Security

Report vulnerabilities privately, see [SECURITY.md](SECURITY.md). Audit material: [audit/](audit/README.md).

## License

Dual-licensed under Apache-2.0 or MIT, at your option. See [LICENSE](LICENSE).
