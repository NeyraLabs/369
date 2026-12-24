# 06 · Post-quantum signatures on origin records

## Summary

| Item | Status |
|---|---|
| Composite ML-DSA-65 + Ed25519 signatures on origin claims and PQ key bindings | **Live** at the reference relay since 2026-12-10 07:07 UTC (per project docs) |
| Relay checkpoint with a composite signature (`checkpointPq`) | **Live**: written beside the Ed25519 checkpoint; no reader requires it yet |
| Composite signatures on Sign envelopes | **Planned** |
| Validator PQ key roster (secp256k1 role keys bound to ML-DSA-65 keys) | **Built · tested** (signed and verifiable; registration as an origin record pending) |
| Post-quantum keys for chain transactions, block seals and validator votes | **Planned** (nothing built in the client; `docs/ops/CHAIN-PQ-SWITCH.md`, DRIVE369 monorepo, not in this snapshot: "Nothing in this document is built or scheduled") |

The scope is post-quantum signatures **on origin records**. Chain 6290369 itself signs every transaction, block seal
and validator vote with secp256k1 ECDSA.

## 1. Construction

`packages/protocol/src/composite.ts` implements **COMPSIG-MLDSA65-Ed25519-SHA512**, labelled in the code as
"RFC 10073 (November 2026)" (`:1-19`).

```
M'  = "CompositeAlgorithmSignatures2025" ‖ "COMPSIG-MLDSA65-Ed25519-SHA512" ‖ len(ctx) ‖ ctx ‖ SHA-512(M)
sig = ML-DSA-65.Sign(mldsaSK, M', context = Label) ‖ Ed25519.Sign(edSK, M')
```

- Sizes: public key 1952 + 32 = 1984 B; private key = two 32-byte seeds; signature 3309 + 64 = 3373 B (`:29-33`).
- ML-DSA signing is hedged (library default randomness).
- **Verify** (`:122-130`): both halves must verify. Ed25519 is checked strictly (`zip215: false`), so a small-order
  Ed25519 key cannot pass. Malformed input returns false.
- **Documented deviation.** The specification says a component key must not also be used standalone. Here the Ghost
  ID's Ed25519 key also signs classical (v1) objects. Mitigation: domain separation. `M'` always begins
  `CompositeAlgorithmSignatures2025` and the v2 envelope uses context `drive369/v3/signed-v2`, while every classical
  signed object made today begins `drive369/`. Two other signing paths have their own encodings: identity records are signed as
  JSON and mailbox envelopes as their bytes (`messages.ts`); untagged records signed before the tag existed still verify
  (`identity.ts`, `verifyTagged`) (`composite.ts:12-19`). `Identity.sign` refuses any message that begins with the composite prefix. We ask the auditors to check this argument.
- In the app, the Ed25519 half can sign through a non-extractable WebCrypto key (`compositeSignWith`,
  `composite.ts:97-110`).

## 2. Libraries

| Library | Version | Pinned |
|---|---|---|
| `@noble/post-quantum` (ML-DSA-65, FIPS 204) | 0.7.1 | exact, `package.json:16`, `packages/protocol/package.json:38` |
| `@noble/curves` (Ed25519) | 2.4.0 | exact |
| `@noble/hashes` (SHA-512, SHA-256) | 2.4.0 in `packages/protocol/package.json`; tests in this repository run with 1.8.0 (root lockfile) | exact |

## 3. Test vectors

| File | Kind | Provenance |
|---|---|---|
| `docs/test-vectors/composite-mldsa65-ed25519.json` | Known-answer vector, one key, two signatures (empty context and vector context), verified in `packages/protocol/src/__tests__/composite.test.ts:25-35` | Taken from the IETF LAMPS working-group draft repository `lamps-wg/draft-composite-sigs`, `src/testvectors.json` at commit `f0627ab3…` (2026-01-07), file sha256 `a60f697f…`; only the `id-MLDSA65-Ed25519-SHA512` entry kept. The code comment calls it "the RFC's own"; strictly it is the working-group draft's vector. Auditors should confirm it is unchanged in the published RFC |
| `docs/test-vectors/signed-v2.json` | Project vector for the v2 envelope, verify-only (`signedV2Vector.test.ts`) | Project-generated |

## 4. Keys and binding to a Ghost ID

- **ML-DSA seed** = `SHA-256("drive369/v3/ghost-mldsa65" ‖ identity seed)` (`packages/protocol/src/identity.ts:91-118`). Both halves derive from the same identity seed: the composite protects against a break of one
  **algorithm**, not against compromise of the seed.
- **Binding record `pq_key`** (`packages/protocol/src/pqKey.ts:18-31`): body `{v:1, alg:'mldsa65-ed25519',
  pk:<b64url 1984 B>, at}`, signed as a v2 envelope with the key it binds (proof of possession of both halves). The
  Ed25519 half of `pk` must equal the signer's Ghost ID key (`pqKey.ts:66-68`). `pqk` = SHA-256 of the composite
  public key (`signed.ts:134`).
- **Envelope v2** (`signed.ts:121-165`) signs `drive369/v3/signed-v2/<kind>\0<pqk>\0<canonical body>` under context
  `drive369/v3/signed-v2`; the version and `pqk` are inside the signed bytes. `verifyHybrid` checks the `pqk` format,
  key hash = `pqk`, Ed25519 half = signer's Ghost ID, and the composite signature. A verifier for classical envelopes
  refuses any envelope with a `v` field (`signed.ts:221-223`).
- **Where bindings live.** In the Proof of Origin log on the relay (hash-chained, append-only). The first binding per
  Ghost ID wins; a later different key is refused. After a binding, the log refuses an Ed25519-only claim from that
  Ghost ID, and readers classify such a claim as a downgrade. The rule follows the bindings in the log, not a
  configuration flag. The protocol-side rule is in this snapshot (`packages/protocol/src/origin.ts`, tested by
  `packages/protocol/src/__tests__/pqBindingFinal.test.ts` and `deploy/explorer/__tests__/originPq.test.ts`); the
  node-side enforcement (`packages/node/src/origin.ts`) is in the DRIVE369 monorepo only.
- **Dating a binding.** The log's checkpoint head is anchored on chain 6290369 by a secp256k1 transaction, and stamped
  hourly with OpenTimestamps ([07](07-BITCOIN-ANCHORING.md)). The CLI `ghostdrive ledger-verify` proves a binding's
  place up to its first chain-6290369 anchor. A date that does not rest on secp256k1 comes only from the
  OpenTimestamps stamp, checked with `ots verify` against your own Bitcoin node.

## 5. Which objects carry composite signatures

| Object | Composite (v2)? |
|---|---|
| `pq_key` binding | always |
| `origin_claim` | when the signer has a bound PQ key |
| relay `checkpointPq` | written when the relay's own key is bound; not required by readers |
| All other signed kinds (`signed.ts:50-101`: receipts, envelopes, City, storage, …) | no, Ed25519 |

## 6. What stays classical

- Every chain-6290369 transaction, QBFT block seal and validator vote (secp256k1).
- Wallet-signed DAO actions (EIP-712, secp256k1).
- The origin log's anchor transaction (secp256k1 anchorer key).
- The relay's Ed25519 checkpoint, which is the one readers verify.
- Every other Ghost ID signed kind, and origin claims of Ghost IDs that have not bound a PQ key.

## 7. Validator PQ key roster (bound in advance)

- File `config/chain-pq-roster.json`, sha256
  `dc6cfc9d60fe2437d3a920bd22d47d310a64c50dcea6c95e3413d87782780b9e`. <!-- UPDATE-AFTER-DEPLOY: roster hash if rows change -->
- Each row (`fleet/chainPq.ts:17-32`) carries the chain id, a role, a `host` identifier, the role's secp256k1
  address, an ML-DSA-65 public key (1952 B) and a date. Signed bytes:
  `"drive369/chain-pq-roster/v1\0" + JSON.stringify([v, chain, role, host, address, mldsa65, at])`
  (`chainPq.ts:36-38`). All fields, including `host`, are inside the signed bytes.
- `sigEcdsa` is an EIP-191 signature by the role's existing secp256k1 key. `sigMldsa` is a **standalone** ML-DSA-65
  signature with the domain string as context (`chainPq.ts:48-58`). The composite form is not used because the
  composite specification defines no secp256k1 pairing.
- Roles covered: the validators, a non-validator RPC node, the origin anchorer, the DAO admin, DAO gateway and DAO
  reviewer, and the credits issuer and meter. The DAO steward, the credits guardian and the registry signers and
  publishers ([04-CONTRACTS.md](04-CONTRACTS.md#privileged-roles-across-contracts)) have no row yet.
- `verify` checks every row's two signatures and that no role and no ML-DSA key string appears twice (`chainPq.ts:61-84`). It does
  not check that a key is written in canonical base64url (one key written two ways would pass as two), that a secp256k1 address appears once, or that every role that should have a row has one:
  `npx tsx fleet/chain-pq-keys.ts verify <pack>/config/chain-pq-roster.json` (the roster is in the private audit pack).
- Registering the roster's hash as an origin record (so it is anchored on chain and stamped in Bitcoin) is
  **pending**.
- **Purpose.** A link, dated once that registration is done, from each role's secp256k1 key to an ML-DSA-65 key, made while secp256k1 is unbroken, for
  use when the client gains a post-quantum transaction or seal type. What a future Besu release will accept as a
  post-quantum validator key is not known yet. The switch procedure is `docs/ops/CHAIN-PQ-SWITCH.md` in the DRIVE369 monorepo, not in this snapshot (**Planned**).

## 8. Questions for the auditors

1. Does `composite.ts` match the published specification byte for byte, including `M'` and the ML-DSA context?
2. Is the domain-separation argument for reusing the Ed25519 component key sound?
3. Can a v2 envelope be confused with a v1 envelope, or a `pq_key` binding with another kind, at any verifier?
4. Is the downgrade rule complete (including first-binding races and a relay that withholds a binding)? This needs the
   monorepo files named in section 4.
