/**
 * An organisation runs the registry with its own keys (audit/12-ORGANIZATION-KEYS.md), played through with the real
 * Safe 1.4.1, RegistryTimelock and RegistryAnchorV3 on the hardfork of DRIVE 369 Network: an administration Safe of
 * 3 of 5, a separate oversight Safe of 2 of 3 that can only cancel, three evaluators and two publishers.
 * What each number of keys can and cannot do, and how a lost or stolen one is replaced.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { encodeFunctionData, getAddress, keccak256, parseAbi, parseEventLogs, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { SAFE_ABI, SAFE_FACTORY_ABI, loadSafeArtifact, safeExecData, safeSetupData, timelockData } from '../scripts/lib/registryV3.ts';
import { anchorTypedData } from '../scripts/lib/signing.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as {
  vkHash: Hex; committeeHash: Hex; checkpoints: { head: Hex; count: string; baseHead: Hex; baseCount: string; proofHash: Hex }[];
};
const { viem, networkHelpers } = await network.create({ override: { hardfork: 'shanghai' } });
const pub = await viem.getPublicClient();
const chainId = await pub.getChainId();
const w = await viem.getWalletClients();
type Wallet = (typeof w)[number];
const deployer = w[0]!;
const [a1, a2, a3, a4, a5, spare] = w.slice(1, 7) as [Wallet, Wallet, Wallet, Wallet, Wallet, Wallet]; // administration
const [o1, o2, o3] = w.slice(7, 10) as [Wallet, Wallet, Wallet]; // oversight
const evaluators = w.slice(10, 13); const [p1, p2] = w.slice(13, 15) as [Wallet, Wallet]; const newEvaluator = w[15]!;
const addr = (x: Wallet): Address => x.account.address;
const DELAY = 72 * 3600;
const OWNER_ABI = parseAbi(['function swapOwner(address prevOwner, address oldOwner, address newOwner)']);

const deployRaw = async (bytecode: Hex): Promise<Address> => (await pub.waitForTransactionReceipt({ hash: await deployer.sendTransaction({ data: bytecode }) })).contractAddress!;
const singleton = await deployRaw(loadSafeArtifact('SafeL2').bytecode);
const factory = await deployRaw(loadSafeArtifact('SafeProxyFactory').bytecode);
const handler = await deployRaw(loadSafeArtifact('CompatibilityFallbackHandler').bytecode);
let salt = 0n;
async function makeSafe(owners: Wallet[], threshold: bigint): Promise<Address> {
  const hash = await deployer.writeContract({ address: factory, abi: SAFE_FACTORY_ABI, functionName: 'createProxyWithNonce', args: [singleton, safeSetupData(owners.map(addr), threshold, handler), salt++] });
  const r = await pub.waitForTransactionReceipt({ hash });
  return parseEventLogs({ abi: SAFE_FACTORY_ABI, logs: r.logs, eventName: 'ProxyCreation' })[0]!.args.proxy;
}
const readSafe = async (safe: Address, functionName: 'getOwners' | 'getThreshold' | 'nonce') => pub.readContract({ address: safe, abi: SAFE_ABI, functionName });
/** The Safe makes one call: every signer but the last approves on chain, the last sends. */
async function safeCall(safe: Address, signers: Wallet[], to: Address, data: Hex): Promise<void> {
  const nonce = await readSafe(safe, 'nonce') as bigint;
  const h = await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: 'getTransactionHash', args: [to, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, nonce] });
  for (const s of signers.slice(0, -1)) await s.writeContract({ address: safe, abi: SAFE_ABI, functionName: 'approveHash', args: [h] });
  await signers.at(-1)!.sendTransaction({ to: safe, data: safeExecData(to, data, signers.map(addr)) });
}
async function organisation() {
  const admin = await makeSafe([a1, a2, a3, a4, a5], 3n);
  const oversight = await makeSafe([o1, o2, o3], 2n);
  const tl = await viem.deployContract('RegistryTimelock', [admin, [oversight]]);
  const anchor = await viem.deployContract('RegistryAnchorV3', [fixture.vkHash, fixture.committeeHash, evaluators.map(addr), 2n, [addr(p1), addr(p2)], 2n, tl.address]);
  return { admin, oversight, tl, anchor };
}
type Org = Awaited<ReturnType<typeof organisation>>;
const setSigners = (o: Org, who: Wallet[]): Hex => encodeFunctionData({ abi: o.anchor.abi, functionName: 'setSigners', args: [who.map(addr), 2n] });
const S = (why: string): Hex => keccak256(toHex(why));
const cancelData = (id: Hex): Hex => encodeFunctionData({ abi: parseAbi(['function cancel(bytes32 id)']), functionName: 'cancel', args: [id] });
async function publishArgs(o: Org, who: Wallet[]) {
  const c = fixture.checkpoints[0]!;
  const m = { head: c.head, count: BigInt(c.count), baseHead: c.baseHead, baseCount: BigInt(c.baseCount), proofHash: c.proofHash };
  const td = anchorTypedData(o.anchor.address, chainId, m, '3');
  const sigs = await Promise.all(who.map((x) => x.signTypedData({ account: x.account, ...td })));
  return [m.head, m.count, m.baseHead, m.baseCount, m.proofHash, sigs] as const;
}

describe('An organisation with its own keys: administration 3 of 5, oversight 2 of 3', () => {
  it('the deploying key and any single key hold nothing; every change needs three keys and 72 hours', async () => {
    const o = await organisation();
    const next = [evaluators[0]!, evaluators[1]!, newEvaluator];
    const data = setSigners(o, next); const why = S('evaluator 3 leaves the organisation');
    for (const x of [deployer, a1, o1, p1]) {
      await assert.rejects(o.anchor.write.setSigners([next.map(addr), 2n], { account: x.account }));
      await assert.rejects(o.tl.write.schedule([o.anchor.address, 0n, data, zeroHash, why, BigInt(DELAY)], { account: x.account }));
    }
    const schedule = timelockData('schedule', o.anchor.address, data, why);
    await assert.rejects(safeCall(o.admin, [a1, a2], o.tl.address, schedule), 'two of five are not enough');
    await safeCall(o.admin, [a1, a3, a5], o.tl.address, schedule);
    const execute = timelockData('execute', o.anchor.address, data, why);
    await networkHelpers.time.increase(DELAY - 120);
    await assert.rejects(safeCall(o.admin, [a1, a3, a5], o.tl.address, execute), 'before 72 hours');
    await networkHelpers.time.increase(180);
    await safeCall(o.admin, [a2, a3, a4], o.tl.address, execute);
    assert.deepEqual((await o.anchor.read.signers()).map((x) => getAddress(x)), next.map((x) => getAddress(addr(x))));
  });

  it('oversight stops a change three administrators agreed on, and can do nothing else; one of its keys cannot', async () => {
    const o = await organisation();
    const data = setSigners(o, [a1, a2, a3]); const why = S('three administrators try to seat themselves');
    await safeCall(o.admin, [a1, a2, a3], o.tl.address, timelockData('schedule', o.anchor.address, data, why));
    const id = await o.tl.read.hashOperation([o.anchor.address, 0n, data, zeroHash, why]);
    await assert.rejects(o.tl.write.cancel([id], { account: o1.account }));
    await assert.rejects(safeCall(o.oversight, [o1], o.tl.address, cancelData(id)));
    await safeCall(o.oversight, [o1, o3], o.tl.address, cancelData(id));
    await networkHelpers.time.increase(DELAY + 60);
    await assert.rejects(safeCall(o.admin, [a1, a2, a3], o.tl.address, timelockData('execute', o.anchor.address, data, why)));
    await assert.rejects(safeCall(o.oversight, [o1, o3], o.tl.address, timelockData('schedule', o.anchor.address, data, S('oversight tries to change'))));
    assert.deepEqual((await o.anchor.read.signers()).map((x) => getAddress(x)), evaluators.map((x) => getAddress(addr(x))));
  });

  it('a lost or stolen administration key: the other keys replace it, and the old key then counts for nothing', async () => {
    const o = await organisation();
    const list = (await readSafe(o.admin, 'getOwners') as readonly Address[]).map((x) => getAddress(x));
    const i = list.indexOf(getAddress(addr(a2)));
    const prev = i === 0 ? '0x0000000000000000000000000000000000000001' : list[i - 1]!; // Safe keeps its owners as a linked list
    const swap = encodeFunctionData({ abi: OWNER_ABI, functionName: 'swapOwner', args: [prev, addr(a2), addr(spare)] });
    await assert.rejects(safeCall(o.admin, [a2], o.admin, swap), 'the stolen key alone changes nothing');
    await safeCall(o.admin, [a1, a3, a4], o.admin, swap);
    const after = (await readSafe(o.admin, 'getOwners') as readonly Address[]).map((x) => getAddress(x));
    assert.equal(after.includes(getAddress(addr(a2))), false);
    assert.equal(after.includes(getAddress(addr(spare))), true);
    assert.equal(await readSafe(o.admin, 'getThreshold'), 3n);
    const schedule = timelockData('schedule', o.anchor.address, setSigners(o, [evaluators[0]!, evaluators[1]!, newEvaluator]), S('after the swap'));
    await assert.rejects(safeCall(o.admin, [a1, a2, a3], o.tl.address, schedule), 'the replaced key no longer counts');
    await safeCall(o.admin, [a1, a3, spare], o.tl.address, schedule);
  });

  it('a stolen evaluator key: alone it signs nothing through, and after its replacement it no longer counts', async () => {
    const o = await organisation();
    const [e1, e2, stolen] = evaluators as [Wallet, Wallet, Wallet];
    await assert.rejects(o.anchor.write.publish(await publishArgs(o, [stolen]), { account: p1.account }), /NotEnoughSignatures/);
    await assert.rejects(o.anchor.write.publish(await publishArgs(o, [stolen, stolen]), { account: p1.account }), /NotEnoughSignatures/);
    const data = setSigners(o, [e1, e2, newEvaluator]); const why = S('evaluator 3 key stolen');
    await safeCall(o.admin, [a1, a2, a3], o.tl.address, timelockData('schedule', o.anchor.address, data, why));
    await networkHelpers.time.increase(DELAY + 60);
    await safeCall(o.admin, [a1, a2, a3], o.tl.address, timelockData('execute', o.anchor.address, data, why));
    await assert.rejects(o.anchor.write.publish(await publishArgs(o, [e1, stolen]), { account: p1.account }), /NotEnoughSignatures/);
    const good = await publishArgs(o, [e1, newEvaluator]);
    await o.anchor.write.publish(good, { account: p1.account });
    assert.equal(await o.anchor.read.checkpointCount(), 0n); // one publisher only endorses
    await o.anchor.write.publish(good, { account: p2.account });
    assert.equal(await o.anchor.read.checkpointCount(), 1n);
  });

  it('why oversight is a Safe and not single keys: one stolen canceller key blocks every change, its own removal too', async () => {
    const admin = await makeSafe([a1, a2, a3, a4, a5], 3n);
    const tl = await viem.deployContract('RegistryTimelock', [admin, [addr(o1)]]);
    const role = await tl.read.CANCELLER_ROLE();
    const revoke = encodeFunctionData({ abi: tl.abi, functionName: 'revokeRole', args: [role, addr(o1)] });
    for (let n = 0; n < 2; n++) {
      const why = S(`remove the stolen canceller, attempt ${n}`);
      await safeCall(admin, [a1, a2, a3], tl.address, timelockData('schedule', tl.address, revoke, why));
      await tl.write.cancel([await tl.read.hashOperation([tl.address, 0n, revoke, zeroHash, why])], { account: o1.account });
      await networkHelpers.time.increase(DELAY + 60);
      await assert.rejects(safeCall(admin, [a1, a2, a3], tl.address, timelockData('execute', tl.address, revoke, why)));
    }
    assert.equal(await tl.read.hasRole([role, addr(o1)]), true);
  });
});
