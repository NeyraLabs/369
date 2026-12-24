import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { MerkleMap, verify } from 'o1js';
import { KNOWLEDGE_RESERVE, dayEmission, emissionTable, splitBudget } from '@ghostdrive/protocol';
import { RewardBatchProgram } from '../RewardBatchProgram';
import { RewardBatchProver } from '../rewardBatch';
import pinned from '../reward-batch-vk.json';

const c = (x: string): string => x.repeat(64);
const eligible = [{ commitment: c('a'), weight: 3_000_000n }, { commitment: c('b'), weight: 1_000_000n }, { commitment: c('c'), weight: 2_000_000n }];
// A real day of the knowledge vault, in wei (~6,873 DRIVE = 6.9e21 wei, beyond 64 bits).
const budget = dayEmission(emissionTable(KNOWLEDGE_RESERVE), 0);
const amounts = splitBudget(budget, eligible.map((e) => e.weight));

describe('reward batch proof', () => {
  let vk: Awaited<ReturnType<typeof RewardBatchProgram.compile>>['verificationKey'];
  beforeAll(async () => { vk = (await RewardBatchProgram.compile()).verificationKey; });

  it('proves a ledger batch, then refuses to pay the same contribution in the next epoch', async () => {
    const paid = new MerkleMap();
    const p = await RewardBatchProver.open({ budget, eligible }, paid);
    for (const [i, e] of eligible.entries()) await p.allocate(e.commitment, amounts[i] as bigint);
    const proof = await p.close();
    expect(proof.publicInput.closed.toBoolean()).toBe(true);
    expect(proof.publicInput.allocated.toBigInt()).toBe(budget);
    expect(vk.hash.toString()).toBe(pinned.hash);
    expect(await verify(proof, { data: pinned.data, hash: vk.hash })).toBe(true);

    // Epoch 2 carries the nullifier map: a contribution already paid cannot be allocated again.
    const next = await RewardBatchProver.open({ budget: 10n, eligible: [{ commitment: c('a'), weight: 1n }, { commitment: c('d'), weight: 1n }] }, paid);
    await expect(next.allocate(c('a'), 5n)).rejects.toThrow(/already paid/);
    await next.allocate(c('d'), 5n);
    // O7-07: each proof states the root it opened from, so a verifier can chain epochs. The first opened from the empty
    // map; a later closed batch opens from exactly the root the map holds after everything paid before it
    expect(proof.publicInput.startNullifierRoot.toBigInt()).toBe(new MerkleMap().getRoot().toBigInt());
    const before = paid.getRoot();
    const third = await RewardBatchProver.open({ budget: 5n, eligible: [{ commitment: c('e'), weight: 1n }] }, paid);
    await third.allocate(c('e'), 5n);
    const p3 = await third.close();
    expect(p3.publicInput.startNullifierRoot.toBigInt()).toBe(before.toBigInt());
    expect(p3.publicInput.nullifierRoot.toBigInt()).not.toBe(before.toBigInt());
    // it is the tenth public input, after the nine verify-reward-proof.ts reads by position
    expect(p3.toJSON().publicInput[9]).toBe(before.toString());
    expect(await verify(p3, { data: pinned.data, hash: vk.hash })).toBe(true);

    // scripts/verify-reward-proof.ts, as an outsider runs it: the epoch chain is required, not optional
    const dir = mkdtempSync(join(tmpdir(), 'reward-proof-'));
    const files = (name: string, pr: typeof proof, epoch: number, prevEpoch: number) => {
      const json = JSON.stringify(pr.toJSON());
      writeFileSync(join(dir, `${name}.proof.json`), json);
      writeFileSync(join(dir, `${name}.json`), JSON.stringify({ vault: 'knowledge', vaultAddress: '0x00000000000000000000000000000000000000aa', chainId: '6290369', epoch, prevEpoch: String(prevEpoch), proofHash: `0x${createHash('sha256').update(json).digest('hex')}`, allocated: pr.publicInput.allocated.toString() }));
      return [join(dir, `${name}.json`), join(dir, `${name}.proof.json`)] as const;
    };
    const e1 = files('e1', proof, 1, 0); const e3 = files('e3', p3, 3, 1);
    const tsx = (...a: string[]) => spawnSync(join(process.cwd(), 'node_modules/.bin/tsx'), [join(process.cwd(), 'scripts/verify-reward-proof.ts'), ...a], { encoding: 'utf8', timeout: 300_000 });
    expect(tsx(...e1).status).toBe(2); // no previous proof and no --first-epoch: refused
    expect(tsx(...e1, '--first-epoch').status).toBe(0);
    // p3 opened from a map that holds more than epoch 1 left (d was paid in between): not epoch 1's successor, not a first epoch
    const chained = tsx(...e3, ...e1);
    expect(chained.status).toBe(1);
    expect(chained.stdout).toMatch(/FAIL opened from the nullifier root the previous epoch closed with/);
    const notFirst = tsx(...e3, '--first-epoch').stdout;
    expect(notFirst).toMatch(/FAIL first epoch: the proposal names no previous epoch/);
    expect(notFirst).toMatch(/FAIL first epoch: opened from the empty nullifier map/);
    // epoch 1 offered as the predecessor of a proposal that names another previous epoch
    const e3b = files('e3b', p3, 3, 2);
    expect(tsx(...e3b, ...e1).stdout).toMatch(/FAIL previous proposal is this one's predecessor/);
    // a hand-made "previous proof" that states exactly p3's start root as its final root is refused: it is not a proof
    const forged = JSON.parse(JSON.stringify(proof.toJSON())) as { publicInput: string[] };
    forged.publicInput[3] = before.toString();
    writeFileSync(join(dir, 'forged.proof.json'), JSON.stringify(forged));
    const r = tsx(...e3, e1[0], join(dir, 'forged.proof.json'));
    expect(r.stdout).toMatch(/ok {3}opened from the nullifier root the previous epoch closed with/);
    expect(r.stdout).toMatch(/FAIL previous proof is the one its proposal signed/);
    expect(r.stdout).toMatch(/FAIL previous epoch's proof is valid against the pinned key/);
    expect(r.status).toBe(1);
  }, 900_000);

  it('the circuit refuses a batch whose stated start root is not the root it opened from (O7-07)', async () => {
    const { Field } = await import('o1js');
    const { RewardBatchState } = await import('../RewardBatchProgram');
    const paid = new MerkleMap();
    const s = new RewardBatchState({
      eligibleRoot: Field(1), budget: Field(10), totalWeight: Field(2), nullifierRoot: paid.getRoot(), allocated: Field(0),
      weightSum: Field(0), count: Field(0), allocHead: Field(0), closed: RewardBatchState.empty().closed, startNullifierRoot: Field(12345),
    });
    await expect(RewardBatchProgram.open(s)).rejects.toThrow();
    // the same state with the true start root opens: the start root is the only difference
    await expect(RewardBatchProgram.open(new RewardBatchState({ ...s, startNullifierRoot: paid.getRoot() }))).resolves.toBeDefined();
  });

  it('refuses an amount outside the proportional band, an ineligible contribution, and a short close', async () => {
    const p = await RewardBatchProver.open({ budget, eligible }, new MerkleMap());
    await expect(p.allocate(c('a'), (amounts[0] as bigint) + 2n)).rejects.toThrow();
    await expect(p.allocate(c('e'), 1n)).rejects.toThrow(/not in the eligible set/);
    await p.allocate(c('a'), amounts[0] as bigint);
    await expect(p.close()).rejects.toThrow();
    await expect(p.allocate(c('a'), amounts[0] as bigint)).rejects.toThrow(/already paid/);
  });

  it('refuses a budget of 2^128 wei or more', async () => {
    await expect(RewardBatchProver.open({ budget: 1n << 128n, eligible }, new MerkleMap())).rejects.toThrow();
  });

  it('the circuit itself refuses a nullifier that is already set, even from a dishonest prover', async () => {
    const paid = new MerkleMap();
    const p = await RewardBatchProver.open({ budget: 10n, eligible: [{ commitment: c('a'), weight: 1n }, { commitment: c('b'), weight: 1n }] }, paid);
    await p.allocate(c('a'), 5n);
    // Bypass the session's early check: forget that a was paid, so the witness claims it is still absent.
    const { Field } = await import('o1js');
    const { nullifierOf } = await import('../RewardBatchProgram');
    const { commitmentField } = await import('../rewardBatch');
    paid.set(nullifierOf(commitmentField(c('a'))), Field(0));
    await expect(p.allocate(c('a'), 5n)).rejects.toThrow();
  });
});
