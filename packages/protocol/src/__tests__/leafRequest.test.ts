import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { LEAF_TAG, leafOf, parseLeafRequest, saltedCommitment, signLeafRequest, verifyLeafRequest, LeafRequestError } from '../leafRequest.js';

const D = { chainId: 6290369, contract: '0x1111111111111111111111111111111111111111' };
const inner = `0x${'ab'.repeat(32)}` as const;
const nonce = `0x${'cd'.repeat(32)}` as const;
const flip = (h: string, i = 10): string => h.slice(0, i) + (h[i] === '0' ? '1' : '0') + h.slice(i + 1);

describe('leaf requests', () => {
  it('signs a leaf that verifies for its Ghost ID, and the leaf is what verify returns', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const { request, leaf } = await signLeafRequest(id, D, { kind: 1, inner, at: 1_763_000_000_000, nonce });
    expect(parseLeafRequest(request)).toEqual(request);
    expect(await verifyLeafRequest(request, D)).toBe(leaf);
    expect(leaf).toMatch(/^0x[0-9a-f]{64}$/);
    expect(LEAF_TAG).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('binds every field: chain, contract, kind, key, inner, time and nonce', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const { request } = await signLeafRequest(id, D, { kind: 1, inner, at: 1_763_000_000_000, nonce });
    expect(await verifyLeafRequest(request, { ...D, chainId: 6290371 })).toBeNull();
    expect(await verifyLeafRequest(request, { ...D, contract: '0x2222222222222222222222222222222222222222' })).toBeNull();
    expect(await verifyLeafRequest({ ...request, kind: 2 }, D)).toBeNull();
    expect(await verifyLeafRequest({ ...request, inner: flip(inner) as `0x${string}` }, D)).toBeNull();
    expect(await verifyLeafRequest({ ...request, at: request.at + 1 }, D)).toBeNull();
    expect(await verifyLeafRequest({ ...request, nonce: flip(nonce) as `0x${string}` }, D)).toBeNull();
    expect(await verifyLeafRequest({ ...request, sig: flip(request.sig, 20) as `0x${string}` }, D)).toBeNull();
    // another Ghost ID's key with this signature
    const other = await Identity.fromSeed(new Uint8Array(32).fill(8));
    const { request: theirs } = await signLeafRequest(other, D, { kind: 1, inner, at: request.at, nonce });
    expect(await verifyLeafRequest({ ...request, pub: theirs.pub }, D)).toBeNull();
  });

  it('a fresh nonce each time, so the same content gives an unlinkable leaf', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const a = await signLeafRequest(id, D, { kind: 1, inner, at: 1 });
    const b = await signLeafRequest(id, D, { kind: 1, inner, at: 1 });
    expect(a.leaf).not.toBe(b.leaf);
  });

  it('refuses a malformed request: extra or missing fields, upper-case hex, unknown kind, bad time', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const { request } = await signLeafRequest(id, D, { kind: 3, inner, at: 5, nonce });
    expect(parseLeafRequest({ ...request, extra: 1 })).toBeNull();
    const noSig: Record<string, unknown> = { ...request };
    delete noSig.sig;
    expect(parseLeafRequest(noSig)).toBeNull();
    expect(parseLeafRequest({ ...request, inner: inner.toUpperCase().replace('0X', '0x') })).toBeNull();
    expect(parseLeafRequest({ ...request, kind: 5 })).toBeNull();
    expect(parseLeafRequest({ ...request, kind: '1' })).toBeNull();
    expect(parseLeafRequest({ ...request, at: -1 })).toBeNull();
    expect(parseLeafRequest({ ...request, at: 1.5 })).toBeNull();
    expect(parseLeafRequest({ ...request, v: 2 })).toBeNull();
    expect(parseLeafRequest([request])).toBeNull();
    expect(parseLeafRequest(null)).toBeNull();
    expect(() => leafOf({ ...D, contract: 'nope' }, request)).toThrow(LeafRequestError);
  });

  it('the salted commitment is keccak256(salt ‖ payload hash) and needs 32-byte parts', () => {
    const c = saltedCommitment(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
    expect(c).toMatch(/^0x[0-9a-f]{64}$/);
    expect(c).not.toBe(saltedCommitment(new Uint8Array(32).fill(3), new Uint8Array(32).fill(2)));
    expect(() => saltedCommitment(new Uint8Array(31), new Uint8Array(32))).toThrow(LeafRequestError);
  });
});
