/**
 * The first post-quantum binding of a Ghost ID is final (run-5 audit PQO-6, docs/FORMATS.md). Two things make that safe:
 * - an Identity never gives a raw Ed25519 signature over a composite message representative, so nobody can obtain the
 *   Ed25519 half of a binding for an ML-DSA key of their own from the app's or a resident's signer;
 * - a writer that finds its Ghost ID bound to another key is told so (conflict), not "try again".
 */
import { describe, expect, it } from 'vitest';
import { COMPOSITE_PREFIX, Identity } from '../identity.js';
import { compositeMessage, compositePublicKey, compositeSignWith, compositeVerify } from '../composite.js';

import { originSigning, pqKeyFromEntry, appendOrigin, type OriginClaim } from '../origin.js';
import { signPqKey } from '../pqKey.js';
import { verifySignature } from '../identity.js';

const anna = await Identity.fromSeed(new Uint8Array(32).fill(1));
const te = new TextEncoder();

describe('an Identity does not sign composite message representatives raw', () => {
  it('COMPOSITE_PREFIX is what every M′ begins with', () => {
    const m = compositeMessage(te.encode('x'), te.encode('ctx'));
    expect(Array.from(m.slice(0, COMPOSITE_PREFIX.length))).toEqual(Array.from(COMPOSITE_PREFIX));
  });

  it('sign() refuses an M′ (the Ed25519 half of a binding for someone else’s ML-DSA key)', async () => {
    // a forger with an ML-DSA key of their own who can only call Anna's Identity for the Ed25519 half
    const seed = new Uint8Array(32).fill(9);
    const forged = await signPqKey({
      ghostId: anna.ghostId,
      sign: (m: Uint8Array) => anna.sign(m),
      pqPublicKey: async () => compositePublicKey(seed, anna.publicKey),
      signComposite: (m: Uint8Array, c: Uint8Array) => compositeSignWith(seed, (x) => anna.sign(x), m, c),
    }).catch((e: unknown) => e);
    expect(String(forged)).toMatch(/a composite message is signed only with signComposite/);
    await expect(anna.sign(compositeMessage(te.encode('pq_key'), te.encode('drive369/v3/signed-v2')))).rejects.toThrow(/signComposite/);
  });

  it('ordinary messages still sign, and signComposite still makes a composite that verifies', async () => {
    const msg = te.encode('drive369/v3/receipt\0something');
    expect(await verifySignature(anna.publicKey, msg, await anna.sign(msg))).toBe(true);
    const ctx = te.encode('drive369/v3/signed-v2');
    const sig = await anna.signComposite(te.encode('hello'), ctx);
    expect(compositeVerify(await anna.pqPublicKey(), te.encode('hello'), sig, ctx)).toBe(true);
    // and a binding made by the Identity itself still holds
    const b = await appendOrigin(null, await signPqKey(anna) as unknown as OriginClaim, Date.now());
    expect(await pqKeyFromEntry(b, anna.ghostId)).not.toBeNull();
  });
});

describe('originSigning reports a binding to another key as a conflict', () => {
  it('conflict: true when /key serves a valid binding whose key this device does not hold', async () => {
    // Anna's Ghost ID bound, by a forger who held her raw Ed25519 key, to an ML-DSA key of their own
    const { ed25519 } = await import('@noble/curves/ed25519.js');
    const seed = new Uint8Array(32).fill(9);
    const edSign = async (m: Uint8Array) => ed25519.sign(m, new Uint8Array(32).fill(1));
    const forger = { ghostId: anna.ghostId, sign: edSign, pqPublicKey: async () => compositePublicKey(seed, anna.publicKey), signComposite: (m: Uint8Array, c: Uint8Array) => compositeSignWith(seed, edSign, m, c) };
    const entry = await appendOrigin(null, await signPqKey(forger) as unknown as OriginClaim, Date.now());
    const fetchFn = async (url: string): Promise<Response> => (url.includes('/key/')
      ? new Response(JSON.stringify({ entry }), { status: 200 })
      : new Response('{}', { status: 404 }));
    expect(await originSigning('https://log.example/origin', anna, fetchFn)).toEqual({ mode: 'unreachable', bound: false, conflict: true });
  });

  it('no conflict on an outage or on its own binding', async () => {
    expect(await originSigning('https://log.example/origin', anna, async () => new Response('', { status: 503 }))).toEqual({ mode: 'unreachable', bound: false });
    const own = await appendOrigin(null, await signPqKey(anna) as unknown as OriginClaim, Date.now());
    expect(await originSigning('https://log.example/origin', anna, async () => new Response(JSON.stringify({ entry: own }), { status: 200 }))).toEqual({ mode: 'pq', bound: false });

  });
});
