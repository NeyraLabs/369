import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { bitcoinStampVerdict, blockStatement, otsFileDigest, parseBlockStatement } from '../chain.mjs';

const CHAIN = 6290369;
const HASH = `0x${'ab'.repeat(32)}`;
// the first 65 bytes of a real detached proof made by opentimestamps-client 0.8 (SHA256SUMS.ots, 27 Nov 2026):
// magic, version 1, op 0x08 (SHA-256), then the file's SHA-256
const REAL_HEAD = '004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e892940108'
  + '12f930e596ba8805c397e7a5e4b4ce5766569febeb5b0245b08b9941a3475c5e';
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const proofFor = (text: string) => hex(REAL_HEAD.slice(0, 66) + createHash('sha256').update(text, 'utf8').digest('hex') + 'f010aabbccdd');

describe('block stamps in Bitcoin (plan 043 step 1)', () => {
  it('writes the statement plan 043 names, and reads back only that exact form', () => {
    const s = blockStatement(CHAIN, 1234, HASH.toUpperCase().replace('0X', '0x'));
    expect(s).toBe(`drive369 block\nchain 6290369\nnumber 1234\nhash ${HASH}\n`);
    expect(parseBlockStatement(s)).toEqual({ chainId: CHAIN, n: 1234, hash: HASH });
    expect(parseBlockStatement(s.trimEnd())).toBeNull();
    expect(parseBlockStatement(s.replace('number 1234', 'number 01234'))).toBeNull();
    expect(parseBlockStatement(`${s}x`)).toBeNull();
    expect(parseBlockStatement(s.replace(HASH, HASH.toUpperCase().replace('0X', '0x')))).toBeNull();
    expect(() => blockStatement(CHAIN, -1, HASH)).toThrow(RangeError);
    expect(() => blockStatement(CHAIN, 1, '0x12')).toThrow(RangeError);
  });

  it('reads the file hash out of a real OpenTimestamps proof header', () => {
    expect(otsFileDigest(hex(REAL_HEAD))).toBe('12f930e596ba8805c397e7a5e4b4ce5766569febeb5b0245b08b9941a3475c5e');
    expect(otsFileDigest(hex(REAL_HEAD.slice(0, -2)))).toBeNull();
    expect(otsFileDigest(hex(REAL_HEAD.replace('0108', '0102')))).toBeNull();
    expect(otsFileDigest(hex(`ff${REAL_HEAD.slice(2)}`))).toBeNull();
  });

  it('holds only when the statement, its proof and this chain all agree', () => {
    const statement = blockStatement(CHAIN, 77, HASH);
    const ots = proofFor(statement);
    const base = { name: 77, statement, ots, ours: HASH, chainId: CHAIN };
    expect(bitcoinStampVerdict(base).ok).toBe(true);
    expect(bitcoinStampVerdict({ ...base, ours: HASH.toUpperCase().replace('0X', '0x') }).ok).toBe(true);
    // a rewritten history is the case this exists to catch
    const changed = bitcoinStampVerdict({ ...base, ours: `0x${'cd'.repeat(32)}` });
    expect(changed).toMatchObject({ ok: false });
    expect(changed.why).toMatch(/history was changed/);
    expect(bitcoinStampVerdict({ ...base, name: 78 }).ok).toBe(false);
    expect(bitcoinStampVerdict({ ...base, chainId: 1 }).ok).toBe(false);
    expect(bitcoinStampVerdict({ ...base, ots: proofFor(blockStatement(CHAIN, 77, `0x${'cd'.repeat(32)}`)) }).why).toMatch(/other bytes/);
    // a proof still being written (empty or short) is checked again, never reported as a failure
    expect(bitcoinStampVerdict({ ...base, ots: new Uint8Array(0) })).toMatchObject({ ok: false, retry: true });
    expect(bitcoinStampVerdict({ ...base, ots: new Uint8Array(10) })).toMatchObject({ ok: false, retry: true });
    expect(bitcoinStampVerdict({ ...base, ots: new Uint8Array(80) })).toMatchObject({ ok: false, why: expect.stringMatching(/not an OpenTimestamps/) });
    expect(bitcoinStampVerdict({ ...base, statement: 'hello' }).ok).toBe(false);
    expect(bitcoinStampVerdict({ ...base, ours: null }).why).toMatch(/no block/);
    // the chain not answering is not a verdict: it is checked again later
    expect(bitcoinStampVerdict({ ...base, ours: undefined })).toMatchObject({ ok: false, retry: true });
  });
});
