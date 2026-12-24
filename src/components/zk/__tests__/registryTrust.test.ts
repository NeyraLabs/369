import { describe, expect, it } from 'vitest';
import { PINNED_VK, checkCheckpoint, proofPublicInput } from '../registryTrust';

const proof = (head: string, count: string) => JSON.stringify({ publicInput: [head, count], publicOutput: [], maxProofsVerified: 1, proof: 'x' });
const good = { head: '123', count: 3, proof_json: proof('123', '3'), vk_hash: PINNED_VK.hash };

describe('checkCheckpoint', () => {
  it('accepts a checkpoint of the pinned circuit whose proof proves what it claims', () => {
    expect(checkCheckpoint(good).ok).toBe(true);
  });

  it('rejects a proof from any other circuit, whatever key the checkpoint carries', () => {
    expect(checkCheckpoint({ ...good, vk_hash: '999' }).problems).toContain('foreign-circuit');
  });

  it('rejects a checkpoint whose proof proves a different head or count', () => {
    expect(checkCheckpoint({ ...good, head: '124' }).problems).toContain('public-input-mismatch');
    expect(checkCheckpoint({ ...good, count: 4 }).problems).toContain('public-input-mismatch');
  });

  it('rejects a checkpoint with fewer entries than the previous one', () => {
    expect(checkCheckpoint(good, { count: 5 }).problems).toContain('count-regressed');
  });

  it('rejects malformed records', () => {
    expect(checkCheckpoint({ ...good, proof_json: '{bad' }).problems).toContain('malformed');
    expect(proofPublicInput({ publicInput: ['1'] })).toBeNull();
  });

  it('pins a real verification key', () => {
    expect(PINNED_VK.circuit).toBe('drive-golden-registry');
    expect(PINNED_VK.hash).toMatch(/^\d{20,}$/);
    expect(PINNED_VK.data.length).toBeGreaterThan(1000);
  });
});
