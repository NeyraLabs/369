# 07 · Bitcoin anchoring (OpenTimestamps)

Drive 369 uses **OpenTimestamps anchoring of block hashes** (and of Proof of Origin log checkpoints). It does
not use Bitcoin for consensus, and nothing on chain depends on Bitcoin.

| Item | Status |
|---|---|
| Hourly OpenTimestamps stamp of the newest block hash | **Live** since 2026-12-07 (per project docs) |
| Hourly OpenTimestamps stamp of the origin log checkpoint | **Live** since early December 2026 (per project docs) |
| Explorer: statement and proof structure checks | **Live** |
| Explorer: automatic check of each Bitcoin attestation against Bitcoin block headers (`packages/protocol/src/ots.ts`) | **Live** since 2026-12-20 |
| Append-only stamp index and an off-host mirror of the stamps (`fleet/ots-mirror.mjs`) | **Live** since 2026-12-20 |
| The same check in the CLI | **Planned** |

## 1. Statements stamped

The stamp commits to the exact bytes of a statement file.

| Mode | Statement (exact bytes) | Job |
|---|---|---|
| block | `drive369 block\nchain 6290369\nnumber <n>\nhash 0x<64 hex>\n` | `fleet/origin-ots.sh block`, hourly timer |
| origin | `ghostdrive origin checkpoint\ncount <n>\nhead <64 hex>\n` | `fleet/origin-ots.sh`, hourly timer |

Format reference: `fleet/origin-ots.sh:27-30`; the explorer parses the block statement byte-exact
(`deploy/explorer/chain.mjs:300-305`; verdict `:320-433`).

## 2. Cadence and procedure

- Both timers: `OnUnitActiveSec=1h`, `RandomizedDelaySec=5min`. Each round stamps at most one new statement.
- Block mode reads `eth_chainId` and the `latest` block from the RPC in `CHAIN_RPC` (by default the explorer's read-only RPC, `fleet/origin-ots.sh:7-8, 39`) and asserts the chain id
  (`fleet/origin-ots.sh:74-90`). A failed stamp is tried three times, 30 s apart; then the statement is discarded and the next round stamps a newer block
  (`:92-93`).
- The reference `opentimestamps-client` is used (`ots stamp`, `ots upgrade`). The public calendars receive a salted
  digest, not the statement.
- Each round runs `ots upgrade` on pending proofs; when the upgrade succeeds the proof carries a Bitcoin block
  attestation supplied by a calendar (`:97-102`).

## 3. How to verify a stamp

The explorer serves each block statement and its `.ots` proof; the relay serves those of the origin log's checkpoints. Independent verification:

```sh
# fetch <n>.txt and <n>.txt.ots from the explorer, then check the statement against the chain:
#   eth_getBlockByNumber(<n>).hash must equal the "hash" line of <n>.txt
ots verify <n>.txt.ots      # needs <n>.txt beside it and access to a Bitcoin node you trust
```

`ots verify` evaluates the proof's operations from SHA-256 of the statement to the attested commitment and checks it
against the Bitcoin block header's merkle root, using the verifier's own Bitcoin node.

What the explorer checks (`deploy/explorer/chain.mjs:289-349`, `packages/protocol/src/ots.ts`):

- the statement parses byte-exact, its number equals the file name and its chain id equals the chain's;
- the proof's file digest equals SHA-256 of the statement;
- the stamped hash equals the explorer's own node's block hash at that height;
- every operation in the proof is evaluated from that digest to the attested commitment;
- the commitment equals the merkle root in the Bitcoin block header at the attested height. The header comes from two
  independent public sources that must agree, and its proof of work and difficulty are checked.

Only a stamp that passes all of these is shown as attested; a header that cannot be fetched yet claims nothing. The
result for each stamp is at `/api/bitcoin` on the explorer.

This is a convenience check: it trusts two public header sources, checks difficulty against pinned reference periods and
bounds, and does not follow Bitcoin's full chain of headers. The
independent check remains `ots verify` against your own Bitcoin node.

## 4. Guarantee

A stamp of block N that has been verified with `ots verify` against a trusted Bitcoin node proves: the block hash of
N on chain 6290369, and through parent hashes the whole chain prefix up to N, existed before the
attested Bitcoin block was mined. That block's own time is set by its miner within Bitcoin's rules, so read it as accurate to about
two hours, not to the second. This rests on SHA-256, Bitcoin's proof of work and, for the step from block N to earlier blocks, on Keccak-256. It does not rest on secp256k1 or Ed25519,
so it remains meaningful if those are broken later.

It makes the following detectable, by anyone who holds the statement and proof and compares them with the chain they
are shown:

- a later rewrite of blocks ≤ N, by any party, including holders of validator keys;
- backdating: a chain built later cannot obtain an earlier Bitcoin attestation.

The same holds for origin checkpoints and the log prefix up to `count`, which includes `pq_key` bindings. The stamping job
takes `count` and `head` as the log reports them; that they match the log's entries is shown by recomputing the hash chain.

## 5. Non-guarantees

- **Not prevention.** A stamp makes a rewrite detectable; it does not stop one. Honest nodes do not reorg finalized
  QBFT blocks, but a new or resyncing node could be served a different chain, and a stamp check, or a block hash
  kept independently, is what reveals that.
- **Uncovered window.** Blocks after the newest attested stamp are not covered: the hourly interval, calendar
  aggregation and Bitcoin confirmation add up to several hours (thousands of 2-second blocks).
- **Not uniqueness.** A stamp proves that a block hash existed by a time, not that no other block existed at that
  height. Anyone can stamp anything.
- **Not content.** It says nothing about the validity, correctness or censorship of transactions.
- **Pending stamps** rest on the calendars until upgraded.
- **Availability.** The guarantee is only as good as the availability of the statements and proofs. They are
  produced by one stamping job, published by the explorer and the relay, and copied to a second host by an append-only mirror, all run
  by the project. Anyone who wants an independent guarantee should keep their own copies.

## 6. Earlier Base checkpoints

Block-hash checkpoints written to Base Sepolia calldata every 600 s were stopped on 2026-11-14. They are not part of
this scope and are not a Bitcoin mechanism.
