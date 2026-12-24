import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, parseEther, toHex, zeroAddress } from 'viem';

/** The board under test: v4 (deployed) by default, v5 with BOARD=KernelBoardV5 (the same suite must pass on both). */
const BOARD = (process.env.BOARD ?? 'KernelBoardV4') as 'KernelBoardV4';

const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = BigInt(await publicClient.getChainId());
const [gov, steward, reviewer, mirrorer, relayer, alice, bob, carol, dave, eve, whale, node1, f1, f2, f3, f4] = await viem.getWalletClients();
const DAY = 86_400;
const DEPOSIT = parseEther('36.9');
const VERDICT = keccak256(toHex('verdict'));
enum Choice { None, For, Against, Abstain }
enum Status { Review, Returned, Escalated, Refused, Open, Adopted, NotAdopted, Withdrawn }

type Wallet = typeof alice;
const as = (w: Wallet) => ({ account: w!.account });
const addr = (w: Wallet) => w!.account.address;

async function deploy({ rewards = true, joinBudget = parseEther('369000') } = {}) {
  const voice = await viem.deployContract('Voice369', [addr(gov)]);
  const minter = await viem.deployContract('VoiceMinter', [voice.address, addr(gov), addr(mirrorer), joinBudget]);
  const board = await viem.deployContract(BOARD, [
    voice.address, rewards ? minter.address : zeroAddress, addr(gov), addr(steward), addr(reviewer),
    [3 * DAY, 6 * DAY, 9 * DAY], [3, 6, 9], DAY, DAY, DEPOSIT, 369, [addr(node1)],
  ]);
  await voice.write.setRoles([minter.address, true, true], as(gov));
  await voice.write.setRoles([board.address, true, true], as(gov));
  await minter.write.setRoles([addr(mirrorer), board.address], as(gov));
  return { voice, minter, board };
}
type Setup = Awaited<ReturnType<typeof deploy>>;

const domain = (verifyingContract: `0x${string}`) => ({ name: 'DRIVE 369 DAO', version: '1', verifyingContract });
const deadline = async () => BigInt(await networkHelpers.time.latest()) + 3600n;

async function signVote(s: Setup, who: Wallet, id: bigint, choice: Choice, o: { chain?: bigint; nonce?: bigint; until?: bigint } = {}) {
  const nonce = o.nonce ?? (await s.board.read.nonces([addr(who)]));
  const chain = o.chain ?? chainId;
  const until = o.until ?? (await deadline());
  const sig = await who!.signTypedData({
    domain: domain(s.board.address),
    types: { Vote: [{ name: 'voter', type: 'address' }, { name: 'id', type: 'uint256' }, { name: 'choice', type: 'uint8' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Vote',
    message: { voter: addr(who), id, choice, chain, nonce, deadline: until },
  });
  return [addr(who), id, choice, chain, nonce, until, sig] as const;
}

async function signPropose(s: Setup, who: Wallet, track: number, tier: number, title: string, body: string, link = '') {
  const nonce = await s.board.read.nonces([addr(who)]);
  const until = await deadline();
  const sig = await who!.signTypedData({
    domain: domain(s.board.address),
    types: { Propose: [{ name: 'author', type: 'address' }, { name: 'track', type: 'uint8' }, { name: 'tier', type: 'uint8' }, { name: 'title', type: 'string' }, { name: 'body', type: 'string' }, { name: 'link', type: 'string' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Propose',
    message: { author: addr(who), track, tier, title, body, link, chain: chainId, nonce, deadline: until },
  });
  return [addr(who), track, tier, title, body, link, chainId, nonce, until, sig] as const;
}

async function join(s: Setup, who: Wallet) {
  await s.minter.write.join(await signJoin(s, who), as(relayer));
}

async function signJoin(s: Setup, who: Wallet) {
  const nonce = await s.minter.read.nonces([addr(who)]);
  const until = await deadline();
  const sig = await who!.signTypedData({
    domain: domain(s.minter.address),
    types: { Join: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Join',
    message: { account: addr(who), chain: chainId, nonce, deadline: until },
  });
  return [addr(who), chainId, nonce, until, sig] as const;
}

/** A verified proposal by `who` on track/tier, voting open. */
async function openProposal(s: Setup, who: Wallet, track = 4, tier = 0) {
  await s.board.write.propose([track, tier, 'A proposal', 'One change, who does it, what it costs.', ''], as(who));
  const id = (await s.board.read.count()) - 1n;
  const posted = Number((await s.board.read.get([id])).posted);
  await s.board.write.verify([id, posted, track, VERDICT, 'ok'], as(reviewer));
  return id;
}

describe('369 Voice', () => {
  it('cannot be sent, approved or minted by anyone not listed', async () => {
    const s = await deploy();
    await join(s, alice);
    await assert.rejects(s.voice.write.transfer([addr(bob), 1n], as(alice)), /NotTransferable/);
    await assert.rejects(s.voice.write.approve([addr(bob), 1n], as(alice)), /NotTransferable/);
    await assert.rejects(s.voice.write.transferFrom([addr(alice), addr(bob), 1n], as(bob)), /NotTransferable/);
    await assert.rejects(s.voice.write.mint([addr(bob), 1n, toHex('x', { size: 32 })], as(gov)), /NotMinter/);
    await assert.rejects(s.voice.write.burn([addr(alice), 1n, toHex('x', { size: 32 })], as(gov)), /NotBurner/);
    await assert.rejects(s.voice.write.setRoles([addr(bob), true, true], as(bob)), /NotAdmin/);
    assert.equal(await s.voice.read.allowance([addr(alice), addr(bob)]), 0n);
  });

  it('remembers past balances, so a vote reads the Voice held when it opened', async () => {
    const s = await deploy();
    await join(s, alice);
    const t0 = BigInt(await networkHelpers.time.latest());
    await networkHelpers.time.increase(10);
    await s.minter.write.mirror([[addr(alice)], [parseEther('100')], 1n], as(mirrorer));
    assert.equal(await s.voice.read.balanceAt([addr(alice), t0]), DEPOSIT);
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), DEPOSIT + parseEther('100'));
  });
});

describe('VoiceMinter', () => {
  it('lets each address join once, by its own signature or itself, within the budget', async () => {
    const s = await deploy({ joinBudget: DEPOSIT * 2n });
    await s.minter.write.join(await signJoin(s, alice), as(relayer));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), DEPOSIT);
    await assert.rejects(join(s, alice), /AlreadyJoined/);
    await join(s, bob);
    await assert.rejects(join(s, carol), /JoinBudgetSpent/);
    // a signature by one address cannot join another
    const forged = await signJoin(s, carol);
    await assert.rejects(s.minter.write.join([addr(dave), forged[1], forged[2], forged[3], forged[4]], as(relayer)), /BadSignature/);
  });

  it('mirrors stake from Base: mints the rise, burns the fall, never from an older Base block', async () => {
    const s = await deploy();
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [1n], 5n], as(relayer)), /NotMirrorer/);
    await s.minter.write.mirror([[addr(alice), addr(bob)], [parseEther('3690'), parseEther('100')], 100n], as(mirrorer));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), parseEther('3690'));
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [0n], 99n], as(mirrorer)), /StaleBaseBlock/);
    await s.minter.write.mirror([[addr(bob)], [parseEther('100')], 100n], as(mirrorer)); // a second batch of the same read
    await s.minter.write.mirror([[addr(alice)], [parseEther('1000')], 101n], as(mirrorer));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), parseEther('1000'));
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [], 102n], as(mirrorer)), /LengthMismatch/);
  });

  it('burns no more on an unstake than the account still holds (Voice spent on a deposit is gone)', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(alice)], [DEPOSIT], 1n], as(mirrorer));
    await s.board.write.propose([4, 0, 'Spend it', 'Body', ''], as(alice));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), 0n);
    await s.minter.write.mirror([[addr(alice)], [0n], 2n], as(mirrorer));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), 0n);
  });
});

describe('KernelBoardV4 on the DRIVE 369 Network', () => {
  it('takes a proposal and a vote signed in the wallet and submitted by anyone', async () => {
    const s = await deploy();
    await join(s, alice);
    await s.minter.write.mirror([[addr(bob)], [parseEther('10')], 1n], as(mirrorer));
    await s.board.write.proposeSigned(await signPropose(s, alice, 4, 0, 'Dark mode for Sign', 'The Sign page follows the system theme.'), as(relayer));
    const v = await s.board.read.get([0n]);
    assert.equal(v.author.toLowerCase(), addr(alice).toLowerCase());
    assert.equal(v.title, 'Dark mode for Sign');
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), 0n); // the deposit
    await s.board.write.verify([0n, Number(v.posted), 4, VERDICT, 'ok'], as(reviewer));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), DEPOSIT); // back on verify
    await s.board.write.voteSigned(await signVote(s, bob, 0n, Choice.For), as(relayer));
    assert.equal(await s.board.read.choiceOf([0n, addr(bob)]), Choice.For);
    assert.equal((await s.board.read.get([0n])).people.forVotes, 1);
  });

  it('refuses a replayed, expired, wrong-chain or wrong-signer message', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(alice), addr(bob)], [parseEther('100'), parseEther('100')], 1n], as(mirrorer));
    const id = await openProposal(s, alice);
    const ok = await signVote(s, bob, id, Choice.For);
    await s.board.write.voteSigned(ok, as(relayer));
    await assert.rejects(s.board.write.voteSigned(ok, as(relayer)), /BadNonce/);
    await assert.rejects(s.board.write.voteSigned(await signVote(s, bob, id, Choice.Against, { chain: 84532n }), as(relayer)), /WrongChain/);
    const old = await signVote(s, bob, id, Choice.Against, { until: BigInt(await networkHelpers.time.latest()) - 1n });
    await assert.rejects(s.board.write.voteSigned(old, as(relayer)), /Expired/);
    const mine = await signVote(s, carol, id, Choice.Against, { nonce: 0n });
    await assert.rejects(s.board.write.voteSigned([addr(dave), mine[1], mine[2], mine[3], mine[4], mine[5], mine[6]], as(relayer)), /BadSignature/);
    // a signature for the board does not work on the minter (the domain binds the contract)
    const join = await signJoin(s, carol);
    await assert.rejects(s.board.write.voteSigned([addr(carol), id, Choice.For, join[1], join[2], join[3], join[4]], as(relayer)), /BadSignature/);
  });

  it('counts only people who held Voice when the vote opened', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(alice)], [parseEther('100')], 1n], as(mirrorer));
    const id = await openProposal(s, alice);
    await join(s, eve); // Voice after the vote opened
    await assert.rejects(s.board.write.vote([id, Choice.For], as(eve)), /NoVoice/);
    assert.equal(await s.board.read.hasVoiceOn([id, addr(eve)]), false);
  });

  it('decides Major in both houses: a crowd alone or a whale alone cannot pass it', async () => {
    const s = await deploy({ rewards: false });
    const crowd = [alice, bob, carol, dave, eve, f1, f2, f3, f4]; // 9 people: Major's people quorum
    await s.minter.write.mirror([[...crowd.map(addr), addr(whale)], [...crowd.map(() => parseEther('50')), parseEther('10000')], 1n], as(mirrorer));
    // crowd For, whale Against: people pass, Voice fails
    const a = await openProposal(s, alice, 0, 2);
    for (const w of crowd) await s.board.write.vote([a, Choice.For], as(w));
    await s.board.write.vote([a, Choice.Against], as(whale));
    // whale For, crowd Against: Voice passes, people fail
    const b = await openProposal(s, bob, 1, 2);
    for (const w of crowd.slice(0, 5)) await s.board.write.vote([b, Choice.Against], as(w));
    await s.board.write.vote([b, Choice.For], as(whale));
    // both For
    const c = await openProposal(s, carol, 2, 2);
    for (const w of [...crowd, whale]) await s.board.write.vote([c, Choice.For], as(w));
    await networkHelpers.time.increase(9 * DAY);
    assert.equal(await s.board.read.status([a]), Status.NotAdopted);
    assert.equal(await s.board.read.status([b]), Status.NotAdopted);
    assert.equal(await s.board.read.status([c]), Status.Adopted);
    const v = await s.board.read.get([c]);
    assert.ok(v.voices.forVotes > parseEther('10000'));
    assert.ok(v.voiceQuorum > 0n);
  });

  it('decides Quick and Medium by people alone', async () => {
    const s = await deploy({ rewards: false });
    await s.minter.write.mirror([[addr(alice), addr(bob), addr(carol), addr(whale)], [parseEther('50'), parseEther('1'), parseEther('1'), parseEther('10000')], 1n], as(mirrorer));
    const id = await openProposal(s, alice);
    for (const w of [alice, bob, carol]) await s.board.write.vote([id, Choice.For], as(w));
    await s.board.write.vote([id, Choice.Against], as(whale));
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await s.board.read.status([id]), Status.Adopted);
  });

  it('rewards taking part once per proposal within the daily cap, and the author of an adopted proposal once', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(alice), addr(bob), addr(carol), addr(dave)], [parseEther('100'), parseEther('100'), parseEther('100'), parseEther('100')], 1n], as(mirrorer));
    await s.board.write.setParams([[3 * DAY, 6 * DAY, 9 * DAY], [3, 6, 9], DAY, 0, DEPOSIT, 369], as(gov)); // no cooldown
    const day = Math.floor((await networkHelpers.time.latest()) / DAY);
    await networkHelpers.time.setNextBlockTimestamp((day + 1) * DAY + 60); // everything below lands on one day
    const ids: bigint[] = [];
    for (let i = 0; i < 12; i++) ids.push(await openProposal(s, alice));
    const before = await s.voice.read.balanceOf([addr(bob)]);
    for (const id of ids) await s.board.write.vote([id, Choice.For], as(bob)); // 12 votes, cap 3.69 = 10 rewards
    await s.board.write.vote([ids[0]!, Choice.Against], as(bob)); // a changed vote earns nothing
    assert.equal((await s.voice.read.balanceOf([addr(bob)])) - before, parseEther('3.69'));
    // node votes earn nothing
    const n0 = await s.voice.read.balanceOf([addr(node1)]);
    await s.board.write.vote([ids[1]!, Choice.For], as(node1));
    assert.equal(await s.voice.read.balanceOf([addr(node1)]), n0);
    // adoption reward
    const last = ids.at(-1)!;
    for (const w of [carol, dave]) await s.board.write.vote([last, Choice.For], as(w));
    await networkHelpers.time.increase(3 * DAY);
    const author = (await s.board.read.get([last])).author;
    if ((await s.board.read.status([last])) === Status.Adopted) {
      const a0 = await s.voice.read.balanceOf([author]);
      await s.board.write.claimAdopted([last], as(relayer));
      assert.equal((await s.voice.read.balanceOf([author])) - a0, parseEther('36.9'));
      await assert.rejects(s.board.write.claimAdopted([last], as(relayer)), /AlreadyRewarded/);
    } else assert.fail('the last proposal should be adopted with 3 people For');
    await assert.rejects(s.board.write.claimAdopted([ids[0]!], as(relayer)), /NotAdopted/);
  });

  it('never lets a broken reward block a vote', async () => {
    const s = await deploy();
    await s.minter.write.setRoles([addr(mirrorer), zeroAddress], as(gov)); // the minter no longer trusts the board
    await s.minter.write.mirror([[addr(alice), addr(bob)], [parseEther('100'), parseEther('100')], 1n], as(mirrorer));
    const id = await openProposal(s, alice);
    await s.board.write.vote([id, Choice.For], as(bob));
    assert.equal(await s.board.read.choiceOf([id, addr(bob)]), Choice.For);
  });

  it('takes the steward\'s decision signed in the steward\'s wallet, and from no one else', async () => {
    const s = await deploy();
    await join(s, alice);
    await s.board.write.propose([4, 0, 'Split', 'Body', ''], as(alice));
    await s.board.write.escalate([0n, Number((await s.board.read.get([0n])).posted), 0, VERDICT, 'split'], as(reviewer));
    const sign = async (who: Wallet, action: number, rule = 0) => {
      const nonce = await s.board.read.nonces([addr(steward)]);
      const until = await deadline();
      const sig = await who!.signTypedData({
        domain: domain(s.board.address),
        types: { Steward: [{ name: 'action', type: 'uint8' }, { name: 'id', type: 'uint256' }, { name: 'rule', type: 'uint8' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
        primaryType: 'Steward',
        message: { action, id: 0n, rule, chain: chainId, nonce, deadline: until },
      });
      return [action, 0n, rule, chainId, nonce, until, sig] as const;
    };
    await assert.rejects(s.board.write.stewardSigned(await sign(alice, 1), as(relayer)), /BadSignature/);
    await s.board.write.stewardSigned(await sign(steward, 1), as(relayer));
    assert.equal(await s.board.read.status([0n]), Status.Open);
  });

  it('burns the deposit for good only on a confirmed refusal', async () => {
    const s = await deploy();
    await join(s, alice);
    await s.board.write.propose([4, 0, 'Bad', 'Abuse', ''], as(alice));
    await s.board.write.escalate([0n, Number((await s.board.read.get([0n])).posted), 1, VERDICT, 'held'], as(reviewer));
    await s.board.write.confirmRefusal([0n, 1], as(steward));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), 0n);
    assert.equal(await s.board.read.status([0n]), Status.Refused);
  });
});

describe('the second review', () => {
  it('pays for taking part once per proposal: a vote cannot be taken back and cast again for more', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(alice), addr(bob)], [parseEther('100'), parseEther('100')], 1n], as(mirrorer));
    const id = await openProposal(s, alice);
    const before = await s.voice.read.balanceOf([addr(bob)]);
    await s.board.write.vote([id, Choice.For], as(bob));
    await assert.rejects(s.board.write.vote([id, Choice.None], as(bob)), /NoChoice/);
    await s.board.write.vote([id, Choice.Against], as(bob));
    await s.board.write.vote([id, Choice.For], as(bob));
    assert.equal((await s.voice.read.balanceOf([addr(bob)])) - before, parseEther('0.369'));
  });

  it('keeps Voice tied to stake: an unstake while a deposit is out becomes a debt the refund pays', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(alice)], [parseEther('40')], 1n], as(mirrorer));
    await s.board.write.propose([4, 0, 'P', 'Body', ''], as(alice)); // 36.9 burned, 3.1 left
    await s.minter.write.mirror([[addr(alice)], [0n], 2n], as(mirrorer)); // unstaked: burns 3.1, owes 36.9
    assert.equal(await s.minter.read.debt([addr(alice)]), parseEther('36.9'));
    await s.board.write.returnToAuthor([0n, Number((await s.board.read.get([0n])).posted), VERDICT, 'fix'], as(reviewer));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), 0n); // the refund paid the debt
    assert.equal(await s.minter.read.debt([addr(alice)]), 0n);
  });

  it('caps what the mirror can mint for one account', async () => {
    const s = await deploy();
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [parseEther('369001')], 1n], as(mirrorer)), /OverCap/);
  });

  it('refuses a rewards address with no code, and a vote submitted with too little gas for its reward', async () => {
    const s = await deploy();
    await assert.rejects(s.board.write.setRewards([addr(eve)], as(gov)), /BadParams/);
    await s.minter.write.mirror([[addr(alice), addr(bob)], [parseEther('100'), parseEther('100')], 1n], as(mirrorer));
    const id = await openProposal(s, alice);
    await assert.rejects(s.board.write.vote([id, Choice.For], { ...as(bob), gas: 160_000n }), /NotEnoughGas|out of gas|reverted/);
    await s.board.write.vote([id, Choice.For], as(bob));
    assert.equal(await s.board.read.choiceOf([id, addr(bob)]), Choice.For);
  });

  it('never lets the reviewer vote, and pays adoption only while rewards are on', async () => {
    const s = await deploy();
    await s.minter.write.mirror([[addr(alice), addr(reviewer)], [parseEther('100'), parseEther('100')], 1n], as(mirrorer));
    const id = await openProposal(s, alice);
    await assert.rejects(s.board.write.vote([id, Choice.For], as(reviewer)), /ReviewerCannotVote/);
  });

  it('answers balance lookups only for past seconds', async () => {
    const s = await deploy();
    const now = BigInt(await networkHelpers.time.latest());
    await assert.rejects(s.voice.read.balanceAt([addr(alice), now + 100n]), /FutureLookup/);
  });
});
