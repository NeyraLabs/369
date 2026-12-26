/**
 * Random sequences of valid and invalid calls on the DAO contracts together (Voice369, VoiceMinterV3, KernelBoardV6),
 * each compared after every step with a small model written from their rules (as ChainInvariants.ts does for the registry
 * and the credits). Seeds are fixed, so a failure repeats; INVARIANT_RUNS and INVARIANT_STEPS run more.
 *
 *   Accepted or refused as the model says: joining, ladder steps, hold, brake, stake mirror, sweep, node listing;
 *   proposing, every review and steward decision, resubmitting, withdrawing, appealing, voting, the adoption reward.
 *   Equal to the model's after every step: every balance, the supply (their sum), mirrored stake and debts, budgets, each
 *   member's state, each proposal's stage, tallies, closing time and result.
 *   Not modelled: admin settings, handovers, the import from v2 (DaoV3.ts), and what a signature covers (SignatureDomains.ts).
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { network } from 'hardhat';
import { parseEther, zeroHash, type Address } from 'viem';
import { daoCallArgs, daoTypedData, type DaoAction } from '../../../src/components/dao/signedActions.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create({ override: { hardfork: 'shanghai' } });
const chain = BigInt(await (await viem.getPublicClient()).getChainId());
const W = (await viem.getWalletClients()) as any[];
const [gov, steward, reviewer, mirrorer, relayer] = W;
const people = W.slice(5, 11);
const addr = (w: any): Address => w.account.address;
const as = (w: any) => ({ account: w.account });
const RUNS = Number(process.env.INVARIANT_RUNS ?? 6);
const STEPS = Number(process.env.INVARIANT_STEPS ?? 400);
const V = parseEther;
const DAY = 86_400;
function prng(seed: bigint) {
  let s = seed;
  return (n: number): number => { s = (s * 6364136223846793005n + 1442695040888963407n) % (1n << 64n); return Number((s >> 11n) % BigInt(n)); };
}

const WELCOME = V('3.69'), LADDER = [V('6.9'), V('9.69')], REWARD = V('0.369'), ADOPTED = V('36.9'), DEPOSIT = V('2.5');
const PER_ACCOUNT = V('0.738'), PER_DAY = V('0.738'), ONE = V('1');
const CAP = V('50'), TOTAL_CAP = V('100'), DAILY_CAP = V('70'), JOINS = 2;
const PERIODS = [DAY, 1.5 * DAY, 2 * DAY], QUORUMS = [1, 2, 2], WINDOW = DAY, COOLDOWN = 3_600, BPS = 3_000n;
// board stages and results, as the contract numbers them
const REVIEW = 0, RETURNED = 1, ESCALATED = 2, REFUSED = 3, VOTING = 4, WITHDRAWN = 5;
const OPEN = 4, IS_ADOPTED = 5, NOT_ADOPTED = 6, IS_WITHDRAWN = 7;

type Person = { bal: bigint; past: [number, bigint][]; nodeAt: [number, boolean][]; mirrored: bigint; debt: bigint; joined: boolean; held: boolean; dormant: boolean; step: number; votes: number; stepAt: number; active: number; xp: number; adopted: number; day: number; earned: bigint; last: number; reviews: number; strikes: number[]; pausedUntil: number };
type Vote = { choice: number; node: boolean; weight: bigint };
type Proposal = { author: number; stage: number; posted: number; opened: number; closes: number; track: number; tier: number; ext: number; leader: number; held: boolean; appealed: boolean; quorum: number; voiceQuorum: bigint; settled: number; rewarded: boolean; votes: Map<number, Vote>; counted: Set<number> };

const NAMES = ['join', 'step', 'hold', 'brake', 'mirror', 'sweep', 'node', 'propose', 'verify', 'return', 'escalate', 'overdue', 'stewardOpen', 'stewardReturn', 'refuse', 'withdraw', 'resubmit', 'appeal', 'vote', 'claim'] as const;
type Name = (typeof NAMES)[number];

describe('the DAO contracts against a model, random calls', () => {
  const seen = Object.fromEntries(NAMES.map((n) => [n, [0, 0]])) as Record<Name, [number, number]>;
  const results = { adopted: 0, not: 0, extended: 0, unpaid: 0, skipped: 0, debt: 0 };
  // together the sequences saw each call accepted and refused, and each rarer outcome, or they prove nothing about it
  after(() => {
    if (process.env.INVARIANT_SHOW) console.log(JSON.stringify({ seen, results }));
    for (const [k, [yes, no]] of Object.entries(seen)) assert.ok(yes > 0 && no > 0, `${k}: ${yes} accepted, ${no} refused`);
    for (const [k, n] of Object.entries(results)) assert.ok(n > 0, `${k} never happened (${JSON.stringify(results)})`);
  });
  for (let run = 0; run < RUNS; run++) {
    it(`run ${run}: every call is accepted or refused exactly as the model says`, async () => {
      const r = prng(36_900n + BigInt(run));
      const voice: any = await viem.deployContract('Voice369', [addr(gov)]);
      const minter: any = await viem.deployContract('VoiceMinterV3', [voice.address, addr(gov), addr(steward), addr(mirrorer), WELCOME * 5n, TOTAL_CAP, DAILY_CAP, BigInt(JOINS)]);
      const clockAt = await networkHelpers.time.latest();
      const board: any = await viem.deployContract('KernelBoardV6', [voice.address, minter.address, addr(gov), addr(steward), addr(reviewer), PERIODS, QUORUMS, WINDOW, COOLDOWN, DEPOSIT, Number(BPS), [addr(people[5])]] as any);
      const born = await networkHelpers.time.latest();
      for (const c of [minter, board]) await voice.write.setRoles([c.address, true, true], as(gov));
      await minter.write.setRoles([addr(mirrorer), board.address, addr(steward)], as(gov));
      await minter.write.setJoinRules([addr(relayer), BigInt(JOINS)], as(gov));
      await minter.write.setBudgets([WELCOME * 5n, ADOPTED * 2n, CAP, PER_DAY, LADDER[0]! * 2n + LADDER[1]!], as(gov));
      await minter.write.setAmounts([WELCOME, LADDER[0], LADDER[1], REWARD, PER_ACCOUNT, ADOPTED], as(gov));

      const P: Person[] = people.map((_, i) => ({ bal: 0n, past: [[0, 0n]], nodeAt: i === 5 ? [[0, false], [born, true]] : [[0, false]], mirrored: 0n, debt: 0n, joined: false, held: false, dormant: false, step: 0, votes: 0, stepAt: 0, active: 0, xp: 0, adopted: 0, day: 0, earned: 0n, last: 0, reviews: 0, strikes: [], pausedUntil: 0 }));
      const props: Proposal[] = []; const openings: number[] = [];
      const supply: [number, bigint][] = [[0, 0n]];
      let joinBudget = WELCOME * 5n, ladderBudget = LADDER[0]! * 2n + LADDER[1]!, adoptedBudget = ADOPTED * 2n, braked = false, lastBase = 0;
      const joinsOn = new Map<number, number>(), mirroredOn = new Map<number, bigint>(), paidOn = new Map<number, bigint>();
      let t = 0;
      const at = <T>(list: [number, T][], when: number): T => { let v = list[0]![1]; for (const [k, x] of list) if (k <= when) v = x; return v; };
      const setBal = (p: Person, v: bigint) => { p.bal = v; p.past.push([t, v]); supply.push([t, P.reduce((a, x) => a + x.bal, 0n)]); };
      const pay = (p: Person, n: bigint) => { if (!p.active) p.active = t; const d = p.debt < n ? p.debt : n; p.debt -= d; if (n > d) setBal(p, p.bal + n - d); };
      const isNode = (p: Person) => p.nodeAt.at(-1)![1];
      const refund = (x: Proposal) => { if (x.held) { x.held = false; pay(P[x.author]!, DEPOSIT); } };
      const openVote = (x: Proposal) => { x.stage = VOTING; x.opened = t; openings.push(t); x.closes = t + PERIODS[x.tier]!; x.quorum = QUORUMS[x.tier]!; if (x.tier === 2) x.voiceQuorum = at(supply, t - 1) * BPS / 10_000n; x.settled = t; refund(x); };
      const tally = (x: Proposal, node: boolean) => [1, 2, 3].map((c) => [...x.votes.values()].filter((v) => v.node === node && v.choice === c));
      const count3 = (x: Proposal, node: boolean) => tally(x, node).map((l) => l.length);
      const weight3 = (x: Proposal) => tally(x, false).map((l) => l.reduce((a, v) => a + v.weight, 0n));
      const statusOf = (x: Proposal): number => {
        if (x.stage === WITHDRAWN) return IS_WITHDRAWN;
        if (x.stage !== VOTING) return x.stage;
        if (t < x.closes) return OPEN;
        const [f, a, b] = count3(x, false) as [number, number, number]; const [wf, wa, wb] = weight3(x) as [bigint, bigint, bigint];
        const wins = f > a && f + a + b >= x.quorum && (x.tier < 2 || (wf > wa && wf + wa + wb >= x.voiceQuorum));
        return wins ? IS_ADOPTED : NOT_ADOPTED;
      };
      const signed = async (action: DaoAction, on: any, signer: any, nonceOf: Address, fields: Record<string, unknown>) => {
        const message = { ...fields, chain, nonce: await on.read.nonces([nonceOf]), deadline: BigInt(t + 600) };
        return daoCallArgs(action, message, await signer.signTypedData(daoTypedData(action, on.address, message)));
      };
      const ok = (p: Promise<unknown>): Promise<boolean> => p.then(() => true, () => false);

      for (let s = 0; s < STEPS; s++) {
        if (r(4) === 0) await networkHelpers.time.increase([700, 4_000, 4_000, 15_000, 30_000, 60_000, DAY + 1, r(12) ? 40_000 : 8 * DAY][r(8)]!);
        const late = s >= STEPS - 40; // a long quiet time near the end: wallets go dormant
        if (s === STEPS - 40) await networkHelpers.time.increase(91 * DAY);
        t = (await networkHelpers.time.latest()) + 5; await networkHelpers.time.setNextBlockTimestamp(t);
        const day = Math.floor(t / DAY);
        const i = r(6), p = P[i]!, me = people[i];
        // a proposal in the stage the call needs, mostly
        const pick = (...stages: number[]): number => { const fit = props.flatMap((x, k) => (stages.includes(statusOf(x)) ? [k] : [])); return fit.length && r(8) ? fit[r(fit.length)]! : r(props.length + 1); };
        const mostly = (w: any): any => (r(8) ? w : [gov, relayer, me, reviewer, steward][r(5)]);
        const joinedAll = P.filter((x) => x.joined).length >= 5;
        const voting = props.some((x) => statusOf(x) === OPEN);
        const name: Name = s < 12 && r(2) ? 'join' : late && r(4) === 0 ? 'sweep' : voting && r(2) ? 'vote' : (['vote', 'vote', 'vote', 'vote', 'vote', 'propose', 'propose', 'verify', 'verify', 'claim', 'step', 'mirror', 'mirror', ...NAMES] as Name[]).filter((n) => n !== 'join' || !joinedAll || r(4) === 0)[r(32)] ?? 'vote';
        let want = false, got = false, note = '';
        const hasVoice = p.bal >= ONE;
        const mayPost = hasVoice && t >= p.pausedUntil && (!p.last || t >= p.last + COOLDOWN) && p.reviews < 3;
        if (name === 'join') {
          const signer = r(8) ? me : people[r(6)], sender = r(8) ? relayer : me;
          want = sender === relayer && !braked && signer === me && !p.joined && (joinsOn.get(day) ?? 0) < JOINS && joinBudget >= WELCOME;
          got = await ok(minter.write.join(await signed('join', minter, signer, addr(me), { account: addr(me) }), as(sender)));
          if (want) { joinsOn.set(day, (joinsOn.get(day) ?? 0) + 1); joinBudget -= WELCOME; Object.assign(p, { joined: true, step: 1, votes: 0, stepAt: t, active: t }); pay(p, WELCOME); }
        } else if (name === 'step') {
          const ready = P.findIndex((x) => x.joined && x.step < 3 && x.votes >= 3); const k = ready >= 0 && r(4) ? ready : i; const q = P[k]!;
          const a = LADDER[q.step - 1];
          want = q.joined && !q.held && !q.dormant && q.step < 3 && q.votes >= 3 && t >= q.stepAt + 7 * DAY && ladderBudget >= a!;
          got = await ok(minter.write.claimStep(await signed('step', minter, people[k], addr(people[k]), { account: addr(people[k]) }), as(relayer)));
          if (want) { ladderBudget -= a!; q.step++; q.votes = 0; q.stepAt = t; pay(q, a!); }
        } else if (name === 'hold') {
          const by = mostly(steward), held = r(3) === 0;
          want = by === steward;
          got = await ok(minter.write.hold(await signed('hold', minter, by, addr(steward), { account: addr(me), held }), as(relayer)));
          if (want) p.held = held;
        } else if (name === 'brake') {
          const by = mostly(steward), on = r(4) === 0;
          want = by === steward;
          got = await ok(minter.write.brake(await signed('brake', minter, by, addr(steward), { on }), as(relayer)));
          if (want) braked = on;
        } else if (name === 'mirror') {
          const by = mostly(mirrorer), rows = Array.from({ length: 1 + r(3) }, () => [r(6), V(String([0, 0, 0, 5, 20, 45, 51][r(7)]))] as const);
          const limit = Math.floor((t - clockAt + DAY) * 432_000 / DAY); const base = r(10) ? lastBase + r(1_000) : r(2) ? limit + 1 : lastBase - 1;
          want = by === mirrorer && !braked && base >= lastBase && base <= limit;
          got = base >= 0 && await ok(minter.write.mirror([rows.map(([k]) => addr(people[k])), rows.map(([, w]) => w), BigInt(base)], as(by)));
          if (want) {
            lastBase = base;
            for (const [k, w] of rows) {
              const q = P[k]!, was = q.mirrored; if (w === was) continue;
              if (w > was) {
                const total = P.reduce((a, x) => a + x.mirrored, 0n), today = mirroredOn.get(day) ?? 0n;
                if (w > CAP || total + w - was > TOTAL_CAP || today + w - was > DAILY_CAP) { results.skipped++; continue; }
                mirroredOn.set(day, today + w - was); q.mirrored = w; pay(q, w - was);
              } else {
                q.mirrored = w; const burn = q.bal < was - w ? q.bal : was - w;
                if (burn > 0n) setBal(q, q.bal - burn);
                if (burn < was - w) { q.debt += was - w - burn; results.debt++; }
              }
            }
          }
        } else if (name === 'sweep') {
          const missed = openings.find((o) => o > p.active);
          want = p.active > 0 && missed !== undefined && t >= missed + 90 * DAY;
          got = await ok(minter.write.sweep([addr(me)], as(relayer)));
          if (want) { p.dormant = true; if (p.bal > p.mirrored) setBal(p, p.mirrored); }
        } else if (name === 'node') {
          const by = mostly(steward), listed = r(3) === 0;
          got = await ok(board.write.setNode([addr(me), listed], as(by)));
          want = by === steward;
          if (want) p.nodeAt.push([t, listed]);
        } else if (name === 'propose') {
          const track = r(6) ? 4 : 2, tier = r(3) ? 1 + r(2) : r(4);
          want = mayPost && tier < 3 && tier >= (track === 2 ? 2 : 0) && p.bal >= DEPOSIT;
          got = await ok(board.write.propose([track, tier, `t${s}`, 'One change.', ''], as(me)));
          if (want) { props.push({ author: i, stage: REVIEW, posted: t, opened: 0, closes: 0, track, tier, ext: 0, leader: 0, held: true, appealed: false, quorum: 0, voiceQuorum: 0n, settled: 0, rewarded: false, votes: new Map(), counted: new Set() }); p.last = t; p.reviews++; setBal(p, p.bal - DEPOSIT); }
        } else if (name === 'verify' || name === 'return' || name === 'escalate') {
          const k = pick(REVIEW), x = props[k], by = mostly(reviewer), posted = (x?.posted ?? 0) + (r(10) ? 0 : 1);
          want = by === reviewer && !!x && x.stage === REVIEW && posted === x.posted;
          if (name === 'verify') {
            const track = r(4) ? x?.track ?? 4 : [2, 3, 5, 6][r(4)]!;
            const min = (n: number) => (n <= 2 ? 2 : n === 3 ? 1 : 0);
            want &&= track < 6 && (track === x!.track || min(track) > min(x!.track));
            got = await ok(board.write.verify([BigInt(k), posted, track, zeroHash, 'ok'], as(by)));
            if (want) { x!.track = track; x!.tier = Math.max(x!.tier, min(track)); P[x!.author]!.reviews--; openVote(x!); }
          } else if (name === 'return') {
            got = await ok(board.write.returnToAuthor([BigInt(k), posted, zeroHash, 'fix'], as(by)));
            if (want) { x!.stage = RETURNED; P[x!.author]!.reviews--; x!.settled = t; refund(x!); }
          } else {
            const rule = r(6); want &&= rule <= 4;
            got = await ok(board.write.escalate([BigInt(k), posted, rule, zeroHash, 'people decide'], as(by)));
            if (want) { x!.stage = ESCALATED; P[x!.author]!.reviews--; x!.settled = t; }
          }
        } else if (name === 'overdue') {
          const k = pick(REVIEW), x = props[k];
          want = !!x && x.stage === REVIEW && t >= x.posted + WINDOW;
          got = await ok(board.write.overdue([BigInt(k)], as(me)));
          if (want) { x!.stage = ESCALATED; P[x!.author]!.reviews--; x!.settled = t; }
        } else if (name === 'stewardOpen' || name === 'stewardReturn' || name === 'refuse') {
          const k = pick(ESCALATED), x = props[k], by = mostly(steward), action = ['stewardOpen', 'stewardReturn', 'refuse'].indexOf(name) + 1, rule = r(6);
          want = by === steward && !!x && x.stage === ESCALATED && (action !== 3 || (rule >= 1 && rule <= 4 && !x.appealed));
          // the steward's own call, or its signature sent by the gateway
          got = r(2) ? await ok(board.write.stewardSigned(await signed('steward', board, by, addr(steward), { action, id: BigInt(k), rule }), as(relayer)))
            : await ok(action === 1 ? board.write.stewardOpen([BigInt(k)], as(by)) : action === 2 ? board.write.stewardReturn([BigInt(k)], as(by)) : board.write.confirmRefusal([BigInt(k), rule], as(by)));
          if (want && action === 1) { refund(x!); openVote(x!); }
          if (want && action === 2) { x!.stage = RETURNED; x!.settled = t; refund(x!); }
          if (want && action === 3) {
            const a = P[x!.author]!; x!.stage = REFUSED; x!.settled = t; x!.held = false; a.strikes.push(t);
            const n = Math.min(3, a.strikes.filter((z) => t < z + 90 * DAY).length);
            a.pausedUntil = Math.max(a.pausedUntil, n >= 3 ? t + 30 * DAY : n === 2 ? t + 7 * DAY : 0);
          }
        } else if (name === 'withdraw' || name === 'resubmit' || name === 'appeal') {
          const k = name === 'withdraw' ? pick(REVIEW, RETURNED) : pick(RETURNED), x = props[k], who = x && r(6) ? x.author : i, q = P[who]!, id = BigInt(k);
          want = !!x && who === x.author;
          if (name === 'withdraw') {
            want &&= x!.stage === REVIEW || x!.stage === RETURNED;
            got = await ok(board.write.withdraw([id], as(people[who])));
            if (want) { if (x!.stage === REVIEW) q.reviews--; x!.stage = WITHDRAWN; refund(x!); }
          } else if (name === 'appeal') {
            want &&= x!.stage === RETURNED && !x!.appealed && t <= x!.settled + 7 * DAY;
            got = await ok(board.write.appeal([id], as(people[who])));
            if (want) { x!.appealed = true; x!.stage = ESCALATED; }
          } else {
            const tier = r(4), min = x && x.track <= 2 ? 2 : 0;
            want &&= x!.stage === RETURNED && q.bal >= DEPOSIT && t >= q.pausedUntil && (!q.last || t >= q.last + COOLDOWN) && tier < 3 && tier >= min && q.reviews < 3;
            got = await ok(board.write.resubmit([id, tier, `again ${s}`, 'One change.', ''], as(people[who])));
            if (want) { Object.assign(x!, { tier, posted: t, appealed: false, stage: REVIEW, held: true }); q.last = t; q.reviews++; setBal(q, q.bal - DEPOSIT); }
          }
        } else if (name === 'vote') {
          const k = pick(OPEN), x = props[k], choice = r(12) ? [1, 1, 1, 1, 2, 2, 2, 3][r(8)]! : 0, old = x?.votes.get(i);
          if (x && x.stage === VOTING && t < x.closes && choice) {
            const node = old ? old.node : at(p.nodeAt, x.opened - 1), weight = old ? old.weight : node ? 0n : at(p.past, x.opened - 1);
            want = !((node || isNode(p)) && x.author === i) && (node || !!old || weight >= ONE);
            if (want) {
              if (old?.choice !== choice) {
                x.votes.set(i, { choice, node, weight });
                const [f, a] = count3(x, false) as [number, number], leader = f > a ? 1 : a > f ? 2 : 0;
                if (!node && leader) {
                  const before = x.leader; x.leader = leader;
                  if (before && before !== leader && t + DAY >= x.closes && x.ext < x.tier) { x.ext++; x.closes += DAY; results.extended++; }
                }
              }
              if (!x.counted.has(i)) {
                x.counted.add(i); p.active = t; p.dormant = false;
                if (!node && x.author !== i) {
                  p.votes++; p.xp++; if (p.day !== day) { p.day = day; p.earned = 0n; }
                  if (p.earned + REWARD <= PER_ACCOUNT && (paidOn.get(day) ?? 0n) + REWARD <= PER_DAY) { p.earned += REWARD; paidOn.set(day, (paidOn.get(day) ?? 0n) + REWARD); pay(p, REWARD); } else results.unpaid++;
                }
              }
            }
          }
          got = await ok(board.write.vote([BigInt(k), choice], as(me)));
          note = `choice ${choice}, had ${old?.choice}`;
        } else {
          const k = pick(IS_ADOPTED), x = props[k];
          want = !!x && statusOf(x) === IS_ADOPTED && !x.rewarded && adoptedBudget >= ADOPTED;
          got = await ok(board.write.claimAdopted([BigInt(k)], as(relayer)));
          if (want) { x!.rewarded = true; adoptedBudget -= ADOPTED; P[x!.author]!.adopted++; pay(P[x!.author]!, ADOPTED); }
        }
        const label = `step ${s}: ${name} by ${i} ${note}`;
        assert.equal(got, want, label);
        seen[name][got ? 0 : 1]++;

        const now = await networkHelpers.time.latest(); if (now < t) { await networkHelpers.mine(); } // a refused call mines nothing
        assert.deepEqual(await Promise.all(people.map((w) => voice.read.balanceOf([addr(w)]))), P.map((x) => x.bal), label);
        assert.equal(await voice.read.totalSupply(), P.reduce((a, x) => a + x.bal, 0n), label);
        assert.equal(await minter.read.mirroredTotal(), P.reduce((a, x) => a + x.mirrored, 0n), label);
        assert.deepEqual(await Promise.all(['joinBudget', 'ladderBudget', 'adoptedBudget', 'braked', 'lastBaseBlock'].map((f) => minter.read[f]())), [joinBudget, ladderBudget, adoptedBudget, braked, BigInt(lastBase)], label);
        for (const [k, x] of P.entries()) {
          const a = [addr(people[k])];
          assert.deepEqual([await minter.read.mirrored(a), await minter.read.debt(a)], [x.mirrored, x.debt], label);
          const m = await minter.read.members(a);
          assert.deepEqual([...m].slice(0, 9), [x.joined, x.held, x.dormant, x.step, x.votes, x.stepAt, x.active, x.xp, x.adopted], label);
          assert.deepEqual([await board.read.inReview(a), await board.read.pausedUntil(a), await board.read.isNode(a)].map(String), [x.reviews, x.pausedUntil, isNode(x)].map(String), label);
        }
        for (const [k, x] of props.entries()) {
          if (s % 10 && k < props.length - 4) continue; // every proposal each tenth step, the latest ones each step
          const g = await board.read.get([BigInt(k)]); const n = (o: any) => [o.forVotes, o.against, o.abstain];
          assert.deepEqual([g.status, g.closes, g.tier, g.track, g.extensions, n(g.people), n(g.nodes), n(g.voices), g.voiceQuorum], [statusOf(x), x.closes, x.tier, x.track, x.ext, count3(x, false), count3(x, true), weight3(x), x.voiceQuorum], `${label}, proposal ${k}`);
        }
      }
      for (const x of props) if (statusOf(x) === IS_ADOPTED) results.adopted++; else if (statusOf(x) === NOT_ADOPTED) results.not++;
      await networkHelpers.mine();
      // what a balance was in the past never changes afterwards
      for (const [k, x] of P.entries()) for (const [when] of x.past.slice(1).filter((_, n) => n % 7 === 0)) assert.equal(await voice.read.balanceAt([addr(people[k]), BigInt(when)]), at(x.past, when));
    });
  }
});
