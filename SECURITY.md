# Security policy

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on this repository.
Do not open a public issue for security problems. If you received this code as an archive, reply to the person who sent
it instead.

Include what you found, how to reproduce it, and what an attacker could do with it. We aim to answer within 3 days
and to fix critical issues within 14 days. We credit reporters who want to be credited.

## In scope

- Smart contracts deployed on DRIVE 369 Network, chain 6290369, and their successors that are not deployed yet
  (`packages/contracts`)
- Consensus configuration (`network/`)
- Post-quantum composite signatures on origin records (`packages/protocol/src/composite.ts`, `pqKey.ts`, `signed.ts`,
  `origin.ts`)
- Zero-knowledge checkpoints (`src/components/zk`, `scripts/registry-*`)
- Bitcoin anchoring via OpenTimestamps (`fleet/origin-ots.sh`, `packages/protocol/src/ots.ts`, `fleet/ots-mirror.mjs`)
- Write gateway (`fleet/leaf-gateway-core.ts`, `packages/protocol/src/leafRequest.ts`, `EpochLeaves.sol`)
- The explorer's verification code (`deploy/explorer/chain.mjs`, `pq.src.mjs`)

The Besu client is the unmodified upstream release (see `audit/03-CONSENSUS-AND-CONFIG.md`); report client bugs to
the Besu project.

## External audit

The design, scope and test instructions prepared for the external security audit are in [`audit/`](audit/README.md).
