# 01 · What we built

This chapter is the short answer to one question: **what does Drive 369 DAO LLC add on top of a standard,
unmodified blockchain client, and what exactly does each addition guarantee?**

The chain runs the official Hyperledger Besu 26.11.0 release, byte for byte. We did not fork or patch it. Everything
in this audit is either a configuration choice for that client or software we wrote around it: smart contracts and
cryptography for recording information.

Status labels (**Live**, **Built · tested**, **Planned**) are defined in [README.md](README.md). "Reference testnet"
means chain id 6290369, the network on which we show that the technology works.

## At a glance

| # | Layer | Stock Besu 26.11.0 | What Drive 369 adds | Status |
|---|---|---|---|---|
| 0 | Client | The official release | Nothing. No fork, no patch, no plugin. Anyone can check the hashes (below) | **Live** |
| 1 | Consensus and network configuration | QBFT, permissioning and gas are options | A chosen configuration: QBFT finality in one block, 2-second blocks, zero gas price, no native coin, allowlisted nodes and writers | **Live** |
| 2 | Post-quantum signatures | None. Besu signs with secp256k1 only | Composite ML-DSA-65 + Ed25519 signatures on origin records, binding of a post-quantum key to an identity, and a signed validator PQ key roster | **Live** (origin records); roster **Built · tested** |
| 3 | Zero-knowledge checkpoints | None | A recursive SNARK that proves a registry was approved by 2 of 3 evaluators while keeping their scores private, ordered on chain by `RegistryAnchorV3` | **Built · tested** |
| 4 | Bitcoin anchoring | None | Hourly OpenTimestamps stamps of the newest block hash and of origin-log checkpoints | **Live** |
| 5 | Smart contracts | A general EVM | Contracts for service credits, DAO governance, registry anchoring and epoch anchoring | **Live** / **Built · tested** per contract |
| 6 | Write gateway | Each writer needs its own allowlisted key | Signed leaf requests from user identities, checked and submitted by one gateway with quotas | **Built · tested** |

## 0 · The client is stock, and anyone can check it

| Check | Value |
|---|---|
| Release | https://github.com/besu-eth/besu/releases/tag/26.11.0 |
| `besu-26.11.0.tar.gz` sha256, as published in the release notes | `9e14f6d9bbfd3f1aaf58c47cfb209d596931b40f4bc2790219328b36ffbcd227` |
| `besu-app-26.11.0.jar` sha256 inside that tarball | `ecd0c2d4a19407c9d1a4103602fccce62b235fb8339e36fd4c8f098b36307c52` |
| Installed client vs extracted official tarball | Identical (`diff -r`: no difference); `plugins/` empty. Project attestation, 2026-12-20 |

How to reproduce the public part:

```sh
shasum -a 256 besu-26.11.0.tar.gz      # expect 9e14f6d9…d227
tar xzf besu-26.11.0.tar.gz
find besu-26.11.0 -name 'besu-app-26.11.0.jar' -exec shasum -a 256 {} +   # expect ecd0c2d4…7c52
```

The installed-client comparison is a project attestation. We can repeat it live with the auditors. Because the
client is unmodified, client bugs are out of scope here and go to the Besu project.

## 1 · Consensus and network configuration

**Problem.** A record of which identity signed what, and when, must not change after it is written, must be written quickly, and
must not cost the writer a fee in a volatile coin.

**How it works.** Genesis and node configuration, both in this repository (`network/genesis.json`,
`network/config.validator.example.toml`):

| Choice | Setting | Why |
|---|---|---|
| QBFT consensus | `config.qbft` in genesis | Byzantine fault tolerant. A block is final as soon as it is sealed. There are no reorganisations of sealed blocks and no probabilistic finality |
| 2-second blocks | `blockperiodseconds: 2` | A record is final within seconds |
| Zero gas price, no native coin | `zeroBaseFee: true`, `min-gas-price=0`, empty `alloc` | Writers need no token. Genesis allocates no native balance and blocks pay no reward |
| Allowlisted nodes and writers | `permissions-nodes-config-file-enabled`, `permissions-accounts-config-file-enabled` | Only known nodes can connect, and a node admits transactions only from known accounts. Limits of this: [03](03-CONSENSUS-AND-CONFIG.md#4-permissioning) |
| Shanghai EVM | `shanghaiTime: 0` | A stable, well-understood instruction set |
| Bounded block gas | `target-gas-limit=30000000` | Bounds the work in one block. Besu has no lower cap per transaction |

**Guarantee.** With n validators, QBFT tolerates f = ⌊(n − 1)/3⌋ faulty (Byzantine) validators. Each block needs
⌈2n/3⌉ commit seals. While at most f validators misbehave, no two different blocks can be final at the same height.
If too few validators are reachable, the chain stops producing blocks; it does not fork.

**Status: Live.** The reference deployment runs a small permissioned validator set. Detail:
[03-CONSENSUS-AND-CONFIG.md](03-CONSENSUS-AND-CONFIG.md).

## 2 · Post-quantum composite signatures

**Problem.** A large quantum computer could forge today's elliptic-curve signatures (Ed25519, secp256k1). A record
signed only with them could then be forged, including old records.

**How it works.**

- **Composite signature.** An origin record ("this identity signed this content hash") by an identity with a
  bound post-quantum key is signed with
  **ML-DSA-65** (NIST FIPS 204, lattice-based) **and Ed25519**, over the same message representative. The signature
  is valid only if both halves verify. Construction: COMPSIG-MLDSA65-Ed25519-SHA512 from the IETF LAMPS composite
  signatures work (`packages/protocol/src/composite.ts:1-33, 122-130`). Library: `@noble/post-quantum` 0.7.1, pinned
  exactly.
- **Key binding.** An identity (Ghost ID) publishes a `pq_key` record that binds its composite public key. The record
  is signed with the key it binds, which proves possession of both halves. Its Ed25519 half must equal the identity's
  existing key (`packages/protocol/src/pqKey.ts:18-31, 66-68`).
- **Downgrade rule.** After an identity has bound a post-quantum key, the origin log refuses classical-only claims
  from it, and readers classify such a claim as a downgrade. The rule is in `packages/protocol/src/origin.ts`; the
  log server that applies it is in the DRIVE369 monorepo, not in this snapshot.
- **Validator PQ key roster.** The secp256k1 address of each validator and of selected operating roles is bound to a new ML-DSA-65 key in a
  signed roster. Each row is signed by both keys (`fleet/chainPq.ts:17-58`; data `config/chain-pq-roster.json`, in the
  private audit pack).

**Guarantee.** A forger must break **both** ML-DSA-65 and Ed25519 to forge a composite signature. A break of one
algorithm alone is not enough. Both halves come from one identity seed, so the composite protects against an
algorithm break, not against theft of the seed (`packages/protocol/src/identity.ts:91-118`).

**Status.** Composite signatures on origin claims and key bindings: **Live** at the reference relay. Relay checkpoint
with a composite signature (`checkpointPq`): **Live**, but no reader requires it yet. Validator PQ
key roster: **Built · tested** (signed and verifiable; registration as an origin record pending). Detail:
[06-POST-QUANTUM-SIGNATURES.md](06-POST-QUANTUM-SIGNATURES.md).

> **What is still classical, stated plainly**
>
> - Every transaction on chain 6290369, every QBFT block seal and every validator vote is signed with
>   **secp256k1 ECDSA**. Besu 26.11.0 has no post-quantum transaction type and no post-quantum seal.
> - Wallet-signed DAO actions (EIP-712) are secp256k1.
> - The post-quantum layer covers **origin records**, not the chain's own signatures.
>
> **The plan.** The validator PQ key roster binds the validators and the main writer and admin roles to ML-DSA-65 keys now, while secp256k1 is
> still unbroken. Once the roster is stamped in Bitcoin (pending), the date of that binding can be checked later. When a Besu release (or another EVM client) supports a
> post-quantum transaction or seal type, the switch follows the written procedure in `docs/ops/CHAIN-PQ-SWITCH.md`
> in the DRIVE369 monorepo, not in this snapshot (**Planned**: nothing in it is built or scheduled). Until then, Bitcoin anchoring (section 4) gives history a date
> that does not depend on any elliptic-curve key.

## 3 · Zero-knowledge checkpoints

**Problem.** A registry of approved contributions should be checkable by anyone, while the evaluators' individual
scores stay private and a single evaluator cannot approve an entry alone.

**How it works.**

- Three evaluators hold Pasta-curve Schnorr keys. Their public keys are committed in a `committeeHash`.
- For each entry, at least 2 of the 3 evaluators sign `(domain, chain id, committeeHash, index, entryHash, score,
  level)`. The index is the entry's position in the registry, so one signature folds once and only at its own place. The
  score is a private witness of the proof.
- A recursive SNARK (o1js 2.15.0: Pickles recursion over the Pasta curves, Poseidon hashing) folds every entry into
  one constant-size proof of the whole registry (`src/components/zk/RegistryV2Program.ts:60-142`).
- An anchor contract orders the checkpoints, requires 2-of-3 committee ECDSA signatures and two publisher
  endorsements, and stores the proof's hash (`packages/contracts/contracts/RegistryAnchorV3.sol`, `publish`). The first
  version, `RegistryAnchor`, pins the previous circuit; it never anchored a checkpoint.
- Anyone holding the pinned verification key can verify the proof. A light client compares the anchor's pins and
  fetches the proof by its hash (`src/components/zk/anchorClient.ts`).

**Guarantee.** A valid proof states: there is a sequence of `count` entries, starting from an empty registry, that
folds to `head`; each entry was signed by at least 2 of the 3 committed keys with a score in [85, 100]; and each
entry's level is within the stated bounds; and each signature was made for that position, committee and chain. It does
not reveal the scores. Some properties are checked outside the circuit by the tooling (for example, that an entry names
an Adopted proposal). They are listed in
[05-ZK-CHECKPOINTS.md](05-ZK-CHECKPOINTS.md#what-the-circuit-does-not-prove-checked-off-circuit).

**Status: Built · tested.** 0 checkpoints exist. `RegistryAnchorV3` is deployed since 2026-12-24; the first
checkpoint is published after the first DAO proposal is adopted. A second circuit, the reward batch, proves proportional payout from a committed
eligible set; it is **Built · tested** with no on-chain component.

## 4 · Bitcoin anchoring via OpenTimestamps

**Problem.** A signature-based history can be rewritten by whoever holds the signing keys, or by anyone who can forge
those keys later.

**How it works.** Every hour a job writes the exact statement
`drive369 block\nchain 6290369\nnumber <n>\nhash 0x<64 hex>\n` for the newest block and stamps it with the reference
OpenTimestamps client (`fleet/origin-ots.sh:27-30, 74-102`). The public calendars receive only a salted digest. They
aggregate many digests into Bitcoin transactions. Origin-log checkpoints are stamped the same way. The explorer
checks each statement against the chain, evaluates the proof and compares its result with the Bitcoin block header
(`deploy/explorer/chain.mjs:289-440`).

**Guarantee.** A stamp of block N, verified with `ots verify` against a Bitcoin node the verifier trusts, proves that
the hash of block N, and through parent hashes every block before it, existed no later than the attested Bitcoin
block. This rests on SHA-256, Keccak-256 (the block hash) and Bitcoin's proof of work, not on secp256k1 or Ed25519. Any later rewrite of blocks up
to N, by anyone, becomes **detectable** by whoever holds the statement and its proof.

It does not prevent a rewrite, it does not cover blocks after the newest attested stamp (a window of several hours),
and it says nothing about whether transactions were valid.

**Status: Live**: stamping, the explorer's statement checks and, since 2026-12-20, its check of each attestation against
Bitcoin block headers (`packages/protocol/src/ots.ts`). Detail:
[07-BITCOIN-ANCHORING.md](07-BITCOIN-ANCHORING.md).

## 5 · Smart contracts

**Problem.** Credits, governance and anchoring need rules that no single service can quietly change.

**How it works.** Solidity 0.8.28 contracts, OpenZeppelin 5.6.1, no proxies, no `delegatecall`, no `selfdestruct`
(the Safe that owns the registry timelock is third-party code and is a proxy).
A new version is a new contract plus a migration. Every privileged role is a named address with listed powers; some
changes are time-locked.

| Contract | Purpose | Status |
|---|---|---|
| `AgencyCreditsV2` | Prepaid, non-transferable service credits; daily issue ceiling, hourly meter cap, guardian pause, time-locked role changes | **Live** |
| `Voice369` | Non-transferable governance weight with timestamp checkpoints | **Live** |
| `VoiceMinterV2` | Rules for issuing governance weight, with daily caps and budgets | **Live** |
| `KernelBoardV5` | DAO proposals: AI reviewer gate, steward, two voting houses (one-address-one-vote and weight-based) | **Live** |
| `RegistryAnchor` | Orders ZK registry checkpoints (section 3) | **Built · tested**, deployed, 0 checkpoints |
| `RegistryAnchorV3`, `RegistryTimelock` | The anchor for the current circuit, administered through a public 72 h delay | Deployed 2026-12-24, 0 checkpoints |
| `AgencyCreditsV3`, `VoiceMinterV3`, `KernelBoardV6` | Successors with movable administration and tighter limits (see [below](#successor-contracts)) | **Built · tested**, not deployed |
| `EpochLeaves` | Write-gateway sink: emits `Leaf` events from admitted writers | **Built · tested**, not deployed |
| `EpochAnchor` | Epoch root anchoring with block continuity and delayed corrections | **Built · tested**, not deployed |

**Guarantee.** The powers of each role are exactly those in [04-CONTRACTS.md](04-CONTRACTS.md); the audit is asked to
confirm that no path exceeds them. Signed user actions (EIP-712) are bound to one contract, one chain id and
one nonce. A registry checkpoint signature has no nonce: it is bound to its exact head, count and base, which the anchor accepts once.

## 6 · Write gateway and signed leaf requests

**Problem.** Giving every device or agent its own allowlisted key does not scale, and Besu has no per-transaction gas
cap.

**How it works.** A user identity (Ghost ID) signs a *leaf request* with Ed25519. The leaf commits to a salted hash of
the content, never the content (`packages/protocol/src/leafRequest.ts:85-131`):

```
inner = keccak256(salt ‖ payloadHash)
leaf  = keccak256(abi.encode(keccak256("drive369/leaf"), 1, chainId, epochLeaves, kind, ghostIdKey, inner, at, nonce))
```

The gateway checks, in order: shape, the writer's role and permitted kinds, the signature, clock skew, replay, and
hourly and daily quotas per identity (set by its role) and a limit per IP address (`fleet/leaf-gateway-core.ts:6-7, 35-40`). It then submits the leaf to `EpochLeaves`
with its own single allowlisted key. The chain shows the leaf, its kind and the gateway's address; neither the identity nor the content.

**Guarantee.** The gateway cannot produce a valid *signed request* for an identity. The chain does not check that signature:
`EpochLeaves` checks only that the sender is an admitted writer, the kind and the batch size, and the leaf on chain is a
bare hash. So a leaf counts as an identity's statement only together with the signed request, which anyone can check
against it. The gateway is trusted for availability: it can refuse or delay a request. A user keeps the request and the salt as proof of what was signed; the transaction that
carried the leaf shows when it was written. Design:
`docs/ledger/WRITE-GATEWAY.md`.

**Status: Built · tested**, not deployed on chain 6290369.

## Successor contracts

<!-- UPDATE-AFTER-DEPLOY: replace with addresses and statuses. -->

The code and tests of these changes are in this snapshot. `RegistryAnchorV3` and `RegistryTimelock` were deployed on
2026-12-24 ([10](10-DEPLOYMENTS.md)); the others are not on chain 6290369. Those are under final review, so small fixes may still land before the code freeze.

| Item | Change | Why |
|---|---|---|
| `RegistryAnchorV3` + `RegistryTimelock` | Built for the Shanghai EVM target (the first anchor was built with the repository default, `cancun`); its admin is a timelock with a 72 h minimum delay behind a Safe (one signer at first, so the delay, not the Safe, is the protection until signers are added); every change of signers, publishers or thresholds voids pending endorsements | Match the chain's fork level exactly; put a public delay before any change to signers, publishers or thresholds |
| Registry circuit | The entry's position, the committee hash and the chain id are inside the signed message, so the circuit itself refuses an entry signature folded twice, out of order or into another committee's registry | Move checks that were off-circuit into the proof |
| `VoiceMinterV3`, `KernelBoardV6` | Admin and governance move by a two-step handover, meant for the timelock; total and daily ceilings on mirrored Voice, a daily ceiling on joins; a steward brake; node status read as it stood before a vote opened | Successors to the Live V2 / V5 contracts, whose admin cannot be moved |
| `AgencyCreditsV3` + `RetiredRole`, `RetiredGuardian` | Separate issuer and guardian pauses; a daily cap on `revoke`; contracts that take over and retire the old versions' roles | Successor to the Live V2 contract |

The new registry circuit has a new verification key, so it is used only with the new anchor. The key pinned in this
snapshot (`src/components/zk/registry-v2-vk.json`) equals the `vkHash` of `RegistryAnchorV3` and **not** that of the first
`RegistryAnchor`. That is expected: see [05](05-ZK-CHECKPOINTS.md#2-pinned-verification-keys).

Deployed on 2026-12-20: the explorer's OpenTimestamps check against Bitcoin block headers (section 4).
