/**
 * VoiceMinterV3 + KernelBoardV6 (pre-audit items 11 and 14). Each finding is first shown on the live contracts
 * (VoiceMinterV2 + KernelBoardV5, immutable on DRIVE 369 Network) as it is, then fixed on the new ones:
 *   CN1    no admin handover on the minter, no governance handover on the board → two-step handover to a timelock
 *   F4-L1  the mirrorer mints with no total ceiling → total and daily ceilings, the steward's brake
 *   F4-02  an author's vote on its own proposal does not move the 90-day clock → `touch`; 90 days count from the first
 *          vote a wallet missed, so a quiet board sweeps no one (run-5 B8)
 *   C6     the steward lists a person as a node mid-vote and their vote leaves the people's tally → a snapshot
 *   CN4    anyone with an allowlisted sender joins without limit → a join relayer and a daily join ceiling
 *   ADV    outside reports on the board (Dec 2026): the steward blocks its own replacement (#395), malformed UTF-8 slips
 *          past the text limits (#419), `page` overflows on a huge limit (#190)
 * The board's v4/v5 suites also run against v6 unchanged (BOARD=KernelBoardV6 npx hardhat test nodejs
 * test/KernelBoardV4.ts test/DaoChain.ts test/VoiceMinterV2.ts).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { DAO_ACTIONS, daoCallArgs, daoTypedData } from '../../../src/components/dao/signedActions.ts';
import { importBatches, rowsToImport, type ImportRow } from '../scripts/lib/importV2.ts';
import { encodeFunctionData, getAddress, keccak256, parseEther, toHex, zeroHash, type Address } from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create({ override: { hardfork: 'shanghai' } });
const chainId = BigInt(await (await viem.getPublicClient()).getChainId());
const W = (await viem.getWalletClients()) as any[];
const [gov, steward, reviewer, mirrorer, relayer, alice, bob, carol, dave, eve, frank, owner2] = W;
const DAY = 86_400;
const VERDICT = keccak256(toHex('verdict'));
const WELCOME = parseEther('3.69');
const DEPOSIT = parseEther('9.69');
const STAKE = parseEther('20');
enum Choice { None, For, Against, Abstain }
// viem does not always decode an error raised in a modifier: match its name or its selector
const NOT_ADMIN = /NotAdmin|0x7bfa4b9f/;
const as = (w: any) => ({ account: w.account });
const addr = (w: any): Address => w.account.address;
const domain = (verifyingContract: Address) => ({ name: 'DRIVE 369 DAO', version: '1', verifyingContract });
const until = async () => BigInt(await networkHelpers.time.latest()) + 3600n;
const PARAMS = [[3 * DAY, 6 * DAY, 9 * DAY], [1, 1, 1], DAY, 0, DEPOSIT, 369] as const;

type Live = { voice: any; minter: any; board: any };
async function deployLive(): Promise<Live> {
  const voice = await viem.deployContract('Voice369', [addr(gov)]);
  const minter = await viem.deployContract('VoiceMinterV2', [voice.address, addr(gov), addr(steward), addr(mirrorer), parseEther('369000')]);
  const board = await viem.deployContract('KernelBoardV5', [voice.address, minter.address, addr(gov), addr(steward), addr(reviewer), ...PARAMS, []]);
  await voice.write.setRoles([minter.address, true, true], as(gov));
  await voice.write.setRoles([board.address, true, true], as(gov));
  await minter.write.setRoles([addr(mirrorer), board.address, addr(steward)], as(gov));
  return { voice, minter, board };
}
async function deployV3(opts: { total?: bigint; daily?: bigint; joins?: bigint; nodes?: Address[] } = {}): Promise<Live> {
  const voice = await viem.deployContract('Voice369', [addr(gov)]);
  const minter = await viem.deployContract('VoiceMinterV3', [
    voice.address, addr(gov), addr(steward), addr(mirrorer), parseEther('369000'),
    opts.total ?? parseEther('3690000'), opts.daily ?? parseEther('1000000'), opts.joins ?? 369n,
  ]);
  const board = await viem.deployContract('KernelBoardV6', [voice.address, minter.address, addr(gov), addr(steward), addr(reviewer), ...PARAMS, opts.nodes ?? []]);
  await voice.write.setRoles([minter.address, true, true], as(gov));
  await voice.write.setRoles([board.address, true, true], as(gov));
  await minter.write.setRoles([addr(mirrorer), board.address, addr(steward)], as(gov));
  return { voice, minter, board };
}

const join = async (s: Live, who: any, sender = relayer) => {
  const account = addr(who);
  const nonce = await s.minter.read.nonces([account]);
  const deadline = await until();
  const sig = await who.signTypedData({
    domain: domain(s.minter.address), primaryType: 'Join',
    types: { Join: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    message: { account, chain: chainId, nonce, deadline },
  });
  return s.minter.write.join([account, chainId, nonce, deadline, sig], as(sender));
};
const stewardSigned = async (s: Live, primaryType: 'Brake' | 'Hold', message: Record<string, unknown>, signer = steward) => {
  const nonce = await s.minter.read.nonces([addr(signer)]);
  const deadline = await until();
  const types = primaryType === 'Brake'
    ? { Brake: [{ name: 'on', type: 'bool' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }
    : { Hold: [{ name: 'account', type: 'address' }, { name: 'held', type: 'bool' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] };
  const sig = await signer.signTypedData({ domain: domain(s.minter.address), primaryType, types, message: { ...message, chain: chainId, nonce, deadline } });
  return { nonce, deadline, sig };
};
const brake = async (s: Live, on: boolean, signer = steward) => {
  const { nonce, deadline, sig } = await stewardSigned(s, 'Brake', { on }, signer);
  return s.minter.write.brake([on, chainId, nonce, deadline, sig], as(relayer));
};
async function open(s: Live, who: any) {
  await s.board.write.propose([4, 0, 'A proposal', 'One change.', ''], as(who));
  const id = (await s.board.read.count()) - 1n;
  await s.board.write.verify([id, Number((await s.board.read.get([id])).posted), 4, VERDICT, 'ok'], as(reviewer));
  await networkHelpers.time.increase(1); // the snapshot is the second before opening
  return id;
}

describe('CN1: the minter\'s admin and the board\'s governance can be handed to the DAO\'s timelock', () => {
  it('live (as found): VoiceMinterV2 and KernelBoardV5 have no function that moves the admin or governance', async () => {
    const s = await deployLive();
    const names = (abi: any[]) => abi.filter((f) => f.type === 'function').map((f) => f.name as string);
    assert.equal(names(s.minter.abi).some((n) => /admin/i.test(n) && n !== 'admin'), false);
    assert.equal(names(s.board.abi).some((n) => /governance/i.test(n) && n !== 'governance'), false);
  });

  it('v3/v6: propose then accept, by a TimelockController owned by a 1-of-1 Safe, after 72 hours', async () => {
    const s = await deployV3();
    const safe = await viem.deployContract('SafeMock', [[addr(owner2)], 1n]);
    const DELAY = 259_200n;
    // the registry's timelock contract, one type for every DAO contract on the network: 72 h fixed, the Safe its only
    // proposer and executor, the owner a canceller, no admin but itself (switch-dao-v3.ts STAGE=timelock deploys this)
    const tl = await viem.deployContract('RegistryTimelock', [safe.address, [addr(owner2)]]) as any;
    assert.equal(await tl.read.getMinDelay(), DELAY);
    assert.equal(await tl.read.hasRole([await tl.read.CANCELLER_ROLE(), addr(owner2)]), true);
    assert.equal(await tl.read.hasRole([await tl.read.DEFAULT_ADMIN_ROLE(), addr(gov)]), false);
    assert.equal(await tl.read.hasRole([await tl.read.DEFAULT_ADMIN_ROLE(), tl.address]), true);
    await assert.rejects(s.minter.write.proposeAdmin([tl.address], as(eve)), NOT_ADMIN);
    await assert.rejects(s.minter.write.proposeAdmin(['0x0000000000000000000000000000000000000000'], as(gov)), /BadParams/);
    await assert.rejects(s.board.write.proposeGovernance([tl.address], as(eve)), /NotGovernance/);
    await assert.rejects(s.board.write.proposeGovernance(['0x0000000000000000000000000000000000000000'], as(gov)), /ZeroAddress/);
    await s.minter.write.proposeAdmin([tl.address], as(gov));
    await s.board.write.proposeGovernance([tl.address], as(gov));
    await s.voice.write.proposeAdmin([tl.address], as(gov));
    await assert.rejects(s.minter.write.acceptAdmin(as(eve)), NOT_ADMIN);
    await assert.rejects(s.board.write.acceptGovernance(as(eve)), /NotGovernance/);
    const targets = [s.minter.address, s.board.address, s.voice.address];
    const datas = [
      encodeFunctionData({ abi: s.minter.abi, functionName: 'acceptAdmin' }),
      encodeFunctionData({ abi: s.board.abi, functionName: 'acceptGovernance' }),
      encodeFunctionData({ abi: s.voice.abi, functionName: 'acceptAdmin' }),
    ];
    const batch = [targets, [0n, 0n, 0n], datas, zeroHash, keccak256(toHex('dao-v3 handover'))] as const;
    await safe.write.exec([tl.address, encodeFunctionData({ abi: tl.abi, functionName: 'scheduleBatch', args: [...batch, DELAY] })], as(owner2));
    await assert.rejects(safe.write.exec([tl.address, encodeFunctionData({ abi: tl.abi, functionName: 'executeBatch', args: batch })], as(owner2)));
    // meanwhile the old key is still the admin (it can still act, in public, for 72 hours)
    assert.equal(getAddress(await s.minter.read.admin()), getAddress(addr(gov)));
    await networkHelpers.time.increase(Number(DELAY));
    await safe.write.exec([tl.address, encodeFunctionData({ abi: tl.abi, functionName: 'executeBatch', args: batch })], as(owner2));
    assert.equal(getAddress(await s.minter.read.admin()), getAddress(tl.address));
    assert.equal(getAddress(await s.board.read.governance()), getAddress(tl.address));
    assert.equal(getAddress(await s.voice.read.admin()), getAddress(tl.address));
    assert.equal(await s.minter.read.pendingAdmin(), '0x0000000000000000000000000000000000000000');
    // the old key is out
    await assert.rejects(s.minter.write.setBudgets([0n, 0n, 0n, 0n, 0n], as(gov)), NOT_ADMIN);
    await assert.rejects(s.board.write.setReviewer([addr(eve)], as(gov)), /NotSteward/);
    await assert.rejects(s.voice.write.setRoles([addr(eve), true, true], as(gov)), NOT_ADMIN);
  });
});

describe('F4-L1: stake mirroring is bounded in all', () => {
  const many = (n: number) => W.slice(12, 12 + n).map(addr);
  it('live (as found): one mirror call gives every address the per-account ceiling, with no total', async () => {
    const s = await deployLive();
    const list = many(5);
    await s.minter.write.mirror([list, list.map(() => parseEther('369000')), 1n], as(mirrorer));
    assert.equal(await s.voice.read.totalSupply(), parseEther('1845000'));
  });

  it('v3: increases past the total or the daily ceiling are skipped; decreases always land', async () => {
    const s = await deployV3({ total: parseEther('1000'), daily: parseEther('600') });
    const list = many(5);
    await s.minter.write.mirror([list, list.map(() => parseEther('200')), 1n], as(mirrorer));
    assert.equal(await s.minter.read.mirroredTotal(), parseEther('600')); // three fit today's 600
    assert.equal(await s.minter.read.mirrored([list[3]!]), 0n);
    assert.equal((await s.minter.getEvents.MirrorSkipped({}, { fromBlock: 0n })).length, 2);
    // an unstake in the same call as a skipped rise still lands
    await s.minter.write.mirror([[list[3]!, list[0]!], [parseEther('200'), parseEther('50')], 2n], as(mirrorer));
    assert.equal(await s.minter.read.mirrored([list[0]!]), parseEther('50'));
    assert.equal(await s.minter.read.mirrored([list[3]!]), 0n);
    await networkHelpers.time.increase(DAY);
    await s.minter.write.mirror([[list[3]!, list[4]!], [parseEther('200'), parseEther('400')], 3n], as(mirrorer));
    // the total: 50 + 200 + 200 + 200 = 650; 400 more would pass 1000
    assert.equal(await s.minter.read.mirroredTotal(), parseEther('650'));
    assert.equal(await s.minter.read.mirrored([list[4]!]), 0n);
    // the per-account ceiling holds too, by skipping
    await s.minter.write.setBudgets([parseEther('369000'), parseEther('36900'), parseEther('100'), parseEther('3690'), parseEther('369000')], as(gov));
    await s.minter.write.mirror([[list[4]!], [parseEther('101')], 4n], as(mirrorer));
    assert.equal(await s.minter.read.mirrored([list[4]!]), 0n);
    await assert.rejects(s.minter.write.mirror([[list[4]!], [1n], 3n], as(mirrorer)), /StaleBaseBlock/);
    await assert.rejects(s.minter.write.mirror([[list[4]!], [1n, 2n], 5n], as(mirrorer)), /LengthMismatch/);
    await assert.rejects(s.minter.write.mirror([[list[4]!], [1n], 5n], as(eve)), /NotMirrorer/);
  });

  it('v3: the steward\'s brake stops the whole mirror (up and down) and joins at once; the next round after it applies everything', async () => {
    const s = await deployV3();
    await s.minter.write.mirror([[addr(alice)], [STAKE], 1n], as(mirrorer));
    await assert.rejects(brake(s, true, eve), /BadSignature|0x/);
    await brake(s, true);
    assert.equal(await s.minter.read.braked(), true);
    // while braked the mirrorer key is in doubt: its decreases (burns) are refused as much as its increases
    await assert.rejects(s.minter.write.mirror([[addr(alice), addr(bob)], [0n, STAKE], 2n], as(mirrorer)), /IsBraked/);
    assert.equal(await s.minter.read.mirrored([addr(alice)]), STAKE);
    assert.equal(await s.minter.read.lastBaseBlock(), 1n);
    await assert.rejects(join(s, carol), /IsBraked/);
    await brake(s, false);
    await join(s, carol);
    // weights are absolute: the first round after the brake carries the unstake and the new stake
    await s.minter.write.mirror([[addr(alice), addr(bob)], [0n, STAKE], 3n], as(mirrorer));
    assert.equal(await s.minter.read.mirrored([addr(alice)]), 0n);
    assert.equal(await s.minter.read.mirrored([addr(bob)]), STAKE);
  });

  it('v3: a stolen mirrorer key cannot name a far-future Base block (the brake is checked first, then the clock)', async () => {
    const s = await deployV3();
    const PER_DAY = 432_000n; // Base's blocks a day in December 2026 (200 ms blocks)
    const MAX = 2n ** 64n - 1n;
    // the clock as the switch sets it: a Base block and its Base timestamp (here: block 50,000,000, an hour ago)
    const now = BigInt(await networkHelpers.time.latest());
    await s.minter.write.setBaseClock([50_000_000n, Number(now - 3600n), Number(PER_DAY)], as(gov));
    // the attack as reported: one call with baseBlock 2^64-1 would refuse every honest round after it as stale
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [STAKE], MAX], as(mirrorer)), /BaseBlockAhead/);
    // the bound: where Base is now plus a day of its blocks; it does not move with calls
    const limit = await s.minter.read.baseBlockLimit();
    const base = 50_000_000n + 3600n * PER_DAY / 86_400n;
    assert.ok(limit >= base + PER_DAY && limit < base + PER_DAY + 100n, `limit ${limit}`);
    await s.minter.write.mirror([[addr(alice)], [STAKE], limit], as(mirrorer));
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [STAKE], limit + PER_DAY], as(mirrorer)), /BaseBlockAhead/);
    assert.equal(await s.minter.read.baseBlockLimit() < limit + 100n, true); // calling at the limit moved nothing
    // braked: the brake answers before the Base block is even looked at
    await brake(s, true);
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [0n], MAX], as(mirrorer)), /IsBraked/);
    await brake(s, false);
    // what one poisoned round costs at most: honest rounds are stale for about a day; after it they land again
    await assert.rejects(s.minter.write.mirror([[addr(alice)], [STAKE], base + 10n], as(mirrorer)), /StaleBaseBlock/);
    await networkHelpers.time.increase(DAY + 60);
    await s.minter.write.mirror([[addr(alice)], [STAKE], base + PER_DAY + 60n * PER_DAY / 86_400n + 10n], as(mirrorer));
  });

  it('v3: setBaseClock names a Base block and its own timestamp, so a call that waited 72 h in the timelock is still right', async () => {
    const s = await deployV3();
    const PER_DAY = 432_000;
    const now = BigInt(await networkHelpers.time.latest());
    await assert.rejects(s.minter.write.setBaseClock([1n, Number(now), PER_DAY], as(eve)), NOT_ADMIN);
    await assert.rejects(s.minter.write.setBaseClock([1n, Number(now), 0], as(gov)), /BadParams/);
    await assert.rejects(s.minter.write.setBaseClock([1n, Number(now + 7200n), PER_DAY], as(gov)), /BadParams/); // Base cannot be there yet
    // scheduled with Base's head at scheduling time, executed three days later: Base's real head then is accepted
    const scheduled = { block: 40_000_000n, time: now };
    await networkHelpers.time.increase(3 * DAY);
    await s.minter.write.setBaseClock([scheduled.block, Number(scheduled.time), PER_DAY], as(gov));
    assert.equal(await s.minter.read.lastBaseBlock(), scheduled.block); // a round sent ahead before is forgotten
    const headNow = scheduled.block + 3n * BigInt(PER_DAY);
    await s.minter.write.mirror([[addr(alice)], [STAKE], headNow], as(mirrorer));
    // and an import never moves the clock (v2's last round may be days old: it is no measure of where Base is)
    const m = { joined: true, held: false, dormant: false, step: 1, votesSinceStep: 0, stepAt: 0, lastActive: 0, xpVotes: 0, xpAdopted: 0, rewardDay: 0, rewardMilli: 0 };
    await s.minter.write.importFromV2([[addr(bob)], [m], [0n], [0n], headNow + 1n], as(gov));
    assert.equal(await s.minter.read.baseAnchorBlock(), scheduled.block);
  });

  it('v3: the brake as the app and the gateway sign and submit it (src/components/dao/signedActions.ts)', async () => {
    const s = await deployV3();
    const message = { on: true, chain: chainId, nonce: await s.minter.read.nonces([addr(steward)]), deadline: await until() };
    const sig = await steward.signTypedData(daoTypedData('brake', s.minter.address, message));
    assert.equal(DAO_ACTIONS.brake.fn, 'brake');
    await s.minter.write.brake(daoCallArgs('brake', message, sig), as(relayer));
    assert.equal(await s.minter.read.braked(), true);
  });

  it('v3: an unstake bigger than the Voice left becomes a debt, paid from the next Voice', async () => {
    const s = await deployV3();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    const id = await open(s, carol); // the deposit (9.69) is burned while in review, minted back on verify
    await s.board.write.propose([4, 0, 'Another', 'Body.', ''], as(carol)); // 9.69 burned again
    await s.minter.write.mirror([[addr(carol)], [0n], 2n], as(mirrorer));
    assert.equal(await s.voice.read.balanceOf([addr(carol)]), 0n);
    assert.equal(await s.minter.read.debt([addr(carol)]), DEPOSIT);
    assert.equal(await s.minter.read.mirroredTotal(), 0n);
    await s.board.write.withdraw([id + 1n], as(carol)); // the deposit comes back through the minter: it pays the debt
    assert.equal(await s.minter.read.debt([addr(carol)]), 0n);
  });
});

describe('F4-02: every first vote moves the 90-day clock; no sweep with nothing to vote on', () => {
  async function authorVotesOwn(s: Live) {
    await join(s, alice);
    await s.minter.write.mirror([[addr(alice)], [STAKE], 1n], as(mirrorer));
    await networkHelpers.time.increase(85 * DAY);
    const id = await open(s, alice);
    await s.board.write.vote([id, Choice.For], as(alice));
    await networkHelpers.time.increase(6 * DAY);
  }

  it('live (as found): a wallet that voted on its own proposal 6 days ago is swept', async () => {
    const s = await deployLive();
    await authorVotesOwn(s);
    await s.minter.write.sweep([addr(alice)], as(eve));
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), STAKE); // the 3.69 earned is burned
  });

  it('v3/v6: the same wallet is not dormant; its own vote earns nothing and counts nothing toward the ladder', async () => {
    const s = await deployV3();
    await authorVotesOwn(s);
    await assert.rejects(s.minter.write.sweep([addr(alice)], as(eve)), /NotDormantYet/);
    assert.equal(await s.voice.read.balanceOf([addr(alice)]), STAKE + WELCOME);
    const m = await s.minter.read.members([addr(alice)]);
    assert.equal(m[4], 0); // votesSinceStep
    assert.equal(m[7], 0); // xpVotes
    await assert.rejects(s.minter.write.touch([addr(alice)], as(eve)), /NotBoard/);
  });

  // a contract that is not the board the minter should know: every hook reverts, the vote still counts
  const boardOf = (s: Awaited<ReturnType<typeof deployV3>>, right: boolean) =>
    s.minter.write.setRoles([addr(mirrorer), right ? s.board.address : s.voice.address, addr(steward)], as(gov));

  for (const again of [Choice.For, Choice.Against]) {
    it(`v6: a vote whose hook failed is counted when cast again (${again === Choice.For ? 'the same choice' : 'another choice'}), and paid once`, async () => {
      const s = await deployV3();
      await join(s, bob);
      await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
      await networkHelpers.time.increase(DAY);
      const id = await open(s, carol);
      const paid = async () => s.voice.read.balanceOf([addr(bob)]);
      const start = await paid();
      await boardOf(s, false);
      await s.board.write.vote([id, Choice.For], as(bob));
      await s.board.write.vote([id, Choice.For], as(bob)); // still failing: still open to another try
      assert.equal(await paid(), start);
      await boardOf(s, true);
      await s.board.write.vote([id, again], as(bob));
      const after = await paid();
      assert.equal(after - start, parseEther('0.369'));
      assert.equal((await s.minter.read.members([addr(bob)]))[7], 1); // xpVotes
      await s.board.write.vote([id, again], as(bob)); // a call that succeeded is never repeated
      await s.board.write.vote([id, Choice.Abstain], as(bob));
      assert.equal(await paid(), after);
      const { people } = await s.board.read.get([id]);
      assert.deepEqual([people.forVotes, people.against, people.abstain], [0, 0, 1]); // one voter, one place in the tally
    });
  }

  it('v6: a node\'s vote whose hook failed moves its clock when cast again', async () => {
    const s = await deployV3({ nodes: [addr(frank)] });
    await join(s, frank);
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await networkHelpers.time.increase(DAY);
    const id = await open(s, carol);
    const active = async () => (await s.minter.read.members([addr(frank)]))[6]; // lastActive
    const joined = await active();
    await boardOf(s, false);
    await s.board.write.vote([id, Choice.For], as(frank));
    assert.equal(await active(), joined);
    await boardOf(s, true);
    await s.board.write.vote([id, Choice.For], as(frank));
    assert.ok(Number(await active()) > Number(joined));
    assert.equal((await s.board.read.get([id])).nodes.forVotes, 1);
  });

  it('live (as found): with no vote opened for 90 days, everyone can be swept', async () => {
    const s = await deployLive();
    await join(s, bob);
    await networkHelpers.time.increase(91 * DAY);
    await s.minter.write.sweep([addr(bob)], as(eve));
    assert.equal(await s.voice.read.balanceOf([addr(bob)]), 0n);
  });

  it('v3: no sweep while the board opened nothing since the wallet\'s last activity', async () => {
    const s = await deployV3();
    await join(s, bob);
    await assert.rejects(s.minter.write.sweep([addr(bob)], as(eve)), /NotDormantYet/);
    await networkHelpers.time.increase(91 * DAY);
    await assert.rejects(s.minter.write.sweep([addr(bob)], as(eve)), /NothingToVoteOn/);
  });

  // run-5 B8: after a quiet quarter the first vote to open made every wallet sweepable at once, before anyone could vote
  const quietThenOpen = async () => {
    const s = await deployV3();
    await join(s, bob);
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await networkHelpers.time.increase(91 * DAY);
    const id = await open(s, carol);
    const opened = Number((await s.board.read.get([id])).opened);
    return { s, id, opened };
  };

  it('v3: a vote that opens after a quiet quarter sweeps no one at once; 90 days after it opened, a wallet that let it pass is swept', async () => {
    const { s, opened } = await quietThenOpen();
    await assert.rejects(s.minter.write.sweep([addr(bob)], as(eve)), new RegExp(`NotDormantYet[^]*${opened + 90 * DAY}`));
    await networkHelpers.time.increaseTo(opened + 90 * DAY - 1);
    await assert.rejects(s.minter.simulate.sweep([addr(bob)], as(eve)), /NotDormantYet/);
    await networkHelpers.time.increaseTo(opened + 90 * DAY);
    await s.minter.write.sweep([addr(bob)], as(eve));
    assert.equal(await s.voice.read.balanceOf([addr(bob)]), 0n);
    assert.equal((await s.minter.read.members([addr(bob)]))[2], true); // dormant: the ladder closes
  });

  it('v3: a wallet that votes on it keeps its Voice, and its clock starts again', async () => {
    const { s, id, opened } = await quietThenOpen();
    await s.board.write.vote([id, Choice.For], as(bob));
    await networkHelpers.time.increaseTo(opened + 100 * DAY);
    await assert.rejects(s.minter.write.sweep([addr(bob)], as(eve)), /NothingToVoteOn/);
  });

  it('v3: on a busy board the 90 days count from the first vote missed, not from the last one opened', async () => {
    const s = await deployV3();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await open(s, carol); // before bob: not his to miss
    await networkHelpers.time.increase(DAY);
    await join(s, bob);
    await networkHelpers.time.increase(5 * DAY);
    const first = Number((await s.board.read.get([await open(s, carol)])).opened);
    for (let i = 0; i < 5; i++) { // a vote every 16 days or so, the last one days before the sweep
      await networkHelpers.time.increase(16 * DAY);
      await open(s, carol);
    }
    assert.equal(Number(await s.board.read.firstOpenedAfter([BigInt(first - 1)])), first);
    assert.ok(Number(await s.board.read.firstOpenedAfter([BigInt(first)])) > first); // strictly after
    assert.equal(await s.board.read.firstOpenedAfter([BigInt(await networkHelpers.time.latest())]), 0);
    await networkHelpers.time.increaseTo(first + 90 * DAY - 10);
    await assert.rejects(s.minter.write.sweep([addr(bob)], as(eve)), /NotDormantYet/); // 95 days after bob joined
    await networkHelpers.time.increaseTo(first + 90 * DAY);
    await s.minter.write.sweep([addr(bob)], as(eve));
    assert.equal(await s.voice.read.balanceOf([addr(bob)]), 0n);
  });

  // run-5 B8 (owner's decision, 22 Dec 2026): the board called the minter only for people's votes
  it('v6: a joined wallet listed as a node keeps its Voice while it votes; a node\'s vote earns nothing and counts nothing', async () => {
    const s = await deployV3({ nodes: [addr(frank), addr(dave)] });
    await join(s, frank);
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await networkHelpers.time.increase(DAY);
    await open(s, carol); // one it lets pass
    await networkHelpers.time.increase(84 * DAY);
    const id = await open(s, carol);
    await s.board.write.vote([id, Choice.For], as(frank));
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(s.minter.write.sweep([addr(frank)], as(eve)), /NotDormantYet/);
    assert.equal(await s.voice.read.balanceOf([addr(frank)]), WELCOME); // no 0.369 for the vote
    const m = await s.minter.read.members([addr(frank)]);
    assert.equal(m[4], 0); // votesSinceStep
    assert.equal(m[7], 0); // xpVotes
    // a node that never joined votes too; it holds no Voice, so there is nothing to reward or to burn
    const other = await open(s, carol);
    await s.board.write.vote([other, Choice.For], as(dave));
    assert.equal(await s.voice.read.balanceOf([addr(dave)]), 0n);
    assert.equal((await s.board.read.get([other])).nodes.forVotes, 1);
    // one that stops voting is swept like anyone else, and its next vote wakes it
    await networkHelpers.time.increase(91 * DAY);
    await s.minter.write.sweep([addr(frank)], as(eve));
    assert.equal(await s.voice.read.balanceOf([addr(frank)]), 0n);
    await s.board.write.vote([await open(s, carol), Choice.For], as(frank));
    assert.equal((await s.minter.read.members([addr(frank)]))[2], false);
  });

  it('v3: a minter with no board, or a broken board, sweeps no one', async () => {
    const voice = await viem.deployContract('Voice369', [addr(gov)]);
    const minter = await viem.deployContract('VoiceMinterV3', [voice.address, addr(gov), addr(steward), addr(mirrorer), parseEther('369000'), parseEther('1000000'), parseEther('1000000'), 10n]);
    await voice.write.setRoles([minter.address, true, true], as(gov));
    const s = { voice, minter, board: null } as unknown as Live;
    await join(s, bob);
    await networkHelpers.time.increase(91 * DAY);
    await assert.rejects(minter.write.sweep([addr(bob)], as(eve)), /NothingToVoteOn/);
    await minter.write.setRoles([addr(mirrorer), voice.address, addr(steward)], as(gov)); // a "board" with no such function
    await assert.rejects(minter.write.sweep([addr(bob)], as(eve)), /NothingToVoteOn/);
    assert.equal(getAddress(await minter.read.steward()), getAddress(addr(steward))); // and steward() falls back
  });
});

describe('KernelBoardV6: only well-formed UTF-8 is text, so the length limits count what a reader sees', () => {
  it('v6: every malformed form is refused; the edges of each valid range fit', async () => {
    const s = await deployV3();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await networkHelpers.time.increase(DAY);
    const args = (body: string) => [4, 0, 'Title', body, ''] as const;
    // the body is 'z' repeated; its first bytes are then replaced in the calldata
    const raw = (hex: string) => encodeFunctionData({ abi: s.board.abi, functionName: 'propose', args: args('z'.repeat(hex.length / 2)) })
      .replace('7a'.repeat(hex.length / 2), hex) as `0x${string}`;
    const from = { to: s.board.address, gas: 5_000_000n };
    const bad = ['80', '61' + '80'.repeat(3), 'c0af', 'c1bf', 'c3', 'c328', 'e08080', 'e282', 'eda080', 'edbfbf', 'f0808080', 'f08080', 'f4908080', 'f5808080', 'ff', '7f', '00'];
    for (const hex of bad) await assert.rejects(carol.sendTransaction({ ...from, data: raw(hex) }), /BadText/, hex);
    const edges = ['\u0080', '\u07ff', '\u0800', '\ud7ff', '\ue000', '\uffff', '\u{10000}', '\u{10ffff}', 'a\nb'].join('');
    const hash = await s.board.write.propose(args(edges + '😀'.repeat(20)), as(carol));
    assert.ok(hash);
  });
});

describe('C6: a vote reads node listings as they stood when it opened', () => {
  it('live (as found): listing a person as a node mid-vote moves their vote out of the people\'s tally', async () => {
    const s = await deployLive();
    await s.minter.write.mirror([[addr(carol), addr(dave)], [parseEther('100'), STAKE], 1n], as(mirrorer));
    const id = await open(s, carol);
    await s.board.write.setNode([addr(dave), true], as(steward));
    await s.board.write.vote([id, Choice.Against], as(dave));
    const v = await s.board.read.get([id]);
    assert.equal(v.people.against, 0);
    assert.equal(v.nodes.against, 1);
  });

  it('v6: the same vote stays with people; a node unlisted mid-vote still votes as a node', async () => {
    const s = await deployV3({ nodes: [addr(frank)] });
    await s.minter.write.mirror([[addr(carol), addr(dave), addr(frank)], [parseEther('100'), STAKE, STAKE], 1n], as(mirrorer));
    const id = await open(s, carol);
    await s.board.write.setNode([addr(dave), true], as(steward));
    await s.board.write.setNode([addr(frank), false], as(steward));
    await s.board.write.vote([id, Choice.Against], as(dave));
    await s.board.write.vote([id, Choice.For], as(frank));
    const v = await s.board.read.get([id]);
    assert.equal(v.people.against, 1);
    assert.equal(v.nodes.forVotes, 1);
    assert.equal(v.people.forVotes, 0);
    assert.equal(await s.board.read.isNode([addr(dave)]), true);
    // a vote opened after the change reads the new listing
    const later = await open(s, carol);
    await s.board.write.vote([later, Choice.For], as(dave));
    assert.equal((await s.board.read.get([later])).nodes.forVotes, 1);
    await assert.rejects(s.board.write.setNode([addr(dave), true], as(eve)), /NotSteward/);
    await assert.rejects(s.board.write.setNode(['0x0000000000000000000000000000000000000000', true], as(steward)), /ZeroAddress/);
  });
});

describe('CN4: joining is bounded', () => {
  it('live (as found): any sender joins any number of fresh keys in one day', async () => {
    const s = await deployLive();
    for (const w of W.slice(12, 18)) await join(s, w, eve);
    assert.equal(await s.voice.read.totalSupply(), WELCOME * 6n);
  });

  it('v3: only the join relayer submits joins, at most joinsPerDay a day', async () => {
    const s = await deployV3({ joins: 3n });
    await assert.rejects(s.minter.write.setJoinRules([addr(relayer), 3n], as(eve)), NOT_ADMIN);
    await s.minter.write.setJoinRules([addr(relayer), 3n], as(gov));
    await assert.rejects(join(s, W[12], eve), /NotRelayer/);
    for (const w of W.slice(12, 15)) await join(s, w);
    await assert.rejects(join(s, W[15]), /JoinsToday/);
    await networkHelpers.time.increase(DAY);
    await join(s, W[15]);
    await assert.rejects(join(s, W[15]), /AlreadyJoined/);
    assert.equal(await s.voice.read.totalSupply(), WELCOME * 4n);
  });

  it('v3: the join budget still bounds joins in all', async () => {
    const s = await deployV3();
    await s.minter.write.setBudgets([WELCOME, parseEther('36900'), parseEther('369000'), parseEther('3690'), parseEther('369000')], as(gov));
    await join(s, alice);
    await assert.rejects(join(s, bob), /JoinBudgetSpent/);
  });
});

describe('VoiceMinterV3: what v2 already did still works', () => {
  it('the ladder, the hold, the daily reward cap and the adoption reward', async () => {
    const s = await deployV3();
    await s.minter.write.mirror([[addr(carol)], [parseEther('100')], 1n], as(mirrorer));
    await join(s, alice);
    const sign = async (type: 'Step') => {
      const account = addr(alice); const nonce = await s.minter.read.nonces([account]); const deadline = await until();
      const sig = await alice.signTypedData({ domain: domain(s.minter.address), primaryType: type, types: { [type]: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, message: { account, chain: chainId, nonce, deadline } } as never);
      return [account, chainId, nonce, deadline, sig] as const;
    };
    await assert.rejects(s.minter.write.claimStep(await sign('Step'), as(relayer)), /NeedVotes/);
    const ids = [await open(s, carol), await open(s, carol), await open(s, carol)];
    for (const id of ids) await s.board.write.vote([id, Choice.For], as(alice));
    await assert.rejects(s.minter.write.claimStep(await sign('Step'), as(relayer)), /TooSoon/);
    await networkHelpers.time.increase(7 * DAY);
    const h = await stewardSigned(s, 'Hold', { account: addr(alice), held: true });
    await s.minter.write.hold([addr(alice), true, chainId, h.nonce, h.deadline, h.sig], as(relayer));
    await assert.rejects(s.minter.write.claimStep(await sign('Step'), as(relayer)), /OnHold/);
    const r = await stewardSigned(s, 'Hold', { account: addr(alice), held: false });
    await s.minter.write.hold([addr(alice), false, chainId, r.nonce, r.deadline, r.sig], as(relayer));
    await s.minter.write.claimStep(await sign('Step'), as(relayer));
    const next = await s.minter.read.nextStep([addr(alice)]);
    assert.equal(next[0], 3);
    assert.deepEqual(await s.minter.read.nextStep([addr(bob)]), [0, 0n, 0n, 0n]);
    // ten first votes in a day: the reward stops at 3.69, the votes still count
    const before = (await s.voice.read.balanceOf([addr(bob)])) as bigint;
    await s.minter.write.mirror([[addr(bob)], [STAKE], 2n], as(mirrorer));
    for (let i = 0; i < 11; i++) await s.board.write.vote([await open(s, carol), Choice.For], as(bob));
    assert.equal((await s.voice.read.balanceOf([addr(bob)])) - before - STAKE, parseEther('3.69'));
    // an adopted proposal pays its author 36.9 once
    const id = await open(s, carol);
    await s.board.write.vote([id, Choice.For], as(alice));
    await networkHelpers.time.increase(4 * DAY);
    const c0 = await s.voice.read.balanceOf([addr(carol)]);
    await s.board.write.claimAdopted([id], as(eve));
    assert.equal((await s.voice.read.balanceOf([addr(carol)])) - c0, parseEther('36.9'));
    await assert.rejects(s.minter.write.rewardAdopted([addr(carol)], as(eve)), /NotBoard/);
    await assert.rejects(s.minter.write.rewardVote([addr(carol)], as(eve)), /NotBoard/);
    await assert.rejects(s.minter.write.refund([addr(carol), 1n], as(eve)), /NotBoard/);
  });

  it('a dormant wallet cannot claim a step until it votes again; the ladder ends after step 3; budgets run out quietly', async () => {
    const s = await deployV3();
    await s.minter.write.mirror([[addr(carol), addr(alice)], [parseEther('100'), STAKE], 1n], as(mirrorer));
    await join(s, alice);
    await open(s, carol); // the vote alice lets pass
    await networkHelpers.time.increase(91 * DAY);
    await s.minter.write.sweep([addr(alice)], as(eve));
    const first = await open(s, carol);
    const sign = async () => {
      const account = addr(alice); const nonce = await s.minter.read.nonces([account]); const deadline = await until();
      const sig = await alice.signTypedData({ domain: domain(s.minter.address), primaryType: 'Step', types: { Step: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, message: { account, chain: chainId, nonce, deadline } });
      return [account, chainId, nonce, deadline, sig] as const;
    };
    await assert.rejects(s.minter.write.claimStep(await sign(), as(relayer)), /Dormant/);
    await s.board.write.vote([first, Choice.For], as(alice)); // a vote wakes it (stake-backed Voice was never swept)
    for (let i = 0; i < 2; i++) await s.board.write.vote([await open(s, carol), Choice.For], as(alice));
    await s.minter.write.claimStep(await sign(), as(relayer));
    for (let i = 0; i < 3; i++) await s.board.write.vote([await open(s, carol), Choice.For], as(alice));
    await networkHelpers.time.increase(7 * DAY);
    await s.minter.write.claimStep(await sign(), as(relayer));
    await assert.rejects(s.minter.write.claimStep(await sign(), as(relayer)), /LadderDone/);
    await assert.rejects(s.minter.write.claimStep(await (async () => {
      const account = addr(bob); const nonce = await s.minter.read.nonces([account]); const deadline = await until();
      const sig = await bob.signTypedData({ domain: domain(s.minter.address), primaryType: 'Step', types: { Step: [{ name: 'account', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, message: { account, chain: chainId, nonce, deadline } });
      return [account, chainId, nonce, deadline, sig] as const;
    })(), as(relayer)), /NotJoined/);
    // budgets that run out pay 0, never revert the vote
    await s.minter.write.setBudgets([parseEther('369000'), 0n, parseEther('369000'), 0n, 0n], as(gov));
    const id = await open(s, carol);
    await s.board.write.vote([id, Choice.For], as(bob)).catch(() => undefined);
    await s.board.write.vote([id, Choice.For], as(alice));
    await networkHelpers.time.increase(4 * DAY);
    const c0 = (await s.voice.read.balanceOf([addr(carol)])) as bigint;
    // v6: a claim the minter pays nothing for is refused and stays open (v4/v5 marked it paid)
    await assert.rejects(s.board.write.claimAdopted([id], as(eve)), /NothingPaid/);
    assert.equal(await s.voice.read.balanceOf([addr(carol)]), c0);
    await s.minter.write.setBudgets([parseEther('369000'), parseEther('36.9'), parseEther('369000'), 0n, 0n], as(gov));
    await s.board.write.claimAdopted([id], as(eve));
    assert.equal(await s.voice.read.balanceOf([addr(carol)]), c0 + parseEther('36.9'));
    await assert.rejects(s.board.write.claimAdopted([id], as(eve)), /AlreadyRewarded/);
  });

  it('live (as found, Slither triage): v5 marks an adoption reward paid when the minter paid nothing', async () => {
    const s = await deployLive();
    await s.minter.write.setBudgets([parseEther('369000'), 0n, parseEther('369000'), parseEther('3690'), parseEther('369000')], as(gov));
    await s.minter.write.mirror([[addr(carol), addr(alice)], [parseEther('100'), STAKE], 1n], as(mirrorer));
    const id = await open(s, carol);
    await s.board.write.vote([id, Choice.For], as(alice));
    await networkHelpers.time.increase(4 * DAY);
    await s.board.write.claimAdopted([id], as(eve)); // pays 0
    await s.minter.write.setBudgets([parseEther('369000'), parseEther('36.9'), parseEther('369000'), parseEther('3690'), parseEther('369000')], as(gov));
    await assert.rejects(s.board.write.claimAdopted([id], as(eve)), /AlreadyRewarded/); // the reward is lost
  });

  it('the one-time import from v2: full member state, the total mirrored, the clock restarted, then sealed', async () => {
    const s = await deployV3();
    const now = BigInt(await networkHelpers.time.latest());
    const m = { joined: true, held: false, dormant: true, step: 2, votesSinceStep: 2, stepAt: Number(now - 100n), lastActive: Number(now - 80n * 86_400n), xpVotes: 9, xpAdopted: 1, rewardDay: 0, rewardMilli: 0 };
    await assert.rejects(s.minter.write.importFromV2([[addr(alice)], [m], [STAKE], [0n], 7n], as(eve)), NOT_ADMIN);
    await assert.rejects(s.minter.write.importFromV2([[addr(alice)], [m], [STAKE, 1n], [0n], 7n], as(gov)), /LengthMismatch/);
    await s.minter.write.importFromV2([[addr(alice), addr(bob)], [m, m], [STAKE, parseEther('5')], [0n, parseEther('1')], 7n], as(gov));
    await s.minter.write.importFromV2([[addr(alice)], [m], [STAKE], [0n], 6n], as(gov)); // twice: counted once
    assert.equal(await s.minter.read.mirroredTotal(), STAKE + parseEther('5'));
    assert.equal(await s.minter.read.lastBaseBlock(), 7n);
    const got = await s.minter.read.members([addr(alice)]);
    assert.equal(got[3], 2); // step
    assert.equal(got[4], 2); // votes toward the next
    assert.equal(got[2], true); // a wallet v2 swept stays swept (its ladder reopens when it votes); only the clock restarts
    assert.equal(BigInt(got[6]) > now, true); // lastActive = the import
    assert.equal(await s.minter.read.debt([addr(bob)]), parseEther('1'));
    await assert.rejects(join(s, alice), /AlreadyJoined/); // an imported member cannot take a second welcome
    await assert.rejects(s.minter.write.sealImport(as(eve)), NOT_ADMIN);
    await s.minter.write.sealImport(as(gov));
    await assert.rejects(s.minter.write.importFromV2([[addr(carol)], [m], [0n], [0n], 8n], as(gov)), /ImportSealedAlready/);
    // an imported stake that falls: the total never underflows
    await s.minter.write.mirror([[addr(alice)], [0n], 8n], as(mirrorer));
    assert.equal(await s.minter.read.mirroredTotal(), parseEther('5'));
  });

  it('an interrupted import goes on from what v3 holds: only missing or changed rows are sent again (switch-dao-v3 import)', async () => {
    const s = await deployV3();
    const row = (w: any, step: number, stake: bigint): ImportRow => ({
      a: addr(w), m: [true, false, false, step, 1, 1000, 5, 2, 0, 0, 0], mirrored: stake, debt: 0n,
    });
    const rows = [row(alice, 1, STAKE), row(bob, 2, 0n), row(carol, 1, parseEther('3')), row(dave, 3, 0n), row(frank, 1, 0n)];
    const v3 = {
      member: async (a: Address) => [...(await s.minter.read.members([a]) as readonly unknown[])],
      mirrored: (a: Address) => s.minter.read.mirrored([a]) as Promise<bigint>,
      debt: (a: Address) => s.minter.read.debt([a]) as Promise<bigint>,
    };
    const struct = (m: readonly unknown[]) => ({ joined: m[0], held: m[1], dormant: m[2], step: m[3], votesSinceStep: m[4], stepAt: m[5], lastActive: m[6], xpVotes: m[7], xpAdopted: m[8], rewardDay: m[9], rewardMilli: m[10] });
    const send = (part: ImportRow[]) => s.minter.write.importFromV2([part.map((r) => r.a), part.map((r) => struct(r.m)), part.map((r) => r.mirrored), part.map((r) => r.debt), 7n], as(gov));
    // first run: batches of 2; it stops after the first batch landed
    const first = importBatches(await rowsToImport(rows, v3), 2);
    assert.equal(first.length, 3);
    await send(first[0]!);
    // meanwhile one row not yet imported changed on v2, and the row set shifted (a new row up front): offsets would now
    // name other slices; the plan is read from the chain instead
    rows[3] = row(dave, 3, parseEther('1'));
    rows.unshift(row(eve, 1, 0n));
    const second = await rowsToImport(rows, v3);
    assert.deepEqual(second.map((r) => r.a), [addr(eve), addr(carol), addr(dave), addr(frank)]);
    for (const part of importBatches(second, 2)) await send(part);
    assert.deepEqual(await rowsToImport(rows, v3), []);
    assert.equal(await s.minter.read.mirroredTotal(), STAKE + parseEther('3') + parseEther('1'));
    // an imported row that v2 changed before the seal is planned again (absolute values: sending it twice is harmless)
    rows[1] = row(alice, 2, STAKE);
    assert.deepEqual((await rowsToImport(rows, v3)).map((r) => r.a), [addr(alice)]);
  });

  it('admin setters check their inputs and say what changed', async () => {
    const s = await deployV3();
    const z = '0x0000000000000000000000000000000000000000';
    await assert.rejects(viem.deployContract('VoiceMinterV3', [s.voice.address, addr(gov), addr(steward), z, 0n, 0n, 0n, 0n]), /BadParams/);
    await assert.rejects(s.minter.write.setRoles([z, s.board.address, addr(steward)], as(gov)), /BadParams/);
    await assert.rejects(s.minter.write.setRoles([addr(mirrorer), s.board.address, addr(steward)], as(eve)), NOT_ADMIN);
    await assert.rejects(s.minter.write.setAmounts([parseEther('101'), 0n, 0n, 0n, 0n, 0n], as(gov)), /BadParams/);
    await assert.rejects(s.minter.write.setAmounts([0n, 0n, 0n, 0n, 0n, 0n], as(eve)), NOT_ADMIN);
    // the day's count is in thousandths: a finer vote reward would be paid but not counted
    await assert.rejects(s.minter.write.setAmounts([0n, 0n, 0n, 10n ** 15n + 1n, parseEther('3.69'), 0n], as(gov)), /BadParams/);
    await assert.rejects(s.minter.write.setAmounts([0n, 0n, 0n, parseEther('101'), parseEther('101'), 0n], as(gov)), /BadParams/);
    await assert.rejects(s.minter.write.setRoles([addr(mirrorer), addr(eve), addr(steward)], as(gov)), /BadParams/); // no code there
    await assert.rejects(s.minter.write.setAmounts([0n, 0n, 0n, 10n ** 15n - 1n, parseEther('3.69'), 0n], as(gov)), /BadParams/);
    await s.minter.write.setAmounts([WELCOME, parseEther('6.9'), parseEther('9.69'), parseEther('0.369'), parseEther('3.69'), parseEther('36.9')], as(gov));
    await assert.rejects(s.minter.write.setBudgets([0n, 0n, 0n, 0n, 0n], as(eve)), NOT_ADMIN);
    await assert.rejects(s.minter.write.setMirrorCaps([0n, 0n], as(eve)), NOT_ADMIN);
    await s.minter.write.setMirrorCaps([1n, 1n], as(gov));
    for (const e of ['RolesSet', 'AmountsSet', 'MirrorCapsSet', 'JoinRulesSet', 'AdminSet']) {
      assert.ok((await (s.minter.getEvents as any)[e]({}, { fromBlock: 0n })).length >= 1, e);
    }
  });
});

describe('ADV #395: a steward named by governance cannot be blocked by the sitting steward', () => {
  it('live (as found): v5\'s steward overwrites the replacement governance named', async () => {
    const s = await deployLive();
    await s.board.write.proposeSteward([addr(alice)], as(gov));
    await s.board.write.proposeSteward([addr(steward)], as(steward));
    await assert.rejects(s.board.write.acceptStewardship(as(alice)), /NotSteward/);
  });

  it('v6: the overwrite is refused until the named steward accepts or governance names another', async () => {
    const s = await deployV3();
    await s.board.write.proposeSteward([addr(alice)], as(gov));
    await assert.rejects(s.board.write.proposeSteward([addr(steward)], as(steward)), /StewardNamedByGovernance/);
    assert.equal(getAddress(await s.board.read.pendingSteward()), getAddress(addr(alice)));
    await s.board.write.proposeSteward([addr(bob)], as(gov)); // governance changes its mind
    await assert.rejects(s.board.write.acceptStewardship(as(alice)), /NotSteward/);
    await assert.rejects(s.board.write.proposeSteward([addr(steward)], as(steward)), /StewardNamedByGovernance/);
    await s.board.write.acceptStewardship(as(bob));
    assert.equal(getAddress(await s.board.read.steward()), getAddress(addr(bob)));
    assert.equal(await s.board.read.pendingStewardByGovernance(), false);
  });

  it('v6: the steward\'s own two-step handover still works, and governance can replace its nominee', async () => {
    const s = await deployV3();
    await s.board.write.proposeSteward([addr(alice)], as(steward));
    await s.board.write.proposeSteward([addr(bob)], as(steward)); // its own nominee it may change
    await s.board.write.acceptStewardship(as(bob));
    await s.board.write.proposeSteward([addr(alice)], as(bob));
    await s.board.write.proposeSteward([addr(carol)], as(gov));
    await assert.rejects(s.board.write.acceptStewardship(as(alice)), /NotSteward/);
    await s.board.write.acceptStewardship(as(carol));
    await s.board.write.proposeSteward([addr(alice)], as(carol)); // the block ends with the handover
    await assert.rejects(s.board.write.proposeSteward([addr(eve)], as(eve)), /NotSteward/);
  });
});

/** Voice for many review deposits, straight from the token (the ways to earn it are tested above). */
const fund = async (s: Live, who: any) => {
  await s.voice.write.setRoles([addr(gov), true, false], as(gov));
  await s.voice.write.mint([addr(who), parseEther('369'), zeroHash], as(gov));
};
/** A call whose text holds raw bytes no UTF-8 encoder would write: `MARK` in the encoded call is replaced by them. */
const rawCall = (abi: any, functionName: string, args: (mark: string) => readonly unknown[], raw: Uint8Array) => {
  const mark = 'Q'.repeat(raw.length);
  const data = encodeFunctionData({ abi, functionName, args: args(mark) });
  const at = data.indexOf('51'.repeat(raw.length));
  assert.ok(at > 0);
  return `${data.slice(0, at)}${Buffer.from(raw).toString('hex')}${data.slice(at + raw.length * 2)}` as `0x${string}`;
};
const bytes = (...b: number[]) => Uint8Array.from(b);
/** 1 character and 9,000 lone continuation bytes: v4 and v5 count it as 1 character. */
const HIDDEN_BYTES = Uint8Array.from({ length: 9_001 }, (_, i) => (i === 0 ? 0x61 : 0x80));

describe('ADV #419: the board refuses malformed UTF-8', () => {
  const proposeBody = (board: any, raw: Uint8Array) => rawCall(board.abi, 'propose', (m) => [4, 0, 'Title', m, ''], raw);

  it('live (as found): 9,001 bytes of invalid UTF-8 pass v5\'s 2,048-character limit', async () => {
    const s = await deployLive();
    await fund(s, alice);
    await alice.sendTransaction({ to: s.board.address, data: proposeBody(s.board, HIDDEN_BYTES) });
    assert.equal(await s.board.read.count(), 1n);
  });

  it('v6: refuses it in the title, the body, the link and the reviewer\'s note, and every malformed form', async () => {
    const s = await deployV3();
    await fund(s, alice);
    const refused = (from: any, data: `0x${string}`, what: string) =>
      assert.rejects(from.sendTransaction({ to: s.board.address, data }), /BadText|0x5a2a093e/, what);
    await refused(alice, proposeBody(s.board, HIDDEN_BYTES), 'hidden bytes');
    const malformed: Record<string, Uint8Array> = {
      'a lone continuation byte': bytes(0x80), 'a continuation byte too many': bytes(0xc3, 0xa9, 0xa9),
      'an overlong 2-byte form': bytes(0xc0, 0x80), 'an overlong 2-byte form (c1)': bytes(0xc1, 0xbf),
      'an overlong 3-byte form': bytes(0xe0, 0x9f, 0xbf), 'an overlong 4-byte form': bytes(0xf0, 0x8f, 0xbf, 0xbf),
      'the first surrogate': bytes(0xed, 0xa0, 0x80), 'the last surrogate': bytes(0xed, 0xbf, 0xbf),
      'past U+10FFFF': bytes(0xf4, 0x90, 0x80, 0x80), 'a start byte past f4': bytes(0xf5, 0x80, 0x80, 0x80), 'ff': bytes(0xff),
      'cut after 1 of 2': bytes(0x61, 0xc3), 'cut after 2 of 3': bytes(0x61, 0xe2, 0x82), 'cut after 3 of 4': bytes(0x61, 0xf0, 0x9f, 0x98),
      'ASCII inside a 3-byte form': bytes(0xe2, 0x82, 0x41), 'ASCII inside a 4-byte form': bytes(0xf0, 0x9f, 0x98, 0x41),
    };
    for (const [what, raw] of Object.entries(malformed)) {
      await refused(alice, proposeBody(s.board, raw), what);
      await refused(alice, rawCall(s.board.abi, 'propose', (m) => [4, 0, m, 'Body', ''], raw), `${what}, title`);
      await refused(alice, rawCall(s.board.abi, 'propose', (m) => [4, 0, 'Title', 'Body', m], raw), `${what}, link`);
    }
    await s.board.write.propose([4, 0, 'Title', 'Body', ''], as(alice));
    const posted = Number((await s.board.read.get([0n])).posted);
    for (const f of ['verify', 'returnToAuthor', 'escalate']) {
      const args = (m: string) => (f === 'returnToAuthor' ? [0n, posted, VERDICT, m] : [0n, posted, f === 'verify' ? 4 : 0, VERDICT, m]);
      await refused(reviewer, rawCall(s.board.abi, f, args, HIDDEN_BYTES), `${f} note`);
    }
  });

  it('v6: every valid form still counts as one character, up to the limits', async () => {
    const s = await deployV3();
    await fund(s, alice);
    // the edges of each row of Unicode's table of well-formed sequences, and U+0085, which v5 accepts too
    const edges = '\u0080\u0085\u07ff\u0800\u0fff\u1000\ucfff\ud7ff\ue000\uffff\u{10000}\u{3ffff}\u{40000}\u{fffff}\u{100000}\u{10ffff}';
    const pad = (c: string, n: number) => edges + c.repeat(n - [...edges].length);
    await s.board.write.propose([4, 0, pad('я', 80), pad('😀', 2048), pad('漢', 200)], as(alice));
    const v = await s.board.read.get([0n]);
    assert.equal(v.title, pad('я', 80));
    assert.equal(v.body, pad('😀', 2048));
    assert.equal(v.link, pad('漢', 200));
    await assert.rejects(s.board.write.propose([4, 0, 'Title', '😀'.repeat(2049), ''], as(alice)), /TooLong/);
    await assert.rejects(s.board.write.propose([4, 0, 'я'.repeat(81), 'Body', ''], as(alice)), /TooLong/);
    await assert.rejects(s.board.write.propose([4, 0, 'Title', 'tab\there', ''], as(alice)), /BadText/);
    await assert.rejects(s.board.write.propose([4, 0, 'two\nlines', 'Body', ''], as(alice)), /BadText/);
    await assert.rejects(s.board.write.propose([4, 0, 'Title', 'del\u007f', ''], as(alice)), /BadText/);
    await s.board.write.propose([4, 0, 'Title', 'two\nlines', ''], as(alice));
  });

  it('v6: agrees with a strict UTF-8 decoder on 600 random byte strings', async () => {
    const s = await deployV3();
    await fund(s, alice);
    const publicClient = await viem.getPublicClient();
    // lead and continuation bytes at the edges of every range, so about half of the strings are well-formed
    const heads = [0x41, 0x7e, 0xc1, 0xc2, 0xdf, 0xe0, 0xe1, 0xed, 0xef, 0xf0, 0xf1, 0xf4, 0xf5];
    const tails = [0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0x41, 0xc2];
    let seed = 369;
    const next = (n: number) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return (seed >>> 8) % n; };
    let valid = 0;
    for (let i = 0; i < 600; i++) {
      const raw: number[] = [];
      for (let k = 1 + next(3); k > 0; k--) {
        const h = heads[next(heads.length)]!;
        raw.push(h);
        for (let m = h < 0x80 ? 0 : h < 0xe0 ? 1 : h < 0xf0 ? 2 : 3; m > 0; m--) raw.push(tails[next(12) < 11 ? next(6) : 6 + next(2)]!);
        if (next(12) === 0) raw.pop();
      }
      if (raw.length === 0) continue;
      let ok = true;
      try { new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw)); } catch { ok = false; }
      if (ok) valid++;
      const accepted = await publicClient.call({ account: addr(alice), to: s.board.address, data: proposeBody(s.board, Uint8Array.from(raw)) }).then(() => true, () => false);
      assert.equal(accepted, ok, Buffer.from(raw).toString('hex'));
    }
    assert.ok(valid > 100 && valid < 500, `${valid} of 600 well-formed`);
  });

  it('gas: the longest proposals stay well inside a 16,777,216-gas transaction', async () => {
    const publicClient = await viem.getPublicClient();
    for (const [what, make] of [['v5', deployLive], ['v6', deployV3]] as const) {
      const s = await make();
      await fund(s, alice);
      for (const [name, c] of [['2,048 ASCII', 'a'], ['2,048 Cyrillic', 'я'], ['2,048 emoji', '😀']] as const) {
        const hash = await s.board.write.propose([4, 0, c.repeat(80), c.repeat(2048), c.repeat(200)], as(alice));
        const { gasUsed } = await publicClient.waitForTransactionReceipt({ hash });
        console.log(`      ${what} propose, ${name}: ${gasUsed} gas`);
        assert.ok(gasUsed < 12_000_000n);
      }
    }
    // switch-dao-v3.ts deploys the board with a limit of 8,000,000 gas
    const s = await deployV3();
    const { gasUsed } = await publicClient.waitForTransactionReceipt({ hash: (await viem.sendDeploymentTransaction('KernelBoardV6', [s.voice.address, s.minter.address, addr(gov), addr(steward), addr(reviewer), ...PARAMS, Array.from({ length: 16 }, (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`))])).deploymentTransaction.hash });
    console.log(`      v6 deployment with 16 nodes: ${gasUsed} gas`);
    assert.ok(gasUsed < 8_000_000n);
  });
});

describe('ADV #190: page answers any limit', () => {
  const HUGE = 2n ** 256n - 1n;
  it('live (as found): v5 reverts on start + limit past uint256', async () => {
    const s = await deployLive();
    await fund(s, alice);
    for (const t of ['One', 'Two']) await s.board.write.propose([4, 0, t, 'Body', ''], as(alice));
    await assert.rejects(s.board.read.page([1n, HUGE]));
  });

  it('v6: a huge limit gives everything from start; an ordinary page is unchanged', async () => {
    const s = await deployV3();
    await fund(s, alice);
    for (const t of ['One', 'Two', 'Three']) await s.board.write.propose([4, 0, t, 'Body', ''], as(alice));
    const titles = async (start: bigint, limit: bigint) => (await s.board.read.page([start, limit])).map((v: any) => v.title);
    assert.deepEqual(await titles(1n, HUGE), ['Two', 'Three']);
    assert.deepEqual(await titles(0n, HUGE), ['One', 'Two', 'Three']);
    assert.deepEqual(await titles(0n, 2n), ['One', 'Two']);
    assert.deepEqual(await titles(1n, 2n), ['Two', 'Three']);
    assert.deepEqual(await titles(1n, 0n), []);
    assert.deepEqual(await titles(3n, HUGE), []);
    assert.deepEqual(await titles(HUGE, HUGE), []);
  });
});
