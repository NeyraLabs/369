# The smart contracts of DRIVE 369 Network

One page to start a review from: what each contract is for, who may call it, how money, votes and records move through
them, and how to build and test everything. Chain id 6290369, Solidity 0.8.28, EVM target Shanghai, gas price zero.

Nothing here is upgradeable: no proxies, no `delegatecall`, no `selfdestruct`. A new version is a new contract, and a
script moves the state. **No external audit has been completed yet.**

In the public repository, `audit/` holds the detail: every role and invariant in `04-CONTRACTS.md`, addresses and
transactions in `10-DEPLOYMENTS.md`, test results in `09-TESTING.md`, keys in `11-KEYS-AND-CUSTODY.md`. (The monorepo's
folder also holds contracts for Base, a different chain. They are not described here.)

## The four groups

| Group | Contract | What it does | Status |
|---|---|---|---|
| **Service credits** | `credits/AgencyCreditsV3.sol` | Prepaid credits: a payment mints them, use burns them, a refund burns the rest | Built · tested, not deployed |
| | `credits/AgencyCreditsV2.sol` | The version it replaces | Live |
| | `credits/AgencyCredits.sol` | First version | Deprecated |
| | `credits/RetiredRole.sol` | Two contracts that take over an old version's roles and can never use them | Built · tested, not deployed |
| **DAO** | `governance/Voice369.sol` | Voting weight. There is no transfer function; only listed contracts mint and burn | Live |
| | `governance/VoiceMinterV3.sol` | Rules by which people earn Voice: joining, taking part, stake | Built · tested, not deployed |
| | `economy/KernelBoardV6.sol` | Proposals, review, voting, results | Built · tested, not deployed |
| | `governance/VoiceMinterV2.sol`, `economy/KernelBoardV5.sol` | The versions they replace | Live |
| | `governance/VoiceMinter.sol`, `economy/KernelBoardV4.sol`, `governance/FoundingKernel.sol` | Earlier versions, and the founding vote (closed 2026-12-14) | Deprecated |
| | `governance/SignedActions.sol` | Base contract: a person signs, an allowlisted sender submits | Used by the DAO contracts |
| **Registry** | `RegistryAnchorV3.sol` | An append-only list of zero-knowledge checkpoints, each signed by 2 of 3 evaluators and endorsed by the publishers | Deployed, 0 checkpoints |
| | `governance/RegistryTimelock.sol` | OpenZeppelin's timelock with a 72-hour delay and a Safe as its only proposer and executor | Deployed |
| | `RegistryAnchor.sol` | First version | Deployed, 0 checkpoints |
| **Supporting** | `anchors/EpochLeaves.sol`, `anchors/EpochAnchor.sol` | Commitments to what happened in an epoch | Built · tested, not deployed |
| | `testnet/drive369/` | A test unit with no value, and its faucet | Live |
| | `test/SafeMock.sol` | Stands in for a Safe in rehearsals | Tests only |

## Service credits: from a payment to zero

One credit is one US cent of service on this network. Credits are a prepaid unit of account: they cannot be sent outside the
buyer's own agency, sold, listed or redeemed, and the contract holds no money.

Credits on one balance are alike. A refund therefore burns up to the refunded amount from the buyer's balance, whichever
credits those are, and records as `shortfall` what the balance did not cover. A buyer whose agency lets credits move
between members can move them first: the shortfall is then a debt the operator settles, not credits the contract hunts.

```mermaid
flowchart LR
  P["Payment confirmed"] --> B["Billing service<br/>minter key"]
  B -->|"mintPaid(agency, account, amount, payment)<br/>once per payment"| C["AgencyCreditsV3"]
  U["User signs each use"] --> M["Meter<br/>meter key"]
  M -->|"consume(account, amount, service, ref)<br/>burns, once per use"| C
  R["Payment refunded"] --> B2["Billing service"]
  B2 -->|"reversePaid(payment, total)<br/>burns what is left"| C
```

| Role | May | Ceiling | Taken away by |
|---|---|---|---|
| minter | `mintPaid`, `reversePaid`, `createAgency` | `mintCap` a day minted, and the same reversed; 369 new agencies a day | issuer or guardian, at once |
| meter | `consume` | `meterCap` an hour per account, `maxIssue` a day in all | issuer after a delay; the guardian's pause stops it at once |
| issuer | issue and correct by hand, propose every change | `maxIssue` a day issued, and the same revoked | a handover that both issuer and guardian agree to |
| guardian | pause, cancel changes, propose the next issuer | | issuer, after 7 delays |
| agency admin | invite, remove, move credits inside the agency | | issuer, after a delay |

What to try to break:
1. A payment reference mints at most once; a use reference burns at most once.
2. `totalSupply` equals the sum of balances, and per agency `issued − revoked − consumed` equals its members' balances.
3. For each payment, what was burnt back plus its shortfall equals what was reversed, and never exceeds what was minted.
4. No key passes its own daily ceiling (a fixed window: at most twice the ceiling in any 24 hours).
5. While either pause holds, no balance changes.

## The DAO: from joining to a result

1. A person signs *join*; the gateway submits it; `VoiceMinterV3` mints a first 3.69 Voice.
2. They write a proposal. `KernelBoardV6` burns a deposit and waits for the review.
3. The reviewer verifies it, returns it or passes it to the steward. A verified proposal opens for 3, 6 or 9 days.
4. People vote by signature. Voting power is their Voice as it stood when the vote opened. A first vote earns Voice.
5. When it closes, the board computes the result. An adopted proposal's author can claim a reward.

`Voice369` obeys only the contracts it lists. Its admin decides that list, so its admin is the most powerful role in the DAO.
Today that is one key with no delay. After the switch to V3 and V6 it is a `RegistryTimelock`: every change is public for
72 hours before it can take effect.

## The registry: what a checkpoint is

A zero-knowledge proof shows that each entry of a registry was approved by at least 2 of 3 evaluators. The proof is
checked off chain by every light client. `RegistryAnchorV3` fixes which checkpoints exist, in which order and when: it
stores one only with the evaluators' signatures and enough publishers' endorsements, and never changes or removes one.

## Known limits

- One person signs for the Safe behind the timelock today. Until more signers are added, the protection is the public
  72-hour delay.
- `RegistryAnchorV3` accepts a checkpoint whose head is zero if signers and publishers sign one. They must not.
- The contracts trust the services that call them for facts they cannot see: that a payment was made, that a service was
  used, how much is staked on Base. The ceilings above bound what a wrong or stolen key can do; they do not detect it.
- The mirror of stake on Base is a testnet mirror.
- Work per call is bounded. Loops run over what the caller passes in, or over short fixed lists; no call walks a list that
  grows with use. Balances, charges and payments are looked up directly, voting history by binary search.

## Build, test, rehearse

```sh
npm ci                                  # repository root first
cd packages/contracts && npm ci
npx hardhat build
npx hardhat test nodejs                 # in the public repository: the list of files in audit/09-TESTING.md
npx tsx scripts/sizes.ts                # every contract against the 24,576-byte limit

npx hardhat node --network drive369Local &     # a local Shanghai chain; restart it before each rehearsal
npx tsx scripts/local/rehearse-credits-v3.ts   # V1 and V2 credits move to V3; paid, used, refunded
npx tsx scripts/local/rehearse-dao-v3.ts       # the DAO moves to V3 and V6 (public once it has moved)
```

Two test files run random sequences of valid and invalid calls and compare every answer and every balance with a model
written apart from the contracts: `test/ChainInvariants.ts` (the registry and the credits) and `test/DaoInvariants.ts` (Voice,
minter and board together).
`test/ShanghaiGuard.ts` refuses bytecode with an opcode this chain does not have.
