/**
 * Envelope v2 (signed.ts) and the Ghost ID key binding (pqKey.ts), plan 042 step 2: a hybrid object verifies only with
 * the key its signer bound; the binding proves both halves and cannot name someone else's Ghost ID; the legacy check
 * refuses any envelope version it does not know instead of trying it as Ed25519.
 */
import { describe, expect, it } from 'vitest';
import { Identity, isHybridSigner } from '../identity.js';
import { pqKeyOf, pqKeyProblem, signPqKey } from '../pqKey.js';
import { pqKeyId, signObject, signObjectHybrid, verifyHybrid, verifyObject } from '../signed.js';
import { base64urlEncode } from '../crypto.js';
import { COMPOSITE_PUBLIC_KEY } from '../composite.js';

const seed = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const anna = await Identity.fromSeed(seed(1));
const bob = await Identity.fromSeed(seed(2));
const body = { v: 1, title: 'A file', at: 1_764_000_000_000 } as const;

describe('envelope v2: composite ML-DSA-65 + Ed25519', () => {
  it('a Ghost ID is a hybrid signer with a stable composite key whose Ed25519 half is the Ghost ID', async () => {
    expect(isHybridSigner(anna)).toBe(true);
    const k = (await anna.pqPublicKey());
    expect(k.length).toBe(COMPOSITE_PUBLIC_KEY);
    expect(Buffer.from(k.subarray(1952)).equals(Buffer.from(anna.publicKey))).toBe(true);
    expect(Buffer.from(await (await Identity.fromSeed(seed(1))).pqPublicKey()).equals(Buffer.from(k))).toBe(true);
    expect(Buffer.from((await bob.pqPublicKey())).equals(Buffer.from(k))).toBe(false);
  });

  it('verifies with the bound key and with nothing else', async () => {
    const o = await signObjectHybrid(anna, 'origin_claim', body);
    expect(o.v).toBe(2);
    expect(o.pqk).toBe(await pqKeyId((await anna.pqPublicKey())));
    expect(await verifyHybrid(o, () => anna.pqPublicKey())).toBe(true);
    expect(await verifyHybrid(o, () => null)).toBe(false);
    expect(await verifyHybrid(o, () => bob.pqPublicKey())).toBe(false);
  });

  it('binds kind, body, signer and key: changing any of them fails', async () => {
    const o = await signObjectHybrid(anna, 'origin_claim', body);
    const key = () => anna.pqPublicKey();
    expect(await verifyHybrid({ ...o, kind: 'origin_checkpoint' }, key)).toBe(false);
    expect(await verifyHybrid({ ...o, body: { ...body, title: 'Another' } }, key)).toBe(false);
    expect(await verifyHybrid({ ...o, signer: bob.ghostId }, () => bob.pqPublicKey())).toBe(false);
    expect(await verifyHybrid({ ...o, pqk: '0'.repeat(64) }, key)).toBe(false);
  });

  it("a signer swapped for another Ghost ID fails even with the original key (the Ed25519 half must be the signer's)", async () => {
    const o = await signObjectHybrid(anna, 'origin_claim', body);
    expect(await verifyHybrid({ ...o, signer: bob.ghostId }, () => anna.pqPublicKey())).toBe(false);
  });

  it('the post-quantum seed is never enumerated, serialised or cloned with an Identity', () => {
    expect(Object.keys(anna).some((k) => /seed|mldsa/i.test(k))).toBe(false);
    expect(JSON.stringify(anna)).not.toMatch(/seed|mldsa/i);
    expect(JSON.stringify(structuredClone({ ...anna }))).not.toMatch(/seed|mldsa/i);
  });

  it('the legacy check refuses a v2 envelope by its version, and a v2 check refuses a legacy one', async () => {
    const o = await signObjectHybrid(anna, 'origin_claim', body);
    expect(await verifyObject(o)).toBe(false);
    const legacy = await signObject(anna, 'origin_claim', body);
    expect(await verifyObject(legacy)).toBe(true);
    expect(await verifyHybrid(legacy, () => anna.pqPublicKey())).toBe(false);
    // a legacy signature relabelled v2 does not pass either check
    const relabelled = { ...legacy, v: 2 as const, pqk: await pqKeyId((await anna.pqPublicKey())) };
    expect(await verifyObject(relabelled)).toBe(false);
    expect(await verifyHybrid(relabelled, () => anna.pqPublicKey())).toBe(false);
  });
});

describe('pq_key: a Ghost ID binds its post-quantum key', () => {
  it('a binding verifies and publishes the composite key', async () => {
    const r = await signPqKey(anna);
    expect(await pqKeyProblem(r)).toBeNull();
    expect(Buffer.from(pqKeyOf(r)).equals(Buffer.from((await anna.pqPublicKey())))).toBe(true);
    expect(JSON.stringify(r).length).toBeLessThan(16 * 1024);
  });

  it("refuses a key whose Ed25519 half is not the signer's Ghost ID (no binding to someone else's identity)", async () => {
    const r = await signPqKey(anna);
    // Bob signs a binding that carries Anna's composite key: his own signature, her key
    const stolen = await signObjectHybrid({ ...bob, ghostId: bob.ghostId, sign: (m) => bob.sign(m), signComposite: (m, c) => bob.signComposite(m, c), pqPublicKey: () => anna.pqPublicKey() }, 'pq_key', r.body);
    expect(await pqKeyProblem(stolen)).toBe("the key's Ed25519 half is not the signer's Ghost ID");
  });

  it('refuses a tampered key, a legacy-signed binding, a stale time and extra fields', async () => {
    const r = await signPqKey(anna);
    const k = pqKeyOf(r); k[5] = k[5]! ^ 1;
    expect(await pqKeyProblem({ ...r, body: { ...r.body, pk: base64urlEncode(k) } })).not.toBeNull();
    expect(await pqKeyProblem(await signObject(anna, 'pq_key', r.body))).toBe('a key binding is signed with the key it binds (envelope v2)');
    expect(await pqKeyProblem(r, r.body.at + 60 * 60_000)).toBe('record time is too far from now');
    expect(await pqKeyProblem(await signObjectHybrid(anna, 'pq_key', { ...r.body, extra: 1 }))).toBe('unknown key record');
  });
});
