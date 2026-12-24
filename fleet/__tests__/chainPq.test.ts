/**
 * Plan 043 step 2: a roster row is signed by the role's existing secp256k1 key and its new ML-DSA-65 key; a changed
 * field, a swapped key or a second listing of a role does not hold.
 */
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { rosterProblem, rowProblem, secpKey, signRow } from '../chainPq';

const secp = (): Uint8Array => new Uint8Array(randomBytes(32));
const seed = (): Uint8Array => new Uint8Array(randomBytes(32));

describe('the chain post-quantum roster', () => {
  it('reads both key file forms', () => {
    const raw = secp();
    const hex = secpKey(raw);
    expect(secpKey(new TextEncoder().encode(`${hex}\n`))).toBe(hex);
    expect(secpKey(new TextEncoder().encode(hex.slice(2)))).toBe(hex);
    expect(() => secpKey(new TextEncoder().encode('not a key'))).toThrow();
  });

  it('a row holds; a changed field or a swapped signature does not', async () => {
    const r = await signRow({ role: 'validator-a', host: 'host-a', at: '2026-12-04T00:00:00.000Z' }, secpKey(secp()), seed());
    expect(await rowProblem(r)).toBeNull();
    expect(await rowProblem({ ...r, role: 'validator-b' })).not.toBeNull();
    const other = await signRow({ role: 'validator-a', host: 'host-a', at: r.at }, secpKey(secp()), seed());
    expect(await rowProblem({ ...r, sigEcdsa: other.sigEcdsa })).toBe('ECDSA signature is not by the address the row names');
    expect(await rowProblem({ ...r, sigMldsa: other.sigMldsa })).toBe('ML-DSA-65 signature does not hold');
  });

  it('a roster lists each role and each ML-DSA key once', async () => {
    const s = seed();
    const a = await signRow({ role: 'rpc-a', host: 'host-b', at: 'x' }, secpKey(secp()), s);
    const b = await signRow({ role: 'anchorer', host: 'host-b', at: 'x' }, secpKey(secp()), seed());
    expect(await rosterProblem([a, b])).toBeNull();
    expect(await rosterProblem([a, a])).toBe('rpc-a: listed twice');
    const c = await signRow({ role: 'dao-gateway', host: 'host-b', at: 'x' }, secpKey(secp()), s);
    expect(await rosterProblem([a, c])).toBe("dao-gateway: its ML-DSA key is another role's");
  });
});
