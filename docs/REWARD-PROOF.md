# Reward batch proof (P4)

White paper v2.2, §9.2 (what zero knowledge can and cannot prove) and §10 (Eq. 4). Code: `src/components/zk/RewardBatchProgram.ts`
(circuit), `rewardBatch.ts` (prover session), pinned key `reward-batch-vk.json`.

The shadow ledger (`packages/protocol/src/ledger.ts`) computes an epoch's allocation off-chain. This proof lets
anyone check that allocation against its public commitments without learning which contribution got what.

## What a closed batch proof shows

Public: the eligible root (leaves `Poseidon(commitment, weight)`), the budget, the total weight, the nullifier root
after the batch, the number of allocations and a Poseidon fold of `(commitment, amount)`.

1. Every paid contribution is in the eligible set **with the weight committed for it**.
2. None was paid before, in this epoch or an earlier one: its nullifier `Poseidon(domain, commitment)` was absent
   from the nullifier map the previous epoch left, and is set now. The map root carries from epoch to epoch.
3. Budgets and amounts are in wei and range-checked to 128 bits (a vault's day is about 6.9 · 10^21 wei, past 64
   bits). Each amount is its proportional share within rounding: `(amount − 1)·W ≤ B·w < (amount + 1)·W`, the band a
   largest-remainder split stays inside.
4. The batch allocates exactly the budget and uses every unit of committed weight (`close`).

## What it does not show

- That the weights are right. They come from the curator and the E5 evaluation, whose receipts are checked off
  the circuit (`verifyReceiptChain`, `verifyEvaluation`, `verifyBatch`), from operators on the pinned list. From
  day 30 the weights in the proof are the capped weights (shares of 2^40, `cappedWeights`): the circuit proves the
  split of those weights, and anyone checks the cap by recomputing them from the raw scores and payout accounts.
  The circuit did not change for the per-account cap, so the pinned key stays.
- Which remainder got the extra unit of a largest-remainder split.
- Anything about who the contributors are. A commitment is a pseudonym (§7); payout paths are a separate question.

## Measured (o1js 2.15, M-series Mac)

| Step | Time |
|---|---|
| Compile (first time, cached after) | 6–40 s |
| Open + 3 allocations + close at a real day's budget (6.9 · 10^21 wei), with a second epoch | about 3 min |
| A full epoch with `scripts/mining-epoch.ts --prove` (2 contributions) | about 1 min 45 s |
| Refused proving attempts (outside the band, short close, reused nullifier) | each fails without a proof |

```sh
npx vitest run --config vitest.zk.config.ts src/components/zk/__tests__/rewardBatch.zk.test.ts
npx tsx scripts/registry-vk.ts reward     # re-pin the key after a circuit or o1js change
npx tsx scripts/verify-reward-proof.ts proposal.json proposal.proof.json previous.json previous.proof.json   # check a published batch
# (epoch 1: --first-epoch instead of the previous proposal and proof; every proof states the nullifier root it opened from)
```

## Not done yet

- No on-chain anchor or claim contract: the proof is checked off-chain. A claim protocol (§7.1: separate claim
  secret, per-epoch nullifier) is the next step, and it needs the payout asset decided by governance first.
- A batch holds at most 2,048 eligible contributions (tree height 12).
