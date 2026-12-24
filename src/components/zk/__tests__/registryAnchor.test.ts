import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkAnchorChain, fieldToBytes32, type AnchorRecord } from '../registryAnchor';

const fixture = JSON.parse(readFileSync(join(process.cwd(), 'packages/contracts/test/fixtures/registry-v2-checkpoints.json'), 'utf8')) as {
  checkpoints: { head: string; count: string; baseHead: string; baseCount: string; proofHash: string }[];
};
const chain: AnchorRecord[] = fixture.checkpoints.map((c) => ({ ...c, count: BigInt(c.count), baseCount: BigInt(c.baseCount) }));

describe('anchor chain rules (mirror of RegistryAnchor.sol)', () => {
  it('accepts the real o1js checkpoint chain', () => {
    expect(checkAnchorChain(chain)).toBe(true);
  });

  it('rejects reordering, a rewritten base, a stalled count and an empty proof hash', () => {
    expect(checkAnchorChain([...chain].reverse())).toBe(false);
    expect(checkAnchorChain([chain[0] as AnchorRecord, { ...(chain[1] as AnchorRecord), baseHead: fieldToBytes32('0'), baseCount: 0n }])).toBe(false);
    expect(checkAnchorChain([{ ...(chain[0] as AnchorRecord), count: 0n }])).toBe(false);
    expect(checkAnchorChain([{ ...(chain[0] as AnchorRecord), proofHash: fieldToBytes32('0') }])).toBe(false);
  });

  it('encodes field elements as 32-byte hex', () => {
    expect(fieldToBytes32('255')).toBe(`0x${'0'.repeat(62)}ff`);
  });
});
