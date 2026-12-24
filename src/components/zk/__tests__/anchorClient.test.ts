import { describe, expect, it, vi } from 'vitest';
import { syncFromAnchor, anchorConfigFromEnv, anchorArtifacts, proofCid, REGISTRY_DEFAULT_RPCS } from '../anchorClient';
import { DRIVE369_CHAIN_PARAMS } from '@/lib/drive369Wallet';
import { fieldToBytes32 } from '../registryAnchor';
import { fakeAnchor, fixture, proofStore } from './anchorFixture';
import { cidOf, MemoryBlockstore, VerifyingBlockstore } from '@ghostdrive/protocol';
import { createHash } from 'node:crypto';

const PINNED = BigInt(fixture.vkHash).toString();
const address = '0x00000000000000000000000000000000000000aa';

describe('Base anchor light client', () => {
  it('verifies the latest anchored checkpoint end to end (SNARK stubbed)', async () => {
    const verify = vi.fn(async () => []);
    const { store } = await proofStore();
    const r = await syncFromAnchor({ client: fakeAnchor(), address, proofSource: store, pinnedVkHash: PINNED, verify });
    expect(r.status).toBe('verified');
    expect(r.checkpoints).toBe(2);
    const [cp, committee, anchored, minLevel] = verify.mock.calls[0] as unknown as [{ count: string; proofJson: string }, string, string, number];
    expect(minLevel).toBe(2);
    expect(cp.count).toBe('3');
    expect(cp.proofJson).toBe(fixture.proofs[1]?.proofJson);
    expect(committee).toBe(BigInt(fixture.committeeHash).toString());
    expect(anchored).toBe(fixture.checkpoints[1]?.proofHash);
  });

  it('reads through every RPC it is given: they must agree, a disagreeing one rejects (REG-8)', async () => {
    const verify = vi.fn(async () => []);
    const { store } = await proofStore();
    const two = await syncFromAnchor({ client: [fakeAnchor(), fakeAnchor()], address, proofSource: store, pinnedVkHash: PINNED, verify });
    expect(two.status).toBe('verified');
    // the second RPC hides the latest checkpoint (an older history): rejected, nothing verified
    const hiding = fakeAnchor((f) => ({ ...f, checkpoints: f.checkpoints.slice(0, 1) }));
    verify.mockClear();
    const r = await syncFromAnchor({ client: [fakeAnchor(), hiding], address, proofSource: store, pinnedVkHash: PINNED, verify });
    expect(r.status).toBe('rejected');
    expect(r.problems.join()).toMatch(/the RPCs disagree on checkpointCount/);
    expect(verify).not.toHaveBeenCalled();
  });

  it('reads several RPCs at one common block, the lowest head among them', async () => {
    const asked: unknown[] = [];
    const at = (head: bigint) => {
      const inner = fakeAnchor() as { readContract: (a: { blockNumber?: bigint }) => Promise<unknown> };
      return { getBlockNumber: async () => head, readContract: async (a: { blockNumber?: bigint }) => { asked.push(a.blockNumber); return inner.readContract(a); } };
    };
    const { store } = await proofStore();
    const r = await syncFromAnchor({ client: [at(101n), at(100n)] as never, address, proofSource: store, pinnedVkHash: PINNED, verify: vi.fn(async () => []) });
    expect(r.status).toBe('verified');
    expect(new Set(asked)).toEqual(new Set([100n]));
    // one RPC reporting an old head (stalled, or lying to hide the newest checkpoint) does not choose the block: rejected
    const far = await syncFromAnchor({ client: [at(1_000n), at(100n)] as never, address, proofSource: store, pinnedVkHash: PINNED, verify: vi.fn(async () => []) });
    expect(far.status).toBe('rejected');
    expect(far.problems.join()).toMatch(/900 blocks apart/);
  });

  it('the anchored proof hash is the IPFS CID of the proof block', async () => {
    const block = new TextEncoder().encode(fixture.proofs[0]?.proofJson);
    expect(await cidOf(block)).toBe(proofCid(fixture.checkpoints[0]?.proofHash as string));
  });

  it('rejects a deployment with another verification key', async () => {
    const { store } = await proofStore();
    const r = await syncFromAnchor({ client: fakeAnchor(), address, proofSource: store, pinnedVkHash: '12345', verify: async () => [] });
    expect(r.status).toBe('rejected');
    expect(r.problems.join()).toMatch(/verification key/);
  });

  it('rejects an RPC that serves a broken chain', async () => {
    const { store } = await proofStore();
    const client = fakeAnchor((f) => ({ ...f, checkpoints: [f.checkpoints[1]!] }));
    const r = await syncFromAnchor({ client, address, proofSource: store, pinnedVkHash: PINNED, verify: async () => [] });
    expect(r.problems.join()).toMatch(/append-only chain/);
  });

  it('rejects when no source has the proof, or the anchor claims a head the proof does not prove', async () => {
    const missing = await proofStore([1]);
    expect((await syncFromAnchor({ client: fakeAnchor(), address, proofSource: missing.store, pinnedVkHash: PINNED, verify: async () => [] })).problems)
      .toContain('proof not available from any source');
    const { store } = await proofStore();
    const lying = fakeAnchor((f) => { f.checkpoints[1]!.head = fieldToBytes32('42'); return f; });
    expect((await syncFromAnchor({ client: lying, address, proofSource: store, pinnedVkHash: PINNED, verify: async () => [] })).problems.join())
      .toMatch(/does not prove the anchored head/);
  });

  it('a peer serving altered proof bytes is caught by the CID check', async () => {
    const { inner, store } = await proofStore();
    const cid = proofCid(fixture.checkpoints[1]?.proofHash as string);
    await inner.put(cid, new TextEncoder().encode((fixture.proofs[1]?.proofJson as string).replace('"3"', '"4"')));
    const r = await syncFromAnchor({ client: fakeAnchor(), address, proofSource: store, pinnedVkHash: PINNED, verify: async () => [] });
    expect(r.status).toBe('rejected');
  });

  it('rejects a proof that declares another evidence threshold than the pinned one, before the SNARK (O7-06)', async () => {
    // a correctly anchored proof (its hash is the anchored one, its block is served) whose genesis declared E0
    const json = (fixture.proofs[1]?.proofJson as string);
    const input = (JSON.parse(json) as { publicInput: string[] }).publicInput;
    expect(input[5]).toBe('2');
    const e0 = JSON.stringify({ ...JSON.parse(json), publicInput: [...input.slice(0, 5), '0'] });
    const proofHash = `0x${createHash('sha256').update(e0).digest('hex')}` as const;
    const inner = new MemoryBlockstore();
    await inner.put(proofCid(proofHash), new TextEncoder().encode(e0));
    const client = fakeAnchor((f) => { f.checkpoints[1]!.proofHash = proofHash; return f; });
    const verify = vi.fn(async () => []);
    const r = await syncFromAnchor({ client, address, proofSource: new VerifyingBlockstore(inner), pinnedVkHash: PINNED, verify });
    expect(r.status).toBe('rejected');
    expect(r.problems.join()).toMatch(/evidence level E0, not the required E2/);
    expect(verify).not.toHaveBeenCalled();
    // and the real fixture (E2) is refused by an app that pins E3
    const { store } = await proofStore();
    const strict = await syncFromAnchor({ client: fakeAnchor(), address, proofSource: store, pinnedVkHash: PINNED, verify, minLevel: 3 });
    expect(strict.problems.join()).toMatch(/E2, not the required E3/);
  });

  it('reads its configuration from the environment and produces publish artifacts', () => {
    expect(anchorConfigFromEnv({})).toBeNull();
    // two public RPCs by default (REG-8), the same two the wallet adds; VITE_BASE_RPC_URL is not read; one's own list wins
    expect(anchorConfigFromEnv({ VITE_REGISTRY_ANCHOR_ADDRESS: address })?.rpcUrls).toEqual(['https://explorer.ghostdrive.com/rpc', 'https://rpc.ghostdrive.com/rpc']);
    expect(REGISTRY_DEFAULT_RPCS).toEqual(DRIVE369_CHAIN_PARAMS.rpcUrls);
    expect(anchorConfigFromEnv({ VITE_REGISTRY_ANCHOR_ADDRESS: address, VITE_BASE_RPC_URL: 'https://mainnet.base.org' })?.rpcUrls).toEqual(REGISTRY_DEFAULT_RPCS);
    expect(anchorConfigFromEnv({ VITE_REGISTRY_ANCHOR_ADDRESS: address, VITE_REGISTRY_RPC_URL: 'http://127.0.0.1:4396/rpc' })?.rpcUrls).toEqual(['http://127.0.0.1:4396/rpc']);
    expect(anchorConfigFromEnv({ VITE_REGISTRY_ANCHOR_ADDRESS: address, VITE_REGISTRY_RPC_URL: 'https://a.example/rpc, https://b.example/rpc' })?.rpcUrls).toEqual(['https://a.example/rpc', 'https://b.example/rpc']);
    const a = anchorArtifacts({ head: '1', count: '2', baseHead: '0', baseCount: '0', proofHash: 'ab'.repeat(32), proofJson: '{}' });
    expect(a.publishArgs[1]).toBe(2n);
    expect(a.proofCid.startsWith('bafkrei')).toBe(true);
  });
});
