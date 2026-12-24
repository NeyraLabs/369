# 08 · Threat model

This is a threat model of the **technology**: the cryptography, the consensus configuration, the contracts and the
verification tools. Physical deployment and operations are outside this audit. What each key can do and what
its theft means: [11](11-KEYS-AND-CUSTODY.md).

## 1. What we protect

| Asset | Where it lives | Why it matters |
|---|---|---|
| Chain history and finality | QBFT blocks on chain 6290369 | Every on-chain record rests on it |
| Liveness (a block every 2 s) | QBFT | Writers stop when the chain halts |
| Validator set and allowlists | Block headers; node permission files | Decide who seals and who writes |
| Credits balances | AgencyCreditsV2 | Prepaid service value |
| Governance weight and outcomes | Voice369, VoiceMinterV2, KernelBoardV5 | DAO decisions |
| Registry checkpoints | RegistryAnchorV3 | Append-only; once anchored, cannot be removed |
| Origin records and PQ key bindings | Proof of Origin log, on-chain checkpoint heads, OpenTimestamps proofs | Evidence of who signed a hash, and by when |
| Statements and `.ots` proofs | Published by the explorer | Needed to check the Bitcoin anchoring guarantee |

TestDRIVE369 and its faucet hold no value (test units).

## 2. Adversaries

| Adversary | Assumed capability |
|---|---|
| Anonymous internet user | Calls the public read RPC and the relayer endpoints; signs any message with keys of their own |
| Holder of governance weight | Proposes and votes on KernelBoardV5 |
| Allowlisted writer | Sends any transaction from one allowlisted key at zero gas price, including contract creation, within the gas limits |
| Faulty or malicious validator | Holds one validator key; proposes on its turns; may equivocate |
| Holder of a privileged contract role | Can call exactly the functions listed for that role in [04](04-CONTRACTS.md#privileged-roles-across-contracts) |
| Dishonest evaluator or publisher | Holds one committee or publisher key |
| Future quantum adversary | Can forge secp256k1 and Ed25519 signatures. Cannot find SHA-256 preimages or forge ML-DSA-65 |

## 3. Assumptions

We ask the auditors to say where an assumption is too strong.

### 3.1 Cryptographic

| Assumption | Used by |
|---|---|
| secp256k1 ECDSA is unforgeable today | Transactions, block seals, validator votes, EIP-712 actions, committee checkpoint signatures |
| Ed25519 is unforgeable today | Ghost ID signatures, relay checkpoints, leaf requests |
| ML-DSA-65 (FIPS 204) is unforgeable, including against quantum adversaries | Composite signatures; validator PQ key roster |
| A composite signature is unforgeable if **either** ML-DSA-65 or Ed25519 is | Origin records and `pq_key` bindings |
| SHA-256, SHA-512 and Keccak-256 are collision- and preimage-resistant | Block hashes, envelopes, `pqk`, statements, leaves |
| Poseidon over the Pasta field is collision-resistant; Pasta Schnorr is unforgeable | Registry circuit (entry folding, committee hash, entry signatures) |
| Pickles / Kimchi (o1js 2.15.0) is sound and zero-knowledge | Registry and reward-batch proofs |
| Bitcoin's proof of work makes an earlier block with a chosen commitment infeasible to produce later | OpenTimestamps anchoring |

### 3.2 Consensus

- At most **f = ⌊(n − 1)/3⌋** validators are Byzantine. Under that bound, two conflicting blocks cannot both be
  final at one height ([03](03-CONSENSUS-AND-CONFIG.md#3-qbft-fault-tolerance-and-finality)).
- If more than f validators collude, the safety guarantee no longer holds: with enough of them, conflicting blocks can be
  finalised or history rewritten. Blocks covered by
  a verified Bitcoin stamp can still be checked against the stamp ([07](07-BITCOIN-ANCHORING.md#4-guarantee)).
- Validator clocks are close enough for QBFT round timers and for contract time windows (`block.timestamp`).
- Permissioning is a Besu configuration, not a consensus rule; see question 1 below.
- Validator decentralisation is not claimed: the reference testnet is a permissioned network.

### 3.3 Contracts

- Each privileged role can do exactly what [04](04-CONTRACTS.md) lists, no more.
- Several admin actions take effect with no delay (listed in
  [04](04-CONTRACTS.md#which-changes-take-effect-without-delay)). Holders of governance weight and credits trust the
  holders of those roles. `RegistryAnchorV3` is administered through a timelock with a 72 h
  minimum delay; `VoiceMinterV3` and `KernelBoardV6` are built for the same and are not deployed yet. The Safe that owns the
  timelock has one signer today, and changes to the Safe itself (owners, modules) take effect at once.
- No contract is upgradeable. A wrong deployment is replaced, not patched.
- Writing is limited by each node's account allowlist (local configuration, not a consensus rule) and by the block gas limit.

### 3.4 Zero-knowledge

- The circuit proves the statement in [05](05-ZK-CHECKPOINTS.md#what-a-valid-proof-states) and no more.
- SNARK validity is checked off chain (publishers, prover, light client). The anchor stores only the proof's
  hash. Readers rely on at least one honest publisher having verified the proof, or verify it themselves.
- The off-circuit checks (no entry listed twice in the manifest, entry bound to an Adopted proposal, `minLevel == 2`) are
  run by every party that must run them. The circuit itself refuses a signature folded twice or out of order.
- Fewer than 2 of the 3 evaluators are dishonest.

### 3.5 Post-quantum signatures

- Reusing the Ghost ID's Ed25519 key as the composite's classical half is safe because of domain separation
  ([06](06-POST-QUANTUM-SIGNATURES.md#1-construction)).
- A `pq_key` binding is trustworthy only if its date is earlier than any quantum forgery. That date comes from the
  on-chain checkpoint (secp256k1) and, independently of any elliptic-curve key, from the OpenTimestamps stamp.

### 3.6 Bitcoin anchoring

- Verifiers who need a date that does not rest on secp256k1 or Ed25519 run `ots verify` against a Bitcoin node they
  trust, and keep the statements and proofs.
- Blocks after the newest attested stamp are not covered.

### 3.7 Libraries

OpenZeppelin Contracts 5.6.1, o1js 2.15.0, `@noble/post-quantum` 0.7.1, `@noble/curves` 2.4.0, `@noble/hashes` 2.4.0 (1.8.0 in this repository's root lockfile)
and the reference OpenTimestamps client are correct. The npm packages are fixed by lockfiles (`@openzeppelin/contracts`
is declared `^5.6.1` in `packages/contracts/package.json:24` and locked at 5.6.1; the others are pinned exactly). The
OpenTimestamps client is installed with `pip` without a version pin (`fleet/origin-ots.sh:26, 46`).

## 4. Attack surfaces

| Surface | Entry | What to look for |
|---|---|---|
| Contracts | Allowlisted senders; signed messages through relayers | Role misuse, replay, accounting errors, unbounded loops |
| EIP-712 domains without `chainId` | `SignedActions`, `TestDriveFaucet369` | By design; `chain` is in the signed message |
| Public read RPC | Fixed method list (`deploy/explorer/chain.mjs:475-494`) | Completeness of the read-only boundary; `eth_call` gas cap |
| Relayers and write gateway | Signed user requests | Signature checks, replay, quota bypass |
| ZK pipeline | Manifest, batch, evaluator kit, publishers, light client | Off-circuit checks; score privacy |
| PQ verification | Origin log, explorer, CLI | Downgrade, first-binding races, domain separation |
| OpenTimestamps | Statement format, proof parsing, explorer checks | Statement ambiguity; parser robustness; overstated status |
| Dependencies | npm packages, Besu release | Lockfiles; Besu verified by hash |

## 5. Questions for the auditors

1. Does Besu 26.11 local account permissioning apply to transactions in blocks **imported** from another proposer, or
   only to the local pool and to locally proposed blocks?
2. Can full 30M-gas blocks every 2 s push block import time past `requesttimeoutseconds = 4` and cause round changes?
3. Is the drift of `target-gas-limit` by one hostile proposer bounded in practice?
4. Can any path other than the listed roles change Voice supply, credits supply or a registry checkpoint?
5. Can a signature for one DAO contract, or for one KernelBoard version, be replayed on another?
6. Is the registry circuit sound for the stated statement, and are the off-circuit checks complete?
7. Is the composite construction byte-exact to the specification, and is its domain separation from classical Ed25519
   sound?
8. Is the downgrade rule complete (first-binding races, a log that withholds a binding)?
9. Does the Bitcoin anchoring statement and its verification give exactly the guarantee stated in [07](07-BITCOIN-ANCHORING.md)?
10. Does any public text or status label overstate what the code proves (ZK status, Bitcoin anchoring, PQ coverage)?
