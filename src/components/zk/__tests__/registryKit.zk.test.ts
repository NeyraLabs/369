/**
 * Plan 044 step 2a on real o1js: entries signed with the evaluator kit, by keys the kit made, fold in the registry v2
 * circuit under the committee built from the kit's cards, and the checkpoint verifies against the pinned key.
 * Slow (real proving): `npm run test:zk`.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PublicKey, Signature } from 'o1js';
import { PINNED_V2_VK, RegistryV2Prover, makeAttestation, makeCommittee, verifyCheckpointV2 } from '../registryV2';
import { committeeOf, type CommitteeCard } from '../registryCommittee';
import { KERNELBOARD_V5, proposalContentHash, proposalEntryHash } from '../registryEntries';
import { fakeBoard } from '../../../../scripts/registry-evaluator/__tests__/fakeBoard';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const KIT = new URL('../../../../scripts/registry-evaluator/evaluator.mjs', import.meta.url).pathname;
const run = (home: string, ...args: string[]) => execFileSync(process.execPath, [KIT, ...args], { env: { ...process.env, EVALUATOR_HOME: home }, encoding: 'utf8' });
const homes = ['A', 'B', 'C'].map((n) => { const h = join(mkdtempSync(join(tmpdir(), `kit-${n}-`)), 'keys'); run(h, 'init'); return h; });
const cards = homes.map((h, i) => JSON.parse(run(h, 'card', '--name', `Evaluator ${i + 1}`)) as CommitteeCard);

beforeAll(async () => {
  expect((await RegistryV2Prover.compile()).hash).toBe(PINNED_V2_VK.hash);
}, 600_000);

describe('the evaluator kit in the registry v2 circuit', () => {
  it('folds an entry signed 2 of 3 with the kit and proves it under the cards\' committee', async () => {
    const params = await committeeOf(cards);
    const committee = makeCommittee(params.pastaKeys.map((k) => PublicKey.fromBase58(k)));
    expect(committee.hash().toString()).toBe(params.committeeHashField);
    // an adopted proposal on a board answering like KernelBoard v5: the kit reads it and derives the entry itself
    const p = { title: 'Pin proofs on two nodes', body: 'Both publishers keep every proof.', link: '' };
    const board = await fakeBoard({ 3: { status: 5, ...p } });
    const h = proposalEntryHash({ board: KERNELBOARD_V5, proposal: 3, contentHash: await proposalContentHash(p) });
    // the public files the kit signs against: the manifest (the entry at position 0) and the three cards
    const dir = mkdtempSync(join(tmpdir(), 'kit-files-'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, chainId: 6290369, board: KERNELBOARD_V5, entries: [{ proposal: 3, contentHash: await proposalContentHash(p), entryHash: h.toString(), level: 3 }] }));
    writeFileSync(join(dir, 'committee.json'), JSON.stringify({ cards }));
    const signAsync = async (i: number) => (JSON.parse((await promisify(execFile)(process.execPath, [KIT, 'sign-entry', '--proposal', '3', '--score', '92', '--level', '3', '--manifest', join(dir, 'manifest.json'), '--committee', join(dir, 'committee.json'), '--rpc', board.url, '--yes'], { env: { ...process.env, EVALUATOR_HOME: homes[i]! }, encoding: 'utf8' })).stdout) as { entry: string; signature: string });
    const [s0, s1, s2] = await Promise.all([signAsync(0), signAsync(1), signAsync(2)]);
    await board.close();
    expect(s0.entry).toBe(h.toString());
    const sign = (i: number) => Signature.fromBase58([s0, s1, s2][i]!.signature);
    const prover = await RegistryV2Prover.genesis(committee);
    await prover.addEntry(h, 92, 3, makeAttestation([sign(0), null, sign(2)]));
    const cp = await prover.checkpoint();
    expect(cp.count).toBe('1');
    expect(await verifyCheckpointV2(cp, params.committeeHashField, cp.proofHash)).toEqual([]);
    // one kit signature alone is not a quorum
    const lone = await RegistryV2Prover.genesis(committee);
    await expect(lone.addEntry(h, 92, 3, makeAttestation([null, sign(1), null]))).rejects.toThrow();
  }, 900_000);
});
