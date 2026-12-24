/**
 * Audit run-5, part F4 (docs/security-audit/run-5/part-F4): the PoC for F4-01, kept as a permanent regression test.
 * Each scenario runs twice: on AgencyCreditsV2 (live on DRIVE 369 Network, immutable), where it shows the finding as it
 * is, and on AgencyCreditsV3, where it shows the fix. Plus the property test the audit asked for (test-gaps #7): random
 * sequences of a copied issuer key's calls around the guardian's procedure never stop the handover to a safe key.
 * Batch B8 (22.12.2026) added: an approved key can take no other role either (meter, guardian), however slow the
 * guardian is; and the guardian's renewable pause is not for ever.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, keccak256, toHex, type Address } from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem } = await network.create({ override: { hardfork: 'shanghai' } });
const wallets = (await viem.getWalletClients()) as any[];
const [issuer, guardian, meter, admin] = wallets;
const test = await viem.getTestClient();
const addr = (w: any): Address => w.account.address;
const DAY = 86_400n;
const AGENCY = keccak256(toHex('agency:pilot'));
const later = async (seconds: bigint) => { await test.increaseTime({ seconds: Number(seconds) }); await test.mine({ blocks: 1 }); };
const deploy = async (name: 'AgencyCreditsV2' | 'AgencyCreditsV3') => {
  const c = (await viem.deployContract(name, ['Pilot Credits', 'PLT', addr(issuer), addr(guardian), addr(meter), 1_000n, 500_000n, DAY])) as any;
  await c.write.createAgency([AGENCY, addr(admin), 'Pilot agency'], { account: issuer.account });
  return c as any;
};

describe('run-5 F4-01: a pause made with the issuer key must not disarm the guardian', () => {
  it('V2 (as found): after an issuer pause the guardian cannot pause, and the issuer key lifts the pause at once', async () => {
    const c = await deploy('AgencyCreditsV2');
    await c.write.pause({ account: issuer.account });
    await assert.rejects(c.write.pause({ account: guardian.account }), /IsPaused/);
    assert.equal(await c.read.pausedByGuardian(), false);
    await c.write.unpause({ account: issuer.account }); // no delay: the pause was the issuer's
  });

  it('V3 (fixed): the guardian turns an issuer pause into its own, which the issuer key cannot lift at once', async () => {
    const c = await deploy('AgencyCreditsV3');
    await c.write.pause({ account: issuer.account });
    await c.write.pause({ account: guardian.account });
    assert.equal(await c.read.pausedByGuardian(), true);
    await assert.rejects(c.write.unpause({ account: issuer.account }), /TooEarly/);
  });

  const spoil = async (c: any, safe: any) => {
    await c.write.pause({ account: issuer.account }); // the copy pauses first
    await c.write.pause({ account: guardian.account }).catch(() => undefined); // V2 refuses; V3 takes it over
    await c.write.approveIssuer([addr(safe)], { account: issuer.account }); // the operator approves a safe key
    // the copy: lift the pause if it can, make the safe key a member, pause again
    await c.write.unpause({ account: issuer.account }).catch(() => undefined);
    await c.write.createAgency([keccak256(toHex('agency:spoil')), addr(safe), 'spoil'], { account: issuer.account }).catch(() => undefined);
    await c.write.pause({ account: issuer.account }).catch(() => undefined);
    await later(60n);
  };

  it('V2 (as found): the copy lifts its own pause and spoils the approved safe key, so the handover cannot start', async () => {
    const c = await deploy('AgencyCreditsV2');
    await spoil(c, wallets[9]);
    await assert.rejects(c.write.proposeIssuer([addr(wallets[9])], { account: guardian.account }), /RoleIsMember/);
  });

  it('V3 (fixed): the same moves leave the safe key untouched and the handover completes', async () => {
    const c = await deploy('AgencyCreditsV3');
    await spoil(c, wallets[9]);
    assert.equal(await c.read.agencyOf([addr(wallets[9])]), toHex(0, { size: 32 }));
    await c.write.proposeIssuer([addr(wallets[9])], { account: guardian.account });
    assert.equal(getAddress(await c.read.pendingIssuer()), getAddress(addr(wallets[9])));
    await later(DAY);
    await c.write.acceptIssuer({ account: wallets[9].account });
    assert.equal(getAddress(await c.read.issuer()), getAddress(addr(wallets[9])));
  });
});

// a small seeded generator, so a failure names a sequence that can be run again
const rng = (seed: number) => () => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return seed / 2 ** 31; };

describe('run-5 F4-01 property: whatever a copied issuer key does, the guardian\'s procedure hands the role to a safe key', () => {
  const victims = wallets.slice(4, 9); // accounts the copy may enrol, approve or name; the safe key is never among them

  for (let seed = 1; seed <= 12; seed++) {
    it(`sequence ${seed}`, async () => {
      const r = rng(seed);
      const c = await deploy('AgencyCreditsV3');
      const safe = wallets[10 + (seed % 8)]; // a key the operator makes fresh for the handover
      const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
      const copy = [
        () => c.write.pause({ account: issuer.account }),
        () => c.write.unpause({ account: issuer.account }),
        // once the approval is public (on chain), the copy knows the safe key and tries to enrol it too
        () => c.write.createAgency([keccak256(toHex(`agency:${r()}`)), addr(pick(next >= 2 ? [...victims, safe] : victims)), 'x'], { account: issuer.account }),
        () => c.write.approveIssuer([addr(pick(victims))], { account: issuer.account }),
        () => c.write.proposeGuardian([addr(pick(victims))], { account: issuer.account }),
        () => c.write.proposeMeter([addr(safe)], { account: issuer.account }),
        () => c.write.cancelIssuer({ account: issuer.account }),
        () => c.write.revoke([AGENCY, addr(admin), 1n, 'x'], { account: issuer.account }),
        () => later(BigInt(Math.floor(r() * 600))), // the procedure runs within hours, well inside changeDelay
      ];
      // the operator's procedure: the guardian pauses, the issuer key approves the safe key, the guardian proposes it
      let next = 0;
      const procedure = [
        () => c.write.pause({ account: guardian.account }),
        () => c.write.approveIssuer([addr(safe)], { account: issuer.account }),
        () => c.write.proposeIssuer([addr(safe)], { account: guardian.account }),
      ];
      for (let i = 0; i < 24; i++) {
        if (next < procedure.length && r() < 0.25) { await procedure[next++]!(); continue; }
        await pick(copy)().catch(() => undefined); // the copy's calls may revert; that is the point
      }
      while (next < procedure.length) {
        await procedure[next++]!();
        await pick(copy)().catch(() => undefined);
      }
      // the copy keeps trying after the proposal too
      for (let i = 0; i < 6; i++) await pick(copy)().catch(() => undefined);
      assert.equal(await c.read.pausedByGuardian(), true, `seed ${seed}: the guardian's pause holds`);
      await later(DAY);
      await c.write.acceptIssuer({ account: safe.account });
      assert.equal(getAddress(await c.read.issuer()), getAddress(addr(safe)), `seed ${seed}`);
    });
  }
});

describe('run-5 B8: an approved safe key can be given no other role before the guardian proposes it', () => {
  const setup = async () => {
    const c = await deploy('AgencyCreditsV3');
    await c.write.pause({ account: guardian.account });
    return { c, safe: wallets[9] };
  };

  it('the copy cannot make it the meter while the guardian is slow to propose it', async () => {
    const { c, safe } = await setup();
    await c.write.approveIssuer([addr(safe)], { account: issuer.account }); // public from here: the copy knows the key
    await c.write.proposeMeter([addr(safe)], { account: issuer.account });
    await later(DAY); // the guardian has not proposed it yet
    await assert.rejects(c.write.setMeter([addr(safe)], { account: issuer.account }), /RoleIsMember/);
    await c.write.proposeIssuer([addr(safe)], { account: guardian.account });
    await later(DAY);
    await c.write.acceptIssuer({ account: safe.account });
    assert.equal(getAddress(await c.read.issuer()), getAddress(addr(safe)));
  });

  it('nor the guardian, with a change proposed before the approval', async () => {
    const { c, safe } = await setup();
    await c.write.proposeGuardian([addr(safe)], { account: issuer.account });
    await later(7n * DAY);
    await c.write.approveIssuer([addr(safe)], { account: issuer.account });
    await assert.rejects(c.write.setGuardian([addr(safe)], { account: issuer.account }), /RoleIsMember/);
    await c.write.proposeIssuer([addr(safe)], { account: guardian.account });
  });

  for (let seed = 1; seed <= 12; seed++) {
    it(`property, a slow guardian, sequence ${seed}: whatever the copy does for days, the approved key can still be proposed and take the role`, async () => {
      const r = rng(seed);
      const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
      const { c, safe } = await setup();
      await c.write.approveIssuer([addr(safe)], { account: issuer.account });
      const by = { account: issuer.account };
      const copy = [
        () => c.write.pause(by),
        () => c.write.unpause(by), // the guardian's pause too, once changeDelay has passed
        () => c.write.createAgency([keccak256(toHex(`agency:${r()}`)), addr(safe), 'x'], by),
        () => c.write.proposeAgencyAdmin([AGENCY, addr(safe)], by),
        () => c.write.setAgencyAdmin([AGENCY, addr(safe)], by),
        () => c.write.proposeMeter([addr(safe)], by),
        () => c.write.setMeter([addr(safe)], by),
        () => c.write.proposeGuardian([addr(safe)], by),
        () => c.write.setGuardian([addr(safe)], by),
      ];
      for (let hours = 0; hours < 110; hours += 5) { // under five days, so the approval (a week) still counts at the end
        for (let i = 0; i < 4; i++) await pick(copy)().catch(() => undefined);
        await later(5n * 3_600n);
      }
      await c.write.proposeIssuer([addr(safe)], { account: guardian.account });
      await later(DAY);
      await c.write.acceptIssuer({ account: safe.account });
      assert.equal(getAddress(await c.read.issuer()), getAddress(addr(safe)), `seed ${seed}`);
    });
  }
});

describe('run-5 B8, the main risk of v3: the guardian\'s renewable pause is not for ever', () => {
  // A guardian gone wrong renews its pause every day, so the issuer never reaches changeDelay. It also keeps the
  // address named as its replacement proposed as the next issuer, and proposes it again right after every cancelIssuer.
  const hostile = async (replacements: any[]) => {
    const c = await deploy('AgencyCreditsV3');
    await c.write.pause({ account: guardian.account });
    for (const w of replacements) await c.write.proposeGuardian([addr(w)], { account: issuer.account });
    await c.write.proposeIssuer([addr(replacements[0])], { account: guardian.account });
    for (let day = 0; day < 7; day++) {
      await later(DAY - 60n);
      await c.write.pause({ account: guardian.account });
      await c.write.cancelIssuer({ account: issuer.account });
      await c.write.proposeIssuer([addr(replacements[0])], { account: guardian.account });
      await later(60n);
      await assert.rejects(c.write.unpause({ account: issuer.account }), /TooEarly/);
    }
    return c;
  };

  it('one replacement is enough: setGuardian ends the guardian\'s own nomination, even one made just before it', async () => {
    const next = wallets[7];
    const c = await hostile([next]);
    await c.write.cancelIssuer({ account: issuer.account });
    await c.write.proposeIssuer([addr(next)], { account: guardian.account }); // lands in between
    await c.write.setGuardian([addr(next)], { account: issuer.account });
    assert.equal(getAddress(await c.read.guardian()), getAddress(addr(next)));
    assert.equal(BigInt(await c.read.pendingIssuer()), 0n);
    await assert.rejects(c.write.pause({ account: guardian.account }), /NotGuardian/);
    await c.write.unpause({ account: next.account });
    assert.equal(await c.read.paused(), false);
  });
});

describe('run-5 F4-L2: revoke under the guardian\'s pause and without a ceiling', () => {
  const fund = async (c: any) => {
    await c.write.issue([AGENCY, addr(admin), 500_000n, 'invoice'], { account: issuer.account });
    await c.write.pause({ account: guardian.account });
  };
  it('V2 (as found): under the guardian\'s pause the issuer key takes everything at once', async () => {
    const c = await deploy('AgencyCreditsV2');
    await fund(c);
    await c.write.revoke([AGENCY, addr(admin), 500_000n, 'copied key'], { account: issuer.account });
    assert.equal(await c.read.balanceOf([addr(admin)]), 0n);
  });

  it('V3 (fixed): nothing under the pause; unpaused, at most maxIssue a day', async () => {
    const c = await deploy('AgencyCreditsV3');
    await fund(c);
    await assert.rejects(c.write.revoke([AGENCY, addr(admin), 1n, 'copied key'], { account: issuer.account }), /IsPaused|0x1309a563/);
    await c.write.unpause({ account: guardian.account });
    await later(DAY); // a fresh day for both counts
    await c.write.issue([AGENCY, addr(admin), 500_000n, 'second invoice'], { account: issuer.account });
    await c.write.revoke([AGENCY, addr(admin), 500_000n, 'one day'], { account: issuer.account });
    await assert.rejects(c.write.revoke([AGENCY, addr(admin), 1n, 'more'], { account: issuer.account }), /OverMaxRevoke|0xedea8b22/);
    assert.equal(await c.read.balanceOf([addr(admin)]), 500_000n);
  });
});
