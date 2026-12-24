/**
 * Who made a block's commit seals (audit 2026-12-10, EXP-10), checked with the explorer's crypto bundle as it is
 * deployed: pq.mjs built reproducibly from pq.src.mjs, its hash equal to the recorded one (EXP-11). The fixture is a
 * real block of DRIVE 369 Network (number 0x1818e3, read from the public RPC on 2026-12-20): its header hashes to its
 * own hash with the seal list emptied, and its four seals recover to four distinct validators of its set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { qbftExtra, qbftSealCheck, rlpDecode, rlpEncode, setSealCrypto } from '../chain.mjs';
import { buildPq, recordedPqHash } from '../build-pq.mjs';

type Block = Record<string, string>;
const block = JSON.parse(await readFile(new URL('./fixtures/qbft-block.json', import.meta.url), 'utf8')) as Block;
let dir = '';
let pq: { keccak256: (b: Uint8Array) => Uint8Array; recoverAddress: (d: Uint8Array, s: Uint8Array) => string; compositeVerify: unknown };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gd-explorer-pq-'));
  const out = join(dir, 'pq.mjs');
  const built = await buildPq(out);
  expect(built.sha256).toBe(recordedPqHash());
  pq = await import(pathToFileURL(out).href);
}, 60_000);
afterAll(async () => { setSealCrypto(null); await rm(dir, { recursive: true, force: true }); });

/** The block with its extra data's seal list replaced (the block hash does not cover the seals). */
function withSeals(b: Block, seals: (seals: Uint8Array[]) => Uint8Array[]): Block {
  const { item } = rlpDecode(Buffer.from(b.extraData!.slice(2), 'hex')) as { item: Uint8Array[][] };
  const next = [item[0], item[1], item[2], item[3], seals(item[4] as unknown as Uint8Array[])];
  return { ...b, extraData: `0x${rlpEncode(next).toString('hex')}` };
}

describe('the crypto bundle (EXP-11)', () => {
  it('builds to the recorded hash and carries every check the explorer uses', () => {
    expect(typeof pq.compositeVerify).toBe('function');
    expect(typeof pq.keccak256).toBe('function');
    expect(typeof pq.recoverAddress).toBe('function');
  });
});

describe('commit seal signers (EXP-10)', () => {
  it('without the bundle there is no check (the page keeps its count-only wording)', () => {
    setSealCrypto(null);
    expect(qbftSealCheck(block)).toBeNull();
  });

  it('a real block: the header hashes to its hash and its seals are four distinct validators of its set', () => {
    setSealCrypto(pq);
    const r = qbftSealCheck(block)!;
    expect(r).toMatchObject({ ok: true, valid: 4, quorum: 4, n: 6, problem: null });
    const validators = qbftExtra(block.extraData)!.validators;
    for (const s of r.signers) expect(validators).toContain(s);
    expect(new Set(r.signers).size).toBe(4);
  });

  it('a header field changed: the seals cannot be checked against it', () => {
    setSealCrypto(pq);
    expect(qbftSealCheck({ ...block, gasUsed: '0x1' })).toMatchObject({ ok: false, problem: 'the header does not hash to the block hash' });
    expect(qbftSealCheck({ ...block, hash: `0x${'00'.repeat(32)}` })).toMatchObject({ ok: false });
  });

  it('the same validator’s seal twice counts once, so three distinct are below the quorum', () => {
    setSealCrypto(pq);
    const r = qbftSealCheck(withSeals(block, (s) => [s[0]!, s[0]!, s[1]!, s[2]!]))!;
    expect(r).toMatchObject({ ok: false, valid: 3, quorum: 4 });
  });

  it('a seal from a key outside the validator set is named, and the block does not check', () => {
    setSealCrypto(pq);
    const digest = Buffer.from(block.hash!.slice(2), 'hex');
    const stranger = secp256k1.sign(digest, new Uint8Array(32).fill(5), { prehash: false, format: 'recovered' }) as Uint8Array;
    // noble's recovered format is recovery id first; a QBFT seal is r ‖ s ‖ recovery id
    const seal = new Uint8Array([...stranger.subarray(1), stranger[0]!]);
    const r = qbftSealCheck(withSeals(block, (s) => [...s, seal]))!;
    expect(r.ok).toBe(false);
    expect(r.valid).toBe(4);
    expect(r.problem).toMatch(/not from a validator/);
    const garbled = qbftSealCheck(withSeals(block, (s) => [s[0]!, s[1]!, s[2]!, new Uint8Array(65)]))!;
    expect(garbled).toMatchObject({ ok: false, valid: 3 });
  });

  it('rlpEncode is the inverse of rlpDecode on the block’s extra data', () => {
    const raw = Buffer.from(block.extraData!.slice(2), 'hex');
    expect(rlpEncode(rlpDecode(raw).item).equals(raw)).toBe(true);
  });
});
