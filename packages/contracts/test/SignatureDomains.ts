import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, parseEther, toHex, type Hex } from 'viem';
import { SHANGHAI_OR_EARLIER, type Artifact } from '../scripts/lib/shanghai.ts';
import { anchorTypedData } from '../scripts/lib/signing.ts';

/**
 * Signing domains on the DRIVE 369 Network's contracts, tested on the hardfork they are deployed to (Shanghai).
 *
 * The DAO contracts (KernelBoardV4, KernelBoardV5, VoiceMinterV2, FoundingKernel) all sign with SignedActions under
 * the same name and version, "DRIVE 369 DAO" "1", and the domain carries no chainId (people sign from Base). The
 * only things that keep a signature to one contract on one chain are the verifying contract in the domain, the
 * type name, and the `chain` field in every message. These tests replay real, accepted signatures where they must
 * not work.
 */
const DAY = 86_400;
const VERDICT = keccak256(toHex('verdict'));
const DEPOSIT = parseEther('9.69');
const LIVE_CHAIN = 6290369n;
enum Choice { None, For, Against, Abstain }

const shanghai = await network.create({ override: { hardfork: 'shanghai' } });

type Net = typeof shanghai;
const DAO_DOMAIN = { name: 'DRIVE 369 DAO', version: '1' } as const;
const VOTE_FIELDS = [{ name: 'voter', type: 'address' }, { name: 'id', type: 'uint256' }, { name: 'choice', type: 'uint8' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] as const;

async function deployDao(net: Net) {
  const { viem, networkHelpers } = net;
  const [gov, steward, reviewer, mirrorer, relayer, alice, bob, carol] = await viem.getWalletClients();
  const as = (w: typeof gov) => ({ account: w!.account });
  const voice = await viem.deployContract('Voice369', [gov!.account.address]);
  const minter = await viem.deployContract('VoiceMinterV2', [voice.address, gov!.account.address, steward!.account.address, mirrorer!.account.address, parseEther('369000')]);
  const boardArgs = [voice.address, minter.address, gov!.account.address, steward!.account.address, reviewer!.account.address, [3 * DAY, 6 * DAY, 9 * DAY], [1, 1, 1], DAY, 0, DEPOSIT, 369, []] as const;
  const v4 = await viem.deployContract('KernelBoardV4', [...boardArgs] as never);
  const v5 = await viem.deployContract('KernelBoardV5', [...boardArgs] as never);
  const kernel = await viem.deployContract('FoundingKernel', [keccak256(toHex('kernel')), 369n, 30 * DAY, 1, voice.address, steward!.account.address, [], 'founding.json']);
  for (const role of [minter.address, v4.address, v5.address]) await voice.write.setRoles([role, true, true], as(gov));
  await minter.write.setRoles([mirrorer!.account.address, v5.address, steward!.account.address], as(gov));
  // carol authors, alice votes: both hold Voice before anything opens (weight is read the second before opening)
  await minter.write.mirror([[carol!.account.address, alice!.account.address], [parseEther('100'), parseEther('10')], 1n], as(mirrorer));
  await networkHelpers.mine();
  const open = async (board: typeof v4) => {
    await board.write.propose([4, 0, 'A proposal', 'One change.', ''], as(carol));
    const id = (await board.read.count()) - 1n;
    await board.write.verify([id, Number((await board.read.get([id])).posted), 4, VERDICT, 'ok'], as(reviewer));
    return id;
  };
  const chain = BigInt(await (await viem.getPublicClient()).getChainId());
  const deadline = BigInt(await networkHelpers.time.latest()) + 3600n;
  return { viem, voice, minter, v4, v5, kernel, open, chain, deadline, relayer: as(relayer), alice: alice!, bob: bob! };
}
type Dao = Awaited<ReturnType<typeof deployDao>>;

/** alice's Vote (or KernelVote) on `id`, signed for `verifyingContract` with the message's `chain`. */
async function signVote(d: Dao, verifyingContract: Hex, id: bigint, opts: { type?: 'Vote' | 'KernelVote'; chain?: bigint; nonce?: bigint } = {}) {
  const type = opts.type ?? 'Vote';
  const chain = opts.chain ?? d.chain;
  const nonce = opts.nonce ?? 0n;
  const sig = await d.alice.signTypedData({
    domain: { ...DAO_DOMAIN, verifyingContract }, primaryType: type, types: { [type]: VOTE_FIELDS },
    message: { voter: d.alice.account.address, id, choice: Choice.For, chain, nonce, deadline: d.deadline },
  } as never);
  return [d.alice.account.address, id, Choice.For, chain, nonce, d.deadline, sig] as const;
}

describe('signatures stay with one contract on one chain (Shanghai)', () => {
  it('a vote accepted by KernelBoardV4 is refused by KernelBoardV5 (same type, same name and version)', async () => {
    const d = await deployDao(shanghai);
    const id4 = await d.open(d.v4);
    const id5 = await d.open(d.v5);
    assert.equal(id4, id5); // the same proposal id and the same nonce (0) on both boards: only the domain differs
    const args = await signVote(d, d.v4.address, id4);
    await d.v4.write.voteSigned(args, d.relayer);
    assert.equal(await d.v4.read.choiceOf([id4, d.alice.account.address]), Choice.For);
    await assert.rejects(d.v5.write.voteSigned(args, d.relayer), /BadSignature/);
    // and alice can still vote on v5 with a signature made for it
    await d.v5.write.voteSigned(await signVote(d, d.v5.address, id5), d.relayer);
    assert.equal(await d.v5.read.choiceOf([id5, d.alice.account.address]), Choice.For);
  });

  it('a VoiceMinterV2 signature is refused by KernelBoardV5 and by FoundingKernel', async () => {
    const d = await deployDao(shanghai);
    const id = await d.open(d.v5);
    // bob's Join, accepted by the minter (it welcomes him), then replayed as a vote: the digest cannot match
    const nonce = await d.minter.read.nonces([d.bob.account.address]);
    const join = await d.bob.signTypedData({
      domain: { ...DAO_DOMAIN, verifyingContract: d.minter.address }, primaryType: 'Join',
      types: { Join: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      message: { account: d.bob.account.address, chain: d.chain, nonce, deadline: d.deadline },
    } as never);
    await d.minter.write.join([d.bob.account.address, d.chain, nonce, d.deadline, join], d.relayer);
    assert.ok((await d.voice.read.balanceOf([d.bob.account.address])) > 0n);
    await assert.rejects(d.v5.write.voteSigned([d.bob.account.address, id, Choice.For, d.chain, nonce, d.deadline, join], d.relayer), /BadSignature/);
    await assert.rejects(d.kernel.write.voteSigned([d.bob.account.address, 0n, Choice.For, d.chain, nonce, d.deadline, join], d.relayer), /BadSignature/);
    // a vote signed under the minter's domain (wrong verifying contract) is refused by both too
    await assert.rejects(d.v5.write.voteSigned(await signVote(d, d.minter.address, id), d.relayer), /BadSignature/);
    await assert.rejects(d.kernel.write.voteSigned(await signVote(d, d.minter.address, 0n, { type: 'KernelVote' }), d.relayer), /BadSignature/);
  });

  it('FoundingKernel and KernelBoardV5 refuse each other\'s votes (same fields, different type name and contract)', async () => {
    const d = await deployDao(shanghai);
    const id = await d.open(d.v5);
    const kernelVote = await signVote(d, d.kernel.address, 0n, { type: 'KernelVote' });
    await d.kernel.write.voteSigned(kernelVote, d.relayer); // accepted where it was made for
    await assert.rejects(d.v5.write.voteSigned([kernelVote[0], id, ...kernelVote.slice(2)] as unknown as typeof kernelVote, d.relayer), /BadSignature/);
    // the same struct under the right type name but the kernel's address: still refused by the board
    await assert.rejects(d.v5.write.voteSigned(await signVote(d, d.kernel.address, id), d.relayer), /BadSignature/);
    // alice's kernel nonce is now 1: sign with it, so the kernel gets as far as the signature check
    const boardVote = await signVote(d, d.v5.address, id, { nonce: 1n });
    await assert.rejects(d.kernel.write.voteSigned([boardVote[0], 0n, ...boardVote.slice(2)] as unknown as typeof boardVote, d.relayer), /BadSignature/);
  });

  it('a vote signed for one chain is refused on another, even at the same address with the same domain', async () => {
    // two fresh chains, so the deployer's nonce (and so every address) starts the same on both
    const here = await deployDao(await network.create({ override: { hardfork: 'shanghai' } }));
    const there = await deployDao(await network.create({ override: { hardfork: 'shanghai', chainId: Number(LIVE_CHAIN) } }));
    assert.equal(there.chain, LIVE_CHAIN);
    assert.equal(here.v5.address, there.v5.address); // same deployer, same sequence: same address
    // the domain has no chainId, so the two boards' domains are identical; only the `chain` field tells them apart
    assert.equal(await here.v5.read.domainSeparator(), await there.v5.read.domainSeparator());
    const id = await here.open(here.v5);
    assert.equal(await there.open(there.v5), id);
    const args = await signVote(here, here.v5.address, id);
    await assert.rejects(there.v5.write.voteSigned(args, there.relayer), /WrongChain/);
    // a relayer who rewrites `chain` to the target chain breaks the signature: `chain` is inside the signed struct
    const rewritten = [args[0], args[1], args[2], there.chain, args[4], args[5], args[6]] as unknown as typeof args;
    await assert.rejects(there.v5.write.voteSigned(rewritten, there.relayer), /BadSignature/);
    await here.v5.write.voteSigned(args, here.relayer); // and it is fine where it was made for
    // the reverse: signed for the live chain, refused here
    await assert.rejects(here.v5.write.voteSigned(await signVote(here, here.v5.address, id, { chain: LIVE_CHAIN, nonce: 1n }), here.relayer), /WrongChain/);
  });
});

describe('RegistryAnchor eip712Domain()', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as { vkHash: Hex; committeeHash: Hex };
  const artifact = JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchor.sol/RegistryAnchor.json', import.meta.url), 'utf8')) as Artifact;
  const evm = (JSON.parse(readFileSync(new URL(`../artifacts/build-info/${artifact.buildInfoId}.json`, import.meta.url), 'utf8')) as { input: { settings: { evmVersion?: string } } }).input.settings.evmVersion;

  const deployOn = async (net: Net) => {
    const wallets = await net.viem.getWalletClients();
    const [admin, s1, s2, s3] = [wallets[0]!, wallets[3]!, wallets[4]!, wallets[5]!];
    return net.viem.deployContract('RegistryAnchor', [fixture.vkHash, fixture.committeeHash, [s1.account.address, s2.account.address, s3.account.address], 2n, 1n, admin.account.address]);
  };
  const checkDomain = async (net: Net, anchor: Awaited<ReturnType<typeof deployOn>>) => {
    const [fields, name, version, chainId, verifyingContract, salt, extensions] = await anchor.read.eip712Domain();
    assert.equal(fields, '0x0f'); // name, version, chainId, verifyingContract
    assert.ok(name.length > 0 && version.length > 0);
    assert.equal(chainId, BigInt(await (await net.viem.getPublicClient()).getChainId()));
    assert.equal(verifyingContract.toLowerCase(), anchor.address.toLowerCase());
    assert.equal(salt, `0x${'00'.repeat(32)}`);
    assert.deepEqual(extensions, []);
  };

  it('reports its signing domain (default Cancun network)', async () => {
    const net = await network.create();
    await checkDomain(net, await deployOn(net));
  });

  // The first RegistryAnchor (deployed on chain 6290369, Shanghai, never used) stays built for cancun so its artifact
  // matches the deployed code: this test pins its failure there (MCOPY). PRE-AUDIT-FIXES item 9 replaces it with
  // RegistryAnchorV3, built for shanghai, whose eip712Domain() is required to work on Shanghai below.
  it(`works on Shanghai once built for it (built for '${evm}' now; item 9)`, async () => {
    if (evm && SHANGHAI_OR_EARLIER.has(evm)) {
      await checkDomain(shanghai, await deployOn(shanghai));
    } else {
      // the deploy itself goes through; the call executes MCOPY, which Shanghai does not have, and reverts
      const anchor = await deployOn(shanghai);
      await assert.rejects(anchor.read.eip712Domain(), /eip712Domain" reverted/, 'a Cancun RegistryAnchor build unexpectedly works on Shanghai: re-check item 9');
    }
  });

  it('RegistryAnchorV3, its replacement, answers eip712Domain() on Shanghai (item 9)', async () => {
    const wallets = await shanghai.viem.getWalletClients();
    const [admin, p1, s1, s2, s3] = [wallets[0]!, wallets[1]!, wallets[3]!, wallets[4]!, wallets[5]!];
    const v3 = await shanghai.viem.deployContract('RegistryAnchorV3', [fixture.vkHash, fixture.committeeHash, [s1.account.address, s2.account.address, s3.account.address], 2n, [p1.account.address], 1n, admin.account.address]);
    await checkDomain(shanghai, v3 as never);
  });
});

/** RegistryAnchorV3's hand-written EIP-712 domain (name, version 3, chainId, verifying contract) next to the first anchor's. */
describe('RegistryAnchorV3 signatures stay with one anchor on one chain (Shanghai)', () => {
  it('a RegistryAnchorV3 checkpoint signature works on its own anchor only: not another anchor, chain or domain version', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as { vkHash: Hex; committeeHash: Hex; checkpoints: { head: Hex; count: string; baseHead: Hex; baseCount: string; proofHash: Hex }[] };
    const cp = fixture.checkpoints[0]!;
    const m = { head: cp.head, count: BigInt(cp.count), baseHead: cp.baseHead, baseCount: BigInt(cp.baseCount), proofHash: cp.proofHash };
    const setUp = async (chainId?: number) => {
      const net = await network.create({ override: chainId ? { hardfork: 'shanghai', chainId } : { hardfork: 'shanghai' } });
      const w = await net.viem.getWalletClients();
      const [admin, p1, s1, s2, s3] = [w[0]!, w[1]!, w[3]!, w[4]!, w[5]!];
      const deploy = () => net.viem.deployContract('RegistryAnchorV3', [fixture.vkHash, fixture.committeeHash, [s1.account.address, s2.account.address, s3.account.address], 2n, [p1.account.address], 1n, admin.account.address]);
      const cid = await (await net.viem.getPublicClient()).getChainId();
      const sign = (anchor: Hex, version: '2' | '3' = '3', onChain = cid) => Promise.all([s1, s2].map((s) => s.signTypedData({ account: s.account, ...anchorTypedData(anchor, onChain, m, version) })));
      const args = (sigs: Hex[]) => [m.head, m.count, m.baseHead, m.baseCount, m.proofHash, sigs] as const;
      return { deploy, sign, args, cid, p1: { account: p1.account } };
    };
    const here = await setUp();
    const a = await here.deploy();
    const b = await here.deploy(); // same arguments, same chain, another address
    const forA = await here.sign(a.address);
    await assert.rejects(b.write.publish(here.args(forA), here.p1), /NotEnoughSignatures/);
    // the first anchor's domain (version 2) at this anchor's address is not this anchor's domain
    await assert.rejects(a.write.publish(here.args(await here.sign(a.address, '2')), here.p1), /NotEnoughSignatures/);
    // signed for chain 6290369 at this address: refused on any other chain
    await assert.rejects(a.write.publish(here.args(await here.sign(a.address, '3', Number(LIVE_CHAIN))), here.p1), /NotEnoughSignatures/);
    await a.write.publish(here.args(forA), here.p1);
    assert.equal(await a.read.checkpointCount(), 1n);
    // the same address on chain 6290369 (fresh chain, same deployer sequence): a signature made for the other chain is refused there
    const there = await setUp(Number(LIVE_CHAIN));
    const a2 = await there.deploy();
    assert.equal(a2.address, a.address);
    await assert.rejects(a2.write.publish(there.args(forA), there.p1), /NotEnoughSignatures/);
    await a2.write.publish(there.args(await there.sign(a2.address)), there.p1);
  });
});

/**
 * The pre-audit replacements VoiceMinterV3 and KernelBoardV6 next to the live contracts they replace.
 * V3/V6 keep the DAO's name and version ("DRIVE 369 DAO" "1") and the same type names as V2/V5, so during the switch a
 * signature made for the live contract must not work on its replacement, nor the other way round. AgencyCreditsV3
 * takes no signed messages (every call is by msg.sender), so it has no signing domain to replay into.
 */
describe('signatures stay with one contract: the pre-audit replacements (Shanghai)', () => {
  const JOIN_TYPES = { Join: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] } as const;

  async function deployBoth() {
    const net = await network.create({ override: { hardfork: 'shanghai' } });
    const live = await deployDao(net);
    const { viem, networkHelpers } = net;
    const [gov, steward, reviewer, mirrorer, , , , carol] = await viem.getWalletClients();
    const as = (w: typeof gov) => ({ account: w!.account });
    const minter3 = await viem.deployContract('VoiceMinterV3', [live.voice.address, gov!.account.address, steward!.account.address, mirrorer!.account.address, parseEther('369000'), parseEther('3690000'), parseEther('1000000'), 369n]);
    const v6 = await viem.deployContract('KernelBoardV6', [live.voice.address, minter3.address, gov!.account.address, steward!.account.address, reviewer!.account.address, [3 * DAY, 6 * DAY, 9 * DAY], [1, 1, 1], DAY, 0, DEPOSIT, 369, []] as never);
    for (const role of [minter3.address, v6.address]) await live.voice.write.setRoles([role, true, true], as(gov));
    await minter3.write.setRoles([mirrorer!.account.address, v6.address, steward!.account.address], as(gov));
    const open6 = async () => {
      await v6.write.propose([4, 0, 'A proposal', 'One change.', ''], as(carol));
      const id = (await v6.read.count()) - 1n;
      await v6.write.verify([id, Number((await v6.read.get([id])).posted), 4, VERDICT, 'ok'], as(reviewer));
      await networkHelpers.time.increase(1); // the snapshot is the second before opening
      return id;
    };
    return { ...live, minter3, v6, open6 };
  }
  const signJoin = async (d: Awaited<ReturnType<typeof deployBoth>>, verifyingContract: Hex, nonce: bigint) => d.bob.signTypedData({
    domain: { ...DAO_DOMAIN, verifyingContract }, primaryType: 'Join', types: JOIN_TYPES,
    message: { account: d.bob.account.address, chain: d.chain, nonce, deadline: d.deadline },
  } as never);

  it('a vote accepted by KernelBoardV5 is refused by KernelBoardV6, and a V6 vote by V5 (same type, name and version)', async () => {
    const d = await deployBoth();
    const id5 = await d.open(d.v5);
    const id6 = await d.open6();
    assert.equal(id5, id6); // same id, same nonce (0): only the verifying contract differs
    const for5 = await signVote(d, d.v5.address, id5);
    await d.v5.write.voteSigned(for5, d.relayer);
    await assert.rejects(d.v6.write.voteSigned(for5 as never, d.relayer), /BadSignature/);
    const for6 = await signVote(d, d.v6.address, id6, { nonce: 1n }); // alice's v5 nonce is 1 now: v5 gets to the signature check
    await assert.rejects(d.v5.write.voteSigned(for6, d.relayer), /BadSignature/);
    await d.v6.write.voteSigned(await signVote(d, d.v6.address, id6), d.relayer); // and v6 takes its own
    assert.equal(await d.v6.read.choiceOf([id6, d.alice.account.address]), Choice.For);
  });

  it('a VoiceMinterV2 Join is refused by VoiceMinterV3 and the other way round; a V3 Join is no vote on KernelBoardV6', async () => {
    const d = await deployBoth();
    const id6 = await d.open6();
    const join2 = await signJoin(d, d.minter.address, 0n);
    await assert.rejects(d.minter3.write.join([d.bob.account.address, d.chain, 0n, d.deadline, join2], d.relayer), /BadSignature/);
    const join3 = await signJoin(d, d.minter3.address, 0n);
    await assert.rejects(d.minter.write.join([d.bob.account.address, d.chain, 0n, d.deadline, join3], d.relayer), /BadSignature/);
    await d.minter3.write.join([d.bob.account.address, d.chain, 0n, d.deadline, join3], d.relayer); // accepted where it was made for
    assert.equal(await d.minter3.read.nonces([d.bob.account.address]), 1n);
    // the same signature as a vote by bob on v6 (bob's v6 nonce is 0): the digest cannot match
    await assert.rejects(d.v6.write.voteSigned([d.bob.account.address, id6, Choice.For, d.chain, 0n, d.deadline, join3], d.relayer), /BadSignature/);
  });

});
