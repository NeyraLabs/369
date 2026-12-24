# Golden registry v2

Implements the whitepaper review §5.4–5.5. Code: `src/components/zk/RegistryV2Program.ts` (circuit),
`registryV2.ts` (toolkit), `registryAnchor.ts` (anchor rules), `packages/contracts/contracts/RegistryAnchorV3.sol`
(the anchor on DRIVE 369 Network; `RegistryAnchor.sol` is the first version, deployed once and never used, kept as the
record of that deploy and for the Base suites).

## What a checkpoint proves

For the whole history since genesis, with one constant-size recursive proof:

1. Every entry has a LEAN score between 85 and 100 (white paper v2.2, §8.1). The score is a private input: the proof
   shows it passed, it does not publish it.
2. Every entry's evidence level is at least the declared threshold `minLevel` (E2 by default) and at most E6
   (Table 8). The threshold is fixed for the history in the public state, like the committee.
3. At least 2 of the 3 committee evaluators signed `(domain, chain, committeeHash, index, entryHash, score, level)`
   with Schnorr signatures on the Pasta curve, where `index` is the entry's 0-based position and the circuit folds
   the signature only at position `index = count`. The committee is fixed by its hash in the public state.
   So one signed attestation folds once and only at its own position: a second fold would need `index + 1`, a
   reordered list puts attestations where they were not signed for (audit REG-4/REG-5, closed in the circuit on
   2026-12-20, domain tag `0x369_0004`). The committee hash and chain id in the message stop a signature being
   replayed into a registry of another committee, even one sharing two evaluators. What the circuit cannot stop is
   the quorum signing the same entry for two positions; the kit refuses that (it signs only the position the public
   manifest gives the proposal, and the manifest holds no entry hash twice).
4. `head` is the Poseidon fold `head_i = Poseidon(head_{i−1}, entryHash_i, level_i)` (Eq. 2), `count` the number of
   entries.
5. The history passes through the previous checkpoint (`baseHead`, `baseCount`).

A light client trusts only the pinned verification key (`registry-v2-vk.json`), checks the proof hash against
the anchor, the public input, the committee hash, and the evidence threshold `minLevel` it pins (E2; audit O7-06: a
proof is valid for whatever `minLevel` its genesis declared, so a history built at E0 verifies too and is refused only
by this check).

## What the anchor adds

`RegistryAnchorV3` accepts a checkpoint only if its base equals the latest anchored checkpoint, two of the three
committee EVM keys signed it (EIP-712, domain version 3) and `publisherThreshold` current publishers published the same
arguments. The anchored history is append-only, ordered, and timestamped by blocks, which is what an IP
priority claim (whitepaper §9.1) needs. The contract stores the proof hash; the proof itself can live anywhere
(IPFS, the backend) because clients check it against the hash.

## Measured (real o1js 2.15.0, M-series Mac)

| Step | Time |
|---|---|
| Compile v2 circuit (first time, cached after) | 6 s |
| Genesis + 3 attested entries + 2 checkpoints | 59 s |
| Rejected proving attempts (1 signature, score 84, unsigned score) | fail fast, under 5 s each |

## Runbook

```sh
npx tsx scripts/registry-vk.ts                 # recompute pinned keys after a circuit or o1js change
npm run test:zk                                 # v1 forgery + v2 quorum, chaining and attacks (about 7 min)
WRITE_FIXTURES=1 npm run test:zk                # refresh the real checkpoints used by the contract tests
cd packages/contracts && npm test               # the contracts on the Hardhat EVM
```

## Light client (in the app)

`src/components/zk/anchorClient.ts` + `AnchorLightClient.tsx`, shown when `VITE_REGISTRY_ANCHOR_ADDRESS` is set
(`VITE_REGISTRY_RPC_URL` optional, comma-separated; default DRIVE 369 Network's two public RPCs
`https://explorer.ghostdrive.com/rpc` and `https://rpc.ghostdrive.com/rpc`, each asked every read on its own: any
disagreement rejects, run-5 audit REG-8; both are run by the 369 team, so add your own node). It:

1. rejects an anchor whose `vkHash` differs from the pinned v2 key (someone else's deployment);
2. checks the anchored list is one append-only chain;
3. fetches the latest proof **by content address**: `proofHash` is SHA-256 of the proof JSON, which is exactly
   the digest of a raw IPFS block, so the proof's CID follows from the anchor and any gateway or peer can serve
   it without being trusted;
4. checks the proof's public input against the anchored head/count/base and committee, then verifies the SNARK
   against the pinned key (o1js loads lazily, only on demand).

Tested: 7 fast tests (foreign key, broken chain, missing proof, lying anchor, altered proof bytes) and a
real-SNARK test on real anchored checkpoints.

## Publishing a checkpoint

```ts
const cp = await prover.checkpoint();
const { proofCid, proofBlock, publishArgs } = anchorArtifacts(cp);
// 1. make the proof available: pin `proofBlock` (raw block, CID = proofCid) via pinBlock / a Ghostdrive node
// 2. RegistryAnchorV3.publish(...publishArgs) from an allowed publisher
```

### A removed publisher's endorsement (audit 2026-12-10, REG-9): fixed in RegistryAnchorV3

RegistryAnchorV3 starts a new endorsement generation on every admin change (publisher, publisher threshold, signers);
only the current generation's endorsements count, so a removed publisher's endorsement is void, and re-adding it does
not revive it. The publish script's check below stays as a second check. The rest of this section describes the first
RegistryAnchor, where `setPublisher(p, false)` stops `p` from publishing again, but clears neither `endorsed[id][p]` nor
`endorsements[id]`. An endorsement that `p` already made for a pending checkpoint still counts towards
`publisherThreshold`. The next publisher that publishes the same arguments can then anchor that checkpoint with no
second endorsement from a current publisher. The anchor on chain 369 is not changed for this. Instead:
- `scripts/registry-publish.ts` counts, for this checkpoint, only endorsements from recorded publishers that are
  publishers now (`config/registry-publishers.json`, read from the anchor). It refuses to send when its own call would
  complete the checkpoint only with an endorsement from anyone else (`staleEndorsementProblem`).
- This check reads the chain a few seconds before the call is mined, so a removal in that window is not seen. A
  publisher added on chain but missing from `config/registry-publishers.json` counts as not current, so the tool
  refuses rather than accepts (keep the file and the anchor in step: a change goes through the Safe and the 72 h timelock, `docs/ops/REGISTRY-ADMIN.md`).
- When a publisher is removed because its key is in doubt, run a new batch: a new proof makes a new checkpoint id, so
  nothing that publisher endorsed counts for it.


## Not done yet

- **No checkpoint published yet.** `RegistryAnchorV3` is deployed since 2026-12-24 (addresses in
  `docs/ops/REGISTRY-ADMIN.md`). The committee is chosen (`config/registry-committee.json`: all three keys
  are held by the core team, plan 044 decision 1). The first `RegistryAnchor`
  (0x2a19…7888) is deployed but holds no checkpoint and is replaced: its Cancun build fails `eip712Domain()` on the
  chain (CN2), its circuit key predates the index/committee message, and its admin is one key with no delay (REG-1).
  `RegistryAnchorV3` was deployed by the owner with `fleet/registry-v3-drive369-golive.sh` (Safe + 72 h timelock as admin; see
  `docs/ops/REGISTRY-ADMIN.md`); rehearsed with `packages/contracts/scripts/rehearse-registry-v3.ts`.
- **Committee rotation.** A new committee currently means a new genesis; a rotation method can come later.
