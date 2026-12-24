/**
 * scripts/lib/signedSteps.ts, against a small chain that keeps nonces, a transaction pool and receipts: a step signed by
 * a run that stopped is sent again with the same bytes, runs at most once, and is signed afresh only after the chain has
 * mined and refused it (its nonce is then spent, so the old bytes can never land).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeFunctionData, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { isRevert, stepper, type StepRecord } from '../scripts/lib/signedSteps.ts';

const signer = privateKeyToAccount(`0x${'11'.repeat(32)}`); // a throwaway key for this test only
const to = `0x${'22'.repeat(20)}` as const;
const go = (n: number): Hex => encodeFunctionData({ abi: parseAbi(['function go(uint256)']), functionName: 'go', args: [BigInt(n)] });

class Chain {
  nonce = 0; block = 100; ran: Hex[] = []; refuses = false; down = false;
  private receipts = new Map<Hex, { status: 'success' | 'reverted'; blockNumber: bigint; transactionHash: Hex }>();
  private byNonce = new Map<number, Hex>();
  private inBlock = new Map<number, { hash: Hex; from: string; nonce: number }>();
  /** Blocks behind: what a node that lags answers for the nonce. */
  lag = 0;
  /** Mines a signed transaction: refused as on a real chain if its nonce is not the next. */
  async mine(raw: Hex): Promise<void> {
    const hash = keccak256(raw); const tx = parseTransaction(raw);
    if (this.receipts.has(hash)) throw new Error('already known');
    if (await recoverTransactionAddress({ serializedTransaction: raw as never }) !== signer.address || (tx.nonce ?? 0) !== this.nonce) throw new Error('nonce too low');
    this.inBlock.set(this.block + 1, { hash, from: signer.address.toLowerCase(), nonce: this.nonce });
    this.byNonce.set(this.nonce++, hash);
    if (!this.refuses) this.ran.push(tx.data!);
    this.receipts.set(hash, { status: this.refuses ? 'reverted' : 'success', blockNumber: BigInt(++this.block), transactionHash: hash });
  }
  pub = {
    getTransactionCount: async () => this.nonce - this.lag,
    getBlockNumber: async () => BigInt(this.block),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ transactions: [this.inBlock.get(Number(blockNumber))].filter(Boolean) }),
    call: async () => { if (this.down) throw new Error('fetch failed'); if (this.refuses) throw Object.assign(new Error('Execution reverted.'), { name: 'ExecutionRevertedError' }); return {}; },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => this.receipts.get(hash),
    // like viem: if another transaction took the nonce, its receipt is what comes back
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => this.receipts.get(hash) ?? this.receipts.get(this.byNonce.get(this.expected ?? -1)!) ?? (() => { throw new Error('timed out'); })(),
  } as unknown as PublicClient;
  expected?: number;
  send = async (raw: Hex): Promise<void> => { if (this.down) throw new Error('fetch failed'); await this.mine(raw); };
  run(rec: StepRecord) { return stepper(this.pub, this.send, rec, () => {}); }
}
const quiet = { gas: 100_000n };
/** A record whose step `a` was signed and saved, but the run stopped before it was sent. */
async function stoppedBeforeSending(c: Chain): Promise<StepRecord> {
  const rec: StepRecord = { steps: {} };
  const dead = stepper(c.pub, async () => { throw new Error('the machine went to sleep'); }, rec, () => {});
  await assert.rejects(dead.step('a', signer, to, go(1), quiet.gas), /went to sleep/);
  assert.ok(rec.steps.a && rec.steps.a.block === undefined);
  return rec;
}

describe('signedSteps: a step signed by a run that stopped before sending it', () => {
  it('runs once, with the same bytes, however often the run is taken up again', async () => {
    const c = new Chain(); const rec = await stoppedBeforeSending(c); const { raw } = rec.steps.a!;
    for (let n = 0; n < 3; n++) { const r = c.run(rec); await r.resume(); await r.step('a', signer, to, go(1), quiet.gas); }
    assert.deepEqual(c.ran, [go(1)]);
    assert.equal(rec.steps.a!.raw, raw);
  });
  it('that had reached a node after all is not sent as a second transaction', async () => {
    const c = new Chain(); const rec = await stoppedBeforeSending(c);
    await c.mine(rec.steps.a!.raw);
    const r = c.run(rec); await r.resume(); await r.step('a', signer, to, go(1), quiet.gas);
    assert.deepEqual(c.ran, [go(1)]);
  });
  it('whose window passed is mined, refused and set aside; the next run signs it afresh and the old bytes can never land', async () => {
    const c = new Chain(); const rec = await stoppedBeforeSending(c); const old = rec.steps.a!;
    c.refuses = true;
    await assert.rejects(c.run(rec).resume(), /a reverted in block .* changed nothing/);
    assert.equal(rec.steps.a, undefined);
    assert.equal(rec.reverted![0]!.hash, old.hash);
    assert.equal(c.nonce, 1);
    // while the chain still refuses it, nothing is signed
    await assert.rejects(c.run(rec).step('a', signer, to, go(1), quiet.gas), /would revert, nothing was signed/);
    assert.equal(rec.steps.a, undefined);
    c.refuses = false;
    const r = c.run(rec); await r.resume(); await r.step('a', signer, to, go(1), quiet.gas);
    assert.equal((rec.steps as StepRecord['steps']).a?.nonce, 1);
    assert.deepEqual(c.ran, [go(1)]);
    await assert.rejects(c.mine(old.raw)); // the old bytes
    assert.deepEqual(c.ran, [go(1)]);
  });
  it('stays in the record when no node answers', async () => {
    const c = new Chain(); const rec = await stoppedBeforeSending(c);
    c.down = true;
    await assert.rejects(c.run(rec).resume(), /fetch failed/);
    assert.ok(rec.steps.a);
    await assert.rejects(c.run({ steps: {} }).step('b', signer, to, go(2), quiet.gas), /could not be simulated, nothing was signed/);
  });
  for (const seen of [true, false]) it(`whose nonce another transaction took is set aside once, with proof (${seen ? 'the node names that transaction' : 'the node only times out'})`, async () => {
    const c = new Chain(); const rec = await stoppedBeforeSending(c); const old = rec.steps.a!;
    const foreign = await signer.signTransaction({ chainId: 6290369, type: 'legacy', nonce: 0, gas: 100_000n, gasPrice: 0n, data: go(99), to });
    await c.mine(foreign);
    if (seen) c.expected = 0;
    await assert.rejects(c.run(rec).resume(), /a never ran: another transaction .* used its nonce 0/);
    assert.equal(rec.steps.a, undefined);
    assert.deepEqual([rec.replaced![0]!.hash, rec.replaced![0]!.by], [old.hash, keccak256(foreign)]);
    c.expected = undefined;
    const r = c.run(rec); await r.resume(); await r.step('a', signer, to, go(1), quiet.gas);
    assert.deepEqual(c.ran, [go(99), go(1)]);
  });
  it('is not given up while no block shows what used its nonce', async () => {
    const c = new Chain(); const rec = await stoppedBeforeSending(c);
    c.nonce = 1; // one node counts the nonce as used; no block says by what
    await assert.rejects(c.run(rec).resume(), /run again in a minute/);
    assert.ok(rec.steps.a);
  });
  it('is not followed by a step signed with a nonce already used, when the node lags', async () => {
    const c = new Chain(); const rec: StepRecord = { steps: {} }; const r = c.run(rec);
    await r.step('a', signer, to, go(1), quiet.gas);
    c.lag = 1;
    await assert.rejects(r.step('b', signer, to, go(2), quiet.gas), /the node is behind/);
    assert.equal(rec.steps.b, undefined);
    c.lag = 0;
    await r.step('b', signer, to, go(2), quiet.gas);
    assert.deepEqual(c.ran, [go(1), go(2)]);
  });
  it('tells a refusal by the contract from a node error, for what it says', () => {
    assert.equal(isRevert(new Error('x', { cause: Object.assign(new Error('y'), { name: 'ExecutionRevertedError' }) })), true);
    assert.equal(isRevert(new Error('HTTP request failed. Status: 401')), false);
  });
});
