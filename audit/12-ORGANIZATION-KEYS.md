# 12 · Running it with an organisation's own keys

How a government body, a bank or any other organisation holds the keys itself, with several people behind every
decision. [11](11-KEYS-AND-CUSTODY.md) lists what each key can do. This document says how many of them there should be, who
should hold them, how they are set up and replaced, and which parts of this are tested today.

**The reference testnet does not look like this yet.** It is a testnet run by one organisation: its validators,
evaluators, publishers and administrators are all ours, and the registry's Safe has one signer. Most of the numbers
below are settings; the evaluators' 2 of 3 is fixed by the circuit, and the deploy script sets the contract's two registry thresholds to 2. What follows is the setup for an organisation's own network and for our mainnet.

Labels in this document:

| Label | Meaning |
|---|---|
| **Live** | In use on the reference testnet |
| **Tested** | Played through with the real contracts on a local chain, in the test suite or a rehearsal; not on the testnet |
| **Supported** | The software allows it; we have not tested this exact setup |
| **Not built** | Needs work before anyone relies on it |

## 1. The idea: no key decides alone

```mermaid
flowchart TB
  subgraph org["The organisation"]
    ADM["Administration Safe<br/>3 of 5 officers"]
    OVS["Oversight Safe<br/>2 of 3, other people"]
    EV["Evaluators<br/>2 of 3 must sign"]
    PB["Publishers<br/>2 of 2 or 2 of 3"]
    VAL["Validators<br/>⌈2n/3⌉ must seal"]
  end
  ADM -->|"proposes a change"| TL["Timelock<br/>72 hours, in public"]
  OVS -->|"can only cancel"| TL
  TL -->|"then it can run"| REG["Registry contract"]
  EV -->|"sign entries and checkpoints"| REG
  PB -->|"verify the proof, then publish"| REG
  VAL -->|"blocks"| CHAIN["The organisation's chain"]
  REG --- CHAIN
```

- **Several keys for each decision.** With the quorums in section 3, one lost or stolen key of an administrator, overseer,
  evaluator or validator neither stops the system nor takes it over. A few service roles still act alone; section 4 lists
  what each of them can do.
- **Separate people for separate powers.** Those who propose a change are not those who can stop it.
- **Time to react.** A change to the registry contract waits 72 hours where everyone can see it. A change of the Safe's own
  signers does not wait.
- **The organisation makes its own keys**, on its own devices. We never need to see, make or store them.

## 2. Two ways to use it

| | A · The organisation's own network | B · Roles in a shared network |
|---|---|---|
| Who runs the validators | The organisation, or several bodies together | Several independent organisations, each with a few |
| Who can change the rules | Only the organisation | The shared administration Safe, with the organisation as one of its signers |
| What it depends on us for | The software and its updates | The software, and the other operators |
| Fits | State registers, regulated bodies, closed data | Partners who want one common history |
| Status | Besu and the contracts: **Supported**; the network definition is in [`network/`](../network/). The ZK registry on another chain id: **Not built** (section 5) | **Supported** by the contracts and by Besu; today every role on the testnet is held by us |

For a government body we recommend **A**. With hourly Bitcoin timestamps of its block hashes, an outsider who kept a stamp
can prove that this block existed by then, and can notice a later rewrite. A timestamp does not show that every record was
entered, or that an evaluation was right.

## 3. How many keys, and who holds them

| Role | Smallest sensible setup | Recommended | Held by | Status |
|---|---|---|---|---|
| Validators | 4 (one may fail) | 7 or 10, in at least four sites | Separate teams or bodies, one key per machine | **Live** with one organisation; several: **Supported** |
| Administration Safe | 2 of 3 | **3 of 5** | Named officers from different departments, one hardware wallet each | 3 of 5 and 2 of 2: **Tested** in contract tests. Live: 1 of 1. Hardware wallets: **Supported**, not tested |
| Oversight Safe (can only cancel) | 2 of 3 | **2 of 3** | Audit, security or a supervisory body; nobody from administration | **Tested**: contract tests, and the deploy script in a rehearsal. Not on the testnet |
| Evaluators | 2 of 3 | 2 of 3 (fixed by the circuit) | Three people or bodies who may disagree with each other | **Live** as keys, no checkpoint published yet |
| Publishers | 2 of 2 | 2 of 3 | Machines run by different teams | 2 of 2: **Live** as keys; full publication: **Tested** |
| Credits: issuer, guardian, meter | 3 different keys | Issuer and guardian each a Safe | Finance; security; the metering service | Three keys: **Live**. A Safe in a role: **Supported** |
| Service keys (log anchorer, gateways) | One per service | One per service, replaced on a schedule | The service host | **Live** |

**Validators in numbers.** With n validators, a block needs ⌈2n/3⌉ seals and the chain tolerates f = ⌊(n − 1)/3⌋ faulty ones.

| Validators | Needed for a block | May fail or be hostile | No single party should hold more than |
|---:|---:|---:|---:|
| 4 | 3 | 1 | 1 |
| 7 | 5 | 2 | 2 |
| 10 | 7 | 3 | 3 |

If one party stays within the last column, it can neither halt the chain nor finalise a false block on its own. For
machines that are only switched off, the limit is n − ⌈2n/3⌉: the same for the numbers above, and one more for some others
(for n = 9, three may be off, but only two may be hostile). No site should hold more machines than that, or a power
cut there stops the chain.

## 4. What one key can still do

### Why oversight is a Safe and not a single key

A canceller can stop any scheduled change. That includes the change that would remove the canceller. So one stolen canceller
key can block every change without end. The test suite shows it
([`test/OrganizationKeys.ts`](../packages/contracts/test/OrganizationKeys.ts), last case).

- With an **oversight Safe of 2 of 3**, one stolen key blocks nothing, and one lost key does not end oversight.
- The administration Safe is also a canceller, because OpenZeppelin gives that right to the proposers named when
  the timelock is deployed. A proposer added later does not get it by itself.
- Two dishonest or stolen oversight keys can still block every change. They cannot make one. The way out is then a new
  contract, so choose those three holders with the same care.

`RegistryTimelock` takes its cancellers when it is deployed. Without other settings
the deploy script makes **every administration signer a canceller on their own**, which suits one owner and is exactly what this
section warns about for five. An organisation gives it an oversight Safe (section 5, step 6); then no single person can cancel. On a timelock that already exists, a new canceller is granted and
an old one revoked through the timelock, 72 hours each; replacing a signer in the Safe does not change who can cancel.

### Service roles that act alone

| One key of | Can do alone | Cannot do | Limit |
|---|---|---|---|
| Credits meter | Spend credits of any account | Issue, move or return them | A ceiling per account and hour |
| Credits issuer | Issue, return and take back credits | Lift a fresh guardian pause | A daily ceiling each way in `AgencyCreditsV3`, which is not deployed yet. In the live `AgencyCreditsV2` taking back has no ceiling and works during a pause ([11](11-KEYS-AND-CUSTODY.md)) |
| Credits guardian | Pause, again and again; lift a pause; cancel changes; propose a new issuer, who can take over after 7 × `changeDelay` unless the issuer cancels | Issue, spend or take credits | None on pausing: a stolen guardian key can keep the service stopped until it is replaced |
| Publisher, with 2 of 2 | Stop publication by not signing | Publish alone | Use 2 of 3 |

An issuer or guardian that is a Safe needs several people for each of these.

### Not covered yet

- The DAO's switch script (published once the DAO has moved) has no oversight Safe: it makes each signer a canceller and refuses other
  cancellers in its final check. An organisation that runs the DAO contracts needs that added. **Not built.**
- No script sends the cancellation from an oversight Safe. Its holders call `cancel(id)` on the timelock through their own Safe
  tool; `registry-v3-admin.ts status` prints the id. The contracts' part of this is **Tested**.

## 5. Setting it up

1. **Decide on paper.** Fill in the table in section 9: roles, people, thresholds, sites.
2. **Make the keys.** Each holder makes their own, on their own device, with a second person present. Only the address or the
   public card leaves the device.
   - Safe signers: a hardware wallet.
   - Evaluators: `node evaluator.mjs init`, then `card` ([`scripts/registry-evaluator`](../scripts/registry-evaluator/README.md)).
     The card proves possession of both keys and holds no secret.
   - Validators: Besu makes the node key on the machine. `fleet/chain-pq-keys.ts` makes a post-quantum key beside it and binds
     the two with both signatures.
3. **Back up.** Each holder keeps an encrypted offline copy in another place. Validator keys are not backed up: a lost one
   is replaced (section 6).
4. **Check the cards and addresses in person** or over a second channel, so nobody can swap one on the way.
5. **Start the network** with the organisation's own genesis file, chain id and allowlists.
6. **Deploy** the two Safes, the timelock and the registry contract. The deploying key gets no role. The deploy script
   ([`deploy-registry-v3-drive369.ts`](../packages/contracts/scripts/deploy-registry-v3-drive369.ts)) takes `SAFE_OWNERS` and
   `SAFE_THRESHOLD=3` for administration, `OVERSIGHT_OWNERS` and `OVERSIGHT_THRESHOLD=2` for oversight. It refuses one person in
   both and an oversight threshold of 1, and reads every value and role back.
7. **Rehearse** a loss, a theft and a normal change before real use. Sign the minutes.

The registry tooling is still written for chain 6290369: the chain id is a constant in the ZK circuit, the evaluator kit, the
checkpoint signatures, the manifest checks and the deploy scripts. A separate network with its own chain id needs all of
them changed and rehearsed, with a new verification key. That work is **not built** as a ready-made option.

## 6. When a key is lost or stolen

| Key | What still works | What to do | How long | Status |
|---|---|---|---|---|
| One administration signer (3 of 5) | Everything: four remain | Three others replace it in the Safe (`swapOwner`) | At once | **Tested** |
| Two administration signers | Changes still possible with the remaining three | The three replace both | At once | **Supported** |
| Three administration signers **stolen** | Oversight can cancel what they schedule. It cannot undo a change of the Safe's own signers, which has no delay | Oversight cancels every change; move to a new contract | Cancelling: before each change is ready. A new contract: a planned change | Cancelling: **Tested** |
| One oversight signer (2 of 3) | Everything | The other two replace it | At once | **Supported** (same Safe code) |
| One evaluator, checkpoint key | Two of three still sign | Administration sets a new list (`setSigners`) | 72 h | **Tested**; the publishing script reads the current list from the contract |
| One evaluator, entry key (Pasta) | Two of three still sign. A thief has one signature of the two needed | A new committee: new genesis proof and new registry contract | A planned change | First deployment **Tested**; moving an existing registry: **not built** |
| One publisher | With 2 of 3: everything. With 2 of 2: publishing waits | Add the new publisher, then remove the old one (`setPublisher` twice). Do not lower the threshold: the remaining key could then publish alone | 72 h | **Tested** |
| One validator | The chain, while ⌈2n/3⌉ answer | Vote the old address out and a new one in | Minutes, once the validators vote | Voting one in: **Live** |

**After any theft, replace the key even if the threshold protected you.** The next theft would otherwise count as the second.

**The evaluator committee is the least flexible part.** Its hash is fixed in the proof, and in the contract from its
deployment. Changing one evaluator's entry key means a new contract, and after the first checkpoint also a new registry. The
old one stays readable. An organisation should therefore choose its evaluators before it deploys.

## 7. The same steps, tested

| What | Where |
|---|---|
| 3 of 5 administration and 2 of 3 oversight: two signers are refused, three must wait 72 h, oversight cancels, a replaced signer no longer counts, a stolen evaluator key is replaced and the new committee publishes | [`test/OrganizationKeys.ts`](../packages/contracts/test/OrganizationKeys.ts), with Safe 1.4.1's own code |
| The whole path with real proofs: three new evaluators, deployment, a proof of two entries, two signatures, two publishers, the light client, a change through the timelock, the move from one signer to two | [`scripts/rehearse-registry-v3.ts`](../packages/contracts/scripts/rehearse-registry-v3.ts) |
| Random sequences of valid and invalid calls, compared with an independent model | [`test/ChainInvariants.ts`](../packages/contracts/test/ChainInvariants.ts) |
| The deploy script with 3 of 5 administrators and an oversight Safe: nobody can cancel alone | the same rehearsal |
| Any machine can check a proof without a key and without us, given the committee hash the contract shows (`--committee-hash`) | [`scripts/verify-checkpoint.ts`](../scripts/verify-checkpoint.ts) |

On 24 December 2026 the second row ran on one node of the reference network, against a local chain and with
throwaway keys. It used made-up entries and one machine played every role; it did not cover people scoring a real proposal
or the two publishers' own machines. A later run the same day, on a maintainer's machine, published with the publishers' own script. Several nodes then each verified the same proof on their own. Each accepted it, refused a copy with one
changed character, and refused it when the committee was a different one. This was a rehearsal. The testnet's registry still holds no
checkpoint: two of its three evaluators have to sign the first one.

## 8. From testnet to mainnet

| | Reference testnet today | Mainnet, or an organisation's network |
|---|---|---|
| Registry administration | Safe 1 of 1, 72 h timelock | Safe 3 of 5, 72 h timelock |
| Right to cancel | The same single owner | A separate oversight Safe, 2 of 3 |
| DAO administration | One key, no delay. Contracts with a timelock are built and tested, not deployed | Behind a Safe and a timelock |
| Evaluators and publishers | All held by us | Independent people or bodies |
| Validators | One organisation | No party above the limit in section 3 |
| Key storage | Files with restricted access; a software wallet | Hardware wallets for people. HSM for validators: **not built** (Besu takes a node key from an external security module only through a plugin) |
| Chain signatures | secp256k1 | secp256k1, until the client supports a post-quantum one. Origin records of identities with a bound post-quantum key already use ML-DSA-65 with Ed25519 |
| External audit | Not done | Done, with findings closed |

We will not call a network production-ready before the right-hand column is true for it.

## 9. Sheet to fill in

| Role | Threshold | Holder (post, not name) | Device | Backup place | Deputy |
|---|---|---|---|---|---|
| Administration 1–5 | 3 of 5 | | | | |
| Oversight 1–3 | 2 of 3 | | | | |
| Evaluator 1–3 | 2 of 3 | | | | |
| Publisher 1–3 | 2 of 3 | | | | |
| Validators | ⌈2n/3⌉ of n | | | not backed up | |
| Credits issuer / guardian / meter | separate keys | | | | |

Rules for the sheet: nobody appears in both administration and oversight; no evaluator is also a publisher; no site and no
body holds more validators than section 3 allows; every role has a deputy; and the filled-in sheet is confidential.
