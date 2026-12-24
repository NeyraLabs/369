# 03 · Consensus and configuration

The chain runs the unmodified Hyperledger Besu 26.11.0 client ([01](01-WHAT-WE-BUILT.md#0--the-client-is-stock-and-anyone-can-check-it)).
This chapter lists every configuration choice we made for it and what follows from it.

## 1. Genesis

The genesis file is [`network/genesis.json`](../network/genesis.json).

| Item | Value |
|---|---|
| sha256 of the genesis file | `90932697f884a587107899a89d1ef3b53a1474f1e12c985217b4208b76863689` |
| Block 0 hash | `0x0aebecc46836ef5cfab528587fa38987b679556e6ad81162dcbdcc642e12aa5b` |

| Parameter | Value | Rationale |
|---|---|---|
| `chainId` | 6290369 | Unique; not used by any public chain. Every signed message in our contracts is bound to it |
| `berlinBlock`, `londonBlock` | 0 | EIP-1559 header format from block 0 |
| `shanghaiTime` | 0 | Fork level of the chain; `PUSH0` available |
| `cancunTime`, `pragueTime` | absent | Not activated. Every contract for this chain is compiled for `shanghai` by override (`packages/contracts/hardhat.config.ts:18-40`), except the first `RegistryAnchor`, which uses the repository default `cancun` (`:16`), as does `EpochAnchor` (not deployed, designed for Base). The replacement, `RegistryAnchorV3`, is built for `shanghai` |
| `zeroBaseFee` | true | Base fee stays 0: no native coin; writes cost nothing for allowlisted accounts |
| `qbft.blockperiodseconds` | 2 | Block time |
| `qbft.requesttimeoutseconds` | 4 | Round timeout; Besu doubles it on each successive round change |
| `qbft.epochlength` | 30000 (about 16.7 h at 2 s) | Pending validator votes are discarded at each epoch boundary |
| `gasLimit` | `0x1fffffffffffff` | Genesis value; the limit in force is set by the proposers (section 6) |
| `alloc` | empty | No pre-funded accounts, no validator contract |
| `extraData` | RLP: vanity, validator list, no vote, round 0, no seals | Header-based QBFT validator set (no validator contract) |
| `mixHash` | `0x6374…6365` | The QBFT identifier Besu requires |

## 2. Node configuration

The reference validator configuration is
[`network/config.validator.example.toml`](../network/config.validator.example.toml) (paths and addresses are
placeholders).

| Setting | Value | Purpose |
|---|---|---|
| `discovery-enabled` | false | Peers come only from configuration and the node allowlist |
| `rpc-http-host` | `127.0.0.1` | Validator RPC listens on loopback only |
| `rpc-http-api` | `ETH,NET,WEB3,PERM,QBFT` | No `ADMIN`, `TXPOOL` or `DEBUG` |
| `rpc-http-authentication-enabled` | true; RS256 JWT; public-key file | Every RPC call needs a signed token |
| `host-allowlist` | `localhost`, `127.0.0.1` | |
| `permissions-nodes-config-file-enabled`, `permissions-accounts-config-file-enabled` | true | Local-file permissioning (section 4) |
| `min-gas-price` | 0 | Zero-price transactions accepted |
| `target-gas-limit` | 30000000 | Proposer target for the block gas limit (section 6) |
| `metrics-host` | `127.0.0.1` | Metrics on loopback only |

## 3. QBFT: fault tolerance and finality

QBFT is a Byzantine-fault-tolerant consensus protocol. With n validators:

- A block needs **q = ⌈2n/3⌉** commit seals.
- The protocol tolerates **f = ⌊(n − 1)/3⌋** Byzantine validators (n ≥ 3f + 1).
- Any two quorums share at least **2q − n** validators. Two conflicting final blocks at one height would need every
  validator in that overlap to sign both.
- Adding or removing a validator needs more than half of the current validators to vote for it in block headers
  (`qbft_proposeValidatorVote`). There is no validator contract.

| n | q | May be offline (n − q) | f | Overlap 2q − n |
|---|---|---|---|---|
| 4 | 3 | 1 | 1 | 2 |
| 5 | 4 | 1 | 1 | 3 |
| 6 | 4 | 2 | 1 | 2 |
| 7 | 5 | 2 | 2 | 3 |

**Finality.** A sealed block is final. Honest nodes never reorganise it.

**Liveness.** If fewer than q validators can reach each other, the chain stops producing blocks. It does not fork.
Production resumes when a quorum is reachable again.

**Changing the set.** A validator is added or removed when more than half of the current validators vote for it in the blocks
they propose. A lost or stolen validator key is handled this way: a new key is voted in and the old one out.

**Losing the quorum.** If ⌈2n/3⌉ validators cannot be restored, no block and therefore no vote is possible. The chain
resumes only when enough of the old keys return, or continues from a new genesis agreed outside the protocol.

**Round changes.** One proposer is chosen per round. If no block is sealed in time, the validators move to the next round and
another proposer (`requesttimeoutseconds` in `network/genesis.json`).

**Who runs the validators.** One organisation. The fault bound f therefore covers faults of single machines, not that
organisation acting as a whole.

**Genesis set and current set.** `network/genesis.json` lists the validators the chain started with. The current set is in
the header of every block.

The reference deployment runs a small permissioned validator set. Its size and operation are not part of this
technology audit.

## 4. Permissioning

- **Mechanism.** Besu local-file permissioning, with both a node allowlist (enodes allowed to connect) and an account
  allowlist (senders whose transactions a node admits).
- **Changes** are made through Besu's `perm_` RPC methods on the loopback validator RPC, which requires an
  authenticated token.
- **What is enforced where.**

  | Step | Rule | Enforced by |
  |---|---|---|
  | RPC call | Signed token that names the method group | The node |
  | Transaction enters a node's pool | Sender on that node's account allowlist | The node |
  | Block production | The proposer takes transactions from its own pool | The proposer |
  | Block import | Whether the sender allowlist is checked again is **not established** | Question below |
  | Contract call | Roles in each contract | The contract |

- **Contract creation.** Any allowlisted account can deploy contracts. There is no separate deployer list.
- **Question for the auditors.** Local permissioning decides what a node admits to its pool and includes in blocks it
  proposes. Whether Besu 26.11 re-checks the account allowlist when importing a block proposed by another validator is
  something we ask the auditors to confirm ([08](08-THREAT-MODEL.md)).
- **Write gateway** (**Built · tested**): lets many user identities write through one allowlisted key with
  per-identity quotas, instead of one allowlisted key per writer ([01](01-WHAT-WE-BUILT.md#6--write-gateway-and-signed-leaf-requests)).

## 5. RPC model

| Surface | Methods | Authentication |
|---|---|---|
| Validator RPC (loopback) | `ETH,NET,WEB3,PERM,QBFT` | RS256 JWT |
| Non-validator RPC for services | `ETH,NET,WEB3` | RS256 JWT |
| Public read RPC (explorer) | A fixed list of read methods; no sending method (`deploy/explorer/chain.mjs:475`) | None; size, gas and rate caps (`chain.mjs:475-494`) |
| p2p | devp2p | Node allowlist |

The public read RPC is the read-only boundary. The account allowlist is the write gate.

## 6. Gas model

- Zero gas price (`min-gas-price=0`, `zeroBaseFee: true`), no native coin, no balances needed.
- The block gas limit in force is **30,000,000**, reached through `target-gas-limit` on the validators. It is a
  proposer preference, not a consensus rule: each proposer moves the limit by at most parent/1024 toward its target,
  and validators check only that bound (the standard Ethereum gas-limit adjustment rule).
- Limits on writing: each node's account allowlist (local configuration) and the block gas limit (consensus). Besu has no per-transaction gas cap.
- Public read limits: `eth_call` gas default and cap 5,000,000; `eth_getLogs` at most 5,000 blocks and 2,000 results
  (`deploy/explorer/chain.mjs:475-494`).

## 7. Fork level

Shanghai at genesis. Cancun and Prague are not activated. A fork activation is a genesis-time change (`cancunTime`,
`pragueTime`) applied by every node; it changes the genesis file, not block 0.
