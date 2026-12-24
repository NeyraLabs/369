import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const alias = {
  '@ghostdrive/protocol': fileURLToPath(new URL('./packages/protocol/src/index.ts', import.meta.url)),
  '@': fileURLToPath(new URL('./src', import.meta.url)),
};

// Fast suite: post-quantum signatures and origin downgrade rule, OpenTimestamps proof checks, explorer verification
// code, ZK tooling (no circuit compiles), write gateway.
// Contracts have their own Hardhat suite in packages/contracts.
export default defineConfig({
  resolve: { alias },
  test: {
    include: [
      'packages/protocol/src/__tests__/**/*.test.ts',
      'fleet/__tests__/**/*.test.ts',
      'src/components/zk/__tests__/**/*.test.ts',
      'scripts/registry-evaluator/__tests__/**/*.test.ts',
      'deploy/explorer/__tests__/**/*.test.ts',
    ],
    exclude: ['**/*.zk.test.ts', '**/node_modules/**'],
    environment: 'node',
    testTimeout: 60_000,
  },
});
