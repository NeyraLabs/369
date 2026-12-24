/**
 * RegistryAnchorV3 (audit CN2, C4, REG-9, REG-1) on the hardfork it is deployed to: DRIVE 369 Network runs Shanghai.
 * Real checkpoints from the registry v2 circuit (test/fixtures/registry-v2-checkpoints.json).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { encodeFunctionData, getAddress, hashTypedData, keccak256, toHex, zeroHash, type Address, type Hex } from 'viem';
import { anchorTypedData } from '../scripts/lib/signing.ts';
import { loadSafeArtifact, safeParams } from '../scripts/lib/registryV3.ts';
import { assertShanghaiBytecode, loadShanghaiArtifact, postShanghaiOpcodes } from '../scripts/lib/shanghai.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as {
  vkHash: Hex;
  committeeHash: Hex;
  checkpoints: { head: Hex; count: string; baseHead: Hex; baseCount: string; proofHash: Hex }[];
};
const [cp1, cp2] = fixture.checkpoints as [typeof fixture.checkpoints[number], typeof fixture.checkpoints[number]];

const { viem, networkHelpers } = await network.create({ override: { hardfork: 'shanghai' } });
const publicClient = await viem.getPublicClient();
const [admin, p1, p2, p3, stranger, s1, s2, s3, holder] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();
const signerAddrs = [s1!, s2!, s3!].map((w) => w.account.address);

async function deploy(publishers: Address[] = [p1!.account.address], threshold = 1n, adminAddr: Address = admin!.account.address) {
  return viem.deployContract('RegistryAnchorV3', [fixture.vkHash, fixture.committeeHash, signerAddrs, 2n, publishers, threshold, adminAddr]);
}
type Anchor = Awaited<ReturnType<typeof deploy>>;

/** publish() arguments for a checkpoint, signed 2-of-3 by the signer committee (EIP-712, domain version 3). */
async function signed(anchor: Anchor, c: { head: Hex; count: string | bigint; baseHead: Hex; baseCount: string | bigint; proofHash: Hex }, who = [s1, s2]) {
  const m = { head: c.head, count: BigInt(c.count), baseHead: c.baseHead, baseCount: BigInt(c.baseCount), proofHash: c.proofHash };
  const td = anchorTypedData(anchor.address, chainId, m, '3');
  const sigs = await Promise.all(who.map((w) => w!.signTypedData({ account: w!.account, ...td })));
  return [m.head, m.count, m.baseHead, m.baseCount, m.proofHash, sigs] as const;
}
const idOf = (anchor: Anchor, a: Awaited<ReturnType<typeof signed>>) => anchor.read.checkpointId([a[0], a[1], a[2], a[3], a[4]]);

describe('RegistryAnchorV3 on Shanghai (CN2)', () => {
  it('passes the shared opcode guard (shanghai build, no post-Shanghai opcode that can run); the first RegistryAnchor fails it', () => {
    for (const p of ['RegistryAnchorV3.sol/RegistryAnchorV3.json', 'governance/RegistryTimelock.sol/RegistryTimelock.json']) {
      const a = loadShanghaiArtifact(p);
      // stricter than the guard: not one such byte at an instruction boundary anywhere in the runtime, data included
      const rt = Buffer.from(a.deployedBytecode.slice(2), 'hex');
      let anywhere = 0;
      for (let i = 0; i < rt.length; i++) { if ([0x49, 0x4a, 0x5c, 0x5d, 0x5e].includes(rt[i]!)) anywhere++; if (rt[i]! >= 0x60 && rt[i]! <= 0x7f) i += rt[i]! - 0x5f; }
      assert.equal(anywhere, 0, p);
    }
    const old = JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchor.sol/RegistryAnchor.json', import.meta.url), 'utf8')) as { bytecode: Hex; deployedBytecode: Hex };
    assert.equal(postShanghaiOpcodes(Buffer.from(old.bytecode.slice(2), 'hex'))[0]?.name, 'MCOPY');
    assert.throws(() => loadShanghaiArtifact('RegistryAnchor.sol/RegistryAnchor.json'), /evmVersion 'cancun'/);
  });

  it('answers eip712Domain() (ERC-5267), and its digest is the one wallets compute from it', async () => {
    const anchor = await deploy();
    const [fields, name, version, cid, verifying, salt, extensions] = await anchor.read.eip712Domain();
    assert.equal(fields, '0x0f');
    assert.equal(name, 'Ghostdrive RegistryAnchor');
    assert.equal(version, '3');
    assert.equal(cid, BigInt(chainId));
    assert.equal(verifying.toLowerCase(), anchor.address.toLowerCase());
    assert.equal(salt, zeroHash);
    assert.deepEqual(extensions, []);
    const m = { head: cp1.head, count: BigInt(cp1.count), baseHead: cp1.baseHead, baseCount: BigInt(cp1.baseCount), proofHash: cp1.proofHash };
    assert.equal(await anchor.read.digest([m.head, m.count, m.baseHead, m.baseCount, m.proofHash]), hashTypedData(anchorTypedData(anchor.address, chainId, m, '3')));
    // and the first anchor, built for cancun, reverts here exactly as it does on chain 6290369 ("Invalid opcode: 0x5e")
    const old = await viem.deployContract('RegistryAnchor', [fixture.vkHash, fixture.committeeHash, signerAddrs, 2n, 1n, admin!.account.address]);
    await assert.rejects(old.read.eip712Domain());
  });

  it('anchors the real o1js checkpoint chain in order, and only a chain that extends the latest', async () => {
    const anchor = await deploy();
    await assert.rejects(anchor.write.publish(await signed(anchor, cp2), { account: p1!.account }), /DoesNotExtend/);
    await anchor.write.publish(await signed(anchor, cp1), { account: p1!.account });
    await anchor.write.publish(await signed(anchor, cp2), { account: p1!.account });
    assert.equal(await anchor.read.checkpointCount(), 2n);
    assert.equal((await anchor.read.latestHead()).toLowerCase(), cp2.head.toLowerCase());
    assert.equal((await anchor.read.checkpointAt([1n])).proofHash.toLowerCase(), cp2.proofHash.toLowerCase());
    await assert.rejects(anchor.write.publish(await signed(anchor, cp1, [s1]), { account: p1!.account }), /DoesNotExtend|NotEnoughSignatures/);
    await assert.rejects(anchor.write.publish(await signed(anchor, cp2), { account: stranger!.account }), /NotPublisher/);
  });
});

describe('RegistryAnchorV3 publisher threshold (C4)', () => {
  it('the constructor takes the publishers, and the threshold must be between 1 and their number', async () => {
    const two = [p1!.account.address, p2!.account.address];
    await assert.rejects(deploy(two, 3n), /BadPublisherThreshold/);
    await assert.rejects(deploy(two, 0n), /BadPublisherThreshold/);
    await assert.rejects(deploy([], 1n), /BadPublisherThreshold/);
    await assert.rejects(deploy([p1!.account.address, p1!.account.address], 1n), /BadPublishers/);
    await assert.rejects(deploy([p1!.account.address, '0x0000000000000000000000000000000000000000'], 1n), /BadPublishers/);
    const anchor = await deploy(two, 2n);
    assert.equal(await anchor.read.publisherCount(), 2n);
    assert.equal(await anchor.read.publisherThreshold(), 2n);
    assert.equal(await anchor.read.publishers([p2!.account.address]), true);
  });

  it('cannot raise the threshold above the publishers, nor remove a publisher the threshold needs', async () => {
    const anchor = await deploy([p1!.account.address, p2!.account.address], 2n);
    await assert.rejects(anchor.write.setPublisherThreshold([3n], { account: admin!.account }), /BadPublisherThreshold/);
    await assert.rejects(anchor.write.setPublisher([p2!.account.address, false], { account: admin!.account }), /BadPublisherThreshold/);
    // lower first, then remove
    await anchor.write.setPublisherThreshold([1n], { account: admin!.account });
    await anchor.write.setPublisher([p2!.account.address, false], { account: admin!.account });
    assert.equal(await anchor.read.publisherCount(), 1n);
    await assert.rejects(anchor.write.setPublisher([p1!.account.address, false], { account: admin!.account }), /BadPublisherThreshold/);
    // a no-op is refused, so a scheduled call that has become one is visible
    await assert.rejects(anchor.write.setPublisher([p1!.account.address, true], { account: admin!.account }), /BadPublishers/);
    await assert.rejects(anchor.write.setPublisherThreshold([1n], { account: stranger!.account }), /NotAdmin|0x7bfa4b9f/);
  });

  it('after the threshold is lowered, a publisher that already endorsed can complete the checkpoint', async () => {
    const anchor = await deploy([p1!.account.address, p2!.account.address], 2n);
    const args = await signed(anchor, cp1);
    await anchor.write.publish(args, { account: p1!.account });
    await anchor.write.setPublisherThreshold([1n], { account: admin!.account });
    // the old endorsement was voided with the change; publishing again under the new threshold anchors it
    await anchor.write.publish(args, { account: p1!.account });
    assert.equal(await anchor.read.checkpointCount(), 1n);
  });
});

describe('RegistryAnchorV3 endorsements from current publishers only (REG-9)', () => {
  it('a removed publisher\'s endorsement does not count towards the threshold', async () => {
    const anchor = await deploy([p1!.account.address, p2!.account.address, p3!.account.address], 2n);
    const args = await signed(anchor, cp1);
    await anchor.write.publish(args, { account: p1!.account });
    const id = await idOf(anchor, args);
    assert.equal(await anchor.read.endorsements([id]), 1n);
    await anchor.write.setPublisher([p1!.account.address, false], { account: admin!.account });
    assert.equal(await anchor.read.endorsements([id]), 0n);
    assert.equal(await anchor.read.endorsed([id, p1!.account.address]), false);
    // the first RegistryAnchor would anchor here on p1's stale endorsement; V3 needs two current publishers
    await anchor.write.publish(args, { account: p2!.account });
    assert.equal(await anchor.read.checkpointCount(), 0n);
    await anchor.write.publish(args, { account: p3!.account });
    assert.equal(await anchor.read.checkpointCount(), 1n);
  });

  it('re-adding a removed publisher does not revive its old endorsement; a signer change voids endorsements too', async () => {
    const anchor = await deploy([p1!.account.address, p2!.account.address, p3!.account.address], 2n);
    const args = await signed(anchor, cp1);
    await anchor.write.publish(args, { account: p1!.account });
    await anchor.write.setPublisher([p1!.account.address, false], { account: admin!.account });
    await anchor.write.setPublisher([p1!.account.address, true], { account: admin!.account });
    assert.equal(await anchor.read.endorsements([await idOf(anchor, args)]), 0n);
    await anchor.write.publish(args, { account: p2!.account });
    await anchor.write.setSigners([signerAddrs, 2n], { account: admin!.account });
    assert.equal(await anchor.read.endorsements([await idOf(anchor, args)]), 0n);
    assert.equal(await anchor.read.generation(), 3n);
    await anchor.write.publish(args, { account: p2!.account });
    await anchor.write.publish(args, { account: p1!.account });
    assert.equal(await anchor.read.checkpointCount(), 1n);
  });
});

describe('RegistryAnchorV3 admin behind RegistryTimelock (REG-1)', () => {
  const DELAY = 72n * 3600n;
  async function timelocked() {
    // the Safe is stood in for by an account here; scripts/rehearse-registry-v3.ts runs the real Safe
    const safe = admin!;
    const tl = await viem.deployContract('RegistryTimelock', [safe.account.address, [holder!.account.address]]);
    const anchor = await deploy([p1!.account.address, p2!.account.address], 1n, tl.address);
    return { safe, tl, anchor };
  }
  const op = (anchor: Anchor, fn: 'setPublisherThreshold', args: readonly [bigint]) => ({ target: anchor.address, value: 0n, data: encodeFunctionData({ abi: anchor.abi, functionName: fn, args }) });

  it('fixes a 72 h delay, the Safe as only proposer and executor, cancellers, and no other admin', async () => {
    const { safe, tl } = await timelocked();
    assert.equal(await tl.read.getMinDelay(), DELAY);
    const role = async (name: 'PROPOSER_ROLE' | 'EXECUTOR_ROLE' | 'CANCELLER_ROLE' | 'DEFAULT_ADMIN_ROLE') => tl.read[name]();
    assert.equal(await tl.read.hasRole([await role('PROPOSER_ROLE'), safe.account.address]), true);
    assert.equal(await tl.read.hasRole([await role('EXECUTOR_ROLE'), safe.account.address]), true);
    assert.equal(await tl.read.hasRole([await role('CANCELLER_ROLE'), holder!.account.address]), true);
    assert.equal(await tl.read.hasRole([await role('CANCELLER_ROLE'), safe.account.address]), true);
    assert.equal(await tl.read.hasRole([await role('PROPOSER_ROLE'), holder!.account.address]), false);
    assert.equal(await tl.read.hasRole([await role('DEFAULT_ADMIN_ROLE'), safe.account.address]), false);
    assert.equal(await tl.read.hasRole([await role('DEFAULT_ADMIN_ROLE'), tl.address]), true);
    await assert.rejects(viem.deployContract('RegistryTimelock', ['0x0000000000000000000000000000000000000000', []]), /ZeroAddress/);
  });

  it('an admin call runs only after 72 h; nobody can call the anchor directly; one canceller stops it', async () => {
    const { safe, tl, anchor } = await timelocked();
    await assert.rejects(anchor.write.setPublisherThreshold([2n], { account: safe.account }), /NotAdmin|0x7bfa4b9f/);
    const o = op(anchor, 'setPublisherThreshold', [2n]);
    const salt = keccak256(toHex('raise publisher threshold'));
    await assert.rejects(tl.write.schedule([o.target, o.value, o.data, zeroHash, salt, DELAY - 1n], { account: safe.account }));
    await assert.rejects(tl.write.schedule([o.target, o.value, o.data, zeroHash, salt, DELAY], { account: holder!.account }));
    await tl.write.schedule([o.target, o.value, o.data, zeroHash, salt, DELAY], { account: safe.account });
    await networkHelpers.time.increase(Number(DELAY) - 60);
    await assert.rejects(tl.write.execute([o.target, o.value, o.data, zeroHash, salt], { account: safe.account }));
    await networkHelpers.time.increase(60);
    await assert.rejects(tl.write.execute([o.target, o.value, o.data, zeroHash, salt], { account: stranger!.account }));
    await tl.write.execute([o.target, o.value, o.data, zeroHash, salt], { account: safe.account });
    assert.equal(await anchor.read.publisherThreshold(), 2n);

    // a single holder cancels a scheduled change while it waits
    const back = op(anchor, 'setPublisherThreshold', [1n]);
    await tl.write.schedule([back.target, back.value, back.data, zeroHash, salt, DELAY], { account: safe.account });
    const id = await tl.read.hashOperation([back.target, back.value, back.data, zeroHash, salt]);
    await tl.write.cancel([id], { account: holder!.account });
    await networkHelpers.time.increase(Number(DELAY));
    await assert.rejects(tl.write.execute([back.target, back.value, back.data, zeroHash, salt], { account: safe.account }));
    assert.equal(await anchor.read.publisherThreshold(), 2n);
  });
});

describe('RegistryAnchorV3 pack parameters (scripts/lib/registryV3.ts)', () => {
  const deployer = admin!.account.address;
  const o1 = p1!.account.address; const o2 = p2!.account.address;
  it('takes the Safe owners and threshold, threshold 1 by default (owner decision 2026-12-20: 1-of-1 for now)', () => {
    assert.deepEqual(safeParams({ SAFE_OWNERS: o1 }, deployer), { owners: [getAddress(o1)], threshold: 1n });
    assert.deepEqual(safeParams({ SAFE_OWNERS: `${o1}, ${o2.toLowerCase()}`, SAFE_THRESHOLD: '2' }, deployer).threshold, 2n);
  });
  it('refuses to run with no owner, a bad threshold, a repeated owner, the DAO admin or the deploying key as owner', () => {
    assert.throws(() => safeParams({}, deployer), /SAFE_OWNERS is required/);
    assert.throws(() => safeParams({ SAFE_OWNERS: ' , ' }, deployer), /SAFE_OWNERS is required/);
    assert.throws(() => safeParams({ SAFE_OWNERS: 'not-an-address' }, deployer), /not an address/);
    assert.throws(() => safeParams({ SAFE_OWNERS: o1, SAFE_THRESHOLD: '2' }, deployer), /from 1 to 1/);
    assert.throws(() => safeParams({ SAFE_OWNERS: o1, SAFE_THRESHOLD: '0' }, deployer), /from 1 to 1/);
    assert.throws(() => safeParams({ SAFE_OWNERS: `${o1},${o1.toLowerCase()}` }, deployer), /twice/);
    assert.throws(() => safeParams({ SAFE_OWNERS: '0x43CcBA765fA9C92C0922B02A73dc231F042b1F9A' }, deployer), /DAO admin/);
    assert.throws(() => safeParams({ SAFE_OWNERS: deployer }, deployer), /deploying key/);
  });
  it('loads the vendored Safe 1.4.1 only as its canonical code, and the guard refuses a cancun build', () => {
    for (const n of ['SafeL2', 'SafeProxyFactory', 'CompatibilityFallbackHandler'] as const) assert.ok(loadSafeArtifact(n).abi.length > 0);
    const old = JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchor.sol/RegistryAnchor.json', import.meta.url), 'utf8')) as { bytecode: Hex; deployedBytecode: Hex };
    assert.throws(() => assertShanghaiBytecode('RegistryAnchor', old.bytecode, old.deployedBytecode), /creation code uses post-Shanghai opcodes: MCOPY/);
  });
});

describe('RegistryAnchorV3 admin handover, signer set and publish refusals (COV-1)', () => {
  const ZERO = '0x0000000000000000000000000000000000000000' as Address;
  const h = (s: string) => keccak256(toHex(s));
  const first = (count: bigint, proofHash: Hex = h('p')) => ({ head: h('head'), count, baseHead: zeroHash as Hex, baseCount: 0n, proofHash });

  it('refuses a zero admin; hands over in two steps and only to the pending admin', async () => {
    await assert.rejects(deploy([p1!.account.address], 1n, ZERO), /ZeroAddress/);
    const anchor = await deploy();
    await assert.rejects(anchor.write.transferAdmin([ZERO], { account: admin!.account }), /ZeroAddress/);
    await anchor.write.transferAdmin([holder!.account.address], { account: admin!.account });
    assert.equal(getAddress(await anchor.read.pendingAdmin()), getAddress(holder!.account.address));
    await assert.rejects(anchor.write.acceptAdmin({ account: stranger!.account }), /NotPendingAdmin/);
    await anchor.write.acceptAdmin({ account: holder!.account });
    assert.equal(getAddress(await anchor.read.admin()), getAddress(holder!.account.address));
    assert.equal(await anchor.read.pendingAdmin(), ZERO);
    await assert.rejects(anchor.write.setPublisherThreshold([1n], { account: admin!.account }), /NotAdmin|0x7bfa4b9f|invalid parameters/);
  });

  it('replaces the signer set and refuses a bad one (zero, repeated, threshold out of range, too many)', async () => {
    const anchor = await deploy();
    assert.deepEqual((await anchor.read.signers()).map(getAddress), signerAddrs.map(getAddress));
    const set = (s: Address[], t: bigint) => anchor.write.setSigners([s, t], { account: admin!.account });
    await assert.rejects(set(signerAddrs, 0n), /BadSigners/);
    await assert.rejects(set(signerAddrs, 4n), /BadSigners/);
    await assert.rejects(set([s1!.account.address, s1!.account.address], 1n), /BadSigners/);
    await assert.rejects(set([s1!.account.address, ZERO], 1n), /BadSigners/);
    const many = Array.from({ length: 17 }, (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`));
    await assert.rejects(set(many, 1n), /BadSigners/);
    await set([s3!.account.address], 1n);
    assert.equal(await anchor.read.isSigner([s1!.account.address]), false);
    assert.equal(await anchor.read.isSigner([s3!.account.address]), true);
    // the old committee no longer counts
    await assert.rejects(anchor.write.publish(await signed(anchor, first(1n), [s1]), { account: p1!.account }), /NotEnoughSignatures/);
    await anchor.write.publish(await signed(anchor, first(1n), [s3]), { account: p1!.account });
  });

  it('refuses a count that does not grow, a step over MAX_COUNT_STEP, a zero proof hash and too many signatures', async () => {
    const anchor = await deploy();
    await assert.rejects(anchor.write.publish(await signed(anchor, first(0n)), { account: p1!.account }), /CountNotIncreasing/);
    await assert.rejects(anchor.write.publish(await signed(anchor, first((1n << 32n) + 1n)), { account: p1!.account }), /CountStepTooLarge/);
    await anchor.write.publish(await signed(anchor, first(1n << 32n)), { account: p1!.account });
    const fresh = await deploy();
    await assert.rejects(fresh.write.publish(await signed(fresh, first(1n, zeroHash)), { account: p1!.account }), /ZeroProofHash/);
    await assert.rejects(fresh.write.publish(await signed(fresh, first(1n), [s1, s2, s3, s1]), { account: p1!.account }), /TooManySignatures/);
  });

  it('counts a signer once, skips signatures from non-signers and garbage, and refuses a second endorsement', async () => {
    const anchor = await deploy([p1!.account.address, p2!.account.address], 2n);
    // s1 twice + a stranger: one valid signer, below the 2-of-3 threshold
    await assert.rejects(anchor.write.publish(await signed(anchor, first(1n), [s1, s1, stranger]), { account: p1!.account }), /NotEnoughSignatures/);
    const args = await signed(anchor, first(1n), [s1, s2]);
    const withJunk = [args[0], args[1], args[2], args[3], args[4], [...args[5], '0x1234' as Hex]] as const;
    await anchor.write.publish(withJunk, { account: p1!.account });
    await assert.rejects(anchor.write.publish(args, { account: p1!.account }), /AlreadyEndorsed/);
    await anchor.write.publish(args, { account: p2!.account });
    assert.equal(await anchor.read.checkpointCount(), 1n);
  });
});
