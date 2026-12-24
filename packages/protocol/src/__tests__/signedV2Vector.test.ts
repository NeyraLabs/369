/**
 * The pinned envelope v2 vector (docs/test-vectors/signed-v2.json, plan 042): the Ghost ID and composite key derive
 * from the published identity seed, and the published object verifies; any change to it fails. Verify-only, because
 * ML-DSA signs hedged. The same checks run in the app's browser-like project (src/lib/__tests__/pqVectors.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Identity } from '../identity.js';
import { base64urlDecode, base64urlEncode } from '../crypto.js';
import { pqKeyId, verifyHybrid, verifyObject, type Signed, type SignedKind } from '../signed.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const V = JSON.parse(readFileSync(join(root, 'docs', 'test-vectors', 'signed-v2.json'), 'utf8')) as {
  identitySeedHex: string; ghostId: string; compositePublicKey: string; pqk: string; object: Signed<SignedKind, Record<string, string | number>>;
};

describe('envelope v2 known-answer vector', () => {
  it('derives the Ghost ID and its composite key from the published seed', async () => {
    const id = await Identity.fromSeed(new Uint8Array(Buffer.from(V.identitySeedHex, 'hex')));
    expect(id.ghostId).toBe(V.ghostId);
    expect(base64urlEncode((await id.pqPublicKey()))).toBe(V.compositePublicKey);
    expect(await pqKeyId(base64urlDecode(V.compositePublicKey))).toBe(V.pqk);
  });
  it('verifies the published object with the published key, and nothing changed', async () => {
    const key = base64urlDecode(V.compositePublicKey);
    expect(await verifyHybrid(V.object, () => key)).toBe(true);
    expect(await verifyObject(V.object)).toBe(false);
    expect(await verifyHybrid({ ...V.object, body: { ...V.object.body, size: 370 } }, () => key)).toBe(false);
  });
});
