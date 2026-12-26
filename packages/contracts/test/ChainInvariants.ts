/**
 * Random sequences of valid and invalid calls on the contracts of DRIVE 369 Network, each compared with a small model
 * written independently of the contract, after every step (the Foundry/Echidna style, on the Hardhat network).
 * Seeds are fixed, so a failure repeats; INVARIANT_RUNS and INVARIANT_STEPS run more.
 *
 *   RegistryAnchorV3  every publish and every role change is accepted or refused as the model says: signer quorum,
 *                     publisher endorsements since the last admin change, base, count and its largest step; the stored
 *                     checkpoints, signers, publishers and thresholds equal the model's.
 *   AgencyCreditsV3   every issue, revoke, refund, move, reclaim, spend, pause and unpause is accepted or refused as the
 *                     model says: roles, agencies, amounts, charge records, both pauses and the ceilings; balances,
 *                     agency totals and charges equal the model's. Not modelled: joining, role handovers, limit changes.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, toHex, zeroHash, type Address, type Hex } from 'viem';
import { anchorTypedData } from '../scripts/lib/signing.ts';

const { viem, networkHelpers } = await network.create({ override: { hardfork: 'shanghai' } });
const pub = await viem.getPublicClient();
const chainId = await pub.getChainId();
const w = await viem.getWalletClients();
type Wallet = (typeof w)[number];
const addr = (x: Wallet): Address => x.account.address;
const RUNS = Number(process.env.INVARIANT_RUNS ?? 6);
const STEPS = Number(process.env.INVARIANT_STEPS ?? 200);
function prng(seed: bigint) {
  let s = seed;
  return (n: number): number => { s = (s * 6364136223846793005n + 1442695040888963407n) % (1n << 64n); return Number((s >> 11n) % BigInt(n)); };
}
const ok = (p: Promise<unknown>): Promise<boolean> => p.then(() => true, () => false);
/** RegistryAnchorV3's largest step between two checkpoints. */
const MAX_STEP = 1n << 32n;
const h = (s: string): Hex => keccak256(toHex(s));

describe('RegistryAnchorV3 against a model, random calls', () => {
  const seen = { anchored: 0, endorsed: 0, refused: 0, admin: 0 };
  // the sequences together really reached every branch, or they prove nothing
  after(() => { for (const [k, n] of Object.entries(seen)) assert.ok(n >= RUNS, `${k}: only ${n} times (${JSON.stringify(seen)})`); });
  for (let run = 0; run < RUNS; run++) {
    it(`run ${run}: every call is accepted or refused exactly as the model says`, async () => {
      const r = prng(369n + BigInt(run));
      const admin = w[0]!; const signerPool = w.slice(1, 6); const pubPool = w.slice(6, 10);
      let signers = new Set([0, 1, 2]); let threshold = 2; let pubs = new Set([0, 1]); let pubThreshold = 2;
      let endorsed = new Map<string, Set<number>>(); const chain: { head: Hex; count: bigint; proofHash: Hex }[] = [];
      const c = await viem.deployContract('RegistryAnchorV3', [h('vk'), h('committee'), [0, 1, 2].map((i) => addr(signerPool[i]!)), 2n, [0, 1].map((i) => addr(pubPool[i]!)), 2n, addr(admin)]);
      for (let step = 0; step < STEPS; step++) {
        const what = r(10);
        if (what < 7) {
          // a publish: mostly the right base, sometimes a stale or forged one; a few candidate heads so endorsements meet
          const last = chain.at(-1) ?? { head: zeroHash as Hex, count: 0n, proofHash: zeroHash as Hex };
          const old = r(8) === 0; const from = old && chain.length > 1 ? chain[r(chain.length - 1)]! : old ? { head: h('forged'), count: last.count, proofHash: zeroHash as Hex } : last;
          const cand = r(2);
          const m = { head: h(`head ${chain.length} ${cand}`), count: from.count + (r(12) === 0 ? 0n : r(20) === 0 ? MAX_STEP + BigInt(r(2)) : BigInt(1 + cand)), baseHead: from.head, baseCount: from.count, proofHash: r(15) === 0 ? zeroHash as Hex : h(`proof ${chain.length} ${cand}`) };
          const by = r(8) === 0 ? r(pubPool.length) : [...pubs][r(pubs.size)]!;
          // who signs: a random set, duplicates and outsiders included
          const who = Array.from({ length: r(4) + (r(3) ? 1 : 0) }, () => (r(4) ? [...signers][r(signers.size)]! : r(signerPool.length)));
          const td = anchorTypedData(c.address, chainId, m, '3');
          const sigs = await Promise.all(who.map((i) => signerPool[i]!.signTypedData({ account: signerPool[i]!.account, ...td })));
          const id = JSON.stringify(m, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
          const valid = new Set(who.filter((i) => signers.has(i))).size;
          const want = pubs.has(by) && m.baseHead === last.head && m.baseCount === last.count && m.count > last.count && m.count - last.count <= MAX_STEP && m.proofHash !== zeroHash
            && who.length <= signers.size && valid >= threshold && !endorsed.get(id)?.has(by);
          const got = await ok(c.write.publish([m.head, m.count, m.baseHead, m.baseCount, m.proofHash, sigs], { account: pubPool[by]!.account }));
          assert.equal(got, want, `step ${step}: publish by ${by} with ${who} (signers ${[...signers]}, ${threshold})`);
          if (got) {
            const e = endorsed.get(id) ?? new Set<number>(); e.add(by); endorsed.set(id, e);
            if (e.size >= pubThreshold) { chain.push({ head: m.head, count: m.count, proofHash: m.proofHash }); seen.anchored++; } else seen.endorsed++;
          } else seen.refused++;
        } else {
          const byAdmin = r(5) !== 0; const account = (byAdmin ? admin : w[1 + r(9)]!).account;
          if (r(12) === 0) { // the admin's own handover: never for another; the admin itself names a successor that never accepts
            const got = await ok(c.write.transferAdmin([addr(w[1 + r(9)]!)], { account }));
            assert.equal(got, byAdmin, `step ${step}: transferAdmin`);
          } else if (what === 7) {
            const p = r(pubPool.length); const allow = r(2) === 0;
            const want = byAdmin && pubs.has(p) !== allow && (allow || pubs.size - 1 >= pubThreshold);
            const got = await ok(c.write.setPublisher([addr(pubPool[p]!), allow], { account }));
            assert.equal(got, want, `step ${step}: setPublisher ${p} ${allow}`);
            if (got) { if (allow) pubs.add(p); else pubs.delete(p); endorsed = new Map(); seen.admin++; }
          } else if (what === 8) {
            const t = r(5); const want = byAdmin && t >= 1 && t <= pubs.size;
            const got = await ok(c.write.setPublisherThreshold([BigInt(t)], { account }));
            assert.equal(got, want, `step ${step}: setPublisherThreshold ${t}`);
            if (got) { pubThreshold = t; endorsed = new Map(); seen.admin++; }
          } else {
            const next = Array.from({ length: 2 + r(3) }, () => r(signerPool.length)); const t = 1 + r(3); const distinct = new Set(next);
            const want = byAdmin && distinct.size === next.length && t <= next.length;
            const got = await ok(c.write.setSigners([next.map((i) => addr(signerPool[i]!)), BigInt(t)], { account }));
            assert.equal(got, want, `step ${step}: setSigners ${next} ${t}`);
            if (got) { signers = distinct; threshold = t; endorsed = new Map(); seen.admin++; }
          }
        }
        assert.equal(await c.read.checkpointCount(), BigInt(chain.length));
        assert.equal(await c.read.latestHead(), chain.at(-1)?.head ?? zeroHash);
        assert.equal(await c.read.latestCount(), chain.at(-1)?.count ?? 0n);
        assert.equal((await c.read.admin()).toLowerCase(), addr(admin).toLowerCase());
        assert.equal(await c.read.publisherThreshold(), BigInt(pubThreshold));
        assert.equal(await c.read.threshold(), BigInt(threshold));
        assert.deepEqual((await c.read.signers()).map((x) => x.toLowerCase()).sort(), [...signers].map((i) => addr(signerPool[i]!).toLowerCase()).sort());
        for (const [i, p] of pubPool.entries()) assert.equal(await c.read.publishers([addr(p)]), pubs.has(i));
      }
      for (let i = 0; i < chain.length; i++) {
        const cp = await c.read.checkpointAt([BigInt(i)]);
        assert.equal(cp.baseHead, i ? chain[i - 1]!.head : zeroHash);
        assert.equal(cp.baseCount, i ? chain[i - 1]!.count : 0n);
        assert.equal(cp.head, chain[i]!.head);
        assert.equal(cp.count, chain[i]!.count);
        assert.equal(cp.proofHash, chain[i]!.proofHash);
      }
    });
  }
});

describe('AgencyCreditsV3 against a model, random calls', () => {
  const DAY = 86_400, HOUR = 3_600;
  const seen: Record<string, [number, number]> = { issue: [0, 0], revoke: [0, 0], refund: [0, 0], move: [0, 0], reclaim: [0, 0], spend: [0, 0], pause: [0, 0], unpause: [0, 0], mint: [0, 0], reverse: [0, 0], drop: [0, 0] };
  // together the sequences saw each call both accepted and refused, or they prove nothing about it
  after(() => { for (const [k, [yes, no]] of Object.entries(seen)) assert.ok(yes >= RUNS / 2 && no >= RUNS / 2, `${k}: ${yes} accepted, ${no} refused`); });
  for (let run = 0; run < RUNS; run++) {
    it(`run ${run}: every call is accepted or refused exactly as the model says, and credits are conserved`, async () => {
      const r = prng(3690n + BigInt(run));
      const [issuer, guardian, meter] = w.slice(0, 3) as [Wallet, Wallet, Wallet]; const people = w.slice(3, 9); const minter = w[9]!;
      // every second run issues and revokes large amounts and rarely lets time pass, so the daily ceilings are met
      const heavy = run % 2 === 1; const CAP = 60n; const MAX = 900n; const MINT = 500n;
      const c = await viem.deployContract('AgencyCreditsV3', ['Pilot Credits', 'PLT', addr(issuer), addr(guardian), addr(meter), CAP, MAX, BigInt(DAY)]);
      const agencies = [h('agency:a'), h('agency:b')]; const teamOf = (i: number): number => (i < 3 ? 0 : 1); const adminOf = [0, 3];
      for (const [k, id] of agencies.entries()) {
        await c.write.createAgency([id, addr(people[adminOf[k]!]!), `agency ${k}`], { account: issuer.account });
        for (const m of [1, 2]) { await c.write.inviteMember([id, addr(people[k * 3 + m]!)], { account: people[k * 3]!.account }); await c.write.acceptInvite([id], { account: people[k * 3 + m]!.account }); }
      }
      const giveMinter = async (): Promise<void> => {
        await c.write.proposeMinter([addr(minter), MINT], { account: issuer.account }); await networkHelpers.time.increase(DAY);
        await c.write.setMinter([addr(minter), MINT], { account: issuer.account });
      };
      await giveMinter(); let hasMinter = true;
      const paid = new Map<string, { who: number; amount: bigint; reversed: bigint; shortfall: bigint }>();
      // the model: balances, totals per agency, charges, the two pauses, and the ceilings' windows
      const bal = people.map(() => 0n); const tot = [0, 1].map(() => ({ issued: 0n, consumed: 0n, revoked: 0n }));
      const charges = new Map<string, { who: number; left: bigint }>();
      let byGuardian = false, byIssuer = false, guardianAt = 0;
      const win = new Map<string, { start: number; used: bigint }>();
      const room = (key: string, t: number, length: number): { start: number; used: bigint } => { const x = win.get(key); return x && t < x.start + length ? x : { start: t, used: 0n }; };
      const count = (key: string, x: { start: number; used: bigint }, n: bigint): void => { win.set(key, { start: x.start, used: x.used + n }); };
      for (let step = 0; step < STEPS; step++) {
        if (r(heavy ? 12 : 4) === 0) await networkHelpers.time.increase([600, 3_700, 40_000, DAY + 1][r(4)]!);
        const t = Number((await pub.getBlock()).timestamp) + 5; await networkHelpers.time.setNextBlockTimestamp(t);
        const paused: boolean = byGuardian || byIssuer;
        const i = r(people.length), j = r(people.length); const n = BigInt((heavy ? [40, 200, 300, 400] : [0, 1, 7, 40, 200, 700])[r(heavy ? 4 : 6)]!);
        if (!hasMinter && r(6) === 0) { await giveMinter(); hasMinter = true; continue; }
        const what = r(3) === 0 ? ['mint', 'mint', 'reverse', 'reverse', 'drop'][r(20) ? r(4) : 4]! : ['issue', 'issue', 'revoke', 'move', 'spend', 'spend', 'refund', 'reclaim', 'move', 'pause'][heavy && r(2) ? r(3) : r(10)]!;
        // now and then the wrong agency or the wrong caller
        const k = r(8) ? teamOf(i) : 1 - teamOf(i); const agency = agencies[k]!; const known = [...charges.keys()];
        const ref = what === 'refund' && known.length && r(5) ? known[r(known.length)]! : `u${r(60)}`; const charge = charges.get(ref);
        let name = what; let want = false; let got = false;
        const pay = [...paid.keys()]; const pref = pay.length && r(what === 'mint' ? 5 : 3) === (what === 'mint' ? 0 : 1) ? pay[r(pay.length)]! : what === 'reverse' && pay.length && r(4) ? pay[r(pay.length)]! : `p${r(400)}`; const p = paid.get(pref);
        if (what === 'mint') {
          const by = r(6) ? minter : [issuer, meter, people[j]!][r(3)]!; const x = room('mint', t, DAY);
          want = by === minter && hasMinter && !paused && n > 0n && !p && teamOf(i) === k && x.used + n <= MINT;
          got = await ok(c.write.mintPaid([agency, addr(people[i]!), n, pref], { account: by.account }));
          if (want) { count('mint', x, n); paid.set(pref, { who: i, amount: n, reversed: 0n, shortfall: 0n }); bal[i]! += n; tot[k]!.issued += n; }
        } else if (what === 'reverse') {
          const by = r(6) ? minter : [issuer, guardian, people[j]!][r(3)]!; const total = p && r(5) ? (r(2) ? p.amount : p.amount / 2n) : n; const x = room('reverse', t, DAY);
          const step_ = p ? total - p.reversed : 0n;
          want = by === minter && hasMinter && !paused && !!p && total <= p.amount && step_ > 0n && x.used + step_ <= MINT;
          got = await ok(c.write.reversePaid([pref, total], { account: by.account }));
          if (want) { const b = bal[p!.who]! < step_ ? bal[p!.who]! : step_; count('reverse', x, step_); p!.reversed = total; p!.shortfall += step_ - b; bal[p!.who]! -= b; tot[teamOf(p!.who)]!.revoked += b; }
        } else if (what === 'drop') {
          const by = [issuer, guardian, meter, minter][r(4)]!;
          want = hasMinter && (by === issuer || by === guardian);
          got = await ok(c.write.dropMinter({ account: by.account }));
          if (want) hasMinter = false;
        } else if (what === 'issue') {
          const by = r(6) ? issuer : people[j]!; const x = room('issue', t, DAY);
          want = by === issuer && !paused && n > 0n && teamOf(i) === k && x.used + n <= MAX;
          got = await ok(c.write.issue([agency, addr(people[i]!), n, 'x'], { account: by.account }));
          if (want) { count('issue', x, n); bal[i]! += n; tot[k]!.issued += n; }
        } else if (what === 'revoke') {
          const by = r(6) ? issuer : people[j]!; const x = room('revoke', t, DAY);
          want = by === issuer && !paused && n > 0n && teamOf(i) === k && bal[i]! >= n && x.used + n <= MAX;
          got = await ok(c.write.revoke([agency, addr(people[i]!), n, 'x'], { account: by.account }));
          if (want) { count('revoke', x, n); bal[i]! -= n; tot[k]!.revoked += n; }
        } else if (what === 'refund') {
          const by = r(6) ? issuer : people[j]!; const m = charge && r(3) ? charge.left / BigInt(1 + r(2)) : n; const x = room('issue', t, DAY);
          want = by === issuer && !paused && m > 0n && !!charge && m <= charge.left && x.used + m <= MAX;
          got = await ok(c.write.refund([h(ref), m, 'x'], { account: by.account }));
          if (want) { count('issue', x, m); charge!.left -= m; bal[charge!.who]! += m; tot[teamOf(charge!.who)]!.consumed -= m; }
        } else if (what === 'move') {
          want = !paused && teamOf(i) === teamOf(j) && n > 0n && bal[i]! >= n;
          got = await ok(c.write.move([addr(people[j]!), n], { account: people[i]!.account }));
          if (want) { bal[i]! -= n; bal[j]! += n; }
        } else if (what === 'reclaim') {
          const by = r(5) ? adminOf[k]! : j;
          want = !paused && by === adminOf[k] && teamOf(i) === k && n > 0n && bal[i]! >= n;
          got = await ok(c.write.reclaim([agency, addr(people[i]!), n], { account: people[by]!.account }));
          if (want) { bal[i]! -= n; bal[by]! += n; }
        } else if (what === 'spend') {
          const by = r(6) ? meter : people[j]!; const m = r(3) ? BigInt(1 + r(30)) : n; const x = room(`spend ${i}`, t, HOUR); const all = room('spend', t, DAY);
          want = by === meter && !paused && m > 0n && !charge && bal[i]! >= m && x.used + m <= CAP && all.used + m <= MAX;
          got = await ok(c.write.consume([addr(people[i]!), m, 'office:steps', h(ref)], { account: by.account }));
          if (want) { count(`spend ${i}`, x, m); count('spend', all, m); charges.set(ref, { who: i, left: m }); bal[i]! -= m; tot[teamOf(i)]!.consumed += m; }
        } else {
          const by = [issuer, guardian, meter, people[i]!][r(4)]!;
          name = r(paused ? 4 : 8) ? 'unpause' : 'pause'; if (!paused && r(3)) name = 'pause';
          if (name === 'pause') {
            want = by === guardian || (by === issuer && !paused);
            got = await ok(c.write.pause({ account: by.account }));
            if (want && by === guardian) { byGuardian = true; guardianAt = t; } else if (want) byIssuer = true;
          } else {
            want = paused && (by === guardian || (by === issuer && (!byGuardian || t >= guardianAt + DAY)));
            got = await ok(c.write.unpause({ account: by.account }));
            if (want) { byGuardian = false; byIssuer = false; }
          }
        }
        assert.equal(got, want, `step ${step}: ${name} ${n} (${i}, ${j}, agency ${k}, paused ${paused}, balance ${bal[i]})`);
        seen[name]![got ? 0 : 1]++;
        assert.deepEqual(await Promise.all(people.map((p) => c.read.balanceOf([addr(p)]))), bal, `step ${step}: ${name}`);
        assert.equal(await c.read.totalSupply(), bal.reduce((a, b) => a + b, 0n));
        assert.deepEqual([await c.read.pausedByGuardian(), await c.read.pausedByIssuer()], [byGuardian, byIssuer]);
        for (const [x, id] of agencies.entries()) {
          const [, , issued, consumed, revoked] = await c.read.agencies([id]);
          assert.deepEqual({ issued, consumed, revoked }, tot[x]);
          assert.equal(issued - consumed - revoked, bal.slice(x * 3, x * 3 + 3).reduce((a, b) => a + b, 0n));
        }
      }
      for (const [ref, x] of paid) {
        const [, account, amount, reversed, shortfall] = await c.read.payments([h(ref)]);
        assert.deepEqual([account.toLowerCase(), amount, reversed, shortfall], [addr(people[x.who]!).toLowerCase(), x.amount, x.reversed, x.shortfall]);
      }
      for (const [ref, x] of charges) { const [, account, amount] = await c.read.charges([h(ref)]); assert.equal(account.toLowerCase(), addr(people[x.who]!).toLowerCase()); assert.equal(amount, x.left); }
    });
  }
});
