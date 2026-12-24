# DRIVE 369 Network

**Blockchain technology for proof of origin: which identity signed which content hash, in what order, and by when.**

DRIVE 369 is the integrity layer behind [Ghostdrive](https://ghostdrive.com). Origin records hold hashes, not file
content. It runs today as a reference testnet, chain id `6290369`, and anyone can look at it in the public
[explorer](https://explorer.ghostdrive.com).

## What it is built from

- **Consensus:** unmodified Hyperledger Besu with QBFT, 2-second blocks, gas price zero, permissioned.
- **Post-quantum signatures on origin records:** a composite of ML-DSA-65 (FIPS 204) and Ed25519, for identities that have bound
  a post-quantum key. Transactions and block seals use secp256k1, as in every Besu network.
- **Bitcoin timestamps:** block hashes and origin checkpoints are stamped every hour through OpenTimestamps.
- **Zero-knowledge registry checkpoints:** built and tested; none published yet.
- **Smart contracts:** service credits, governance and registry anchoring.

## Status

The source code and technical documentation are in private review and will be published here afterwards. No external
security audit has been completed yet.

Operated by Drive 369 DAO LLC.
