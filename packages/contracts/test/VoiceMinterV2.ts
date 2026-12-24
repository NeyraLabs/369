import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, parseEther, toHex } from 'viem';

/** The board under test: v4 (deployed) by default, v5 with BOARD=KernelBoardV5 (the same suite must pass on both). */
const BOARD = (process.env.BOARD ?? 'KernelBoardV4') as 'KernelBoardV4';

const { viem, networkHelpers } = await network.create();
const chainId = BigInt(await (await viem.getPublicClient()).getChainId());
const [gov, steward, reviewer, mirrorer, relayer, alice, bob, carol, dave, eve, frank] = await viem.getWalletClients();
const DAY = 86_400;
const VERDICT = keccak256(toHex('verdict'));
const WELCOME = parseEther('3.69');
const DEPOSIT = parseEther('9.69');
enum Choice { None, For, Against, Abstain }

type Wallet = typeof alice;
const as = (w: Wallet) => ({ account: w!.account });
const addr = (w: Wallet) => w!.account.address;
const domain = (verifyingContract: `0x${string}`) => ({ name: 'DRIVE 369 DAO', version: '1', verifyingContract });
const until = async () => BigInt(await networkHelpers.time.latest()) + 3600n;

async function deploy(boardName: string = BOARD) {
  const voice = await viem.deployContract('Voice369', [addr(gov)]);
  const minter = await viem.deployContract('VoiceMinterV2', [voice.address, addr(gov), addr(steward), addr(mirrorer), parseEther('369000')]);
  const board = await viem.deployContract(boardName as typeof BOARD, [
    voice.address, minter.address, addr(gov), addr(steward), addr(reviewer), [3 * DAY, 6 * DAY, 9 * DAY], [1, 1, 1], DAY, 0, DEPOSIT, 369, [],
  ]);
  await voice.write.setRoles([minter.address, true, true], as(gov));
  await voice.write.setRoles([board.address, true, true], as(gov));
  await minter.write.setRoles([addr(mirrorer), board.address, addr(steward)], as(gov));
  return { voice, minter, board };
}
type Setup = Awaited<ReturnType<typeof deploy>>;

const signed = async (s: Setup, who: Wallet, type: 'Join' | 'Step', account = addr(who)) => {
  const nonce = await s.minter.read.nonces([account]);
  const deadline = await until();
  const sig = await who!.signTypedData({
    domain: domain(s.minter.address), primaryType: type,
    types: { [type]: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    message: { account, chain: chainId, nonce, deadline },
  } as never);
  return [account, chainId, nonce, deadline, sig] as const;
};
const join = async (s: Setup, who: Wallet) => s.minter.write.join(await signed(s, who, 'Join'), as(relayer));
const claim = async (s: Setup, who: Wallet) => s.minter.write.claimStep(await signed(s, who, 'Step'), as(relayer));
const hold = async (s: Setup, who: Wallet, account: `0x${string}`, held: boolean) => {
  const nonce = await s.minter.read.nonces([addr(steward)]);
  const deadline = await until();
  const sig = await who!.signTypedData({
    domain: domain(s.minter.address), primaryType: 'Hold',
    types: { Hold: [{ name: 'account', type: 'address' }, { name: 'held', type: 'bool' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    message: { account, held, chain: chainId, nonce, deadline },
  } as never);
  return s.minter.write.hold([account, held, chainId, nonce, deadline, sig], as(relayer));
};
/** A verified proposal by `who` (who needs the deposit). */
async function open(s: Setup, who: Wallet) {
  await s.board.write.propose([4, 0, 'A proposal', 'One change.', ''], as(who));
  const id = (await s.board.read.count()) - 1n;
  await s.board.write.verify([id, Number((await s.board.read.get([id])).posted), 4, VERDICT, 'ok'], as(reviewer));
  return id;
}

describe('Earned Voice (VoiceMinter v2)', () => {
  it('welcomes a wallet once with 3.69: enough to vote, not enough to propose', async () => {
    const s = await deploy();
    await join(s, alice);
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), WELCOME);
    await assert.rejects(join(s, alice), /AlreadyJoined/);
    await assert.rejects(s.board.write.propose([4, 0, 't', 'b', ''], as(alice)), /Insufficient/);
  });

  it('opens each ladder step only after 3 first votes on 3 proposals and 7 days', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer)); // an author with stake
    await join(s, alice);
    const ids = [await open(s, carol), await open(s, carol), await open(s, carol)];
    await assert.rejects(claim(s, alice), /NeedVotes/);
    await s.board.write.vote([ids[0]!, Choice.For], as(alice));
    await s.board.write.vote([ids[0]!, Choice.Against], as(alice)); // a changed vote counts nothing
    await s.board.write.vote([ids[1]!, Choice.For], as(alice));
    await assert.rejects(claim(s, alice), /NeedVotes/);
    await s.board.write.vote([ids[2]!, Choice.For], as(alice));
    await assert.rejects(claim(s, alice), /TooSoon/);
    await networkHelpers.time.increase(7 * DAY);
    const before = await s.voice.read.balanceOf([addr(alice)]);
    await claim(s, alice);
    assert.equal((await s.voice.read.balanceOf([addr(alice)])) - before, parseEther('6.9'));
    await assert.rejects(claim(s, alice), /NeedVotes/); // the count starts again
    const next = await s.minter.read.nextStep([addr(alice)]);
    assert.equal(next[0], 3);
    assert.equal(next[3], parseEther('9.69'));
    // three more first votes and seven more days: the last step, then the ladder is done
    const more = [await open(s, carol), await open(s, carol), await open(s, carol)];
    for (const id of more) await s.board.write.vote([id, Choice.For], as(alice));
    await networkHelpers.time.increase(7 * DAY);
    await claim(s, alice);
    assert.equal((await s.minter.read.members([addr(alice)]))[3], 3);
    await assert.rejects(claim(s, alice), /LadderDone/);
    assert.deepEqual([...(await s.minter.read.nextStep([addr(alice)]))], [0, 0n, 0n, 0n]); // nothing to claim at the end
  });

  it('lets only the steward hold a wallet\'s next steps, and holding never removes Voice or stops voting', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await join(s, bob);
    await assert.rejects(hold(s, eve, addr(bob), true), /BadSignature/);
    await hold(s, steward, addr(bob), true);
    for (let i = 0; i < 3; i++) await s.board.write.vote([await open(s, carol), Choice.For], as(bob));
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(claim(s, bob), /OnHold/);
    assert.ok((await s.voice.read.balanceOf([addr(bob)])) >= WELCOME);
    await hold(s, steward, addr(bob), false);
    await claim(s, bob);
  });

  it('sweeps earned Voice 90 days after the last vote, keeps stake-backed Voice, and a vote wakes the wallet', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(carol), addr(dave)], [parseEther('100'), parseEther('20')], 1n], as(mirrorer));
    await join(s, dave); // 20 stake + 3.69 welcome
    await assert.rejects(s.minter.write.sweep([addr(dave)], as(eve)), /NotDormantYet/);
    await networkHelpers.time.increase(91 * DAY);
    await s.minter.write.sweep([addr(dave)], as(eve));
    assert.equal(await s.voice.read.balanceOf([addr(dave)]), parseEther('20')); // the stake stays
    for (let i = 0; i < 3; i++) await s.board.write.vote([await open(s, carol), Choice.For], as(dave)); // stake lets it vote
    assert.equal((await s.minter.read.members([addr(dave)]))[2], false); // awake again
    await networkHelpers.time.increase(7 * DAY);
    await claim(s, dave);
  });

  it('a dormant wallet cannot climb until it votes again', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await join(s, frank);
    for (let i = 0; i < 3; i++) await s.board.write.vote([await open(s, carol), Choice.For], as(frank));
    await networkHelpers.time.increase(91 * DAY);
    await s.minter.write.sweep([addr(frank)], as(eve));
    await assert.rejects(claim(s, frank), /Dormant/);
  });

  it('imports v1\'s stake, debts and joins once, then seals the import', async () => {
    const s = await deploy();
    await assert.rejects(s.minter.write.importFromV1([[addr(alice)], [1n], [0n], [true], 5n], as(eve)), /NotAdmin/);
    await s.minter.write.importFromV1([[addr(alice), addr(bob)], [parseEther('40'), 0n], [0n, parseEther('2')], [true, false], 5n], as(gov));
    assert.equal(await s.minter.read.mirrored([addr(alice)]), parseEther('40'));
    assert.equal(await s.minter.read.debt([addr(bob)]), parseEther('2'));
    assert.equal((await s.minter.read.members([addr(alice)]))[0], true);
    assert.equal(await s.minter.read.lastBaseBlock(), 5n);
    await assert.rejects(join(s, alice), /AlreadyJoined/); // a v1 member is not welcomed twice
    await s.minter.write.sealImport(as(gov));
    await assert.rejects(s.minter.write.importFromV1([[addr(carol)], [1n], [0n], [false], 6n], as(gov)), /ImportSealed/);
  });

  it('keeps v1\'s stake mirror rules: cap, debt paid from later Voice', async () => {
    const s = await deploy();
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [parseEther('369001')], 1n], as(mirrorer)), /OverCap/);
    await s.minter.write.mirror([[addr(alice)], [parseEther('10')], 1n], as(mirrorer));
    await s.board.write.propose([4, 0, 'P', 'B', ''], as(alice)); // 9.69 deposit
    await s.minter.write.mirror([[addr(alice)], [0n], 2n], as(mirrorer)); // owes 9.69
    assert.equal(await s.minter.read.debt([addr(alice)]), parseEther('9.69'));
    await join(s, alice); // the welcome pays the debt first
    assert.equal(await s.minter.read.debt([addr(alice)]), parseEther('6'));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), 0n);
  });

  it('takes the steward from the board, so a new steward holds from day one', async () => {
    const s = await deploy();
    assert.equal((await s.minter.read.steward()).toLowerCase(), addr(steward).toLowerCase());
    await s.board.write.proposeSteward([addr(eve)], as(steward));
    await s.board.write.acceptStewardship(as(eve));
    assert.equal((await s.minter.read.steward()).toLowerCase(), addr(eve).toLowerCase());
  });

  it('starts the 90-day clock with the first Voice a wallet receives, even one that never votes', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await networkHelpers.time.increase(91 * DAY);
    await s.minter.write.sweep([addr(carol)], as(eve)); // a stake-only wallet: nothing above its stake to burn
    assert.equal(await s.voice.read.balanceOf([addr(carol)]), parseEther('100'));
    assert.equal((await s.minter.read.members([addr(carol)]))[2], true);
  });

  it('pays a never-joined staker\'s first vote of the day within the reward\'s gas (the heaviest case)', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(carol), addr(bob)], [parseEther('100'), parseEther('10')], 1n], as(mirrorer));
    const id = await open(s, carol);
    const day = Math.floor((await networkHelpers.time.latest()) / DAY);
    await networkHelpers.time.setNextBlockTimestamp((day + 1) * DAY + 10); // the network's first vote of a new day
    const before = await s.voice.read.balanceOf([addr(bob)]);
    await s.board.write.vote([id, Choice.For], as(bob));
    assert.equal((await s.minter.read.members([addr(bob)]))[4], 1); // counted toward the ladder
    assert.equal((await s.voice.read.balanceOf([addr(bob)])) - before, parseEther('0.369')); // and paid
  });

  it('spends the ladder from a budget', async () => {
    const s = await deploy();
    await s.minter.write.setBudgets([parseEther('369000'), parseEther('36900'), parseEther('369000'), parseEther('3690'), parseEther('1')], as(gov));
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await join(s, alice);
    for (let i = 0; i < 3; i++) await s.board.write.vote([await open(s, carol), Choice.For], as(alice));
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(claim(s, alice), /LadderBudgetSpent/);
  });

  // a v5 rule, so this test deploys KernelBoardV5 whatever BOARD says (it used to return early, and pass, under v4)
  it('v5: an author\'s vote on their own proposal earns nothing and does not count toward the ladder', async () => {
    const s = await deploy('KernelBoardV5');
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    const id = await open(s, carol);
    const before = await s.voice.read.balanceOf([addr(carol)]);
    await s.board.write.vote([id, Choice.For], as(carol));
    assert.equal(await s.voice.read.balanceOf([addr(carol)]), before);
    assert.equal((await s.minter.read.members([addr(carol)]))[4], 0);
    assert.equal(await s.board.read.choiceOf([id, addr(carol)]), Choice.For); // the vote itself counts
  });
});
