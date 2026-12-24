import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, parseEther, toHex } from 'viem';

const { viem, networkHelpers } = await network.create();
const chainId = BigInt(await (await viem.getPublicClient()).getChainId());
const [gov, steward, mirrorer, relayer, alice, bob, carol, dave, node1, eve] = await viem.getWalletClients();
const DAY = 86_400;
const HASH = keccak256(toHex('founding kernel'));
enum Choice { None, For, Against, Abstain }

type Wallet = typeof alice;
const as = (w: Wallet) => ({ account: w!.account });
const addr = (w: Wallet) => w!.account.address;

async function deploy() {
  const voice = await viem.deployContract('Voice369', [addr(gov)]);
  const minter = await viem.deployContract('VoiceMinter', [voice.address, addr(gov), addr(mirrorer), parseEther('369000')]);
  await voice.write.setRoles([minter.address, true, true], as(gov));
  await minter.write.mirror([[addr(alice), addr(bob), addr(carol), addr(dave)], [parseEther('10'), parseEther('10'), parseEther('10'), parseEther('10')], 1n], as(mirrorer));
  const kernel = await viem.deployContract('FoundingKernel', [HASH, 369n, 30 * DAY, 3, voice.address, addr(steward), [addr(node1)], 'founding.json']);
  return { voice, kernel };
}

const signVote = async (k: Awaited<ReturnType<typeof deploy>>['kernel'], who: Wallet, id: bigint, choice: Choice) => {
  const nonce = await k.read.nonces([addr(who)]);
  const deadline = BigInt(await networkHelpers.time.latest()) + 3600n;
  const sig = await who!.signTypedData({
    domain: { name: 'DRIVE 369 DAO', version: '1', verifyingContract: k.address }, primaryType: 'KernelVote',
    types: { KernelVote: [{ name: 'voter', type: 'address' }, { name: 'id', type: 'uint256' }, { name: 'choice', type: 'uint8' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    message: { voter: addr(who), id, choice, chain: chainId, nonce, deadline },
  } as never);
  return [addr(who), id, choice, chainId, nonce, deadline, sig] as const;
};

describe('the founding kernel on our network', () => {
  it('commits the 369 entries by hash and keeps every entry while it is open', async () => {
    const { kernel } = await deploy();
    assert.equal(await kernel.read.kernelHash(), HASH);
    assert.equal(await kernel.read.count(), 369n);
    assert.equal(await kernel.read.inKernel([0n]), true);
    await assert.rejects(kernel.read.inKernel([369n]), /UnknownEntry/);
  });

  it('takes votes signed in the wallet, submitted by anyone', async () => {
    const { kernel } = await deploy();
    await kernel.write.voteSigned(await signVote(kernel, alice, 5n, Choice.For), as(relayer));
    assert.equal(await kernel.read.choiceOf([5n, addr(alice)]), Choice.For);
    const [people] = await kernel.read.tallies([5n, 1n]);
    assert.equal(people[0]!.forVotes, 1);
  });

  it('strikes an entry only when people vote Against above For with at least 3 Against', async () => {
    const { kernel } = await deploy();
    await kernel.write.vote([7n, Choice.Against], as(alice));
    await kernel.write.vote([7n, Choice.Against], as(bob));
    assert.equal(await kernel.read.struck([7n]), false); // 2 < 3
    await kernel.write.vote([7n, Choice.Against], as(carol));
    assert.equal(await kernel.read.struck([7n]), true);
    await kernel.write.vote([7n, Choice.For], as(dave));
    await kernel.write.vote([7n, Choice.For], as(alice)); // a voice can change
    assert.equal(await kernel.read.struck([7n]), false); // 2 For, 2 Against
  });

  it('counts nodes apart, lets them only keep or abstain, and never lets them decide', async () => {
    const { kernel } = await deploy();
    await assert.rejects(kernel.write.vote([1n, Choice.Against], as(node1)), /NodesDoNotStrike/);
    await kernel.write.vote([1n, Choice.For], as(node1));
    const [people, nodes] = await kernel.read.tallies([1n, 1n]);
    assert.equal(people[0]!.forVotes, 0);
    assert.equal(nodes[0]!.forVotes, 1);
  });

  it('needs at least 1 Voice, refuses a vote of None, and closes after its period', async () => {
    const { kernel } = await deploy();
    await assert.rejects(kernel.write.vote([0n, Choice.For], as(eve)), /NoVoice/);
    await assert.rejects(kernel.write.vote([0n, Choice.None], as(alice)), /NoChoice/);
    await networkHelpers.time.increase(30 * DAY);
    await assert.rejects(kernel.write.vote([0n, Choice.For], as(alice)), /Closed/);
  });
});
