/**
 * The batch's grouping of evaluators' entry signatures and the publish step's checkpoint-signature check (plan 044
 * step 4), with signatures made by the kit itself.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashTypedData, type Hex } from 'viem';
import { Field, PrivateKey, PublicKey, Signature } from 'o1js';
import { attestationMessage } from '../../../src/components/zk/RegistryV2Program';
import { makeCommittee } from '../../../src/components/zk/registryV2';
import { anchorTypedData } from '../../../packages/contracts/scripts/lib/signing';
import { foldHead, groupSignatures } from '../../../src/components/zk/registryBatch';
import { fieldToBytes32 } from '../../../src/components/zk/registryAnchor';
import { KERNELBOARD_V5, proposalEntryHash, type Manifest } from '../../../src/components/zk/registryEntries';
import { checkpointSignatures, checkpointTypedData, type CheckpointArgs } from '../../../src/components/zk/registryAnchorAbi';
import { parseCard, type CommitteeCard } from '../../../src/components/zk/registryCommittee';

const KIT = new URL('../evaluator.mjs', import.meta.url).pathname;
const run = (home: string, ...args: string[]) => execFileSync(process.execPath, [KIT, ...args], { env: { ...process.env, EVALUATOR_HOME: home }, encoding: 'utf8' });
const homes = [0, 1, 2, 3].map((i) => { const h = join(mkdtempSync(join(tmpdir(), `batch-${i}-`)), 'keys'); run(h, 'init'); return h; });
const evm = homes.map((h) => parseCard((JSON.parse(run(h, 'card', '--name', 'E')) as CommitteeCard).card)!.evm);
// real entry signatures: three committee members and one outsider, each over its own (committee, index, entry, score, level)
const keys = [PrivateKey.random(), PrivateKey.random(), PrivateKey.random(), PrivateKey.random()];
const committee = keys.slice(0, 3).map((k) => k.toPublicKey().toBase58());
const committeeHash = makeCommittee(committee.map((k) => PublicKey.fromBase58(k))).hash();
const [A, B, C, D] = keys.map((k) => k.toPublicKey().toBase58()) as [string, string, string, string];
const ENTRY = '123';
const out = (i: number, score: number, level = 3, entry = ENTRY, index = 0, signedFor = committeeHash) => ({ entry, index, committee: signedFor.toString(), score, level, pasta: keys[i]!.toPublicKey().toBase58(), signature: Signature.create(keys[i]!, attestationMessage(signedFor, Field(index), Field(BigInt(entry)), Field(score), Field(level))).toBase58() });
const file = (name: string, body: unknown) => ({ name, body });

describe('grouping evaluators’ entry signatures', () => {
  it('refuses a committee that names one key twice: 2 of 3 would then be one signature', () => {
    const [a, b] = keys.map((k) => k.toPublicKey());
    expect(() => makeCommittee([a!, a!, b!])).toThrow(/different/);
  });

  it('folds the score and level two committee members signed together, even when the third disagrees', () => {
    const g = groupSignatures([file('a', out(0, 90)), file('b', out(1, 90)), file('c', out(2, 88))], committee, committeeHash);
    expect(g.records.get(ENTRY)).toMatchObject({ score: 90, level: 3 });
    expect(g.records.get(ENTRY)!.signatures.map((s) => s.pasta)).toEqual([A, B]);
    expect(g.notReady).toEqual([]);
  });
  it('counts only signatures that verify by a committee key: claims of another key, junk and outsiders count for nothing', () => {
    // C disagrees and drops files claiming A's and B's keys at its score: they do not verify, so A+B still win
    const forged = (claim: string) => ({ ...out(2, 88), pasta: claim });
    const g = groupSignatures([file('a', out(0, 90)), file('b', out(1, 90)), file('c', out(2, 88)), file('fa', forged(A)), file('fb', forged(B)), file('junk', { ...out(0, 88), signature: out(1, 88).signature }), file('d', out(3, 88))], committee, committeeHash);
    expect(g.records.get(ENTRY)).toMatchObject({ score: 90 });
    expect(g.records.get(ENTRY)!.signatures.map((s) => s.pasta)).toEqual([A, B]);
    expect(C).not.toBe(D);
  });
  it('reports an entry with no two committee members on one score and level, by entry only', () => {
    const g = groupSignatures([file('a', out(0, 90)), file('b', out(1, 91)), file('x', out(0, 95, 3, '456')), file('y', out(2, 95, 3, '456'))], committee, committeeHash);
    expect(g.notReady).toEqual([ENTRY]);
    expect(g.records.has('456')).toBe(true);
  });
  it('counts a signature only for this committee, and groups by the position it was signed for (REG-4/5)', () => {
    // two members signed for another committee (one that shares their keys): nothing counts here
    const other = makeCommittee([keys[0]!, keys[1]!, keys[3]!].map((k) => k.toPublicKey())).hash();
    const g = groupSignatures([file('a', out(0, 90, 3, ENTRY, 0, other)), file('b', out(1, 90, 3, ENTRY, 0, other))], committee, committeeHash);
    expect(g.notReady).toEqual([ENTRY]);
    // signed for different positions: not one record
    const h = groupSignatures([file('a', out(0, 90, 3, ENTRY, 0)), file('b', out(1, 90, 3, ENTRY, 1))], committee, committeeHash);
    expect(h.notReady).toEqual([ENTRY]);
    const k = groupSignatures([file('a', out(0, 90, 3, ENTRY, 5)), file('b', out(1, 90, 3, ENTRY, 5))], committee, committeeHash);
    expect(k.records.get(ENTRY)).toMatchObject({ index: 5, score: 90 });
    // a file whose index was edited after signing does not verify
    const l = groupSignatures([file('a', out(0, 90, 3, ENTRY, 0)), file('b', { ...out(1, 90, 3, ENTRY, 1), index: 0 })], committee, committeeHash);
    expect(l.notReady).toEqual([ENTRY]);
  });
  it('names a malformed file and never prints a score', () => {
    let msg = '';
    try { groupSignatures([file('bad.json', { ...out(0, 90), score: 90.5 })], committee, committeeHash); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/^bad\.json: not a sign-entry output/);
    expect(msg).not.toMatch(/90/);
  });
});

describe('checkpoint signatures for publishing', () => {
  const anchor = '0x00000000000000000000000000000000000a4c01' as Hex;
  // the kit signs only a head the public manifest folds to: four entries here, the checkpoint covering three
  const m: Manifest = { version: 1, chainId: 6290369, board: KERNELBOARD_V5, entries: [3, 4, 5, 6].map((proposal) => {
    const contentHash = createHash('sha256').update(JSON.stringify([`proposal ${proposal}`, 'adopted', ''])).digest('hex');
    return { proposal, contentHash, entryHash: proposalEntryHash({ board: KERNELBOARD_V5, proposal, contentHash }).toString(), level: 3 };
  }) };
  const manifest = join(mkdtempSync(join(tmpdir(), 'manifest-')), 'manifest.json');
  writeFileSync(manifest, JSON.stringify(m));
  const a: CheckpointArgs = { head: fieldToBytes32(foldHead(m, 3)), count: 3n, baseHead: `0x${'00'.repeat(32)}`, baseCount: 0n, proofHash: `0x${'22'.repeat(32)}` };
  const sign = (i: number, over = a, to = anchor) => ({ name: `s${i}`, body: JSON.parse(run(homes[i]!, 'sign-checkpoint', '--manifest', manifest, '--anchor', to, '--head', over.head, '--count', String(over.count), '--base-head', over.baseHead, '--base-count', String(over.baseCount), '--proof-hash', over.proofHash, '--yes')) as unknown });
  const signers = evm.slice(0, 3);
  it('signs the contract suite’s own digest (packages/contracts/scripts/lib/signing.ts, tested against RegistryAnchorV3.digest)', () => {
    expect(hashTypedData(checkpointTypedData(anchor, a))).toBe(hashTypedData(anchorTypedData(anchor, 6290369, a, '3')));
  });
  it('takes two distinct anchor signers over exactly these arguments', async () => {
    expect(await checkpointSignatures(anchor, signers, a, [sign(0), sign(2)])).toHaveLength(2);
    await expect(checkpointSignatures(anchor, signers, a, [sign(0)])).rejects.toThrow(/two evaluator signatures/);
    await expect(checkpointSignatures(anchor, signers, a, [sign(0), sign(0)])).rejects.toThrow(/same signer twice/);
    await expect(checkpointSignatures(anchor, signers, a, [sign(0), sign(3)])).rejects.toThrow(/s3: not signed by a signer/);
    await expect(checkpointSignatures(anchor, signers, a, [sign(0), sign(1, { ...a, count: 4n, head: fieldToBytes32(foldHead(m, 4)) })])).rejects.toThrow(/s1: signed other arguments/);
    await expect(checkpointSignatures(anchor, signers, a, [sign(0), sign(1, a, '0x00000000000000000000000000000000000a4c02')])).rejects.toThrow(/s1: signed other arguments/);
  }, 60_000);
});

describe('publishing a checkpoint (packages/contracts/scripts/registry-publish.ts)', () => {
  const PUBLISH = new URL('../../../packages/contracts/scripts/registry-publish.ts', import.meta.url).pathname;
  const TSX = new URL('../../../node_modules/.bin/tsx', import.meta.url).pathname;
  it('refuses a checkpoint the repository manifest does not fold to, with no flag, before it reads a signature or the chain (REG-4, REG-5)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'publish-'));
    const cp = join(dir, 'cp.json');
    // a checkpoint of one entry; the repository's manifest holds none, so no head can be its fold
    writeFileSync(cp, JSON.stringify({ head: '123', count: '1', baseHead: '0', baseCount: '0', committeeHash: '1', minLevel: '2', proofJson: '{}', proofHash: '00'.repeat(32) }));
    const env = { ...process.env }; delete env.DRIVE369_RPC; delete env.PUBLISHER_KEY_FILE;
    let err = '';
    try { execFileSync(TSX, [PUBLISH, '--checkpoint', cp, '--sigs', join(dir, 'none.json')], { env, encoding: 'utf8', stdio: 'pipe' }); } catch (e) { err = String((e as { stderr?: string }).stderr ?? e); }
    expect(err).toMatch(/the checkpoint is not the manifest's: .*Not publishing/);
  }, 120_000);
});
