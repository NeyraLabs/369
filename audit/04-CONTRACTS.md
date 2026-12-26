# 04 · Contracts

All contracts: Solidity 0.8.28, viaIR, optimizer 200 runs, OpenZeppelin Contracts 5.6.1
(`packages/contracts/hardhat.config.ts:11-40`). The one exception is the Safe that owns the registry timelock: unmodified
third-party Safe contracts (Solidity 0.7.6, a proxy), deployed from their published artifacts. None of ours is upgradeable (no proxies, no `delegatecall`, no
`selfdestruct`). A new version means a new contract plus a migration script. Addresses and blocks come from the
deployment records in `packages/contracts/deployments/`; the list with transactions is in
[10-DEPLOYMENTS.md](10-DEPLOYMENTS.md).

Line references below are to `packages/contracts/contracts/` unless a full path is given.

## Common base: SignedActions

`governance/SignedActions.sol` (44 lines). Base of VoiceMinter, VoiceMinterV2/V3, FoundingKernel, KernelBoardV4/V5/V6.

- EIP-712 domain **without** `chainId`, by design, so that wallets connected to another chain (Base) can sign
  (`SignedActions.sol:10-14`). Instead the signed message carries `chain`, checked against `block.chainid` (`:36`).
- `verifyingContract` binds the contract (`:31`). Per-signer nonce (`:38, :42`) and deadline (`:37`).
- ECDSA via OpenZeppelin `tryRecover` (rejects high-s). No ERC-1271: smart-contract wallets cannot use the signed
  paths; they use the direct functions where one exists (`VoiceMinterV2` has none for `join`, the ladder and `hold`).
- There is no function to cancel a nonce; an unused signed message is valid until its deadline, or until its signer
  uses that nonce for another.

Invariants:
- S-1: a signature is accepted at most once (nonce strictly increases per signer).
- S-2: a signature for contract X, or for a chain id other than 6290369, is rejected by contract Y.
- S-3: a signature past its deadline is rejected.

## AgencyCreditsV2

| | |
|---|---|
| File | `credits/AgencyCreditsV2.sol` (574 lines) |
| Status | **Live** (pilot agency) |
| Address / block | `0x5c94f630fb2e34607baca8ed3664da111a326b38` / 89781 |
| EVM target | shanghai |
| Bytecode match | Exact ([10-DEPLOYMENTS.md](10-DEPLOYMENTS.md)) |

**Purpose.** Prepaid, non-transferable service credits per agency (`:4-47`). No `transfer` or `approve`; credits
move only inside one agency (`:513-520`) and are spent only by the meter, once per usage reference (`:528-548`).

**Roles.**

| Role | Powers |
|---|---|
| issuer | `createAgency` (`:394`); `issue` (`:405`) and `refund` (`:422`), together capped at `maxIssue` per day (`:551-558`); `revoke` (`:439`); `clearInvite` (`:463`); propose meter (`:328`), limits (`:358`), agency admin (`:371`), guardian (`:340`); `approveIssuer` (`:294`); carry out a proposed change after its delay (`setMeter`, `setGuardian`, `setLimits`, `setAgencyAdmin`); `pause` (`:215`); `unpause` within the rules at `:225-234`; `cancelChange` (`:263`); `cancelIssuer` unless its approval of that handover is in force (`:278-288`) |
| guardian | `pause` / `unpause` (`:215-234`); `cancelChange` except its own replacement (`:263-269`); `proposeIssuer` (`:303`); `cancelIssuer` (`:278`) |
| meter | `consume`, at most `meterCap` per account per hour (`:536-541`) |
| agency admin | `inviteMember`, `withdrawInvite`, `removeMember` (balance must be 0), `reclaim` (`:453-492`) |
| member | `move` |
| invited account | `acceptInvite`, `declineInvite` |

**Timelocks.** `changeDelay` immutable, bounds 1 h – 2 days (`:57-60, :197`), deployed at 86,400 s. Guardian
change: 7 × changeDelay (`:343`). Issuer handover: changeDelay while the issuer's approval is in
force (7 days from the approval, `:272-275`), else 7 × (`:316`); when the approval lapses during a handover, the longer delay
and the issuer's right to cancel come back.
A proposal expires 7 days after it becomes executable (`:56, :251`); for an issuer handover both moments are computed at
acceptance, from whether the approval is then in force. Deployed limits: `meterCap` 5,000 per account per hour, `maxIssue` 500,000
per day.

**Pause.** `whenNotPaused` on `createAgency`, `issue`, `refund`, `inviteMember`, `reclaim`, `acceptInvite`, `move`,
`consume`. Not on `revoke`, role changes, `removeMember`, `withdrawInvite`, `declineInvite`, `clearInvite`.

**Invariants (intended; test as stated).**
- I1: `totalSupply == Σ balanceOf[a]`.
- I2: per agency, `issued − revoked − consumed == Σ balanceOf[members]` (refund lowers `consumed`, `:431`).
- I3: `balanceOf[a] > 0 ⇒ agencyOf[a] != 0`.
- I4: issuer, meter, guardian and pending issuer are never members (`:562`).
- I5: each usage `ref` is charged at most once (`:532`); `charges[ref].amount` never underflows (`:427`).
- I6: per fixed window, issued + refunded ≤ `maxIssue` and consumed per account ≤ `meterCap`, as the limits stood at each
  call; lowering a limit does not reset what the window already used (so ≤ 2× in a
  sliding window, `:18-19`).
- I7: a pause set by the guardian cannot be lifted by the issuer within `changeDelay`.

**If the issuer key is stolen.** The guardian's pause does not fully contain it: `revoke` works while paused and has no daily
ceiling, and the issuer can lift or pre-empt a pause within the rules above. `packages/contracts/test/Run5F4Credits.ts`
shows the sequences. The issuer can also cancel, each time, a replacement it has not approved. `AgencyCreditsV3` closes the
pause and `revoke` sequences; it is not deployed.

**External calls.** None.

## AgencyCredits (v1)

| | |
|---|---|
| File | `credits/AgencyCredits.sol` (294 lines) |
| Status | **Deprecated, still callable.** Balances (3 × 123,000) were revoked at blocks 89785–89790 and 369,000 re-issued on v2 |
| Address / block | `0x813ca7ac5eb806feed2facb0bf9bdf53f83bd166` / 8729 |
| EVM target | shanghai |

Same model without pause, daily ceiling or delays. Issuer: unlimited `issue` (`:143-152`), immediate `setMeter`
(`:185-190`) and `setAgencyAdmin` (`:131-140`); issuer handover offer/accept (`:193-204`). The issuer and meter
addresses are the same as on v2. Indexers and services should ignore v1.

## Voice369

| | |
|---|---|
| File | `governance/Voice369.sol` (141 lines) |
| Status | **Live** |
| Address / block | `0xC4f90892648e5754AA0970388361Bfd117933F3E` / 55677 |
| EVM target | shanghai |

**Purpose.** Non-transferable governance weight ("Voice") with timestamp checkpoints. Transfers revert (`:76-90`).

**Roles.** admin: `setRoles(account, minter, burner)` (`:94-100`), no delay; two-step admin handover (`:102-114`).
Minters: `mint` (`:53`). Burners: `burn` (`:63`). Per the switch scripts, VoiceMinterV2 and KernelBoardV5 hold
minter and burner; VoiceMinter v1 and KernelBoardV4 were removed (`packages/contracts/scripts/switch-voice-minter-v2.ts:72,123`,
`packages/contracts/scripts/switch-board-v5.ts:69,71`).

**Invariants.** `totalSupply() == Σ balanceOf`; `balanceAt(a, t)` never changes for `t < block.timestamp`;
supply changes only through an address the admin made minter or burner.

**Upgrade / pause.** None / none.

## VoiceMinterV2

| | |
|---|---|
| File | `governance/VoiceMinterV2.sol` (332 lines) |
| Status | **Live** |
| Address / block | `0x1C9D3C243fE083Bde2407F658cd98Eb892625dcf` / 57988 |
| EVM target | shanghai |

**Purpose.** Issues Voice: 3.69 welcome on a signed `join` (`:119-133`); ladder steps 6.9 / 9.69 after 3 votes and
7 days (`:136-154`); 0.369 per first vote within daily caps (`:230-246`); 36.9 per adopted proposal within a budget
(`:248-257`); stake mirror from Base, capped per account (`:201-224`); `sweep` of earned Voice after 90 days without a
vote, callable by anyone (`:170-180`). The 90 days run from the last recorded activity; a vote on one's own proposal, a node's
vote, and a vote whose call to the minter failed are not recorded, so they do not move them (all three fixed in
`VoiceMinterV3` / `KernelBoardV6`).

**Roles.**

| Role | Powers |
|---|---|
| admin (set once in the constructor, `:111`; no handover function) | `importFromV1` until `sealImport` (`:281-304`; sealed during the migration, so no longer usable); `setRoles(mirrorer, board, steward)` (`:306-312`); `setBudgets` (`:314-321`); `setAmounts` (`:323-331`): welcome and ladder steps at most 100 Voice, adoption at most 1,000; the vote reward only by `dailyPerAccount`, which has no ceiling of its own; no delay |
| mirrorer | `mirror`, per-account cap `mirrorCap` (deployed 369,000); no cap over all accounts (added in `VoiceMinterV3`) |
| board | `rewardVote`, `rewardAdopted`, `refund` (`:259-262`) |
| steward | `hold` via signature (`:185-189`); taken from the board once a board is set (`:192-197`) |

**Invariants.** Per account per day, vote rewards ≤ `dailyPerAccount`, as long as `voteReward` is a whole number of thousandths
below 2³² (it is: 0.369; `VoiceMinterV3` enforces this and a maximum of 100 Voice); per day overall ≤ `dailyNetwork`;
`mirrored[a] ≤ mirrorCap` when `mirror` writes it (the one-time import did not check it); Voice paid through `_pay` first reduces `debt[a]` (`:264-275`); `sweep`
never burns below `mirrored[a]` (`:174-176`); `joinBudget` and `ladderBudget` only decrease except through
`setBudgets`.

**External calls.** `voice.mint/burn/balanceOf` (trusted); `IBoardSteward(board).steward()` in try/catch (`:194`).

## VoiceMinter (v1)

`governance/VoiceMinter.sol` (198 lines), `0xDEaaf913099c682c1A6758AEE881B2044dD20d00`, block 55679.
**Deprecated**: its Voice roles were removed by the v2 switch script. Admin set once (`:75`); `setRoles` (`:174`),
`setCaps` (`:181`), `setParams` (`:187`).

## KernelBoardV5

| | |
|---|---|
| File | `economy/KernelBoardV5.sol` (793 lines) |
| Status | **Live** |
| Address / block | `0x4ce0495CF9b6B925ee37623A14c262A46F14395F` / 865459 |
| EVM target | shanghai |

**Purpose.** DAO proposals: AI reviewer gate (`verify` / `returnToAuthor` / `escalate`, `:370-404`); steward
decisions (`:416-476`); two houses: people (one address one vote, ≥ 1 Voice at `opened − 1`) and Voice-weighted
(`:548-593, :617-632`). Tier 0 and 1 are decided by the people house alone; tier 2 needs both. Review deposit (`:696-713`); strikes (`:461-476, :716-722`); late-flip extension
(`:725-737`). V5 differs from V4 at one place: an author's vote on their own proposal earns no reward and no ladder
count (`:586-587`).

**Roles.**

| Role | Powers |
|---|---|
| governance (set once in the constructor, `:230`; no setter) | `setParams`, bounded (`:507-517, :739-763`); `setRewards` (`:520-525`); `setReviewer` (`:501-505`; zero means no AI reviewer); `proposeSteward` (`:486-491`) |
| steward | `stewardOpen` / `stewardReturn` / `confirmRefusal`, direct or signed (`:416-476`); `setNode` (`:479-484`); `proposeSteward`; `setReviewer` |
| reviewer | moves a proposal out of review, and may move it to a stricter track, which can raise its tier (`:370-380`); cannot vote (`:553`) |
| nodes | separate tally that does not count toward the result (`:556-557, :564`) |

**Invariants.** `quorum` and `voiceQuorum` fixed at `_open` (`:681-682`); a voter's house (person or node) and weight are
fixed at the first vote, while the choice can be changed until the vote closes (`:557-563`); the node list is read at that
first vote, so a listing changed while a vote is open affects those who have not voted yet (`KernelBoardV6` reads it as it stood
before the vote opened). In both versions an author listed as a node now cannot vote on its own proposal or change that vote;
people-house totals equal the number of distinct non-node voters; participation reward at
most once per (id, voter) (`:587-590`); the author's own vote is never rewarded (`:587`); each deposit returned at most
once (`:707-708`); `extensions ≤ tier` (`:733`).

**External calls.** `voice.*` (trusted); `rewards.rewardVote` in try/catch with reserved gas (`:589-590`);
`rewards.refund` in try/catch, falling back to `voice.mint` (`:709-712`); `rewards.rewardAdopted` without try/catch (`:545`):
if it reverts, the claim reverts and can be made again, but a payout of zero (budget spent) still marks the reward as claimed
(`KernelBoardV6` keeps it claimable).

**Upgrade / pause.** None. With no reviewer, a proposal waits `reviewWindow`; then anyone can pass it to the steward with
`overdue` (`:408-412`).

## KernelBoardV4

`economy/KernelBoardV4.sol` (790 lines), `0x843e81472Db588C5e2E80cbfbD3FD896f7B25a76`, block 55682.
**Deprecated, still callable**; Voice roles removed by `switch-board-v5.ts`. Identical to V5 except the line noted
above. `governance` set once (`:228`).

## FoundingKernel

`governance/FoundingKernel.sol` (130 lines), `0x2f69aD61cE359eb8C6031739CEE173d6Cb2B6E4F`, block 58824.
**Voting closed** at `closes` = 1797257915 (2026-12-14 14:18:35 UTC). No vote can change since; the steward can still
call `setNode`, which has no effect on closed tallies.
People could strike any of the 369 founding entries: Against > For and Against ≥ `minVoices` (`:109-113`);
eligibility ≥ 1 Voice at `block.timestamp − 1` (`:87`); nodes For or Abstain only (`:86`). steward: `setNode`
(`:102-106`), set once (`:63`). Invariants: each non-node address counted once per entry; no tally change after
`closes` (`:82`).

## RegistryAnchor

| | |
|---|---|
| File | `RegistryAnchor.sol` (224 lines) |
| Status | **Built · tested, anchor deployed, 0 checkpoints** (`checkpointCount() == 0`, read 2026-12-20) |
| Address / block | `0x2a197f75f4E0a7d8E10A93176b36d62ff7A67888` / 1164153 |
| EVM target | cancun (repo default, `hardhat.config.ts:16`); its replacement, `RegistryAnchorV3`, is built for shanghai |
| Immutables | `vkHash` = `0x1c85abe0…86925c`, `committeeHash` = `0x002adfd0…1eb8` (`:35-37`) |

**Purpose.** Orders and timestamps ZK registry checkpoints (`:7-16`). The SNARK is verified off-chain; on chain,
`publish` (`:155-197`) requires: caller is an allowlisted publisher; `baseHead/baseCount` equal the latest
checkpoint (`:164`); count grows by 1 … 2³² (`:166`); `proofHash ≠ 0`; ≥ `threshold` distinct committee ECDSA
signatures over the EIP-712 `Checkpoint` digest (`:168-181`); ≥ `publisherThreshold` distinct publisher endorsements
of the same arguments (`:183-188`). EIP-712 domain "Ghostdrive RegistryAnchor", version 2, with chainId (`:87,
:144-150`). The NatSpec line "on Base" (`:8`) predates the move to chain 6290369.

**Roles.** admin: `setPublisher` (`:116`), `setSigners(signers, threshold)` (`:121`, ≤ 16 signers),
`setPublisherThreshold` (`:125`), two-step handover (`:103-114`); no delay. Publishers: `publish`.
Deployment record: 3 signers, threshold 2, publisher threshold 2; publisher addresses in `config/registry-publishers.json` (both read as allowlisted on chain on 2026-12-24).

**Invariants.** The checkpoint list is append-only and never shrinks; `checkpoints[i].baseHead ==
checkpoints[i−1].head`; counts strictly increase; each stored checkpoint carried ≥ `threshold` valid distinct signer
signatures at the time of the call. `vkHash` and `committeeHash` are labels for clients; no on-chain check uses them.

**Upgrade / pause.** None / none. Its replacement is `RegistryAnchorV3` (below). The `vkHash` above is the previous
circuit's; this anchor will not receive checkpoints of the current circuit.

## The successors

`RegistryAnchorV3` and `RegistryTimelock` are deployed since 2026-12-24 ([10](10-DEPLOYMENTS.md)). The others are
**Built · tested**, not deployed and under final review. All are built for `shanghai`.

### RegistryAnchorV3 and RegistryTimelock

`RegistryAnchorV3.sol` (312 lines), `governance/RegistryTimelock.sol` (34 lines). Same checkpoint rules and read functions
as `RegistryAnchor`. Differences:

- The admin is a constructor argument, meant to be `RegistryTimelock`: OpenZeppelin's `TimelockController` with a
  72 h minimum delay (the timelock can change it only through itself, so only after waiting the current delay), a Safe as the only proposer and executor, and the Safe and each owner's address given at deployment as cancellers. A
  later change of Safe owners does not change the cancellers, and a canceller can cancel its own removal. The deploying key
  never holds the admin role. The Safe starts with one signer (`packages/contracts/scripts/deploy-registry-v3-drive369.ts`):
  until more are added, the protection is the public 72 h delay, and the canceller is the same person as the proposer.
- `publisherThreshold` always lies between 1 and the number of publishers; a removal that would break this reverts.
- Every change of signers, publishers or thresholds starts a new endorsement `generation` (a handover of the admin role
  does not); only endorsements of the current generation count.
- The EIP-712 domain (name, version 3, chainId, contract) is written out in the contract, so `eip712Domain()` runs on a
  Shanghai EVM.

Invariants to test: the checkpoint list is append-only; no checkpoint is stored without `threshold` distinct committee
signatures and `publisherThreshold` endorsements by current publishers in the current generation.

**Known limit of the deployed `RegistryAnchorV3`.** It refuses a zero `proofHash` but not a zero `head`. A checkpoint with a
zero head, signed by 2 of 3 evaluators and endorsed by both publishers, would leave `latestHead` reading as if nothing were
anchored. No honest registry state has that head; signers and publishers must never sign one, and the next version should refuse it.

### VoiceMinterV3

`governance/VoiceMinterV3.sol` (506 lines). The rules of `VoiceMinterV2`, with:

- a two-step admin handover (`proposeAdmin`, `acceptAdmin`);
- ceilings on stake-backed Voice: outstanding in all (`mirrorTotalCap`) and added per day (`mirrorDailyCap`). An increase past
  a ceiling is skipped and never blocks a decrease in the same call. The import below does not check the ceilings; the switch
  script compares the imported total with `mirrorTotalCap`;
- a steward brake that stops the stake mirror and new joins at once, outside the timelock;
- a bound on the Base block a mirror round may name (`baseBlockLimit`);
- `setRoles` refuses a board without code; a vote reward is a whole number of thousandths, at most 100 Voice;
- at most `joinsPerDay` joins a day, and only through `joinRelayer` when it is set;
- a sweep only 90 days after the first vote that opened since the wallet's last activity: with nothing to vote on, no one is swept;
- an import of V2's member state by the admin, repeatable until `sealImport`; it restarts each wallet's activity clock.

### KernelBoardV6

`economy/KernelBoardV6.sol` (888 lines). The rules of `KernelBoardV5`, with a two-step governance handover, a voter's node
status read as it stood the second before the vote opened (`isNodeAt`), an activity hook on the minter (`touch`),
well-formed UTF-8 required of every text, and adoption rewards that stay claimable when the minter's budget pays nothing. A steward whom governance has named cannot be replaced by the
sitting steward's own nomination. `acceptGovernance` does not clear a nomination the old governance made, so it is read before the
handover is executed (`docs/ops/DAO-ADMIN-V3.md` in the monorepo). If the call to the minter fails, the vote still
counts, and casting it again (the same choice too) while the vote is open tries the call again.

### AgencyCreditsV3, RetiredRole and RetiredGuardian

`credits/AgencyCreditsV3.sol` (788 lines). The rules of `AgencyCreditsV2`, with one pause per role (the contract is
paused while either holds), `revoke` stopped by a pause and capped at `maxIssue` per window, and an approved next issuer
barred from joining an agency. An issuer's approval of its successor counts only while that
issuer holds the role; one in force when a handover is proposed holds until the handover is accepted, cancelled or expired, and
every handover expires 7 days after the longer delay. A guardian's replacement ends an open handover the issuer did not approve. `credits/RetiredRole.sol` (73 lines) holds two contracts that take over the issuer and
guardian roles of the old versions and can never use them to issue or resume. `RetiredRole` takes no contract that still holds a credit.

**From a payment to zero.** A role the earlier versions do not have, the **minter** (the billing service's key), turns
confirmed payments into credits. It can do three things:

| Call | What it does | Bound |
|---|---|---|
| `mintPaid(agency, to, amount, payment)` | Mints the credits of one payment. The payment's reference is stored, and a second mint with it reverts `AlreadyPaid` | `mintCap` credits a day |
| `reversePaid(payment, total)` | Takes back what was refunded or charged back, up to `total` of that payment, counted from its first refund. It burns what the buyer's balance holds and records the rest as `shortfall` | `mintCap` a day, counted apart from minting |
| `createAgency` | Opens the buyer's agency | 369 new agencies a day |

The issuer proposes the minter and its ceiling together (`proposeMinter`), and they take effect after `changeDelay`
(`setMinter`). The issuer or the guardian takes the role away at once with `dropMinter`, also while paused. Either pause stops
`mintPaid` and `reversePaid`.

Invariants to test: a payment mints at most once; for each payment `reversed ≤ amount` and burnt + `shortfall` = `reversed`;
`totalSupply() == Σ balanceOf`; per agency, issued − revoked − consumed equals the sum of its members' balances; no key
passes its ceiling within one window (a fixed window: at most twice the ceiling in any 24 hours).

Known limits, by design: credits on a balance are alike, so a refund burns whatever credits the buyer holds; the contract
cannot know whether a payment was really made, only that the minter says so, within its ceiling.

### Moving to the successors

The move is complete only when all of these hold on chain: a `RegistryTimelock` is the admin of `Voice369`, `VoiceMinterV3` and
`RegistryAnchorV3` and the governance of `KernelBoardV6` (one for all, or one for the registry and one for the DAO); the old minter and board hold no Voice role; the old credits
contracts' issuer and guardian roles belong to `RetiredRole` / `RetiredGuardian`. Each part moves on its own: the old
administrator never administers `RegistryAnchorV3`, loses `Voice369` when the timelock accepts it, and stays the administrator
of the retired `VoiceMinterV2`, `KernelBoardV5` and first `RegistryAnchor`, where it no longer affects Voice, results of `KernelBoardV6` or the current registry.

**Open integration point.** The registry tooling accepts entries only from proposals of `KernelBoardV5`
(`src/components/zk/registryEntries.ts`, `scripts/registry-evaluator/evaluator.mjs`). Before the first checkpoint that uses a
`KernelBoardV6` proposal, the manifest format and both tools must learn the new board's address.

**Deployment order and checks** are in the headers of `packages/contracts/scripts/deploy-registry-v3-drive369.ts`,
and `deploy-credits-v3-drive369.ts`; the DAO's switch script is published once the DAO has moved. Every deploy script refuses an artifact with an opcode the chain
does not have (`packages/contracts/scripts/lib/shanghai.ts`).

## TestDRIVE369 and TestDriveFaucet369

| | TestDRIVE369 | TestDriveFaucet369 |
|---|---|---|
| File | `testnet/drive369/TestDRIVE369.sol` (48) | `testnet/drive369/TestDriveFaucet369.sol` (72) |
| Status | **Live** (test unit, no value) | **Live** (test unit, no value) |
| Address / block | `0xEC7Cba01717B0E3dE4801894D75D81F5e4fae914` / 137856 | `0xB8019A743071225cFeC6856B33c7C775F949457A` / 137858 |

TestDRIVE369: fixed 369,000,000 supply minted to `genesis` at deploy (the DAO admin address), no owner, no mint; own
EIP-2612 permit with a chainId domain (`:37-47`); refuses chain ids 1 and 8453 (`:32`). OpenZeppelin `ERC20Permit`
is deliberately not used (`:12-13`).
TestDriveFaucet369: signed claim (no chainId in the domain, `chain` in the message, `:47-61`), one drip
(36.9 tDRIVE) per address per `interval` (86,400 s); no owner, no withdraw; funded with 369,000 tDRIVE.

## EpochLeaves and EpochAnchor (not deployed)

- **EpochLeaves** (`anchors/EpochLeaves.sol`, 82 lines, shanghai): **Built · tested, not deployed.** Write-gateway
  sink: immutable `governance` (`:40-44`), two-step writer admission (`:59-73`), instant removal (`:76-81`), emits
  `Leaf` events only (`:47-53`).
- **EpochAnchor** (`anchors/EpochAnchor.sol`, 305 lines, cancun): **Built · tested, not deployed** (designed for
  Base, `docs/ledger/EPOCH-ANCHORS.md:277`). Publisher appends only the next ended epoch (120 s of clock skew allowed) with block continuity
  (`:157-168`); governance pauses (`:285`), rotates the publisher in two steps (`:292-304`), proposes corrections that
  anyone applies after 24 h within 7 days (`:219-276`).

## Privileged roles across contracts

On-chain roles are contract-level powers. The table lists what each role address can call. Role addresses are in
[10-DEPLOYMENTS.md](10-DEPLOYMENTS.md). How each kind of key is kept, replaced and recovered: [11-KEYS-AND-CUSTODY.md](11-KEYS-AND-CUSTODY.md).

| Role | Contracts and powers | How the role itself is changed |
|---|---|---|
| DAO admin (`0x43Cc…1F9A`) | **Voice369** admin: `setRoles` (add or remove any minter or burner). **VoiceMinterV2** admin: `setRoles`, `setBudgets`, `setAmounts` (partly bounded, above). **KernelBoardV5** governance: `setParams` (bounded), `setRewards`, `setReviewer`, `proposeSteward`. **RegistryAnchor** admin: `setSigners`, `setPublisher`, `setPublisherThreshold`. Initial holder of the TestDRIVE369 supply | Voice369 and RegistryAnchor: two-step handover. VoiceMinterV2 `admin` and KernelBoardV5 `governance` have no setter; moving them means a new contract and a migration |
| Safe behind `RegistryTimelock` (one signer today) | **RegistryAnchorV3** admin through the timelock: `setSigners`, `setPublisher`, `setPublisherThreshold`, admin handover; each change waits at least 72 h in public | Safe owners change at once, by the Safe itself |
| DAO gateway / mirrorer | Submits users' signed DAO actions; VoiceMinterV2 `mirror` (per-account cap) | VoiceMinterV2 `setRoles` by the admin |
| DAO reviewer | KernelBoardV5 `verify` / `returnToAuthor` / `escalate`; cannot vote | `setReviewer` by governance or steward |
| DAO steward | KernelBoardV5 steward decisions, `setNode`, `proposeSteward`, `setReviewer`; VoiceMinterV2 `hold` | Two-step `proposeSteward` / `acceptStewardship` |
| KernelBoardV5 nodes | A separate tally that does not count toward results | Steward `setNode` |
| Credits issuer | AgencyCreditsV2 issuer powers (above); AgencyCredits v1 issuer | v2: handover with delay. v1: offer and accept, no delay |
| Credits guardian | AgencyCreditsV2 pause, cancel pending changes, propose issuer | 7 × `changeDelay` handover |
| Credits meter | AgencyCreditsV2 `consume` within `meterCap`; v1 meter | v2: issuer proposes, delayed. v1: the issuer, at once |
| Registry committee (EVM) | Sign `Checkpoint` digests; threshold 2 of 3 | Admin `setSigners` |
| Registry committee (Pasta) | Sign registry entries; 2 of 3 enforced in the circuit | New registry genesis proof and new anchor |
| Registry publishers | The anchor's `publish`; threshold 2 | Admin `setPublisher` |

**One key, several powers.** The DAO admin is one account across `Voice369`, `VoiceMinterV2`, `KernelBoardV5` and
`RegistryAnchor`. Whoever holds it can name a new minter, so it controls voting weight as a whole, not only single settings.
Its loss would leave `VoiceMinterV2` and `KernelBoardV5` without an administrator for good, because those two have no handover.

### Which changes take effect without delay

| Change | Who | Delay |
|---|---|---|
| Add or remove a Voice minter or burner | DAO admin | none |
| Change VoiceMinterV2 budgets, amounts or roles | DAO admin | none |
| Change the first `RegistryAnchor`'s signers, publishers or thresholds | DAO admin | none |
| Change `RegistryAnchorV3` signers, publishers or thresholds | The Safe, through `RegistryTimelock` | at least 72 h |
| Install a KernelBoardV5 steward | Governance or the present steward proposes, the new one accepts | two steps, no time delay |
| Pause AgencyCreditsV2 | Issuer or guardian | none |
| Change AgencyCreditsV2 meter, limits or agency admin | Issuer proposes | `changeDelay` (deployed 24 h) |
| Change the AgencyCreditsV2 guardian or issuer | Issuer / guardian | up to 7 × `changeDelay` |

Chain-level controls (the account allowlist and the validator set) are changed through Besu's `perm_` and `qbft_`
RPC methods, not by any contract ([03](03-CONSENSUS-AND-CONFIG.md)).
