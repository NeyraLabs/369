/**
 * The kit and the batch read entries through two RPCs by default, which must agree (run-5 audit REG-8): the explorer's
 * and rpc.ghostdrive.com, served by different RPC nodes. Both are run by the 369 team; an evaluator adds their own.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_RPC, DEFAULT_RPCS } from '../evaluator.mjs';

describe('default RPCs', () => {
  it('are two distinct public https endpoints, the explorer first', () => {
    expect(DEFAULT_RPCS).toHaveLength(2);
    const hosts = DEFAULT_RPCS.map((u) => new URL(u).host);
    expect(new Set(hosts).size).toBe(2);
    for (const u of DEFAULT_RPCS) expect(u).toMatch(/^https:\/\//);
    expect(DEFAULT_RPC).toBe(DEFAULT_RPCS[0]);
  });

  it('the batch uses the same defaults and checks every read on each RPC', () => {
    const batch = readFileSync(new URL('../../registry-batch.ts', import.meta.url), 'utf8');
    expect(batch).toMatch(/arg\('rpc', DEFAULT_RPCS\.join\(','\)\)/);
    expect(batch).not.toMatch(/client\.readContract/);
  });
});
