# 10 · Deployments on the reference testnet (chain 6290369)

<!-- UPDATE-AFTER-DEPLOY: add VoiceMinterV3, KernelBoardV6, AgencyCreditsV3 rows and parameters; update statuses of the contracts they replace. -->

Source: the deployment records in `packages/contracts/deployments/6290369-*.json`. The table lists every one of our contracts
on 6290369 in those records; the Safe's own contracts (singleton, factory, fallback handler, proxy; third-party code) are in
`6290369-registry-v3.json` with their transactions. Other files in the monorepo's `deployments/` folder are Base Sepolia (84532)
and out of scope.

Bytecode-match column: **Exact** means that `eth_getCode` at the address equals the runtime code built from the source in
this repository, compiler metadata hash included, with only the immutable values (written at deployment) masked. Compared
on 2026-12-20 and 2026-12-24 for the eleven earlier contracts, and on 2026-12-24 for the registry pair. The deployed sources have not changed since. To repeat it, run
`npx hardhat build` in `packages/contracts`, then `node tools/bytecode-compare.mjs` from the repository root: it reads
`eth_getCode` from the public read RPC, masks the immutable offsets listed in each artifact and prints one line per contract.

| Contract | Address | Block | Deploy tx | Status | Bytecode match |
|---|---|---:|---|---|---|
| AgencyCredits (v1) | `0x813ca7ac5eb806feed2facb0bf9bdf53f83bd166` | 8729 | `0xb40d6506b1a5925eddc1bd137f2003b8117a3b486d975aac5458ca90068ecc00` | Deprecated, still callable | **Exact** |
| Voice369 | `0xC4f90892648e5754AA0970388361Bfd117933F3E` | 55677 | `0x68d6ac9045bfbe0340a517ffb4e62516f80c9b4037b2a64b47ec09054b944d78` | Live | **Exact** |
| VoiceMinter (v1) | `0xDEaaf913099c682c1A6758AEE881B2044dD20d00` | 55679 | `0x58d0b78da8fa2e85c39fc89ea1e37fcc585cb3ca879d7b9fc1e69c102a13f05b` | Deprecated | **Exact** |
| KernelBoardV4 | `0x843e81472Db588C5e2E80cbfbD3FD896f7B25a76` | 55682 | `0x9d6ad498746c0be21aff3e12b5b00324a4d39df85091d7b04b8015bad207d190` | Deprecated, still callable | **Exact** |
| VoiceMinterV2 | `0x1C9D3C243fE083Bde2407F658cd98Eb892625dcf` | 57988 | `0xae4ab0dfece4434fc98ec110e5677860d9a421a32e9bf5842909ac66d7bd0b9b` | Live | **Exact** |
| FoundingKernel | `0x2f69aD61cE359eb8C6031739CEE173d6Cb2B6E4F` | 58824 | `0xd52b69ac223bfe3f3cfe06a6c1c64f62768933f5a4dffa6161595c7cf3fdcd84` | Voting closed 2026-12-14 | **Exact** |
| AgencyCreditsV2 | `0x5c94f630fb2e34607baca8ed3664da111a326b38` | 89781 | `0xecc7805e59a80d18c85ad4a4ef1c9af9ef4224384106388883701a92bc8dcfe3` | Live | **Exact** |
| TestDRIVE369 | `0xEC7Cba01717B0E3dE4801894D75D81F5e4fae914` | 137856 | `0x3f1afbcd2a0c5eaf308f76ae942064f4a1943e174893edebe500d67955ca8c46` | Live (test unit) | **Exact** |
| TestDriveFaucet369 | `0xB8019A743071225cFeC6856B33c7C775F949457A` | 137858 | `0x2abf40d20082bcfcf35048ee6dc0c984e54c194cbd8848db93c7e9623a2995c8` | Live (test unit) | **Exact** |
| KernelBoardV5 | `0x4ce0495CF9b6B925ee37623A14c262A46F14395F` | 865459 | `0x5274d60c7f2dee15e88e0a1183ff86eb452a534d04109df7b5e1c4d33691a6bd` | Live | **Exact** |
| RegistryAnchor | `0x2a197f75f4E0a7d8E10A93176b36d62ff7A67888` | 1164153 | `0x598a574b40d73b18cdf1c8952a2eef5b23ee913862e8e5ebe0b4c0f630a80577` | Built · tested, anchor deployed, 0 checkpoints | **Exact** |
| RegistryTimelock | `0xb1d789896De4f5f296a253Fb6E3895f900bb951A` | 1753520 | `0xbb3c119cc0417fa543f2ec7e20709edbe08995a8f3c7e9922d362368fe763283` | Live (admin of RegistryAnchorV3) | **Exact** |
| RegistryAnchorV3 | `0xf0DfB18A77c2A195a03760282b13225D0717E3C3` | 1753522 | `0x7830f9b55ab783ae0189295bf0ec12a26549988aec4d71b2d381429c22780197` | Built · tested, deployed, 0 checkpoints | **Exact** |

The timelock's only proposer and executor is a Safe 1.4.1 at `0x8eC9BBd44CC7775748B745c449E0f223a4b27334` (block 1753517), one
owner, threshold one.

Not deployed: AgencyCreditsV3, RetiredRole, RetiredGuardian, VoiceMinterV3, KernelBoardV6, EpochLeaves, EpochAnchor.

## Deployment parameters

### AgencyCreditsV2 (`6290369-credits-v2.json`)

| Parameter | Value |
|---|---|
| issuer | `0xcce32c132fc7be0acec7920790d845c894e8afd4` |
| guardian | `0xd8e7c418021b9a809dbc786485fc0dbf09965cd4` |
| meter | `0x23c3bcff500068f0a1bd1a20d0ae051a33bfdcb1` |
| meterCap | 5,000 per account per hour |
| maxIssue | 500,000 per day |
| changeDelay | 86,400 s |
| Migration | 3 × 123,000 revoked on v1 (blocks 89785, 89787, 89790); agency created (89783); 369,000 issued on v2 (89792) |

### DAO (`6290369-dao.json`, 2026-11-14)

| Parameter | Value |
|---|---|
| admin / governance | `0x43CcBA765fA9C92C0922B02A73dc231F042b1F9A` |
| gateway (mirrorer at deploy) | `0x3e34834758adE2bcF7CEEC609cefB7D068ffEc02` |
| reviewer | `0xec5206B0Aa32D8a136eF40575Db4E0Aa4EEb66f5` |
| steward | `0x462Cce7a68E60118a4e2bC65c80B62d861c4b199` |
| nodes | node-tally addresses (see record) |
| FoundingKernel `closes` | 1797257915 (2026-12-14 14:18:35 UTC) |
| Role switches | VoiceMinter v1 → V2 (`packages/contracts/scripts/switch-voice-minter-v2.ts`), KernelBoardV4 → V5 (`packages/contracts/scripts/switch-board-v5.ts`) |

### RegistryAnchor (`6290369-registry.json`)

| Parameter | Value |
|---|---|
| vkHash | `0x1c85abe0940221b30c9f1b6443bebe1361f4ed0e6a06058dcef4a4ea1c86925c` (the previous circuit; the current one is in [05](05-ZK-CHECKPOINTS.md#2-pinned-verification-keys)) |
| committeeHash | `0x002adfd07e8d2293a8427fc545d9fc4c47cf536f9d522b0d0b3c7c2ef22c1eb8` |
| signers | `0x63454a8E40D603A6fa0a5064299a9Bf72b557602`, `0xBAce41Fae32326e70c1e27A4dA45049f30cDe17a`, `0xe4730Dc780CfE9AE9ab9C8674766A98E7e292DB4` |
| threshold | 2 |
| publisherThreshold | 2 |
| publishers (from `config/registry-publishers.json`) | `0x2ec38869756981ff6dae85e00e43a58586aa9307`, `0x8b517ad8c61238af370c24a26b6f3b639d5018f9` |
| admin | `0x43CcBA765fA9C92C0922B02A73dc231F042b1F9A` |
| `checkpointCount()` on 2026-12-24 | 0 |

### TestDRIVE369 / TestDriveFaucet369 (`6290369-test-drive.json`)

| Parameter | Value |
|---|---|
| supply recipient (`genesis`) | `0x43CcBA765fA9C92C0922B02A73dc231F042b1F9A` |
| faucet drip | 36.9 tDRIVE |
| faucet interval | 86,400 s |
| faucet funding | 369,000 tDRIVE (tx `0xde28d7f79dba860f273be6782c9c5f9b1f2e3ce891812ce9a9e2e1a09fe082b2`) |

## How deployments are made

Hardhat has no network entry that reaches the live chain (`packages/contracts/hardhat.config.ts:42-72`; the
`drive369Rehearsal` and `drive369Local` entries are local stand-ins). Deploy and switch
scripts are standalone viem scripts (`packages/contracts/scripts/*-drive369.ts`, `switch-*.ts`), sent over an
authenticated RPC after `npx hardhat build`. They read the built artifact from
`packages/contracts/artifacts/` and write the record in `packages/contracts/deployments/`. Source verification on the
explorer is not automated.
