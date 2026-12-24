# DRIVE 369 Network: epoch anchors on Base (A1 design)

Status: design for the owner's yes (plan task A1, due 25.11.2026). It covers the epoch, the leaf, the tree, what goes
to Base, how anyone verifies a proof without us, and what happens when something fails. Plan tasks A2 to A6 build it;
A7 (escrow and mining contracts that accept epoch results) waits for the external audit.

## What it proves, and what it does not

An epoch anchor proves that an operation recorded on DRIVE 369 Network was in that epoch's list, and that the list has
not changed since the Base block that anchored it. The Base block time is the only proven time: 369 block timestamps
come from the validators' clocks and are not proven by anything outside the network.

It does not prove that a file is stored, that work was done well, or that an operation was right. Those are checked by
their own mechanisms: drand-challenged storage proofs and retrieval probes, evaluator signatures. An anchor fixes their
outcome so it cannot be rewritten later.

**The trust boundary.** What Base alone proves: the leaf is in the epoch's record in force, and if that record was ever
replaced there is a `CorrectionProposed` at least 24 hours before the `CorrectionApplied`, with a reason hash, and
`correctedAt` says when. Corrected records are computed by the epoch service and signed by the governance Safe, so "the
publisher cannot correct" means it cannot correct alone. A verifier therefore always shows whether a record was
corrected and whether a correction is pending.

**What a leaf proves about its writer.** `EpochLeaves` takes leaves only from writers its governance admitted, and only
of the kinds each was admitted for (G3, 16.11.2026): an allowlisted key that is not a writer, such as a relay or meter
key, cannot emit a `Leaf` there. A leaf proves that this writer committed to this commitment. A consumer trusts a type
only from the writers it names: `0x04` storage proof outcomes only from the escrow or oracle address, admitted for
`0x04` alone; `0x01` to `0x03` as the writer's own statement. The write gateway (WRITE-GATEWAY.md) is one writer for
many people, so for its leaves `writer` says only "through the gateway"; who asked is inside the commitment, proven by
their Ghost ID signature in their own proof bundle. Another `EpochLeaves` deployed by an allowlisted account emits
look-alike events, so the epoch service reads `Leaf` events only from the canonical `EpochLeaves` address, and the
epoch file header carries it.

## Leaves

A leaf is built only from data that is on 369, so anyone with the 369 history rebuilds every epoch's tree exactly.

```
leaf = keccak256(bytes.concat(keccak256(abi.encode(
  uint8   treeVersion,   // 1
  uint8   type,          // table below
  address writer,        // msg.sender of EpochLeaves.submit, or tx.from for a seal or an origin anchor
  bytes32 commitment,    // what the writer committed to (below)
  uint64  block,         // 369 block number
  bytes32 txHash,        // 369 transaction hash
  uint32  logIndex       // the Leaf event's log index in that block (0 for seals and anchors)
))))
```

This is the OpenZeppelin `StandardMerkleTree` leaf for those seven types: the double hash keeps a leaf from ever
equalling an inner node.

**Commitment and salt.** A writer that wants its content private commits to `keccak256(salt ‖ payloadHash)`, with a
32-byte random salt it keeps and never sends to the chain. The proof shows the commitment is in the epoch; revealing
the salt and the payload proves what the commitment was. Without the salt, a low-entropy payload cannot be guessed
from the chain.

**Binding.** `writer` binds a leaf to who submitted it; a later contract that pays or credits by epoch results (A7)
needs that. `txHash` and `logIndex` make every leaf unique, even when one transaction submits the same commitment
twice. The writer knows its commitment before it sends the transaction; the proof API resolves a commitment to
(transaction, log index, epoch) once the block is in, so no proof id is needed in advance.

| type | Source | Commitment |
|---|---|---|
| `0x01` | Drive notary (A6) | `keccak256(salt ‖ sha256(file))` |
| `0x02` | Agent action log (A6) | `keccak256(salt ‖ hash of the signed log entry)` |
| `0x03` | Resource receipt (A6) | `keccak256(salt ‖ hash of the signed receipt)` |
| `0x04` | Storage proof outcome | `keccak256(abi.encode(dealId, epoch, passed, proofHash))`, public |
| `0x10` | Vault seal (existing transaction, writer unchanged) | `keccak256(calldata)` |
| `0x11` | Proof of Origin anchor (existing transaction) | `keccak256(calldata)` |

New sources write through one 369 contract, `EpochLeaves.submit(uint8 type, bytes32[] commitments)`, which emits one
`Leaf(type, writer, commitment)` event per commitment. Gas is zero on 369, so the contract caps the array (256 per call).
Every `Leaf` of an epoch's blocks is in that epoch's tree: no leaf is ever deferred to a later epoch (its block would
then lie outside that epoch's range) and none is dropped, so the tree stays a pure function of the 369 history. The
writer list on `EpochLeaves` and the gateway's quotas are the spam control; a writer with more than 100,000 leaves in
one epoch raises an alert, and the
streaming build handles millions. Seals and origin anchors are read from their existing transactions, so their writers
do not change.

## The tree

The OpenZeppelin `StandardMerkleTree` rule: leaves sorted, inner node = `keccak256` of the two children in ascending
order. The QA `NotaryBatches` contract uses the same pair rule. That gives two things: `MerkleProof.verify` checks a
proof on Base, and anyone can verify with the published OpenZeppelin library instead of our code.

This is a different tree from `packages/protocol/src/merkle.ts` (sha256, domain-tagged, used for consent sets and
admitted batches), and they are not mixed. A proof is only valid against a root that `EpochAnchor` published. A
`NotaryBatches` root is not accepted even though its hashing is the same, and `treeVersion` is part of every leaf and
of every publish event, so a later scheme change shows on Base.

**Test vectors:** `docs/ledger/epoch-anchor-vectors.json`, five leaves with root and proofs plus a one-leaf tree. They
were generated with `@openzeppelin/merkle-tree` 1.0.8 and checked again with a separate implementation (viem keccak and
`abi.encode`, with our own path fold). A third party can write a verifier from this document and the vectors alone. CI
builds the trees with our code and must reproduce the vectors.

## Epochs

- Length: **10 minutes.** Epoch `e` holds the leaves of every 369 block whose timestamp is in `[e·600, (e+1)·600)`.
  This is the same rhythm as today's Base checkpoint, which the epoch anchor replaces once it runs (one service, one
  contract): "anchored within 10 minutes" is the promise.
- Besu block timestamps strictly increase, so the epoch of a block never goes back. An epoch closes when a block with
  timestamp at or after its end exists; QBFT blocks are final, so a closed epoch never changes. With empty-block mode
  (one block a minute when idle, plan task L6) an epoch closes at most a minute late. A stopped chain stops publication;
  when it resumes, an epoch the stop covered entirely holds no block and is published with an empty range
  (`lastBlock = firstBlock − 1`, 0 leaves), so the stop itself is visible on Base.
- Block 0 (genesis) is in no epoch. The first epoch is the one of block 1 at the start, or the one the contract is
  deployed with. The first epoch is fixed at deployment (the constructor refuses one in the future); its start block
  can be corrected like any field. Catching up goes 36 epochs per transaction, so deploy with the current epoch, not
  one far in the past.
- About 52,600 epochs a year. Empty epochs are published too (root `0x0…0`, 0 leaves) so that continuity can be checked
  on Base alone.

## On Base: `EpochAnchor`

```
publish(uint64 epoch, bytes32 root, uint32 leafCount, uint64 firstBlock, uint64 lastBlock, bytes32 lastBlockHash,
        bytes32 fileHash)
publishMany(uint64 first, Record[] records)   // up to 36 consecutive epochs from `first` in one transaction, when behind
event Anchored(uint64 indexed epoch, uint8 treeVersion, bytes32 root, uint32 leafCount, uint64 firstBlock,
               uint64 lastBlock, bytes32 lastBlockHash, bytes32 fileHash)
recordOf(epoch)    // the record in force
anchoredAt(epoch), correctedAt(epoch)   // Base time of the first anchor and of the last applied correction (0: none)
verifyLeaf(epoch, type, writer, commitment, block, txHash, logIndex, proof)   // builds the leaf, then checks the proof
```

The contract enforces:
- `epoch == lastEpoch + 1` and `firstBlock == lastBlock of the previous epoch + 1`, so there are no gaps, no overlap and
  no rewrite. A duplicate transaction reverts harmlessly.
- An epoch is published only once it is over by Base's clock (its end at most 2 minutes ahead), so no key can anchor
  epochs ahead of time. The 2 minutes only bound how early an epoch can be anchored, never safety: if the 369 clock
  runs ahead, publication just waits. The epoch service gates on the latest Base block's timestamp, not its own clock,
  so it does not pay for `EpochNotOver` reverts.
- Only the publisher key may publish, and not while governance has paused publishing. Rotating it takes two steps (propose, then accept from the new key), and only
  the governance key may start a rotation.
- The 369 chain id and `treeVersion` are immutable in the contract. Leaves and records are bound to one chain by
  `txHash` (EIP-155 transactions) and `lastBlockHash`; the chain id is also in the epoch file header.

`lastBlockHash` is the 369 hash of the epoch's last block: like today's checkpoint, it fixes the whole 369 history up
to there, so a rewrite of 369 blocks shows against Base. `fileHash` is the sha256 of the epoch file (below).

**Corrections.** The publisher key cannot correct. Only the governance key (the owner's multisig) can propose a whole
corrected record for an epoch (`proposeCorrection(epoch, record, reasonHash)`): root, leaf count, block range, last
block hash and file hash. The `CorrectionProposed` event carries the whole proposed record, so a monitor reading
logs alone sees every field that would change. Until it is applied nothing changes. After a 24-hour timelock anyone
may apply it, within 7 days; after that it lapses and must be proposed again (`applyCorrection`, or
`applyCorrections` for up to 128 consecutive epochs at once, about 21 hours, so that a wrong `lastBlock` that shifted
every later epoch is repaired in one run). In the worst case (every field going from zero to non-zero) a run of 128
needs a gas limit of about 14.4 million, under the 16.7 million per-transaction cap (EIP-7825); that limit, not the
gas finally charged, is what must fit. The block ranges must stay one unbroken run across the corrected epochs and
their neighbours; for the newest epoch the next epoch then starts after its corrected last block. Governance can
cancel a correction before it is applied. A newer proposal for an epoch replaces the pending one without a
`CorrectionCancelled` event: the newest `CorrectionProposed` per epoch is the pending one. A lapsed proposal is still
returned by `pendingCorrection` until replaced or cancelled; it is applicable only while
`applicableAt <= now <= applicableAt + 7 days`. A zero root always goes with a leaf count of 0, and a leaf count of 0
always with a zero root.

Order of operations whenever a block range changes:
1. Pause publishing (`setPaused(true)`). Otherwise every new epoch appended meanwhile meets the old range and has to
   join the run.
2. Read `nextEpoch` after the pause, and propose corrected records from the wrong epoch through `nextEpoch - 1`. One
   proposal costs about 145,000 gas, so one Safe MultiSend transaction carries at most about 100 (90 to keep a margin);
   a run of 128 takes two,
   whose 24-hour clocks differ by minutes.
3. After 24 hours from the last proposal, apply them all with one `applyCorrections`.
4. Rotate the publisher key if it was in doubt, then resume (`setPaused(false)`).

A shift longer than 128 epochs (more than about 21 hours unnoticed, while monitoring alerts within one epoch) cannot be
repaired in this contract: no record known to be false is ever put in force, even for a day. Governance pauses this
contract for good and deploys a successor from the wrong epoch (the migration below). The original record stays in the `Anchored` event and the replacement is in
`CorrectionApplied`, which carries the superseded root and the reason hash; the reason text is published next to the
corrected epoch file. Verifiers use `recordOf`, or the newest of `Anchored` and `CorrectionApplied` for an epoch, and
show that it was corrected. Governance can also pause publishing (`setPaused`), for a publisher key it no longer
trusts or a bad service release, while it rotates the key or corrects records. A compromised publisher key therefore
cannot relabel history as a "correction", cannot anchor epochs ahead of time, and is stopped by a pause.

On-chain checks use `verifyLeaf`, which builds the leaf from its seven fields itself: a contract that took a leaf hash
from a caller could be handed an inner node of the tree or the root. An epoch with no leaves holds nothing. For an
epoch not yet anchored `verifyLeaf` reverts (`NotAnchored`) instead of returning false, so a consumer can tell "not
yet anchored" from "not in the tree"; a caller that wants a plain false checks `anchoredAt(epoch) != 0` first.

**Governance and migration.** Governance is immutable: a 2-of-3 Safe rotates its own owners, and a lost Safe or a
handover to the DAO means a new contract, which is also the upgrade story (the contract has no proxy). A successor is
deployed with `firstEpoch = old.nextEpoch` and `firstBlock = old.nextFirstBlock` (or, after a long shift, the wrong
epoch and its true first block), and the old contract stays paused for good. The verifier takes a list of (contract,
epoch range) pairs, and the old contract's range stops before the wrong epoch. The old contract cannot mark its
records from there on void: `recordOf` and `verifyLeaf` there still answer for them, with `correctedAt` 0. Only the
list says they are superseded, so the trust boundary above holds per contract, and an on-chain consumer (A7) must take
the contract address per epoch range from that list, never one fixed address. The deploy script takes the current
epoch from the latest Base block's time, not the 369 clock (the constructor refuses an epoch more than 2 minutes
ahead of Base), and asserts that `governance` has code. That script comes with the epoch service (A3).

## The epoch file and data availability

For every epoch the service writes a file:
- the 369 chain id, the canonical `EpochLeaves` address, `treeVersion`, epoch, block range and last block hash;
- the sorted leaves with all seven fields;
- the root.

Its sha256 goes into the `Anchored` event. The explorer serves it, and it is mirrored to at least one place we do not
operate: a public bucket and a GitHub release per day. The leaves are on 369, but 369 is permissioned, so without the
file or open read access, verification would depend on our RPC. Production therefore needs one of these two:
- a public read-only 369 endpoint that allows only `eth_getLogs` on `EpochLeaves` and `eth_getBlockByNumber`;
- the daily public archive of the epoch files.

The leaves are not written to Base calldata by default, because the file and 369 already carry them. Small epochs may
opt in later.

## Verifying a proof without us

Inputs: the leaf's seven fields, the sibling path, and the epoch. Then:
1. Compute the leaf (the formula above) and fold the path: `h = keccak256(min(h,p) ‖ max(h,p))` for each sibling `p`.
2. Read the epoch's record in force (`recordOf`) from `EpochAnchor` through any public Base RPC, and compare its root.
   Show `correctedAt` and any pending correction with the result.
3. Check that the leaf's block is in the epoch's range (`firstBlock` to `lastBlock`) and that the leaf count is not 0,
   as `verifyLeaf` does on-chain. Optionally, also check `lastBlockHash` against a 369 node or the archive.
4. To prove content, the holder reveals the salt and the payload: `keccak256(salt ‖ payloadHash)` must equal the
   commitment.

This is delivered in three forms (A4):
- a standalone verifier script that uses only a public Base RPC;
- `ghostdrive proof verify`;
- an explorer page.

The script is the one handed to auditors.

## Publishing, failures and monitoring

**Normal path.** The epoch service (A3) does this for each epoch, in order:
1. Wait until the epoch is closed.
2. Build the tree, streaming the leaves so that a million leaves fit in memory.
3. Write the file.
4. Recompute the root independently and check that the two roots match.
5. Publish.

The independent recompute uses a second implementation (the OpenZeppelin library) against a second 369 node. The next
epoch is not published before the previous one.

| Failure | What happens |
|---|---|
| Base transaction not mined | Replace it at the same nonce with a higher fee; never skip the epoch. A duplicate reverts on `epoch == last+1`. |
| The two roots differ | **Freeze:** nothing is published and a critical alert goes out. A person decides; publication resumes after the cause is fixed and the roots agree. |
| The service falls behind | Catch up with `publishMany`, oldest first, up to 36 epochs per transaction. |
| A shift longer than 128 epochs | Pause for good and migrate to a successor contract (above). |
| A wrong record was already published | Governance proposes the corrected record; anyone applies it after the 24-hour timelock, within 7 days; the reason is published. If a block range changes, pause first and correct through `nextEpoch - 1` (the order of operations above). |
| Publisher key lost or suspected | Governance starts a rotation; the new key accepts; publication continues at the next epoch. |
| Base reorganisation | Status per epoch: published (1 Base block), safe (in an L1 batch), final (L1 finality, about 15 to 20 minutes). Canonicality is re-checked after finality, and the epoch is re-published if it fell out. |

**Monitoring (A5, extends the network watch).** It alerts on:
- an epoch more than 2 periods behind;
- a failed or replaced publish;
- the publisher key's Base balance under 3 days of epochs;
- a root mismatch;
- any `CorrectionProposed` (the whole record is in the event), and a pending correction near its lapse.

An external watcher on a machine that cannot publish recomputes every root from 369 and compares it with Base. That
watcher, not the publish path, is what catches a compromised publisher key.

## Decisions for the owner

1. **The design as written.** Its main choices:
   - 10-minute epochs that replace the checkpoint;
   - the OpenZeppelin tree;
   - the leaf built from on-chain data only, with private salts;
   - freeze on mismatch;
   - corrections only by governance with a timelock.
2. **Who holds the governance key.** Proposal: a 2-of-3 Safe on Base.
3. **Data availability for production.** Proposal: both the public read-only 369 endpoint and the daily archive.
4. **When to move from Base Sepolia to mainnet,** with the publisher key's funding. This is a separate decision, as in
   the plan.

Decided in A2 (contract review, 15.11.2026):
- Corrections stay as consecutive runs with continuity checks, not a rollback ("supersede from epoch k") model: a
  rollback would blank records for a day and need a generation counter so old proofs fail.
- Governance stays immutable; a DAO handover is a migration.

Decided by the owner (15.11.2026, analysis "DRIVE 369 Network (Besu): state and what to finish"): **track A is frozen.**
`EpochAnchor` is not deployed on Base for now; Base stays for the future DRIVE token only. `EpochLeaves` goes on 369
alone (after the 20.11 fork window), written through the write gateway, and an RFC 3161 timestamp is an optional
outside witness of an epoch root. The Base parts of this design stay as written for when the freeze is lifted.

**Base Sepolia checklist.**
- The governance Safe exists on Base Sepolia, and the deploy script asserts that `governance` has code (a Safe, not
  a plain key).
- The publisher is funded for 3 days of epochs.
- Source verified.
- Addresses, first epoch and first block recorded in docs/CHAIN.md.
- The vectors run in CI.
