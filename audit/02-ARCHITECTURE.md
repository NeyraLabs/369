# 02 · Architecture

This chapter shows the **logical** architecture: the software components and how data moves between them. It does not
describe how many machines run them or where. The components are software in this repository, the stock Besu client,
or, where the table says so, services in the DRIVE369 monorepo.

## 1. Layers

```mermaid
flowchart TB
  subgraph Clients["Client layer"]
    APP[Apps and wallets<br/>sign with Ghost ID or EVM key]
    EVAL[Evaluator kit<br/>scripts/registry-evaluator]
    EXP[Explorer and light client<br/>read-only verification]
  end

  subgraph Services["Service layer (our software)"]
    LOG[Proof of Origin log<br/>composite PQ signatures]
    GW[Relayers and write gateway<br/>check user signature, submit]
    PROV[ZK prover<br/>scripts/registry-batch.ts]
    PUB[ZK publishers<br/>registry-publish.ts]
    OTS[OpenTimestamps job<br/>fleet/origin-ots.sh]
  end

  subgraph Chain["Chain 6290369 (stock Besu 26.11.0)"]
    PERM[Permissioning<br/>node + account allowlists]
    QBFT[QBFT consensus<br/>2 s blocks, final when sealed]
    EVM[EVM, Shanghai, gas price zero]
    C[Contracts<br/>Credits, Voice, KernelBoard,<br/>RegistryAnchor, EpochLeaves]
  end

  subgraph External["Public external systems"]
    CAL[OpenTimestamps calendars]
    BTC[(Bitcoin)]
  end

  APP --> LOG
  APP --> GW
  GW --> PERM --> QBFT --> EVM --> C
  LOG -- checkpoint head --> GW
  EVAL --> PROV --> PUB --> C
  OTS -- salted digest --> CAL --> BTC
  OTS -- reads latest block --> EVM
  EXP -- reads --> C
  EXP -- checks stamps --> OTS
```

| Layer | Components | Code | Status |
|---|---|---|---|
| Client | Ghost ID signing (Ed25519, composite ML-DSA-65 + Ed25519); EIP-712 wallet signing; evaluator kit; explorer and light client | `packages/protocol/src/`, `scripts/registry-evaluator/`, `src/components/zk/anchorClient.ts`, `deploy/explorer/chain.mjs` | Live / Built · tested |
| Service | Proof of Origin log; relayers; write gateway; ZK prover and publishers; OpenTimestamps job | Log: DRIVE369 monorepo, not in this snapshot. Others: `fleet/leaf-gateway-core.ts`, `scripts/registry-batch.ts`, `packages/contracts/scripts/registry-publish.ts`, `fleet/origin-ots.sh` | See each section |
| Consensus | QBFT in stock Besu | `network/genesis.json` | Live |
| Permissioning | Besu local-file node and account allowlists | `network/config.validator.example.toml:16-19` | Live |
| Contracts | Solidity contracts on chain 6290369 | `packages/contracts/contracts/` | See [04](04-CONTRACTS.md) |
| External | OpenTimestamps calendars, Bitcoin | Reference `opentimestamps-client` | Live |

## 2. Trust boundaries

| Boundary | What crosses it | What enforces it |
|---|---|---|
| User → service | Signed requests (Ghost ID Ed25519 or composite; EIP-712) | The service verifies the user's signature before acting |
| Service → chain | Transactions from an allowlisted secp256k1 account | Besu account allowlist; gas price zero |
| Node → node | Blocks, votes, transactions (devp2p) | Besu node allowlist; peer discovery disabled |
| Internet → chain (read) | Read-only RPC calls | A fixed list of read methods with size and gas caps; no sending method (`deploy/explorer/chain.mjs:475-494`) |
| Chain → Bitcoin | A salted digest of a statement about a block hash | OpenTimestamps; no key involved |

End users' writes reach the chain through a relayer or the write gateway, which checks the user's signature and submits
with its own allowlisted key. Only an allowlisted account can call a contract directly.

## 3. Flow: a write

```mermaid
sequenceDiagram
  participant U as User (Ghost ID or wallet)
  participant S as Relayer / write gateway
  participant N as Besu node
  participant V as Validators (QBFT)
  U->>S: signed request
  S->>S: verify signature, role, quota, replay
  S->>N: transaction (gas price zero) from allowlisted key
  N->>N: admit to pool only if sender is allowlisted
  N->>V: gossip
  V->>V: proposer includes it, ⌈2n/3⌉ commit seals
  V-->>U: block final once sealed (no reorg)
```

## 4. Flow: an origin record with post-quantum signatures

```mermaid
flowchart LR
  A[Ghost ID signs origin_claim<br/>v2 envelope: ML-DSA-65 + Ed25519] --> B[Proof of Origin log<br/>hash-chained, append-only]
  K[pq_key binding<br/>first binding wins] --> B
  B -- refuses classical-only claim<br/>after a binding --> X[downgrade refused]
  B --> C[Relay checkpoint of log head<br/>Ed25519 + composite checkpointPq]
  C --> D[Checkpoint head in a<br/>transaction on 6290369]
  C --> E[OpenTimestamps stamp of<br/>count + head, hourly]
  E --> F[(Bitcoin)]
```

1. The Ghost ID signs an `origin_claim`. With a bound post-quantum key it uses the v2 envelope and the composite key
   (`packages/protocol/src/signed.ts:121-165`).
2. The log appends it. After a `pq_key` binding (`packages/protocol/src/pqKey.ts`), classical-only claims from that
   identity are refused.
3. The relay signs a checkpoint of the log head.
4. The checkpoint head is written on chain 6290369 and stamped with OpenTimestamps
   (`ghostdrive origin checkpoint\ncount <n>\nhead <64 hex>\n`).

Detail: [06-POST-QUANTUM-SIGNATURES.md](06-POST-QUANTUM-SIGNATURES.md).

## 5. Flow: a zero-knowledge checkpoint

```mermaid
flowchart LR
  P[KernelBoardV5 proposal<br/>Adopted] --> M[Public manifest<br/>config/registry/manifest.json]
  M --> E1[Evaluators sign entry<br/>Pasta Schnorr, private score]
  E1 --> PR[Prover: fold entries<br/>recursive SNARK]
  PR --> E2[Evaluators sign checkpoint<br/>EIP-712, 2 of 3]
  E2 --> PU[Two publishers verify SNARK<br/>against pinned VK]
  PU --> RA[RegistryAnchorV3.publish<br/>append-only on 6290369<br/>0 checkpoints yet]
  RA --> LC[Explorer / light client<br/>pins, continuity, proof by hash]
```

1. A KernelBoardV5 proposal is Adopted.
2. The proposal is added to the public manifest (one entry today, proposal 4), which fixes its position.
3. Each evaluator runs `scripts/registry-evaluator/evaluator.mjs sign-entry`: it reads the proposal from the chain,
   computes the entry hash and signs `(0x3690004, 6290369, committeeHash, index, entryHash, score, level)`, where
   `index` is the position in the manifest. The signature reveals the score, so the signatures are kept private.
4. The prover (`scripts/registry-batch.ts`) checks the committee, the anchor's pinned VK hash, each proposal on chain
   and the pinned VK, then folds new entries into the recursive proof.
5. Evaluators sign `Checkpoint(head, count, baseHead, baseCount, proofHash)` (EIP-712, chain 6290369, this anchor).
6. Each publisher (`packages/contracts/scripts/registry-publish.ts`) verifies the SNARK, checks the manifest fold and
   `minLevel == 2`, and calls the anchor's `publish`.
7. The anchor appends the checkpoint once two distinct publishers endorse the same arguments with at least two valid
   committee signatures.
8. Readers compare the anchor's pins and fetch the proof by its hash.

Detail: [05-ZK-CHECKPOINTS.md](05-ZK-CHECKPOINTS.md).

## 6. Flow: a Bitcoin stamp of a block hash

```mermaid
sequenceDiagram
  participant J as OTS job (fleet/origin-ots.sh)
  participant N as Besu node (RPC)
  participant C as OTS calendars
  participant B as Bitcoin
  participant X as Explorer
  J->>N: eth_chainId, latest block
  J->>J: assert chain id, write statement
  J->>C: salted digest (ots stamp)
  C->>B: aggregated commitment in a Bitcoin transaction
  J->>C: ots upgrade (later rounds)
  C-->>J: proof with Bitcoin block attestation
  X->>X: statement byte-exact, proof digest = SHA-256(statement), hash = own node's block hash
  X->>B: block header (two public sources)
  X->>X: proof operations give the header's merkle root
```

Independent verification: anyone can fetch the statement and its `.ots` proof and run `ots verify` against their own
Bitcoin node. Detail: [07-BITCOIN-ANCHORING.md](07-BITCOIN-ANCHORING.md).

## 7. Two things called "checkpoint"

| Name | What | ZK | Status |
|---|---|---|---|
| Origin-log checkpoint | Signed head of the Proof of Origin log, written on chain and stamped in Bitcoin | No | Live |
| Registry ZK checkpoint | Recursive o1js proof, ordered by the anchor's `publish` | Yes | Built · tested, 0 checkpoints |

An earlier mechanism wrote block hashes into Base Sepolia calldata. It was discontinued on 2026-11-14 and is not part
of this audit.
