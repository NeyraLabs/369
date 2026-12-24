# Safe 1.4.1 artifacts (vendored, unchanged)

DRIVE 369 Network has no Safe contracts (checked 2026-12-20: `eth_getCode` is empty at the canonical Safe 1.4.1
addresses and at both deterministic deployers). `scripts/deploy-registry-v3-drive369.ts` deploys these three
contracts from this folder, then creates the registry admin Safe through the factory.

Licence: LGPL-3.0-only (Safe's licence for these contracts); the files are unmodified build output.

Source: npm `@safe-global/safe-contracts@1.4.1`
(`sha512-fP1jewywSwsIniM04NsqPyVRFKPMAuirC3ftA/TA4X3Zc5EnwQp/UCJUU2PL/37/z/jMo8UUaJ+pnFNWmMU7dQ==`),
`build/artifacts/contracts/…`, keeping only `contractName`, `sourceName`, `abi`, `bytecode`, `deployedBytecode`.
Compiled by Safe with solc 0.7.6 (EVM `istanbul`), so no post-Shanghai opcode is possible; the deploy script scans them
anyway.

Each `deployedBytecode` is byte-identical to the code at Safe's canonical address on Base Sepolia (compared on
2026-12-20 through a public RPC):

| File | Canonical address | sha256 of deployedBytecode |
|---|---|---|
| SafeL2.json | `0x29fcB43b46531BcA003ddC8FCB67FFE91900C762` | `c44b4d05d68c38405960653358247a004d6cf74c9ee508c250b7999f1aa8d524` |
| SafeProxyFactory.json | `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67` | `a01f78c95e8982e0dfc891d0e26ded7547d0d1d1a2d73ad5e43e157340aa24ff` |
| CompatibilityFallbackHandler.json | `0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99` | `8143b6ff3cf48028121244d88321907a1bddc24f1a6f12db01364511e816259a` |

The deploy script refuses to send if a file's hash differs from this table (the same values are in
`scripts/lib/registryV3.ts`), and after deploying it compares the runtime code on chain with the file.
