# Glossary

| Term | Meaning |
|---|---|
| **6290369** | Chain id of the Drive 369 reference testnet |
| **Adopted** | KernelBoardV5 proposal status after a passing vote; only Adopted proposals can become registry entries |
| **Allowlist** | Besu local-file permissioning: the node allowlist (enodes allowed to connect) and the account allowlist (senders allowed to have transactions admitted) |
| **Anchorer** | Service that writes Proof of Origin checkpoint heads into transactions with a zero gas price on chain 6290369 |
| **Besu** | Hyperledger Besu, the Ethereum client used unmodified (version 26.11.0) |
| **Composite ML-DSA-65 + Ed25519** | See *Composite signature* |
| **Leaf request** | An Ed25519-signed request from a Ghost ID that commits to a salted content hash; the unit the write gateway submits |
| **Built · tested** | Status label: code and tests exist and pass; not in use on the reference testnet (a contract may already be deployed: the text then says so) |
| **Checkpoint (registry)** | A `RegistryAnchorV3` entry `{head, count, baseHead, baseCount, proofHash, …}` naming a recursive ZK proof |
| **Committee** | The three evaluators whose Pasta keys sign registry entries (2 of 3) and whose EVM keys sign checkpoints (2 of 3) |
| **committeeHash** | Poseidon hash of the committee's Pasta keys; public input of the registry circuit; immutable in the anchor |
| **Composite signature** | ML-DSA-65 and Ed25519 signatures over the same message representative `M'`; valid only if both verify (COMPSIG-MLDSA65-Ed25519-SHA512) |
| **DAO admin** | The EOA `0x43Cc…1F9A` holding the admin roles listed in [04](04-CONTRACTS.md#privileged-roles-across-contracts) |
| **Downgrade** | An Ed25519-only origin claim from a Ghost ID that has already bound a post-quantum key; refused by the log and flagged by readers |
| **EIP-712** | Typed structured-data signing for Ethereum |
| **Entry hash** | Poseidon hash binding a registry entry to (chain, board, proposal id, content hash) |
| **Endorsement generation** | `RegistryAnchorV3` counter bumped by every change of signers, publishers or thresholds; endorsements of an earlier generation no longer count |
| **Epoch (QBFT)** | 30,000 blocks; pending validator votes are cleared at each boundary |
| **Evaluator kit** | `scripts/registry-evaluator/evaluator.mjs`; signs registry entries and checkpoints |
| **Ghost ID** | A user identity in the Ghostdrive protocol: an Ed25519 key (and, after binding, a composite key) derived from an identity seed |
| **Live** | Status label: deployed and running on the reference testnet, and in use |
| **Manifest** | `config/registry/manifest.json`: public, ordered list of registry entries; the fold order |
| **minLevel** | Public input of the registry circuit; the lowest entry level accepted; verifiers require 2 |
| **ML-DSA-65** | Module-lattice digital signature algorithm, FIPS 204, parameter set 65 |
| **nSLOC** | Normalised source lines of code: non-blank, non-comment lines |
| **OpenTimestamps (OTS)** | Protocol that aggregates digests through public calendars into Bitcoin transactions; `ots verify` checks a proof against a Bitcoin node |
| **Origin claim** | A signed record in the Proof of Origin log stating that a Ghost ID published a given content hash |
| **Pasta** | The Pallas and Vesta curves used by o1js |
| **Pickles / Kimchi** | o1js recursion layer and proof system |
| **Planned** | Status label: designed or documented; not built |
| **pq_key** | The record that binds a composite public key to a Ghost ID |
| **pqk** | SHA-256 of a composite public key; carried inside v2 envelopes |
| **Proof of Origin log** | Hash-chained, append-only log of origin claims and bindings kept by the relay |
| **Publisher** | Account allowed to call the registry anchor's `publish`; two must endorse the same checkpoint |
| **QBFT** | The Byzantine-fault-tolerant consensus protocol used by Besu for permissioned networks |
| **q** | QBFT quorum, ⌈2n/3⌉ commit seals |
| **Roster (validator PQ key)** | `config/chain-pq-roster.json` (private audit pack): each validator's and the main writer and admin roles' secp256k1 addresses bound to ML-DSA-65 keys |
| **Voice** | Non-transferable governance weight (Voice369) |
| **VK** | Verification key of a circuit; clients trust only pinned VKs |
| **Write gateway** | Service (Built · tested) that checks users' signed leaf requests and submits them to `EpochLeaves` with one allowlisted key |
| **x402** | HTTP payment protocol; here, a facilitator settling TestDRIVE369 payments |
| **zeroBaseFee** | Besu genesis option keeping the EIP-1559 base fee at 0 |
