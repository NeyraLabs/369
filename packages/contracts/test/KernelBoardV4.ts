import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, parseEther, toHex, zeroAddress } from 'viem';

/** The board under test: v4 (deployed) by default, v5 with BOARD=KernelBoardV5 (the same suite must pass on both). */
const BOARD = (process.env.BOARD ?? 'KernelBoardV4') as 'KernelBoardV4';

const { viem, networkHelpers } = await network.create();
const [gov, steward, reviewer, alice, bob, carol, dave, node1, node2] = await viem.getWalletClients();
const HOUR = 3600;
const DAY = 86_400;
const DEPOSIT = parseEther('36.9');
const VERDICT = keccak256(toHex('verdict'));
enum Choice { None, For, Against, Abstain }
enum Status { Review, Returned, Escalated, Refused, Open, Adopted, NotAdopted, Withdrawn }
enum Track { Protocol, Tokenomics, Safety, Airdrops, Product, Community }
enum Tier { Quick, Medium, Major }

type Wallet = typeof alice;
const as = (w: Wallet) => ({ account: w!.account });
const addr = (w: Wallet) => w!.account.address;

async function deploy({ quorums = [3, 6, 9] as [number, number, number], deposit = DEPOSIT, nodes = [] as `0x${string}`[] } = {}) {
  const voice = await viem.deployContract('Voice369', [addr(gov)]);
  const minter = await viem.deployContract('VoiceMinter', [voice.address, addr(gov), addr(gov), parseEther('369000')]);
  const board = await viem.deployContract(BOARD, [
    voice.address, zeroAddress, addr(gov), addr(steward), addr(reviewer), [3 * DAY, 6 * DAY, 9 * DAY], quorums, DAY, DAY, deposit, 369, nodes,
  ]);
  await voice.write.setRoles([minter.address, true, true], as(gov));
  await voice.write.setRoles([board.address, true, true], as(gov));
  await minter.write.setRoles([addr(gov), board.address], as(gov));
  const people = [alice, bob, carol, dave, node1, node2];
  await minter.write.mirror([people.map(addr), people.map(() => parseEther('1000')), 1n], as(gov));
  const start = await voice.read.totalSupply();
  // Deposits are burned, not escrowed: what "the board holds" (and what a confirmed refusal keeps) is the Voice burned
  // and not yet minted back. Rewards are off here, so supply moves only with deposits.
  const burned = async (): Promise<bigint> => start - (await voice.read.totalSupply());
  const token = {
    read: {
      balanceOf: async ([a]: readonly [`0x${string}`]): Promise<bigint> =>
        (a === board.address || a === addr(gov) ? burned() : voice.read.balanceOf([a])),
    },
  };
  return { voice, minter, board, token };
}
type Setup = Awaited<ReturnType<typeof deploy>>;

async function propose({ board }: Setup, who: Wallet, track = Track.Product, tier = Tier.Quick, title = 'Send any Note for signature') {
  await board.write.propose([track, tier, title, 'One button in the Note menu opens Sign with the Note attached.', ''], as(who));
  return (await board.read.count()) - 1n;
}

/** The version under review (`posted`), which every reviewer action names. */
async function at({ board }: Setup, id: bigint): Promise<number> {
  return Number((await board.read.get([id])).posted);
}

async function votes(board: Setup['board'], id: bigint, list: [Wallet, Choice][]) {
  for (const [w, c] of list) await board.write.vote([id, c], as(w));
}

describe('KernelBoardV4', () => {
  it('holds a new proposal in review with its deposit, and nobody can vote on it yet', async () => {
    const s = await deploy();
    const before = await s.token.read.balanceOf([addr(alice)]);
    const id = await propose(s, alice);
    assert.equal(await s.board.read.status([id]), Status.Review);
    assert.equal(before - (await s.token.read.balanceOf([addr(alice)])), DEPOSIT);
    assert.equal(await s.token.read.balanceOf([s.board.address]), DEPOSIT);
    await assert.rejects(s.board.write.vote([id, Choice.For], as(bob)), /WrongStage/);
  });

  it('refuses a clock shorter than the track allows', async () => {
    const s = await deploy();
    await assert.rejects(s.board.write.propose([Track.Tokenomics, Tier.Medium, 'Emission', 'Body', ''], as(alice)), /BadTier/);
    await assert.rejects(s.board.write.propose([Track.Airdrops, Tier.Quick, 'Wave', 'Body', ''], as(alice)), /BadTier/);
    await assert.rejects(s.board.write.propose([6, Tier.Major, 'x', 'y', ''], as(alice)), /BadTrack/);
    await s.board.write.propose([Track.Product, Tier.Major, 'Longer is fine', 'Body', ''], as(alice));
  });

  it('only the reviewer moves a proposal out of review; verify opens the vote and returns the deposit', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    const held = await s.token.read.balanceOf([addr(alice)]);
    await assert.rejects(s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(bob)), /NotReviewer/);
    await assert.rejects(s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(steward)), /NotReviewer/);
    await s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(reviewer));
    const v = await s.board.read.get([id]);
    assert.equal(v.status, Status.Open);
    assert.equal(v.verdictHash, VERDICT);
    assert.equal(Number(v.closes) - Number(v.opened), 3 * DAY);
    assert.equal((await s.token.read.balanceOf([addr(alice)])) - held, DEPOSIT);
    await assert.rejects(s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(reviewer)), /WrongStage/);
  });

  it('lets the reviewer move a proposal to a stricter track, raising its clock, but never to a looser one', async () => {
    const s = await deploy();
    const id = await propose(s, alice, Track.Product, Tier.Quick, 'Lower the storage fee');
    await s.board.write.verify([id, await at(s, id), Track.Tokenomics, VERDICT, 'note'], as(reviewer));
    const v = await s.board.read.get([id]);
    assert.equal(v.track, Track.Tokenomics);
    assert.equal(v.tier, Tier.Major);
    assert.equal(Number(v.closes) - Number(v.opened), 9 * DAY);
    const id2 = await propose(s, bob, Track.Safety, Tier.Major);
    await assert.rejects(s.board.write.verify([id2, await at(s, id2), Track.Product, VERDICT, 'note'], as(reviewer)), /BadTrack/);
  });

  it('returns a fixable proposal with its deposit and no strike; the author edits and resubmits', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await s.board.write.returnToAuthor([id, await at(s, id), VERDICT, 'note'], as(reviewer));
    assert.equal(await s.board.read.status([id]), Status.Returned);
    assert.equal(await s.token.read.balanceOf([s.board.address]), 0n);
    assert.equal(await s.board.read.strikesOf([addr(alice)]), 0n);
    await assert.rejects(s.board.write.resubmit([id, Tier.Quick, 'Edited', 'Better body', ''], as(bob)), /NotAuthor/);
    await networkHelpers.time.increase(DAY);
    await s.board.write.resubmit([id, Tier.Quick, 'Edited', 'Better body', 'https://example.org/spec'], as(alice));
    const v = await s.board.read.get([id]);
    assert.equal(v.status, Status.Review);
    assert.equal(v.title, 'Edited');
    assert.equal(await s.token.read.balanceOf([s.board.address]), DEPOSIT);
  });

  it('sends a refusal to the steward; the AI alone never strikes or keeps a deposit', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await s.board.write.escalate([id, await at(s, id), 2, VERDICT, 'note'], as(reviewer));
    assert.equal(await s.board.read.status([id]), Status.Escalated);
    assert.equal(await s.board.read.strikesOf([addr(alice)]), 0n);
    assert.equal(await s.token.read.balanceOf([s.board.address]), DEPOSIT);
    await assert.rejects(s.board.write.confirmRefusal([id, 2], as(reviewer)), /NotSteward/);
    await assert.rejects(s.board.write.withdraw([id], as(alice)), /WrongStage/);
  });

  it('a confirmed refusal is a strike and sends the deposit to governance; the steward can also open the vote instead', async () => {
    const s = await deploy();
    const a = await propose(s, alice);
    await s.board.write.escalate([a, await at(s, a), 1, VERDICT, 'note'], as(reviewer));
    await s.board.write.confirmRefusal([a, 1], as(steward));
    assert.equal(await s.board.read.status([a]), Status.Refused);
    assert.equal(await s.board.read.strikesOf([addr(alice)]), 1n);
    assert.equal(await s.token.read.balanceOf([addr(gov)]), DEPOSIT);

    const b = await propose(s, bob);
    const held = await s.token.read.balanceOf([addr(bob)]);
    await s.board.write.escalate([b, await at(s, b), 0, VERDICT, 'note'], as(reviewer));
    await s.board.write.stewardOpen([b], as(steward));
    assert.equal(await s.board.read.status([b]), Status.Open);
    assert.equal((await s.token.read.balanceOf([addr(bob)])) - held, DEPOSIT);
  });

  it('pauses posting for 7 days at two strikes and 30 at three, never voting; strikes expire after 90 days', async () => {
    const s = await deploy();
    const refuse = async () => {
      const id = await propose(s, alice);
      await s.board.write.escalate([id, await at(s, id), 1, VERDICT, 'note'], as(reviewer));
      await s.board.write.confirmRefusal([id, 1], as(steward));
    };
    await refuse();
    await networkHelpers.time.increase(DAY);
    await refuse();
    await assert.rejects(s.board.write.propose([Track.Product, Tier.Quick, 't', 'b', ''], as(alice)), /Paused/);
    // voting still works for a paused author
    const open = await propose(s, bob);
    await s.board.write.verify([open, await at(s, open), Track.Product, VERDICT, 'note'], as(reviewer));
    await s.board.write.vote([open, Choice.For], as(alice));
    await networkHelpers.time.increase(7 * DAY);
    await refuse();
    const until = await s.board.read.pausedUntil([addr(alice)]);
    const now = BigInt(await networkHelpers.time.latest());
    assert.ok(BigInt(until) - now > BigInt(29 * DAY));
    await networkHelpers.time.increase(91 * DAY);
    assert.equal(await s.board.read.strikesOf([addr(alice)]), 0n);
    await propose(s, alice);
  });

  it('limits posting to one proposal a day and three in review at once', async () => {
    const s = await deploy();
    await propose(s, alice);
    await assert.rejects(s.board.write.propose([Track.Product, Tier.Quick, 't', 'b', ''], as(alice)), /TooSoon/);
    await networkHelpers.time.increase(DAY);
    await propose(s, alice);
    await networkHelpers.time.increase(DAY);
    await propose(s, alice);
    await networkHelpers.time.increase(DAY);
    await assert.rejects(s.board.write.propose([Track.Product, Tier.Quick, 't', 'b', ''], as(alice)), /TooManyInReview/);
  });

  it('counts node votes apart: they never make quorum or decide, and a node cannot vote on its own proposal', async () => {
    const s = await deploy();
    await assert.rejects(s.board.write.setNode([addr(node1), true], as(reviewer)), /NotSteward/);
    await s.board.write.setNode([addr(node1), true], as(steward));
    await s.board.write.setNode([addr(node2), true], as(steward));
    const id = await propose(s, alice);
    await s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(reviewer));
    await votes(s.board, id, [[node1, Choice.For], [node2, Choice.For], [bob, Choice.For], [carol, Choice.For]]);
    const v = await s.board.read.get([id]);
    assert.equal(v.nodes.forVotes, 2);
    assert.equal(v.people.forVotes, 2);
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await s.board.read.status([id]), Status.NotAdopted); // 2 people < quorum 3, nodes do not count

    await networkHelpers.time.increase(DAY);
    const own = await propose(s, node1);
    await s.board.write.verify([own, await at(s, own), Track.Product, VERDICT, 'note'], as(reviewer));
    await assert.rejects(s.board.write.vote([own, Choice.For], as(node1)), /OwnProposal/);
    await s.board.write.vote([own, Choice.For], as(node2));
  });

  it('adopts with For above Against and enough people voting', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(reviewer));
    await votes(s.board, id, [[bob, Choice.For], [carol, Choice.For], [dave, Choice.Abstain]]);
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await s.board.read.status([id]), Status.Adopted);
    await assert.rejects(s.board.write.vote([id, Choice.Against], as(alice)), /Closed/);
  });

  it('runs one more day when the people\'s lead flips in the last day: Quick never, Medium once, Major twice', async () => {
    const s = await deploy();
    await s.board.write.setNode([addr(node1), true], as(steward));
    const id = await propose(s, alice, Track.Protocol, Tier.Major, 'Mining pays for proven storage');
    await s.board.write.verify([id, await at(s, id), Track.Protocol, VERDICT, 'note'], as(reviewer));
    await votes(s.board, id, [[bob, Choice.For]]);
    const first = (await s.board.read.get([id])).closes;
    await networkHelpers.time.increase(8 * DAY + 2 * HOUR);
    await votes(s.board, id, [[carol, Choice.Against], [dave, Choice.Against]]); // For → Against inside the last day
    const second = (await s.board.read.get([id])).closes;
    assert.equal(Number(second - first), DAY);
    await votes(s.board, id, [[node1, Choice.For]]); // a node vote never extends
    assert.equal((await s.board.read.get([id])).closes, second);
    await networkHelpers.time.increase(DAY); // into the new last day
    await votes(s.board, id, [[bob, Choice.Against], [carol, Choice.For], [dave, Choice.For]]); // Against → For
    const third = (await s.board.read.get([id])).closes;
    assert.equal(Number(third - second), DAY);
    await votes(s.board, id, [[carol, Choice.Against]]); // a third flip: no more extensions on Major
    assert.equal((await s.board.read.get([id])).closes, third);

    await networkHelpers.time.increase(3 * DAY);
    const quick = await propose(s, bob);
    await s.board.write.verify([quick, await at(s, quick), Track.Product, VERDICT, 'note'], as(reviewer));
    await votes(s.board, quick, [[carol, Choice.For]]);
    const q1 = (await s.board.read.get([quick])).closes;
    await networkHelpers.time.increase(2 * DAY + 2 * HOUR);
    await votes(s.board, quick, [[dave, Choice.Against], [alice, Choice.Against]]);
    assert.equal((await s.board.read.get([quick])).closes, q1);
  });

  it('sends an unreviewed proposal to the steward after the review window; anyone can move it', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await assert.rejects(s.board.write.overdue([id], as(bob)), /WrongStage/);
    await networkHelpers.time.increase(DAY);
    await s.board.write.overdue([id], as(bob));
    assert.equal(await s.board.read.status([id]), Status.Escalated);
    assert.equal(await s.board.read.inReview([addr(alice)]), 0);
  });

  it('lets the author appeal a return within 7 days, and withdraw from review with the deposit back', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await s.board.write.returnToAuthor([id, await at(s, id), VERDICT, 'note'], as(reviewer));
    await s.board.write.appeal([id], as(alice));
    assert.equal(await s.board.read.status([id]), Status.Escalated);
    await s.board.write.stewardReturn([id], as(steward));
    await assert.rejects(s.board.write.appeal([id], as(alice)), /AlreadyAppealed/);
    const late = await propose(s, bob);
    await s.board.write.returnToAuthor([late, await at(s, late), VERDICT, 'note'], as(reviewer));
    await networkHelpers.time.increase(8 * DAY);
    await assert.rejects(s.board.write.appeal([late], as(bob)), /TooLate/);

    const w = await propose(s, alice);
    const held = await s.token.read.balanceOf([addr(alice)]);
    await s.board.write.withdraw([w], as(alice));
    assert.equal(await s.board.read.status([w]), Status.Withdrawn);
    assert.equal((await s.token.read.balanceOf([addr(alice)])) - held, DEPOSIT);
    assert.equal(await s.board.read.inReview([addr(alice)]), 0);
  });

  it('can pause the reviewer: then everything waits for people', async () => {
    const s = await deploy();
    await s.board.write.setReviewer([zeroAddress], as(steward));
    const id = await propose(s, alice);
    await assert.rejects(s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(reviewer)), /NotReviewer/);
    await networkHelpers.time.increase(DAY);
    await s.board.write.overdue([id], as(bob));
    await s.board.write.stewardOpen([id], as(steward));
    assert.equal(await s.board.read.status([id]), Status.Open);
  });

  it('works without a deposit and checks text limits in characters', async () => {
    const s = await deploy({ deposit: 0n });
    await s.board.write.propose([Track.Community, Tier.Quick, 'я'.repeat(80), 'ж'.repeat(2048), ''], as(alice));
    await assert.rejects(s.board.write.propose([Track.Community, Tier.Quick, 'x'.repeat(81), 'b', ''], as(bob)), /TooLong/);
    await assert.rejects(s.board.write.propose([Track.Community, Tier.Quick, 'x', 'b'.repeat(2049), ''], as(bob)), /TooLong/);
    await assert.rejects(s.board.write.propose([Track.Community, Tier.Quick, 'x\u0007', 'b', ''], as(bob)), /BadText/);
    assert.equal(await s.token.read.balanceOf([s.board.address]), 0n);
  });

  it('lists the network nodes given at deploy', async () => {
    const s = await deploy({ nodes: [addr(node1), addr(node2)] });
    assert.equal(await s.board.read.isNode([addr(node1)]), true);
    assert.equal(await s.board.read.isNode([addr(node2)]), true);
    assert.equal(await s.board.read.isNode([addr(alice)]), false);
  });

  it('keeps parameters inside bounds and only governance sets them', async () => {
    const s = await deploy();
    await assert.rejects(s.board.write.setParams([[3 * DAY, 6 * DAY, 9 * DAY], [3, 6, 9], DAY, DAY, DEPOSIT, 369], as(steward)), /NotGovernance/);
    await assert.rejects(s.board.write.setParams([[9 * DAY, 6 * DAY, 3 * DAY], [3, 6, 9], DAY, DAY, DEPOSIT, 369], as(gov)), /BadParams/);
    await assert.rejects(s.board.write.setParams([[3 * DAY, 6 * DAY, 9 * DAY], [0, 6, 9], DAY, DAY, DEPOSIT, 369], as(gov)), /BadParams/);
    await s.board.write.setParams([[3 * DAY, 6 * DAY, 9 * DAY], [3, 6, 9], 2 * DAY, HOUR, 0n, 369], as(gov));
    assert.equal(await s.board.read.reviewWindow(), 2 * DAY);
  });
  it('keeps each vote in the tally it was cast in when the steward lists or unlists a node mid-vote', async () => {
    const s = await deploy({ nodes: [addr(node1)] });
    const id = await propose(s, alice);
    await s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(reviewer));
    await votes(s.board, id, [[node1, Choice.For], [carol, Choice.For]]);
    await s.board.write.setNode([addr(node1), false], as(steward));
    await s.board.write.setNode([addr(carol), true], as(steward));
    await votes(s.board, id, [[bob, Choice.For], [node1, Choice.Against], [carol, Choice.Against]]);
    const v = await s.board.read.get([id]);
    assert.deepEqual([v.people.forVotes, v.people.against], [1, 1]); // bob For, carol moved For → Against in people
    assert.deepEqual([v.nodes.forVotes, v.nodes.against], [0, 1]); // node1 moved For → Against in nodes
  });

  it('fixes quorum when the vote opens, so a later change cannot rewrite a closed result', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await s.board.write.verify([id, await at(s, id), Track.Product, VERDICT, 'note'], as(reviewer));
    await votes(s.board, id, [[bob, Choice.For], [carol, Choice.For], [dave, Choice.For]]);
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await s.board.read.status([id]), Status.Adopted);
    await s.board.write.setParams([[3 * DAY, 6 * DAY, 9 * DAY], [9, 9, 9], DAY, DAY, DEPOSIT, 369], as(gov));
    assert.equal(await s.board.read.status([id]), Status.Adopted);
  });

  it('never shortens a running pause with a later strike', async () => {
    const s = await deploy();
    const refuse = async () => {
      const id = await propose(s, alice);
      await s.board.write.escalate([id, await at(s, id), 1, VERDICT, 'note'], as(reviewer));
      return id;
    };
    const a = await refuse(); await s.board.write.confirmRefusal([a, 1], as(steward));
    await networkHelpers.time.increase(DAY);
    const b = await refuse(); await s.board.write.confirmRefusal([b, 1], as(steward));
    await networkHelpers.time.increase(80 * DAY);
    const c = await refuse();
    await networkHelpers.time.increase(DAY);
    const d = await refuse();
    await s.board.write.confirmRefusal([c, 1], as(steward)); // three in 90 days: 30-day pause
    const long = await s.board.read.pausedUntil([addr(alice)]);
    await networkHelpers.time.increase(10 * DAY); // the first two expire; the next confirmation counts two
    await s.board.write.confirmRefusal([d, 1], as(steward));
    assert.equal(await s.board.read.pausedUntil([addr(alice)]), long);
  });

  it('allows one appeal, which the steward can open or return but never turn into a strike', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await s.board.write.returnToAuthor([id, await at(s, id), VERDICT, 'note'], as(reviewer));
    await s.board.write.appeal([id], as(alice));
    await assert.rejects(s.board.write.confirmRefusal([id, 1], as(steward)), /AlreadyAppealed/);
    await s.board.write.stewardReturn([id], as(steward));
    await assert.rejects(s.board.write.appeal([id], as(alice)), /AlreadyAppealed/);
    assert.equal(await s.board.read.strikesOf([addr(alice)]), 0n);
  });

  it('refuses a verdict on a version that is no longer the one in review, sideways track moves and unknown rules', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    const first = await at(s, id);
    await s.board.write.returnToAuthor([id, first, VERDICT, 'note'], as(reviewer));
    await networkHelpers.time.increase(DAY);
    await s.board.write.resubmit([id, Tier.Quick, 'New text', 'Different body', ''], as(alice));
    await assert.rejects(s.board.write.verify([id, first, Track.Product, VERDICT, 'note'], as(reviewer)), /Stale/);
    await assert.rejects(s.board.write.verify([id, await at(s, id), Track.Community, VERDICT, 'note'], as(reviewer)), /BadTrack/);
    await assert.rejects(s.board.write.escalate([id, await at(s, id), 9, VERDICT, 'note'], as(reviewer)), /BadRule/);
    await s.board.write.escalate([id, await at(s, id), 4, VERDICT, 'note'], as(reviewer));
    await assert.rejects(s.board.write.confirmRefusal([id, 7], as(steward)), /BadRule/);
  });

  it('holds a resubmission to the cooldown and lets the author withdraw a returned proposal', async () => {
    const s = await deploy();
    const id = await propose(s, alice);
    await s.board.write.returnToAuthor([id, await at(s, id), VERDICT, 'note'], as(reviewer));
    await assert.rejects(s.board.write.resubmit([id, Tier.Quick, 'Again', 'Body', ''], as(alice)), /TooSoon/);
    const held = await s.token.read.balanceOf([addr(alice)]);
    await s.board.write.withdraw([id], as(alice));
    assert.equal(await s.board.read.status([id]), Status.Withdrawn);
    assert.equal(await s.token.read.balanceOf([addr(alice)]), held); // its deposit already came back on return
  });

  it('extends a Medium vote once, and does not count a lead passing through a tie as a flip', async () => {
    const s = await deploy();
    const id = await propose(s, alice, Track.Airdrops, Tier.Medium, 'A first-year boost for small home nodes');
    await s.board.write.verify([id, await at(s, id), Track.Airdrops, VERDICT, 'note'], as(reviewer));
    await votes(s.board, id, [[bob, Choice.For]]);
    const first = (await s.board.read.get([id])).closes;
    await networkHelpers.time.increase(5 * DAY + 2 * HOUR);
    await votes(s.board, id, [[carol, Choice.Against]]); // tie: not a flip
    assert.equal((await s.board.read.get([id])).closes, first);
    await votes(s.board, id, [[dave, Choice.Against]]); // For → Against
    const second = (await s.board.read.get([id])).closes;
    assert.equal(Number(second - first), DAY);
    await networkHelpers.time.increase(DAY);
    await votes(s.board, id, [[node1, Choice.For], [bob, Choice.Against], [carol, Choice.For], [dave, Choice.For]]);
    assert.equal((await s.board.read.get([id])).closes, second); // Medium: once only
  });
});
