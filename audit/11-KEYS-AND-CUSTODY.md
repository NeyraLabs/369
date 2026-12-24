# 11 · Keys and custody

The keys that control the chain, its contracts and its records: for each, its algorithm, what it can do, where it is kept,
and what happens when it is rotated, lost or stolen. "Kept" describes the kind of storage the software uses. How the reference testnet's own keys are held is given
to reviewers privately. Section 6 says what production needs.

## 1. In one picture

```mermaid
flowchart TB
  subgraph person["Person's or agent's device"]
    ROOT["Vault root<br/>24 recovery words"] -->|HKDF| SEED["Identity seed, 32 bytes"]
    SEED --> ED["Ed25519 key = Ghost ID"]
    SEED -->|"SHA-256, own label"| ML["ML-DSA-65 key"]
    W["Wallet key, secp256k1"]
  end
  subgraph services["Service hosts"]
    WR["Writer keys: anchorer, DAO gateway,<br/>credits issuer and meter (secp256k1)"]
  end
  subgraph nodes["Validator nodes"]
    VK["Block-seal key, secp256k1<br/>one per validator"]
  end
  subgraph zk["Evaluators and publishers"]
    PK["Pasta key + EVM key per evaluator"]
    PB["EVM key per publisher"]
  end
  ED --> LOG["Origin records"]
  ML --> LOG
  W --> DAO["DAO votes (EIP-712)"]
  DAO -->|"submitted by the gateway"| CHAIN
  LOG -->|"checkpoint, sent by the anchorer"| CHAIN["Chain 6290369"]
  WR --> CHAIN
  VK --> CHAIN
  PK --> REG["ZK registry checkpoints"]
  PB --> REG
  REG -.->|"none published yet"| CHAIN
```

## 2. User and agent keys

| Key | Algorithm | What it signs | Where it is kept | Post-quantum |
|---|---|---|---|---|
| Ghost ID | Ed25519, from the identity seed (`packages/protocol/src/identity.ts:91-118`) | Origin records, leaf requests, every other signed kind | Derived on the user's device from the vault root; no server issues or stores it. Signing uses a non-extractable WebCrypto key (an extractable copy exists for a moment, to derive the public key), but while the vault is open its seed is in the application's memory (`identity.ts:90-121`) | Not alone |
| Ghost ID, ML-DSA half | ML-DSA-65 (FIPS 204), seed = SHA-256 of a label and the identity seed | The post-quantum half of a composite signature | Derived on the device from the same seed; held in memory while the vault is open | **Yes** |
| Wallet | secp256k1 (EIP-712) | DAO proposals and votes | The user's own wallet | No |

- **Recovery.** The 24 recovery words restore the vault root, and with it both halves of the Ghost ID (the application code for the
  words is in the monorepo, not in this snapshot). Older vaults were derived from a wallet signature: there, the wallet is the
  way back in.
- **Theft.** Whoever has the vault root has both halves. The composite protects against a broken algorithm, not a stolen
  seed. The first post-quantum key bound to a Ghost ID is final ([06](06-POST-QUANTUM-SIGNATURES.md#4-keys-and-binding-to-a-ghost-id)):
  a person whose seed is stolen moves to a new Ghost ID.

## 3. Network and service keys

| Key | Algorithm | What it can do | Where it is kept | Changed by |
|---|---|---|---|---|
| Validator (one per validator) | secp256k1 | Proposes and seals blocks, votes on the validator set | A file in the node's data folder, read by Besu at start | New key; the other validators vote the old address out and the new one in (more than half of the set) |
| Validator admin token key | RS256 (RSA) | Signs the short-lived tokens that open the `PERM` and `QBFT` RPC methods | With the administrator; each validator holds only the public key (`network/config.validator.example.toml`) | Replace the public key on every validator, one restart at a time |
| Service RPC token key | RS256 (RSA) | Signs the tokens services use to reach the RPC | With the administrator | As above |
| Origin anchorer | secp256k1 | Sends the origin log's checkpoint to the chain. This is a transport key: any allowlisted sender could send one, and a checkpoint counts only if it matches the log | With the log service | New address on the account allowlist, old one removed |
| DAO gateway | secp256k1 | Submits users' signed DAO actions. It cannot sign for a user, and any other allowlisted sender can submit them. On the live `VoiceMinterV2` it also holds the `mirrorer` role | With the gateway service | The allowlist; the `mirrorer` role by the DAO admin (`setRoles`) |
| Credits issuer, guardian, meter | secp256k1 | Section "AgencyCreditsV2" of [04](04-CONTRACTS.md) | One key per role; the contract refuses the same address for two roles | Delayed handover in the contract |
| Origin log signer | Ed25519, and ML-DSA-65 beside it | Signs the log's checkpoints (Ed25519 in `origin.ts`; the composite signature is made by the log server, not in this repository) | With the log service | A new log identity, announced to readers |
| DAO reviewer, steward | secp256k1 | [04](04-CONTRACTS.md#kernelboardv5) | Reviewer: with the reviewing service. Steward: a person's wallet | `setReviewer`; two-step for the steward |
| Agency administrator | secp256k1 | Invites, removes and reclaims inside one agency | The agency's own wallet | The issuer proposes, delayed |
| Registry Safe owner (one today) | secp256k1 | Schedules and executes changes to `RegistryAnchorV3` through the 72 h timelock | A software wallet of the owner; a phone or hardware wallet before real value | The Safe replaces its owner, at once. The owner's own right to cancel in the timelock is separate and is removed through the timelock |
| DAO admin | secp256k1 | The most powerful contract key: see [04](04-CONTRACTS.md#privileged-roles-across-contracts) | With the administrator; deploy scripts read it from a file | Two-step handover for `Voice369` and `RegistryAnchor`; new contracts for the rest |

**Besu cannot revoke a token.** A token is valid until it expires, or until the node stops trusting the key that signed it.
Tokens should therefore be short-lived and name the methods they allow.

**Post-quantum.** The keys that sign transactions and blocks are all secp256k1; the token keys are RSA. The validators and the main writer and admin roles also have an
ML-DSA-65 key bound to their address in a signed roster ([06](06-POST-QUANTUM-SIGNATURES.md#7-validator-pq-key-roster-bound-in-advance)). The tool makes
each key on the machine that will use it, as a `0600` file (`fleet/chain-pq-keys.ts`). They sign nothing on the chain yet: Besu has no post-quantum
transaction or seal type.

**Not in this table.** The write gateway's sender and the epoch publisher and governance keys do not exist yet, because their
contracts are not deployed. The application also has mailbox and device keys (`packages/protocol/src/identity.ts`), which have no
power over the chain.

## 4. Zero-knowledge registry keys

| Key | Algorithm | What it signs | Where it is kept | Changed by |
|---|---|---|---|---|
| Evaluator, Pasta (3) | Schnorr over Pallas | Registry entries; 2 of 3 checked inside the circuit | The evaluator's own machine: a `0700` folder with `0600` files, made once, never overwritten (`scripts/registry-evaluator/evaluator.mjs`) | A new committee: new registry genesis proof and new anchor |
| Evaluator, EVM (3) | secp256k1 (EIP-712) | Checkpoints; 2 of 3 checked by the anchor | Same folder | `setSigners` by the anchor's admin |
| Publisher (2) | secp256k1 | Endorses a checkpoint after verifying its SNARK | A file read by `packages/contracts/scripts/registry-publish.ts` | `setPublisher` by the anchor's admin |

The verification key is public and is not a secret: the current key's hash is pinned in the code. `RegistryAnchorV3` pins the same key;
the first anchor pins the previous one. o1js uses a
transparent setup, so there is no trusted-setup secret to protect.

## 5. What happens if a key is lost or stolen

| Key | Lost | Stolen |
|---|---|---|
| One validator key | The chain goes on while ⌈2n/3⌉ validators answer. The key is replaced, not restored | One key gives one seal: it cannot make a block final or change the validator set alone. It is voted out |
| Several validator keys | With n − ⌈2n/3⌉ + 1 or more unavailable, the chain halts (for n = 4: two) | With ⌈2n/3⌉ or more, the thief can finalise blocks of their own. History under a confirmed Bitcoin stamp can still be checked |
| Validator admin token key | Administration stops until a new public key is installed | Whoever can also reach a validator's loopback RPC can change its allowlist and its votes |
| Anchorer | No checkpoint reaches the chain until another allowlisted sender is set up; the log, its signed checkpoints and their Bitcoin stamps continue | False checkpoints can be written; they do not match the log, and earlier stamped ones remain |
| DAO gateway | Submission through the gateway stops; other allowlisted senders can still submit | No forged votes. If the same key holds the `mirrorer` role, it can set stake-backed Voice as it likes: mint up to the cap per account, or burn it and leave a debt; `VoiceMinterV2` has no cap over all accounts (`VoiceMinterV3` does) |
| Credits issuer | The guardian proposes a new issuer, which accepts after 7 × `changeDelay` and within 7 days of that. (While the issuer key's approval of the address is in force, `changeDelay` is enough) | Credits can be issued up to the daily cap. On the live `AgencyCreditsV2` the guardian's pause does not fully contain this: `revoke` works while paused and has no ceiling, and the thief can cancel each replacement it has not approved. `AgencyCreditsV3` closes the pause and `revoke` gaps |
| Credits guardian | The issuer proposes a new one; 7 × `changeDelay` | The thief can pause and unpause, cancel changes (not its own replacement) and propose an issuer; the issuer can cancel that proposal unless its approval of the address is in force. It cannot issue or move credits |
| Safe that owns the registry timelock (the DAO contracts can use the same pair or their own) | With one signer, its loss freezes administration for good; the contracts keep running | The Safe's own owners and modules can be changed at once. A change to a contract can be scheduled, waits at least 72 h in public, and can be cancelled by any canceller (the Safe and the addresses named at deployment). A key that is only a canceller can block changes, its own removal included. With one signer, that key is also the Safe |
| DAO admin | All four contracts stay without an administrator, unless a successor was already proposed for `Voice369` and `RegistryAnchor`; contracts are replaced | Every power in the DAO admin row of [04](04-CONTRACTS.md#privileged-roles-across-contracts), with no delay. The successor contracts put this role behind a 72 h timelock |
| One evaluator or publisher | The two other evaluators must then both sign. With two publishers and a threshold of two, losing one stops publishing until the admin replaces it or lowers the threshold | Not enough alone: 2 of 3 signatures and 2 endorsements are needed |

## 6. Known limits, and what production needs

- **No hardware-backed keys.** The software reads chain and service keys from files. HSM or KMS signing is not built.
- **One organisation** holds the validator, admin, evaluator and publisher keys. A threshold protects against losing one
  key where one is spare: today that is one evaluator of three. Both publishers are needed, and the Safe has one signer. No
  threshold here protects against the organisation itself.
- **The DAO admin acts without delay** until the successor contracts are deployed and the timelock has accepted their administration.
- **A Ghost ID cannot replace its post-quantum key**, and there is no revocation record. A new Ghost ID starts a new history.

Before real value depends on the chain: hardware-backed keys for validators and admin roles, a Safe with several signers,
evaluators and validators held by independent organisations, and a rehearsed rotation of every key above.
[12](12-ORGANIZATION-KEYS.md) sets this out for an organisation that holds its own keys: how many, who, and what is tested.
