import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Slow suite: real o1js circuit compiles and proofs (about 6–7 minutes, several GB of RAM).
export default defineConfig({
  resolve: {
    alias: {
      '@ghostdrive/protocol': fileURLToPath(new URL('./packages/protocol/src/index.ts', import.meta.url)),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: { include: ['src/**/*.zk.test.ts'], environment: 'node', testTimeout: 600_000, hookTimeout: 600_000 },
});
