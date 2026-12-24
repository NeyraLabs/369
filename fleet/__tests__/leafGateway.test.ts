import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, keccak256, parseAbiParameters } from 'viem';
import { Identity } from '../../packages/protocol/src/identity';
import { LEAF_TAG, leafOf, signLeafRequest, type LeafKind, type LeafReceipt } from '../../packages/protocol/src/leafRequest';
import {
  freshGatewayState, gasFor, LeafGateway, MAX_BATCH, MAX_TX_GAS, parseReceipts, parseWriters, whoOf,
  type ChainReceipt, type GatewayState, type LeafChain, type LeafStatus,
} from '../leaf-gateway-core';

const D = { chainId: 6290371, contract: '0x1111111111111111111111111111111111111111' as `0x${string}` };
const GW = '0x9999999999999999999999999999999999999999';
const inner = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as const;
const T0 = 1_763_280_000_000;

/** A chain that mines on demand, remembers what it was sent, and can be told to lose things. */
class FakeChain implements LeafChain {
  mined = 0;
  pool = new Map<string, { kind: LeafKind; leaves: string[]; nonce: number }>();
  receipts = new Map<string, ChainReceipt>();
  sent: string[] = [];
  refuse: string | null = null;
  revert = false;
  async minedNonce() { return this.mined; }
  async simulate() { return this.refuse; }
  async sign(kind: LeafKind, leaves: readonly string[], nonce: number, gas: number) {
    expect(gas).toBeLessThanOrEqual(MAX_TX_GAS);
    const hash = keccak256(`0x${Buffer.from(JSON.stringify({ kind, leaves, nonce })).toString('hex')}`);
    this.pool.set(hash, { kind, leaves: [...leaves], nonce });
    return { raw: hash.replace('0x', '0xee') as `0x${string}`, hash };
  }
  async send(raw: `0x${string}`) { this.sent.push(raw); }
  async receipt(hash: `0x${string}`) { return this.receipts.get(hash) ?? null; }
  /** Mines the pooled transaction with the next nonce, if it was broadcast. */
  mine() {
    for (const [hash, t] of this.pool) {
      if (t.nonce !== this.mined || !this.sent.includes(hash.replace('0x', '0xee'))) continue;
      this.receipts.set(hash, { status: this.revert ? 'reverted' : 'success', block: 100 + this.mined, blockTimestamp: 1_763_280_000, logs: this.revert ? [] : t.leaves.map((c, i) => ({ logIndex: i, commitment: c as `0x${string}` })) });
      this.pool.delete(hash);
      this.mined++;
      return hash;
    }
    return null;
  }
}

class MemStore {
  state: GatewayState | null = null;
  receipts: LeafReceipt[] = [];
  saveState(s: GatewayState) { this.state = JSON.parse(JSON.stringify(s)) as GatewayState; }
  appendReceipts(rs: readonly LeafReceipt[]) { this.receipts.push(...rs); }
}

async function setup(roles: Record<string, string> = {}) {
  const node = await Identity.fromSeed(new Uint8Array(32).fill(1));
  const agent = await Identity.fromSeed(new Uint8Array(32).fill(2));
  const stranger = await Identity.fromSeed(new Uint8Array(32).fill(3));
  const chain = new FakeChain();
  const store = new MemStore();
  let now = T0;
  const clock = { now: () => now, add: (ms: number) => { now += ms; } };
  const make = (state: GatewayState = freshGatewayState(), receipts: readonly LeafStatus[] = []) => {
    const g = new LeafGateway(D, GW, chain, store, state, receipts, clock.now);
    g.setWriters(parseWriters({ v: 1, writers: { [node.ghostId]: { role: roles.node ?? 'node' }, [agent.ghostId]: { role: 'agent' } } }));
    return g;
  };
  const req = async (who: Identity, kind: LeafKind, n: number, at = now) => (await signLeafRequest(who, D, { kind, inner: inner(n), at })).request;
  return { node, agent, stranger, chain, store, clock, make, req };
}

describe('the leaf', () => {
  it('is keccak256(abi.encode(tag, 1, chainId, contract, kind, key, inner, at, nonce)), as viem encodes it', async () => {
    const r = { kind: 2 as const, pub: inner(7), inner: inner(8), at: T0, nonce: inner(9) };
    const viemLeaf = keccak256(encodeAbiParameters(parseAbiParameters('bytes32, uint8, uint256, address, uint8, bytes32, bytes32, uint64, bytes32'),
      [LEAF_TAG, 1, BigInt(D.chainId), D.contract, r.kind, r.pub, r.inner, BigInt(r.at), r.nonce]));
    expect(leafOf(D, r)).toBe(viemLeaf);
    expect(LEAF_TAG).toBe(keccak256(new TextEncoder().encode('drive369/leaf')));
  });

  it('gets a fixed gas far under the 5M cap, and a batch never exceeds 256', () => {
    expect(gasFor(MAX_BATCH)).toBe(840_000);
    expect(() => gasFor(MAX_BATCH + 1)).toThrow();
    expect(() => gasFor(0)).toThrow();
  });
});

describe('the writer registry', () => {
  it('knows node and agent only, never kind 4, and refuses a malformed file', async () => {
    const { node } = await setup();
    expect(parseWriters({ v: 1, writers: { [node.ghostId]: { role: 'node' } } }).get(node.ghostId)?.kinds).toEqual([1, 2, 3]);
    expect(() => parseWriters({ v: 1, writers: { [node.ghostId]: { role: 'node', kinds: [4] } } })).toThrow(/kinds/);
    expect(() => parseWriters({ v: 1, writers: { [node.ghostId]: { role: 'agent', kinds: [1] } } })).toThrow(/kinds/);
    expect(() => parseWriters({ v: 1, writers: { [node.ghostId]: { role: 'service' } } })).toThrow(/role/);
    expect(() => parseWriters({ v: 1, writers: { NOTANID: { role: 'node' } } })).toThrow(/Ghost ID/);
    expect(() => parseWriters({ writers: {} })).toThrow();
  });
});

describe('the receipts file', () => {
  it('cuts a torn last line off, so the next append starts on a fresh line', () => {
    const a = JSON.stringify({ leaf: '0x01', status: 'mined' });
    const text = `${a}\n${a}\n{"leaf":"0x02","sta`;
    const { receipts, keep } = parseReceipts(text);
    expect(receipts).toHaveLength(2);
    expect(text.slice(0, keep)).toBe(`${a}\n${a}\n`);
    expect(parseReceipts(`${a}\n`).keep).toBe(a.length + 1);
    expect(parseReceipts('').receipts).toEqual([]);
  });
});

describe('the write gateway', () => {
  it('judges in order: shape, writer, kind, signature, clock, then queues durably', async () => {
    const { node, agent, stranger, store, clock, make, req } = await setup();
    const g = make();
    expect(await g.accept({ nope: 1 }, 'ip', false)).toMatchObject({ ok: false, status: 400 });
    expect(await g.accept(await req(stranger, 1, 1), 'ip', false)).toMatchObject({ ok: false, status: 403 });
    expect(await g.accept(await req(agent, 1, 1), 'ip', false)).toMatchObject({ ok: false, status: 403 });
    const good = await req(node, 1, 1);
    expect(await g.accept({ ...good, inner: inner(2) }, 'ip', false)).toMatchObject({ ok: false, status: 401 });
    expect(await g.accept(await req(node, 1, 3, clock.now() - 6 * 60_000), 'ip', false)).toMatchObject({ ok: false, status: 400 });
    const a = await g.accept(good, 'ip', false);
    expect(a).toMatchObject({ ok: true, status: 'queued', known: false });
    // durable before the answer: the store holds it, under a hashed writer
    expect(store.state!.queue).toHaveLength(1);
    expect(store.state!.queue[0]!.who).toBe(whoOf(node.ghostId));
    expect(JSON.stringify(store.state)).not.toContain(node.ghostId);
  });

  it('answers a replay with the status it has, without spending quota, even after a restart', async () => {
    const { node, store, make, req } = await setup();
    const g = make();
    const r = await req(node, 1, 1);
    await g.accept(r, 'ip', false);
    expect(await g.accept(r, 'ip', false)).toMatchObject({ ok: true, status: 'queued', known: true });
    const again = make(store.state!, store.receipts as LeafStatus[]);
    expect(await again.accept(r, 'ip', false)).toMatchObject({ ok: true, known: true });
    expect(again.state.queue).toHaveLength(1);
  });

  it('stops taking new leaves when paused, but still answers for known ones', async () => {
    const { node, make, req } = await setup();
    const g = make();
    const r = await req(node, 1, 1);
    await g.accept(r, 'ip', false);
    expect(await g.accept(await req(node, 1, 2), 'ip', true)).toMatchObject({ ok: false, status: 503 });
    expect(await g.accept(r, 'ip', true)).toMatchObject({ ok: true, known: true });
  });

  it('holds an agent to its hourly quota', async () => {
    const { agent, make, req } = await setup();
    const g = make();
    for (let i = 0; i < 500; i++) expect((await g.accept(await req(agent, 2, i), 'ip', false)).ok).toBe(true);
    expect(await g.accept(await req(agent, 2, 9999), 'ip', false)).toMatchObject({ ok: false, status: 429 });
  }, 30_000);

  it('sends one kind per transaction, at most 256, and records where each leaf landed', async () => {
    const { node, chain, store, make, req } = await setup();
    const g = make();
    const leaves: string[] = [];
    for (let i = 0; i < 300; i++) { const a = await g.accept(await req(node, 1, i), 'ip', false); if (a.ok) leaves.push(a.leaf); }
    const k3 = await g.accept(await req(node, 3, 1), 'ip', false);
    await g.tick(false);
    expect(g.state.inflight!.leaves).toHaveLength(256);
    expect(g.state.inflight!.kind).toBe(1);
    chain.mine();
    await g.tick(false);
    expect(g.lookup(leaves[255]!)).toMatchObject({ status: 'mined', logIndex: 255, block: 100, chainId: D.chainId, writer: GW, treeVersion: 1 });
    await g.tick(false); chain.mine(); await g.tick(false);
    expect(g.lookup(leaves[299]!)).toMatchObject({ status: 'mined', logIndex: 43, block: 101 });
    await g.tick(false); chain.mine(); await g.tick(false);
    expect(k3.ok && g.lookup(k3.leaf)).toMatchObject({ status: 'mined', kind: 3, block: 102 });
    expect(store.receipts).toHaveLength(301);
    expect(g.state.nextNonce).toBe(3);
  }, 30_000);

  it('after a crash between journal and broadcast, sends the very same bytes again', async () => {
    const { node, chain, store, clock, make, req } = await setup();
    const g = make();
    const a = await g.accept(await req(node, 1, 1), 'ip', false);
    const send = chain.send.bind(chain);
    chain.send = async () => { throw new Error('crash'); };
    await g.tick(false);
    const journalled = store.state!.inflight!;
    chain.send = send;
    // a fresh process from the files: it re-sends after the resend delay, never re-signs
    const g2 = make(store.state!, store.receipts as LeafStatus[]);
    await g2.tick(false);
    expect(chain.sent).toHaveLength(0);
    clock.add(30_000);
    await g2.tick(false);
    expect(chain.sent).toEqual([journalled.raw]);
    chain.mine();
    await g2.tick(false);
    expect(a.ok && g2.lookup(a.leaf)).toMatchObject({ status: 'mined', txHash: journalled.hash });
  });

  it('halts when the nonce was used by something else, and sends nothing more', async () => {
    const { node, chain, make, req } = await setup();
    const g = make();
    await g.accept(await req(node, 1, 1), 'ip', false);
    await g.tick(false);
    chain.pool.clear();
    chain.mined = 1; // another transaction of the same key took nonce 0
    await g.accept(await req(node, 1, 2), 'ip', false);
    await g.tick(false);
    expect(g.state.halted).toMatch(/nonce 0 was used/);
    const sent = chain.sent.length;
    await g.tick(false);
    expect(chain.sent.length).toBe(sent);
    expect(g.health().alerts.join()).toMatch(/halted/);
    expect(await g.accept(await req(node, 1, 3), 'ip', false)).toMatchObject({ ok: false, status: 503 });
    // those bytes can never be mined: their leaf is back in the queue, ahead of the one that waited
    expect(g.state.inflight).toBeNull();
    expect(g.state.queue).toHaveLength(2);
    expect(g.state.nextNonce).toBe(1);
    // unhalt: both go out under the next free nonce and land
    g.state.halted = null;
    await g.tick(false);
    expect(g.state.inflight).toMatchObject({ nonce: 1 });
    expect(g.state.inflight!.leaves).toHaveLength(2);
    chain.mine();
    await g.tick(false);
    expect(g.state.queue).toHaveLength(0);
    expect(g.state.inflight).toBeNull();
  });

  it('a failed receipt read is an error, never a verdict that the nonce was lost', async () => {
    const { node, chain, make, req } = await setup();
    const g = make();
    await g.accept(await req(node, 1, 1), 'ip', false);
    await g.tick(false);
    chain.mine();
    const real = chain.receipt.bind(chain);
    chain.receipt = async () => { throw new Error('timeout'); };
    await g.tick(false);
    expect(g.state.halted).toBeNull();
    expect(g.state.inflight).not.toBeNull();
    expect(g.lastError).toMatch(/timeout/);
    chain.receipt = real;
    await g.tick(false);
    expect(g.state.inflight).toBeNull();
    expect(g.state.queue).toHaveLength(0);
  });

  it('keeps a mined transaction that emitted the wrong leaves in flight and halts, sending nothing again', async () => {
    const { node, chain, make, req } = await setup();
    const g = make();
    await g.accept(await req(node, 1, 1), 'ip', false);
    await g.accept(await req(node, 1, 2), 'ip', false);
    await g.tick(false);
    const hash = chain.mine()!;
    chain.receipts.set(hash, { ...chain.receipts.get(hash)!, logs: chain.receipts.get(hash)!.logs.slice(0, 1) });
    await g.tick(false);
    expect(g.state.halted).toMatch(/emitted 1 leaves, not the 2/);
    expect(g.state.inflight).not.toBeNull();
    expect(g.state.queue).toHaveLength(0);
  });

  it('a revoke while a batch is being signed throws the signature away unsent, and the revoked leaves never go out', async () => {
    const { node, agent, chain, make, req } = await setup();
    const g = make();
    const n = await g.accept(await req(node, 2, 1), 'ip', false);
    const a = await g.accept(await req(agent, 2, 1), 'ip', false);
    const sign = chain.sign.bind(chain);
    chain.sign = async (...args) => {
      g.setWriters(parseWriters({ v: 1, writers: { [node.ghostId]: { role: 'node', revoked: true }, [agent.ghostId]: { role: 'agent' } } }));
      chain.sign = sign;
      return sign(...args);
    };
    await g.tick(false);
    expect(g.state.inflight).toBeNull();
    expect(chain.sent).toHaveLength(0);
    expect(n.ok && g.lookup(n.leaf)).toMatchObject({ status: 'dropped' });
    await g.tick(false);
    expect(g.state.inflight!.leaves.map((q) => q.leaf)).toEqual([a.ok && a.leaf]);
  });

  it('a revert puts the leaves back, except those of a writer revoked meanwhile', async () => {
    const { node, agent, chain, make, req } = await setup();
    const g = make();
    const n = await g.accept(await req(node, 2, 1), 'ip', false);
    await g.accept(await req(agent, 2, 1), 'ip', false);
    await g.tick(false);
    g.setWriters(parseWriters({ v: 1, writers: { [node.ghostId]: { role: 'node', revoked: true }, [agent.ghostId]: { role: 'agent' } } }));
    chain.revert = true;
    chain.mine();
    await g.tick(false);
    expect(g.state.queue).toHaveLength(1);
    expect(n.ok && g.lookup(n.leaf)).toMatchObject({ status: 'dropped' });
  });

  it('a leaf that could not be stored is not queued and spends no quota', async () => {
    const { agent, store, make, req } = await setup();
    const g = make();
    const save = store.saveState.bind(store);
    store.saveState = () => { throw new Error('disk full'); };
    await expect(g.accept(await req(agent, 2, 1), 'ip', false)).rejects.toThrow(/disk full/);
    expect(g.state.queue).toHaveLength(0);
    store.saveState = save;
    for (let i = 0; i < 500; i++) expect((await g.accept(await req(agent, 2, 100 + i), 'ip', false)).ok).toBe(true);
  }, 30_000);

  it('a failed journal write leaves the batch queued and broadcasts nothing', async () => {
    const { node, chain, store, make, req } = await setup();
    const g = make();
    await g.accept(await req(node, 1, 1), 'ip', false);
    const save = store.saveState.bind(store);
    store.saveState = () => { throw new Error('disk full'); };
    await g.tick(false);
    store.saveState = save;
    expect(g.state.inflight).toBeNull();
    expect(g.state.queue).toHaveLength(1);
    expect(chain.sent).toHaveLength(0);
  });

  it('does not sign when the dry run refuses (the gateway lost its writer role), so no nonce is spent', async () => {
    const { node, chain, make, req } = await setup();
    const g = make();
    await g.accept(await req(node, 1, 1), 'ip', false);
    chain.refuse = 'NotWriter';
    await g.tick(false);
    expect(g.state.inflight).toBeNull();
    expect(g.state.queue).toHaveLength(1);
    expect(g.lastError).toMatch(/NotWriter/);
  });

  it('puts the leaves back and halts when a submit reverts', async () => {
    const { node, chain, make, req } = await setup();
    const g = make();
    await g.accept(await req(node, 1, 1), 'ip', false);
    await g.tick(false);
    chain.revert = true;
    chain.mine();
    await g.tick(false);
    expect(g.state.queue).toHaveLength(1);
    expect(g.state.inflight).toBeNull();
    expect(g.state.halted).toMatch(/reverted/);
    expect(g.state.nextNonce).toBe(1);
  });

  it('with no registry loaded yet, a revert puts every leaf back instead of dropping it', async () => {
    const { node, chain, store, make, req } = await setup();
    const g = make();
    await g.accept(await req(node, 1, 1), 'ip', false);
    await g.tick(false);
    // a fresh process whose registry file did not parse: setWriters never ran
    const g2 = new LeafGateway(D, GW, chain, store, store.state!, store.receipts as LeafStatus[], () => T0);
    chain.revert = true;
    chain.mine();
    await g2.tick(false);
    expect(g2.state.queue).toHaveLength(1);
    expect(store.receipts.filter((r) => (r.status as string) === 'dropped')).toHaveLength(0);
  });

  it('drops the queued leaves of a revoked writer at once, and refuses it from then on', async () => {
    const { node, agent, store, make, req } = await setup();
    const g = make();
    const n = await g.accept(await req(node, 1, 1), 'ip', false);
    const a = await g.accept(await req(agent, 2, 1), 'ip', false);
    expect(g.setWriters(parseWriters({ v: 1, writers: { [node.ghostId]: { role: 'node', revoked: true }, [agent.ghostId]: { role: 'agent' } } }))).toBe(1);
    expect(n.ok && g.lookup(n.leaf)).toMatchObject({ status: 'dropped' });
    expect(a.ok && g.lookup(a.leaf)).toMatchObject({ status: 'queued' });
    expect(store.state!.queue).toHaveLength(1);
    expect(await g.accept(await req(node, 1, 2), 'ip', false)).toMatchObject({ ok: false, status: 403 });
  });
});
