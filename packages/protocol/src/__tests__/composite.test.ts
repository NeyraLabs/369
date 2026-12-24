/**
 * Composite ML-DSA (RFC 10073, id-MLDSA65-Ed25519-SHA512) against the RFC's own known-answer vector
 * (docs/test-vectors/composite-mldsa65-ed25519.json): the key pair from the published private key, and the published
 * signatures, with and without a context, verify here; ours verify too; any change to either half fails.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPOSITE_PUBLIC_KEY, COMPOSITE_SIGNATURE, MLDSA65_SIGNATURE, compositeEd25519Public, compositeKeysFromSecret, compositeMessage,
  compositeSign, compositeSignWith, compositePublicKey, compositeVerify,
} from '../composite.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const V = JSON.parse(readFileSync(join(root, 'docs', 'test-vectors', 'composite-mldsa65-ed25519.json'), 'utf8')) as {
  m: string; ctx: string; test: { tcId: string; pk: string; sk: string; s: string; sWithContext: string };
};
const b64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));
const m = b64(V.m), ctx = b64(V.ctx), pk = b64(V.test.pk), sk = b64(V.test.sk), s = b64(V.test.s), sCtx = b64(V.test.sWithContext);

describe('composite ML-DSA-65 + Ed25519 (RFC 10073)', () => {
  it('is the vector for id-MLDSA65-Ed25519-SHA512, with the RFC sizes', () => {
    expect(V.test.tcId).toBe('id-MLDSA65-Ed25519-SHA512');
    expect([pk.length, sk.length, s.length, sCtx.length]).toEqual([COMPOSITE_PUBLIC_KEY, 64, COMPOSITE_SIGNATURE, COMPOSITE_SIGNATURE]);
  });
  it('derives the published public key from the published private key', () => {
    expect(Buffer.from(compositeKeysFromSecret(sk).publicKey).equals(Buffer.from(pk))).toBe(true);
  });
  it('verifies the published signatures, with an empty context and with the vector context', () => {
    expect(compositeVerify(pk, m, s)).toBe(true);
    expect(compositeVerify(pk, m, sCtx, ctx)).toBe(true);
  });
  it('refuses a signature under the wrong context, message, or key', () => {
    expect(compositeVerify(pk, m, s, ctx)).toBe(false);
    expect(compositeVerify(pk, m, sCtx)).toBe(false);
    expect(compositeVerify(pk, new TextEncoder().encode('The quick brown fox jumps over the lazy cat.'), s)).toBe(false);
    const other = compositeKeysFromSecret(new Uint8Array(64).fill(7)).publicKey;
    expect(compositeVerify(other, m, s)).toBe(false);
  });
  it('holds only when both halves hold', () => {
    const badMldsa = s.slice(); badMldsa[10] = badMldsa[10]! ^ 1;
    const badEd = s.slice(); badEd[MLDSA65_SIGNATURE + 10] = badEd[MLDSA65_SIGNATURE + 10]! ^ 1;
    expect(compositeVerify(pk, m, badMldsa)).toBe(false);
    expect(compositeVerify(pk, m, badEd)).toBe(false);
    // half of one key with half of another: a swapped classical half does not pass
    const mixed = pk.slice(); mixed.set(compositeEd25519Public(compositeKeysFromSecret(new Uint8Array(64).fill(9)).publicKey), pk.length - 32);
    expect(compositeVerify(mixed, m, s)).toBe(false);
  });
  it('signs what the RFC verifier accepts (ours, with and without a context)', () => {
    expect(compositeVerify(pk, m, compositeSign(sk, m))).toBe(true);
    expect(compositeVerify(pk, m, compositeSign(sk, m, ctx), ctx)).toBe(true);
  });
  it('signs the same bytes when the Ed25519 half is signed elsewhere (a Ghost ID key that never leaves WebCrypto)', async () => {
    const sig = await compositeSignWith(sk.slice(0, 32), async (mp) => ed25519.sign(mp, sk.slice(32)), m, ctx);
    expect(compositeVerify(pk, m, sig, ctx)).toBe(true);
    expect(Buffer.from(sig.subarray(MLDSA65_SIGNATURE)).equals(Buffer.from(sCtx.subarray(MLDSA65_SIGNATURE)))).toBe(true);
    expect(Buffer.from(compositePublicKey(sk.slice(0, 32), ed25519.getPublicKey(sk.slice(32)))).equals(Buffer.from(pk))).toBe(true);
  });
  it('checks the Ed25519 half strictly (RFC 8032): a small-order key cannot ride on the ML-DSA half alone', () => {
    const seed = sk.slice(0, 32);
    const { secretKey: mldsaSK, publicKey: mldsaPK } = ml_dsa65.keygen(seed);
    const identity = new Uint8Array(32); identity[0] = 1; // the identity point, a small-order key
    const crafted = new Uint8Array(COMPOSITE_PUBLIC_KEY); crafted.set(mldsaPK); crafted.set(identity, 1952);
    const mp = compositeMessage(m);
    const sig = new Uint8Array(COMPOSITE_SIGNATURE);
    sig.set(ml_dsa65.sign(mp, mldsaSK, { context: new TextEncoder().encode('COMPSIG-MLDSA65-Ed25519-SHA512') }));
    sig.set(identity, MLDSA65_SIGNATURE); // R = identity, S = 0: passes ZIP-215 for any message
    expect(ed25519.verify(sig.subarray(MLDSA65_SIGNATURE), mp, identity)).toBe(true); // the lenient default would accept
    expect(compositeVerify(crafted, m, sig)).toBe(false);
  });
  it('rejects malformed input instead of throwing', () => {
    expect(compositeVerify(pk.slice(1), m, s)).toBe(false);
    expect(compositeVerify(pk, m, s.slice(1))).toBe(false);
    expect(() => compositeMessage(m, new Uint8Array(256))).toThrow();
  });
  it("builds M' as Prefix ‖ Label ‖ len(ctx) ‖ ctx ‖ SHA-512(M)", () => {
    const mp = compositeMessage(m, ctx);
    const head = new TextDecoder().decode(mp.subarray(0, 62));
    expect(head).toBe('CompositeAlgorithmSignatures2025COMPSIG-MLDSA65-Ed25519-SHA512');
    expect(mp[62]).toBe(ctx.length);
    expect(mp.length).toBe(62 + 1 + ctx.length + 64);
  });
});
