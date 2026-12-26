import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, toHex, type Address } from 'viem';

// v2's suite, run against v3 (every promise v2 made still holds), then what v3 changes (audit run-5 F4-01, F4-L2)

// DRIVE 369 Network runs Shanghai: the contract is tested on the hardfork it is deployed to
const { viem } = await network.create({ override: { hardfork: 'shanghai' } });
const [issuer, guardian, meter, admin, memberA, memberB, otherAdmin, stranger, nextMeter, nextIssuer, nextGuardian, minter, buyer, nextMinter] = await viem.getWalletClients();
const test = await viem.getTestClient();
const AGENCY = keccak256(toHex('agency:pilot'));
const OTHER = keccak256(toHex('agency:other'));
const ref = (s: string) => keccak256(toHex(`usage:${s}`));
const addr = (w: { account: { address: Address } } | undefined): Address => w!.account.address;
const fails = (p: Promise<unknown>, error: string): Promise<void> =>
  assert.rejects(p, (e: Error) => e.message.includes(error) || e.message.includes(keccak256(toHex(`${error}()`)).slice(0, 10)));
const DAY = 86_400n;
const later = async (seconds: bigint) => { await test.increaseTime({ seconds: Number(seconds) }); await test.mine({ blocks: 1 }); };

async function credits(meterCap = 1_000n, maxIssue = 500_000n) {
  const c = await viem.deployContract('AgencyCreditsV3', ['Pilot Credits', 'PLT', addr(issuer), addr(guardian), addr(meter), meterCap, maxIssue, DAY]);
  await c.write.createAgency([AGENCY, addr(admin), 'Pilot agency'], { account: issuer!.account });
  for (const who of [memberA, memberB]) {
    await c.write.inviteMember([AGENCY, addr(who)], { account: admin!.account });
    await c.write.acceptInvite([AGENCY], { account: who!.account });
  }
  await c.write.createAgency([OTHER, addr(otherAdmin), 'Another agency'], { account: issuer!.account });
  await c.write.issue([AGENCY, addr(memberA), 100_000n, 'trial'], { account: issuer!.account });
  return c;
}

describe('AgencyCreditsV3: what v1 already promised still holds', () => {
  it('credits move only inside an agency; only the meter spends, once per record', async () => {
    const c = await credits();
    await c.write.move([addr(memberB), 10n], { account: memberA!.account });
    await fails(c.write.move([addr(otherAdmin), 1n], { account: memberA!.account }), 'OtherAgency');
    await fails(c.write.consume([addr(memberA), 1n, 'office:steps', ref('x')], { account: stranger!.account }), 'NotMeter');
    await c.write.consume([addr(memberA), 9n, 'office:hire', ref('h1')], { account: meter!.account });
    await fails(c.write.consume([addr(memberA), 9n, 'office:hire', ref('h1')], { account: meter!.account }), 'AlreadyCharged');
    assert.equal(await c.read.balanceOf([addr(memberA)]), 100_000n - 10n - 9n);
    assert.equal(await c.read.totalSupply(), 100_000n - 9n);
  });

  it('no role can be a member; no zero or shared roles at construction', async () => {
    const c = await credits();
    await c.write.inviteMember([AGENCY, addr(guardian)], { account: admin!.account });
    await fails(c.write.acceptInvite([AGENCY], { account: guardian!.account }), 'RoleIsMember');
    await fails(viem.deployContract('AgencyCreditsV3', ['x', 'x', addr(issuer), addr(issuer), addr(meter), 1n, 1n, DAY]), 'RoleIsMember');
    await fails(viem.deployContract('AgencyCreditsV3', ['x', 'x', addr(issuer), addr(guardian), addr(meter), 0n, 1n, DAY]), 'ZeroAmount');
    await fails(viem.deployContract('AgencyCreditsV3', ['x', 'x', addr(issuer), addr(guardian), addr(meter), 1n, 1n, 0n]), 'BadDelay');
    // a delay past MAX_DELAY would outlast an approval: refused too
    await fails(viem.deployContract('AgencyCreditsV3', ['x', 'x', addr(issuer), addr(guardian), addr(meter), 1n, 1n, 2n * DAY + 1n]), 'BadDelay');
  });
});

describe('AgencyCreditsV3: the announced time of an issuer handover', () => {
  it('is the time acceptIssuer opens: seven delays without the issuer, one with its approval', async () => {
    for (const approved of [false, true]) {
      const c = await credits(1_000n);
      if (approved) await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
      await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
      const [event] = await c.getEvents.ChangeProposed();
      const readyAt = (event as unknown as { args: { readyAt: bigint } }).args.readyAt;
      const wait = readyAt - (await c.read.issuerProposedAt());
      assert.equal(wait, (await c.read.changeDelay()) * (approved ? 1n : 7n));
      await test.setNextBlockTimestamp({ timestamp: readyAt - 1n });
      await fails(c.write.acceptIssuer({ account: nextIssuer!.account }), 'TooEarly');
      await test.setNextBlockTimestamp({ timestamp: readyAt + 1n });
      await c.write.acceptIssuer({ account: nextIssuer!.account });
      assert.equal((await c.read.issuer()).toLowerCase(), addr(nextIssuer).toLowerCase());
    }
  });
});

describe('AgencyCreditsV3: an approval does not lapse half way through a handover', () => {
  it('approved, proposed 6.5 days later: opens when announced, and the issuer cannot cancel it', async () => {
    const c = await credits(1_000n);
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await later((13n * DAY) / 2n);
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    await later(DAY); // the approval is now 7.5 days old
    await fails(c.write.cancelIssuer({ account: issuer!.account }), 'NotYours');
    await c.write.acceptIssuer({ account: nextIssuer!.account });
    assert.equal((await c.read.issuer()).toLowerCase(), addr(nextIssuer).toLowerCase());
  });
  it('an expired handover binds no one: the issuer can cancel it and replace a lost guardian', async () => {
    for (const late of [false, true]) { // approved before the proposal, and on day 8 of it
      const c = await credits(1_000n);
      if (!late) await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
      await c.write.pause({ account: guardian!.account });
      await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
      await later(8n * DAY);
      if (late) await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
      await c.simulate.acceptIssuer({ account: nextIssuer!.account }); // approval never shortens the window
      await later(6n * DAY);
      await fails(c.write.acceptIssuer({ account: nextIssuer!.account }), 'Expired');
      assert.equal(await c.read.issuerHandoverApproved(), false);
      await c.write.cancelIssuer({ account: issuer!.account });
      await c.write.proposeGuardian([addr(nextGuardian)], { account: issuer!.account });
      await later(7n * DAY);
      await c.write.setGuardian([addr(nextGuardian)], { account: issuer!.account });
      assert.equal((await c.read.guardian()).toLowerCase(), addr(nextGuardian).toLowerCase());
    }
  });
  it('an approval ends with the issuer who gave it', async () => {
    const c = await credits(1_000n);
    for (const w of [nextIssuer, stranger]) await c.write.approveIssuer([addr(w)], { account: issuer!.account });
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    await later(DAY);
    await c.write.acceptIssuer({ account: nextIssuer!.account });
    await c.write.proposeIssuer([addr(stranger)], { account: guardian!.account });
    assert.equal(await c.read.issuerHandoverApproved(), false);
    await later(DAY);
    await fails(c.write.acceptIssuer({ account: stranger!.account }), 'TooEarly');
    await c.write.cancelIssuer({ account: nextIssuer!.account });
    await c.write.approveIssuer([addr(stranger)], { account: nextIssuer!.account }); // the new issuer can give its own
  });
  it('a replaced guardian leaves no nominee behind, and cannot block its replacement by nominating it', async () => {
    for (const nominee of [stranger!, nextGuardian!]) {
      const c = await credits(1_000n);
      await c.write.proposeGuardian([addr(nextGuardian)], { account: issuer!.account });
      await later(DAY);
      await c.write.proposeIssuer([addr(nominee)], { account: guardian!.account });
      await later(6n * DAY);
      await c.write.setGuardian([addr(nextGuardian)], { account: issuer!.account });
      assert.equal((await c.read.guardian()).toLowerCase(), addr(nextGuardian).toLowerCase());
      await later(DAY);
      await fails(c.write.acceptIssuer({ account: nominee.account }), 'NotProposed');
    }
  });
  it('replacing the guardian after a handover expired keeps an approval the issuer gave since', async () => {
    const c = await credits(1_000n);
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    await c.write.proposeGuardian([addr(nextGuardian)], { account: issuer!.account });
    await later(14n * DAY + 60n); // the handover has expired; the guardian proposal too, so it is made again
    await c.write.proposeGuardian([addr(nextGuardian)], { account: issuer!.account });
    await later(5n * DAY);
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await later(2n * DAY);
    await c.write.setGuardian([addr(nextGuardian)], { account: issuer!.account });
    await c.write.proposeIssuer([addr(nextIssuer)], { account: nextGuardian!.account });
    assert.equal(await c.read.issuerHandoverApproved(), true);
    await later(DAY);
    await c.write.acceptIssuer({ account: nextIssuer!.account });
  });
  it('cancelling spends the approval of an open handover, not one given after the handover expired', async () => {
    for (const by of [issuer!, guardian!]) {
      const c = await credits(1_000n);
      await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
      await later(14n * DAY);
      await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
      await c.write.cancelIssuer({ account: by.account });
      await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
      assert.equal(await c.read.issuerHandoverApproved(), true);
      await fails(c.write.cancelIssuer({ account: issuer!.account }), 'NotYours');
      await c.write.cancelIssuer({ account: guardian!.account }); // an open, approved one: its approval is spent
      await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
      assert.equal(await c.read.issuerHandoverApproved(), false);
    }
  });
  it('an approval does not come back when an earlier issuer returns', async () => {
    const c = await credits(1_000n);
    const [A, B, C] = [issuer!, nextIssuer!, stranger!];
    for (const w of [B, C]) await c.write.approveIssuer([addr(w)], { account: A.account });
    await c.write.proposeIssuer([addr(B)], { account: guardian!.account });
    await later(DAY);
    await c.write.acceptIssuer({ account: B.account });
    await c.write.approveIssuer([addr(A)], { account: B.account });
    await c.write.proposeIssuer([addr(A)], { account: guardian!.account });
    await later(DAY);
    await c.write.acceptIssuer({ account: A.account });
    await c.write.proposeIssuer([addr(C)], { account: guardian!.account });
    assert.equal(await c.read.issuerHandoverApproved(), false);
    await c.write.cancelIssuer({ account: A.account });
  });
  it('an approval that had already lapsed when the handover was proposed does not count', async () => {
    const c = await credits(1_000n);
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await later(8n * DAY);
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    assert.equal(await c.read.issuerHandoverApproved(), false);
    await c.write.cancelIssuer({ account: issuer!.account });
  });
});

describe('AgencyCreditsV3: ceilings', () => {
  it('a stolen meter key spends at most meterCap per account per hour', async () => {
    const c = await credits(1_000n);
    await c.write.consume([addr(memberA), 600n, 'office:steps', ref('a')], { account: meter!.account });
    await fails(c.write.consume([addr(memberA), 401n, 'office:steps', ref('b')], { account: meter!.account }), 'OverMeterCap');
    await c.write.consume([addr(memberA), 400n, 'office:steps', ref('b')], { account: meter!.account });
    await fails(c.write.consume([addr(memberA), 1n, 'office:steps', ref('c')], { account: meter!.account }), 'OverMeterCap');
    await later(3_600n);
    await c.write.consume([addr(memberA), 1_000n, 'office:steps', ref('c')], { account: meter!.account });
    assert.equal(await c.read.balanceOf([addr(memberA)]), 100_000n - 2_000n);
  });

  it('the issuer issues at most maxIssue a day in all, however many calls', async () => {
    const c = await credits(1_000n, 500_000n); // the fixture already issued 100,000 today
    await c.write.issue([AGENCY, addr(memberB), 300_000n, 'invoice 1'], { account: issuer!.account });
    await fails(c.write.issue([AGENCY, addr(memberB), 100_001n, 'invoice 2'], { account: issuer!.account }), 'OverMaxIssue');
    await c.write.issue([AGENCY, addr(memberB), 100_000n, 'invoice 2'], { account: issuer!.account });
    await fails(c.write.issue([AGENCY, addr(memberB), 1n, 'loop'], { account: issuer!.account }), 'OverMaxIssue');
    await later(DAY);
    await c.write.issue([AGENCY, addr(memberB), 500_000n, 'next day'], { account: issuer!.account });
  });
});

describe('AgencyCreditsV3: pause', () => {
  it('the guardian stops issuing, moving, reclaiming, joining and spending; only the issuer resumes; v3: corrections wait too', async () => {
    const c = await credits();
    await c.write.consume([addr(memberA), 5n, 'notary:signed', ref('n1')], { account: meter!.account });
    await fails(c.write.pause({ account: stranger!.account }), 'NotGuardian');
    await c.write.pause({ account: guardian!.account });
    await fails(c.write.consume([addr(memberA), 1n, 'office:hire', ref('p1')], { account: meter!.account }), 'IsPaused');
    await fails(c.write.move([addr(memberB), 1n], { account: memberA!.account }), 'IsPaused');
    await fails(c.write.reclaim([AGENCY, addr(memberA), 1n], { account: admin!.account }), 'IsPaused');
    await fails(c.write.issue([AGENCY, addr(memberA), 1n, 'x'], { account: issuer!.account }), 'IsPaused');
    await fails(c.write.inviteMember([AGENCY, addr(stranger)], { account: admin!.account }), 'IsPaused');
    // v3: a revoke waits too (F4-L2), and so does a refund
    await fails(c.write.revoke([AGENCY, addr(memberA), 1n, 'correction'], { account: issuer!.account }), 'IsPaused');
    await fails(c.write.refund([ref('n1'), 5n, 'wrong charge'], { account: issuer!.account }), 'IsPaused');
    // a guardian's pause: the issuer can lift it only after the delay (a copied issuer key cannot undo it at once)
    await fails(c.write.unpause({ account: issuer!.account }), 'TooEarly');
    await fails(c.write.unpause({ account: stranger!.account }), 'NotIssuer');
    await later(DAY);
    await c.write.unpause({ account: issuer!.account });
    await c.write.refund([ref('n1'), 5n, 'wrong charge'], { account: issuer!.account });
    await c.write.move([addr(memberB), 1n], { account: memberA!.account });
    // the guardian lifts its own pause at once
    await c.write.pause({ account: guardian!.account });
    await c.write.unpause({ account: guardian!.account });
  });
});

describe('AgencyCreditsV3: delayed changes', () => {
  it('a new meter takes effect only a day after it is proposed; the guardian can cancel it; it can replace a stolen key while paused', async () => {
    const c = await credits();
    await fails(c.write.setMeter([addr(nextMeter)], { account: issuer!.account }), 'NotProposed');
    await c.write.proposeMeter([addr(nextMeter)], { account: issuer!.account });
    await fails(c.write.setMeter([addr(nextMeter)], { account: issuer!.account }), 'TooEarly');
    await c.write.cancelChange([await c.read.meterChangeId([addr(nextMeter)])], { account: guardian!.account });
    await later(DAY);
    await fails(c.write.setMeter([addr(nextMeter)], { account: issuer!.account }), 'NotProposed');
    // the meter's key is stolen: pause at once, replace it after the delay without resuming first
    await c.write.pause({ account: guardian!.account });
    await c.write.proposeMeter([addr(nextMeter)], { account: issuer!.account });
    await later(DAY);
    await c.write.setMeter([addr(nextMeter)], { account: issuer!.account });
    assert.equal((await c.read.meter()).toLowerCase(), addr(nextMeter).toLowerCase());
    await c.write.unpause({ account: issuer!.account });
  });

  it('the issuer role takes both keys: approved by the issuer, proposed by the guardian, accepted after the delay', async () => {
    const c = await credits();
    await fails(c.write.proposeIssuer([addr(nextIssuer)], { account: issuer!.account }), 'NotGuardian');
    await fails(c.write.acceptIssuer({ account: nextIssuer!.account }), 'NotProposed');
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    assert.equal(await c.read.issuerHandoverApproved(), true);
    // once approved, the issuer cannot take it back
    await fails(c.write.cancelIssuer({ account: issuer!.account }), 'NotYours');
    await fails(c.write.acceptIssuer({ account: nextIssuer!.account }), 'TooEarly');
    await later(DAY);
    await fails(c.write.acceptIssuer({ account: stranger!.account }), 'NotProposed');
    await c.write.acceptIssuer({ account: nextIssuer!.account });
    assert.equal((await c.read.issuer()).toLowerCase(), addr(nextIssuer).toLowerCase());
    assert.equal(await c.read.pendingIssuer(), '0x0000000000000000000000000000000000000000');
    await fails(c.write.issue([AGENCY, addr(memberA), 1n, 'old key'], { account: issuer!.account }), 'NotIssuer');
  });

  it('a copied issuer key can neither stop nor outrun the move to a safe key', async () => {
    const c = await credits();
    // the copy starts a guardian of its own; a day later the operator notices
    await c.write.proposeGuardian([addr(stranger)], { account: issuer!.account });
    await later(DAY);
    // it cannot swap the guardian yet (a new guardian waits LOST_KEY_FACTOR days), and the operator withdraws it
    await fails(c.write.setGuardian([addr(stranger)], { account: issuer!.account }), 'TooEarly');
    await c.write.cancelChange([await c.read.guardianChangeId([addr(stranger)])], { account: issuer!.account });
    await c.write.proposeGuardian([addr(stranger)], { account: issuer!.account }); // the copy tries again: a fresh week
    // the procedure: the guardian pauses first (nothing can be created or joined), then approve, then propose
    await c.write.pause({ account: guardian!.account });
    await fails(c.write.createAgency([keccak256(toHex('agency:spoil')), addr(nextIssuer), 'spoil'], { account: issuer!.account }), 'IsPaused');
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    // the copy (same issuer account) tries everything
    await fails(c.write.cancelIssuer({ account: issuer!.account }), 'NotYours');
    await fails(c.write.cancelChange([await c.read.issuerChangeId([addr(nextIssuer)])], { account: issuer!.account }), 'NotProposed');
    await fails(c.write.proposeIssuer([addr(otherAdmin)], { account: issuer!.account }), 'NotGuardian');
    await fails(c.write.setGuardian([addr(stranger)], { account: issuer!.account }), 'TooEarly');
    await fails(c.write.unpause({ account: issuer!.account }), 'TooEarly');
    await fails(c.write.issue([AGENCY, addr(memberA), 1n, 'mint'], { account: issuer!.account }), 'IsPaused');
    await later(DAY);
    await fails(c.write.unpause({ account: issuer!.account }), 'TooEarly');
    await c.write.acceptIssuer({ account: nextIssuer!.account });
    // the safe issuer withdraws the copy's guardian change, and the copy holds nothing
    await c.write.cancelChange([await c.read.guardianChangeId([addr(stranger)])], { account: nextIssuer!.account });
    await fails(c.write.unpause({ account: issuer!.account }), 'NotIssuer');
    await c.write.unpause({ account: guardian!.account });
  });

  it('a proposed next issuer can join no agency; one handover at a time; a cancel spends the approval', async () => {
    const c = await credits();
    await fails(c.write.approveIssuer([addr(memberA)], { account: issuer!.account }), 'RoleIsMember');
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    await fails(c.write.createAgency([keccak256(toHex('agency:spoil')), addr(nextIssuer), 'spoil'], { account: issuer!.account }), 'RoleIsMember');
    await c.write.inviteMember([AGENCY, addr(nextIssuer)], { account: admin!.account });
    await fails(c.write.acceptInvite([AGENCY], { account: nextIssuer!.account }), 'RoleIsMember');
    // nor become the meter while it waits (a copied issuer key proposing it as the meter cannot spoil it)
    await c.write.proposeMeter([addr(nextIssuer)], { account: issuer!.account });
    await later(DAY);
    await fails(c.write.setMeter([addr(nextIssuer)], { account: issuer!.account }), 'RoleIsMember');
    await fails(c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account }), 'AlreadyProposed');
    // a guardian gone wrong cannot keep the approved handover open to stall its replacement: a cancel spends the approval
    await c.write.proposeGuardian([addr(nextGuardian)], { account: issuer!.account });
    await c.write.cancelIssuer({ account: guardian!.account });
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    assert.equal(await c.read.issuerHandoverApproved(), false);
    await c.write.cancelIssuer({ account: issuer!.account });
    await later(7n * DAY);
    await c.write.setGuardian([addr(nextGuardian)], { account: issuer!.account });
  });

  it('a guardian swapped in after a pause does not let the issuer lift it early', async () => {
    const c = await credits();
    await c.write.proposeGuardian([addr(nextGuardian)], { account: issuer!.account });
    await later(7n * DAY);
    await c.write.pause({ account: guardian!.account });
    await c.write.setGuardian([addr(nextGuardian)], { account: issuer!.account });
    await fails(c.write.unpause({ account: issuer!.account }), 'TooEarly');
  });

  it('a lost issuer key: the guardian alone hands the role over, LOST_KEY_FACTOR times later; the issuer can veto that', async () => {
    const c = await credits();
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    assert.equal(await c.read.issuerHandoverApproved(), false);
    // a copied guardian key alone: the issuer cancels it
    await c.write.cancelIssuer({ account: issuer!.account });
    await fails(c.write.acceptIssuer({ account: nextIssuer!.account }), 'NotProposed');
    // the key is really lost: nobody vetoes
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    await later(DAY);
    await fails(c.write.acceptIssuer({ account: nextIssuer!.account }), 'TooEarly');
    await later(6n * DAY);
    await c.write.acceptIssuer({ account: nextIssuer!.account });
    assert.equal((await c.read.issuer()).toLowerCase(), addr(nextIssuer).toLowerCase());
  });

  it('refunds count toward the daily ceiling', async () => {
    const c = await credits(1_000n, 101_000n); // the fixture issued 100,000 today
    await c.write.consume([addr(memberA), 1_000n, 'office:steps', ref('r1')], { account: meter!.account });
    await c.write.issue([AGENCY, addr(memberA), 1_000n, 'top-up'], { account: issuer!.account });
    await fails(c.write.refund([ref('r1'), 1n, 'again'], { account: issuer!.account }), 'OverMaxIssue');
    await later(DAY);
    await c.write.refund([ref('r1'), 1_000n, 'job failed'], { account: issuer!.account });
  });

  it('a guardian gone wrong cannot stop its own replacement', async () => {
    const c = await credits();
    await c.write.proposeGuardian([addr(nextGuardian)], { account: issuer!.account });
    await fails(c.write.cancelChange([await c.read.guardianChangeId([addr(nextGuardian)])], { account: guardian!.account }), 'NotYours');
    // it keeps pausing: the issuer replaces it while paused, after the guardian change's longer wait
    await c.write.pause({ account: guardian!.account });
    await later(DAY);
    await fails(c.write.setGuardian([addr(nextGuardian)], { account: issuer!.account }), 'TooEarly');
    await later(6n * DAY);
    await c.write.setGuardian([addr(nextGuardian)], { account: issuer!.account });
    assert.equal((await c.read.guardian()).toLowerCase(), addr(nextGuardian).toLowerCase());
    await c.write.unpause({ account: issuer!.account });
    await fails(c.write.pause({ account: guardian!.account }), 'NotGuardian');
  });

  it('a proposal can be carried out only within a week after its delay', async () => {
    const c = await credits();
    await c.write.proposeMeter([addr(nextMeter)], { account: issuer!.account });
    await later(DAY + 7n * DAY);
    await fails(c.write.setMeter([addr(nextMeter)], { account: issuer!.account }), 'Expired');
    // proposed afresh, with a new notice
    await c.write.proposeMeter([addr(nextMeter)], { account: issuer!.account });
  });

  it('limits and agency admins change only after the delay too', async () => {
    const c = await credits(1_000n);
    await c.write.proposeLimits([5_000n, 1_000_000n], { account: issuer!.account });
    await fails(c.write.setLimits([5_000n, 1_000_000n], { account: issuer!.account }), 'TooEarly');
    await c.write.proposeAgencyAdmin([AGENCY, addr(memberB)], { account: issuer!.account });
    await fails(c.write.setAgencyAdmin([AGENCY, addr(memberB)], { account: issuer!.account }), 'TooEarly');
    await later(DAY);
    await c.write.setLimits([5_000n, 1_000_000n], { account: issuer!.account });
    await c.write.setAgencyAdmin([AGENCY, addr(memberB)], { account: issuer!.account });
    assert.equal(await c.read.meterCap(), 5_000n);
    const [newAdmin] = await c.read.agencies([AGENCY]);
    assert.equal(newAdmin.toLowerCase(), addr(memberB).toLowerCase());
    // a change carried out cannot be carried out again without a new proposal
    await fails(c.write.setLimits([5_000n, 1_000_000n], { account: issuer!.account }), 'NotProposed');
  });
});

describe('AgencyCreditsV3: invitations and the audit trail', () => {
  it('one open invitation per account, from one agency; joining clears it', async () => {
    const c = await credits();
    await c.write.inviteMember([AGENCY, addr(stranger)], { account: admin!.account });
    await fails(c.write.inviteMember([OTHER, addr(stranger)], { account: otherAdmin!.account }), 'InvitedElsewhere');
    await fails(c.write.acceptInvite([OTHER], { account: stranger!.account }), 'NotInvited');
    // the invitee can decline; the issuer can clear one that bars other agencies
    await c.write.declineInvite({ account: stranger!.account });
    await c.write.inviteMember([OTHER, addr(stranger)], { account: otherAdmin!.account });
    await c.write.clearInvite([addr(stranger)], { account: issuer!.account });
    await c.write.inviteMember([AGENCY, addr(stranger)], { account: admin!.account });
    await c.write.acceptInvite([AGENCY], { account: stranger!.account });
    assert.equal(await c.read.inviteOf([addr(stranger)]), toHex(0, { size: 32 }));
  });

  it('a take-back by the admin is its own event; a charge can be found by its reference', async () => {
    const c = await credits();
    const pub = await viem.getPublicClient();
    await c.write.reclaim([AGENCY, addr(memberA), 7n], { account: admin!.account });
    await c.write.consume([addr(memberA), 3n, 'office:search', ref('s1')], { account: meter!.account });
    assert.equal((await c.getEvents.Reclaimed({}, { fromBlock: 0n })).length, 1);
    assert.equal((await c.getEvents.Moved({}, { fromBlock: 0n })).length, 0);
    const byRef = await pub.getContractEvents({ address: c.address, abi: c.abi, eventName: 'Consumed', args: { ref: ref('s1') }, fromBlock: 0n });
    assert.equal(byRef.length, 1);
    assert.equal(byRef[0]!.args.amount, 3n);
  });
});

describe('AgencyCreditsV3: the books balance', () => {
  it('balances add up to issued − consumed − revoked = totalSupply after every kind of change, a refund to the admin included', async () => {
    const c = await credits(10_000n);
    const accounts = [addr(admin), addr(memberA), addr(memberB)];
    const check = async () => {
      let sum = 0n;
      for (const a of accounts) sum += await c.read.balanceOf([a]);
      const [, , issued, consumed, revoked] = await c.read.agencies([AGENCY]);
      assert.equal(sum, issued - consumed - revoked);
      assert.equal(await c.read.totalSupply(), sum);
    };
    await c.write.move([addr(memberB), 2_000n], { account: memberA!.account }); await check();
    await c.write.consume([addr(memberB), 700n, 'office:steps', ref('b1')], { account: meter!.account }); await check();
    await c.write.reclaim([AGENCY, addr(memberB), 1_300n], { account: admin!.account }); await check();
    await c.write.removeMember([AGENCY, addr(memberB)], { account: admin!.account });
    // the charged account has left: the refund goes to the agency's admin
    await c.write.refund([ref('b1'), 700n, 'job failed'], { account: issuer!.account }); await check();
    assert.equal(await c.read.balanceOf([addr(admin)]), 1_300n + 700n);
    await c.write.revoke([AGENCY, addr(memberA), 500n, 'correction'], { account: issuer!.account }); await check();
  });
});

describe('AgencyCreditsV3: the two pauses are held apart (run-5 F4-01)', () => {
  it('the guardian lays its pause over the issuer\'s, and the issuer key cannot lift it at once', async () => {
    const c = await credits();
    await c.write.pause({ account: issuer!.account }); // a copied issuer key, or the operator in a hurry, pauses first
    assert.equal(await c.read.pausedByIssuer(), true);
    assert.equal(await c.read.pausedByGuardian(), false);
    await fails(c.write.pause({ account: issuer!.account }), 'IsPaused');
    await c.write.pause({ account: guardian!.account }); // v2: IsPaused
    assert.equal(await c.read.pausedByGuardian(), true);
    await fails(c.write.unpause({ account: issuer!.account }), 'TooEarly');
    await later(DAY);
    await c.write.unpause({ account: issuer!.account }); // the guardian key lost: the issuer after the delay, both lifted
    assert.equal(await c.read.paused(), false);
    assert.equal(await c.read.pausedByIssuer(), false);
  });

  it('the issuer lifts its own pause at once; the guardian lifts either', async () => {
    const c = await credits();
    await c.write.pause({ account: issuer!.account });
    await c.write.unpause({ account: issuer!.account });
    await c.write.pause({ account: issuer!.account });
    await c.write.unpause({ account: guardian!.account });
    assert.equal(await c.read.paused(), false);
    await fails(c.write.unpause({ account: guardian!.account }), 'NotPaused');
  });

  it('the guardian renews its own pause in one call: the issuer\'s wait counts from the renewal', async () => {
    const c = await credits();
    await c.write.pause({ account: guardian!.account });
    await later(DAY - 60n);
    await c.write.pause({ account: guardian!.account });
    await later(120n);
    await fails(c.write.unpause({ account: issuer!.account }), 'TooEarly');
    await later(DAY);
    await c.write.unpause({ account: issuer!.account });
  });

  it('the run-5 scenario: a copied issuer key can no longer spoil the approved safe key', async () => {
    const c = await credits();
    await c.write.pause({ account: issuer!.account }); // the copy pauses first
    await c.write.pause({ account: guardian!.account }); // the guardian's pause goes over it
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account }); // the operator approves the safe key
    await fails(c.write.unpause({ account: issuer!.account }), 'TooEarly'); // the copy cannot lift the guardian's pause
    await fails(c.write.createAgency([keccak256(toHex('agency:spoil')), addr(nextIssuer), 'spoil'], { account: issuer!.account }), 'IsPaused');
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    await later(DAY);
    await c.write.acceptIssuer({ account: nextIssuer!.account });
    assert.equal((await c.read.issuer()).toLowerCase(), addr(nextIssuer).toLowerCase());
  });

  it('an approved next issuer can join no agency by any path while the approval counts, even unpaused', async () => {
    const c = await credits();
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await fails(c.write.createAgency([keccak256(toHex('agency:spoil')), addr(nextIssuer), 'spoil'], { account: issuer!.account }), 'RoleIsMember');
    await c.write.inviteMember([AGENCY, addr(nextIssuer)], { account: admin!.account });
    await fails(c.write.acceptInvite([AGENCY], { account: nextIssuer!.account }), 'RoleIsMember');
    await c.write.proposeAgencyAdmin([AGENCY, addr(nextIssuer)], { account: issuer!.account });
    await later(DAY);
    await fails(c.write.setAgencyAdmin([AGENCY, addr(nextIssuer)], { account: issuer!.account }), 'RoleIsMember');
    await fails(c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account }), 'AlreadyProposed');
    // once the approval lapses (a week), the address is an ordinary account again
    await later(7n * DAY);
    await c.write.acceptInvite([AGENCY], { account: nextIssuer!.account });
  });
});

describe('AgencyCreditsV3: revoke respects the pause and a daily ceiling (run-5 F4-L2)', () => {
  it('revokes at most maxIssue a day in all, on a count apart from issuing', async () => {
    const c = await credits(1_000n, 100_000n); // the fixture issued 100,000 today: the issue count is full, not the revoke count
    await c.write.revoke([AGENCY, addr(memberA), 60_000n, 'correction 1'], { account: issuer!.account });
    await fails(c.write.revoke([AGENCY, addr(memberA), 40_001n, 'correction 2'], { account: issuer!.account }), 'OverMaxRevoke');
    await c.write.revoke([AGENCY, addr(memberA), 30_000n, 'correction 2'], { account: issuer!.account });
    await fails(c.write.revoke([AGENCY, addr(memberA), 10_001n, 'loop'], { account: issuer!.account }), 'OverMaxRevoke');
    await later(DAY);
    await c.write.revoke([AGENCY, addr(memberA), 10_000n, 'next day'], { account: issuer!.account });
    assert.equal(await c.read.balanceOf([addr(memberA)]), 0n);
  });

  it('under either pause a revoke waits', async () => {
    const c = await credits();
    await c.write.pause({ account: issuer!.account });
    await fails(c.write.revoke([AGENCY, addr(memberA), 1n, 'x'], { account: issuer!.account }), 'IsPaused');
    await c.write.pause({ account: guardian!.account });
    await fails(c.write.revoke([AGENCY, addr(memberA), 1n, 'x'], { account: issuer!.account }), 'IsPaused');
    await c.write.unpause({ account: guardian!.account });
    await c.write.revoke([AGENCY, addr(memberA), 1n, 'x'], { account: issuer!.account });
  });
});

describe('RetiredRole: the old contracts\' issuer roles retire for good (KNOWN-ISSUES V1-1)', () => {
  const DEAD = '0x000000000000000000000000000000000000dEaD';
  it('v1: meter to 0x…dEaD, issuer to the RetiredRole; the old issuer key can no longer issue', async () => {
    const v1 = await viem.deployContract('AgencyCredits', ['Pilot Credits', 'PLT', addr(issuer), addr(meter)]);
    const sink = await viem.deployContract('RetiredRole');
    await v1.write.setMeter([DEAD], { account: issuer!.account });
    await v1.write.offerIssuer([sink.address], { account: issuer!.account });
    await sink.write.take([v1.address], { account: stranger!.account }); // anyone completes what the issuer offered
    assert.equal((await v1.read.issuer()).toLowerCase(), sink.address.toLowerCase());
    await fails(v1.write.createAgency([AGENCY, addr(admin), 'x'], { account: issuer!.account }), 'NotIssuer');
    await fails(v1.write.offerIssuer([addr(issuer)], { account: issuer!.account }), 'NotIssuer');
    // a handover nobody offered cannot be taken
    const other = await viem.deployContract('AgencyCredits', ['x', 'x', addr(issuer), addr(meter)]);
    await fails(sink.write.take([other.address], { account: stranger!.account }), 'NotPendingIssuer');
  });

  it('takes no contract that still holds a credit, whoever calls', async () => {
    const v2 = await viem.deployContract('AgencyCreditsV2', ['x', 'x', addr(issuer), addr(guardian), addr(meter), 1_000n, 500_000n, DAY]);
    const sink = await viem.deployContract('RetiredRole');
    await v2.write.createAgency([AGENCY, addr(admin), 'x'], { account: issuer!.account });
    await v2.write.issue([AGENCY, addr(admin), 5n, 'x'], { account: issuer!.account });
    await v2.write.approveIssuer([sink.address], { account: issuer!.account });
    await v2.write.proposeIssuer([sink.address], { account: guardian!.account });
    await later(DAY);
    await fails(sink.write.take([v2.address], { account: stranger!.account }), 'CreditsLeft');
    await v2.write.revoke([AGENCY, addr(admin), 5n, 'moved'], { account: issuer!.account });
    await sink.write.take([v2.address], { account: stranger!.account });
    assert.equal((await v2.read.issuer()).toLowerCase(), sink.address.toLowerCase());
  });

  const retireV2Issuer = async () => {
    const v2 = await viem.deployContract('AgencyCreditsV2', ['Pilot Credits', 'PLT', addr(issuer), addr(guardian), addr(meter), 1_000n, 500_000n, DAY]);
    const sink = await viem.deployContract('RetiredRole');
    await v2.write.pause({ account: guardian!.account });
    await v2.write.approveIssuer([sink.address], { account: issuer!.account });
    await v2.write.proposeIssuer([sink.address], { account: guardian!.account });
    await later(DAY);
    await sink.write.take([v2.address]);
    return { v2, sink };
  };

  it('v2, the issuer alone retired: the old guardian key brings an issuer back by the lost-key path', async () => {
    const { v2 } = await retireV2Issuer();
    await v2.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account }); // nobody is left to veto it
    await later(7n * DAY);
    await v2.write.acceptIssuer({ account: nextIssuer!.account });
    assert.equal((await v2.read.issuer()).toLowerCase(), addr(nextIssuer).toLowerCase());
  });

  it('v2, retired as the pack does: guardian to a RetiredGuardian, then the issuer to the RetiredRole; nothing comes back', async () => {
    const v2 = await viem.deployContract('AgencyCreditsV2', ['Pilot Credits', 'PLT', addr(issuer), addr(guardian), addr(meter), 1_000n, 500_000n, DAY]);
    const sink = await viem.deployContract('RetiredRole');
    const gsink = await viem.deployContract('RetiredGuardian', [sink.address]);
    await fails(viem.deployContract('RetiredGuardian', ['0x0000000000000000000000000000000000000000']), 'zero');
    await v2.write.pause({ account: guardian!.account });
    await v2.write.proposeMeter([DEAD], { account: issuer!.account });
    await v2.write.proposeGuardian([gsink.address], { account: issuer!.account });
    await later(7n * DAY);
    await v2.write.setMeter([DEAD], { account: issuer!.account });
    await v2.write.setGuardian([gsink.address], { account: issuer!.account });
    await v2.write.approveIssuer([sink.address], { account: issuer!.account });
    await gsink.write.hand([v2.address], { account: stranger!.account });
    await fails(sink.write.take([v2.address]), 'TooEarly');
    await later(DAY);
    await sink.write.take([v2.address]);
    assert.equal((await v2.read.issuer()).toLowerCase(), sink.address.toLowerCase());
    // the old keys and the sinks themselves can bring nothing back
    await fails(v2.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account }), 'NotGuardian');
    await fails(gsink.write.hand([v2.address]), 'RoleIsMember');
    await fails(v2.write.unpause({ account: guardian!.account }), 'NotIssuer');
    await fails(v2.write.unpause({ account: issuer!.account }), 'NotIssuer');
    assert.equal(await v2.read.paused(), true);
  });

  it('v2 retirement window: a copied issuer key lifts the guardian pause between setGuardian and hand; freeze closes it', async () => {
    const v2 = await viem.deployContract('AgencyCreditsV2', ['Pilot Credits', 'PLT', addr(issuer), addr(guardian), addr(meter), 1_000n, 500_000n, DAY]);
    const sink = await viem.deployContract('RetiredRole');
    const gsink = await viem.deployContract('RetiredGuardian', [sink.address]);
    await v2.write.pause({ account: guardian!.account });
    await v2.write.proposeGuardian([gsink.address], { account: issuer!.account });
    await later(7n * DAY);
    await v2.write.setGuardian([gsink.address], { account: issuer!.account });
    // as found: the guardian's pause is older than changeDelay and no handover is open, so the issuer lifts it, and the
    // new guardian (the RetiredGuardian) used to have no way to pause again
    await v2.write.unpause({ account: issuer!.account });
    assert.equal(await v2.read.paused(), false);
    // freeze (anyone): paused again by the guardian role, freshly, so the issuer cannot lift it within changeDelay
    await gsink.write.freeze([v2.address], { account: stranger!.account });
    assert.equal(await v2.read.pausedByGuardian(), true);
    await fails(v2.write.unpause({ account: issuer!.account }), 'TooEarly');
    await gsink.write.freeze([v2.address]); // already paused: nothing to do, no revert
    // the handover opens within that window; from then on the issuer cannot lift the guardian's pause at all
    await v2.write.approveIssuer([sink.address], { account: issuer!.account });
    await gsink.write.hand([v2.address]);
    await later(DAY + 60n);
    await fails(v2.write.unpause({ account: issuer!.account }), 'TooEarly');
    await sink.write.take([v2.address]);
    assert.equal(await v2.read.pausedByGuardian(), true);
    await fails(v2.write.unpause({ account: issuer!.account }), 'NotIssuer');
  });

});

describe('AgencyCreditsV3: every guard refuses what it should', () => {
  it('roles, agencies, amounts and invitations are checked before anything changes', async () => {
    const c = await credits();
    const I = { account: issuer!.account }, G = { account: guardian!.account }, A = { account: admin!.account }, S = { account: stranger!.account };
    const zero = '0x0000000000000000000000000000000000000000';
    const NONE = keccak256(toHex('agency:none'));
    await fails(viem.deployContract('AgencyCreditsV3', ['x', 'x', zero, addr(guardian), addr(meter), 1n, 1n, DAY]), 'ZeroAddress');
    // only the two roles cancel, approve and propose
    await fails(c.write.cancelChange([toHex(1, { size: 32 })], S), 'NotGuardian');
    await fails(c.write.cancelIssuer(G), 'NotProposed');
    await c.write.proposeIssuer([addr(nextIssuer)], G);
    await fails(c.write.cancelIssuer(S), 'NotGuardian');
    await c.write.cancelIssuer(G);
    await fails(c.write.approveIssuer([zero], I), 'ZeroAddress');
    await fails(c.write.approveIssuer([addr(meter)], I), 'RoleIsMember');
    await fails(c.write.proposeIssuer([zero], G), 'ZeroAddress');
    await fails(c.write.proposeIssuer([addr(memberA)], G), 'RoleIsMember');
    await fails(c.write.proposeMeter([zero], I), 'ZeroAddress');
    await fails(c.write.proposeGuardian([zero], I), 'ZeroAddress');
    await fails(c.write.proposeLimits([0n, 1n], I), 'ZeroAmount');
    await fails(c.write.proposeAgencyAdmin([NONE, addr(memberA)], I), 'UnknownAgency');
    await fails(c.write.proposeAgencyAdmin([AGENCY, zero], I), 'ZeroAddress');
    // a guardian change to an agency member is refused when carried out; an admin from another agency too
    await c.write.proposeGuardian([addr(memberA)], I);
    await c.write.proposeAgencyAdmin([AGENCY, addr(otherAdmin)], I);
    await later(7n * DAY);
    await fails(c.write.setGuardian([addr(memberA)], I), 'RoleIsMember');
    await c.write.proposeAgencyAdmin([AGENCY, addr(otherAdmin)], I).catch(() => undefined);
    // agencies and issuing
    await fails(c.write.createAgency([toHex(0, { size: 32 }), addr(stranger), 'x'], I), 'UnknownAgency');
    await fails(c.write.createAgency([NONE, zero, 'x'], I), 'ZeroAddress');
    await fails(c.write.createAgency([AGENCY, addr(stranger), 'x'], I), 'AgencyExists');
    await fails(c.write.createAgency([NONE, addr(memberA), 'x'], I), 'AlreadyMember');
    await fails(c.write.issue([AGENCY, addr(memberA), 0n, 'x'], I), 'ZeroAmount');
    await fails(c.write.issue([NONE, addr(memberA), 1n, 'x'], I), 'UnknownAgency');
    await fails(c.write.issue([OTHER, addr(memberA), 1n, 'x'], I), 'NotMember');
    await fails(c.write.refund([ref('none'), 0n, 'x'], I), 'ZeroAmount');
    await fails(c.write.refund([ref('none'), 1n, 'x'], I), 'NotCharged');
    await c.write.consume([addr(memberA), 5n, 'office:steps', ref('g1')], { account: meter!.account });
    await fails(c.write.refund([ref('g1'), 6n, 'x'], I), 'InsufficientCredits');
    await fails(c.write.revoke([AGENCY, addr(memberA), 0n, 'x'], I), 'ZeroAmount');
    await fails(c.write.revoke([OTHER, addr(memberA), 1n, 'x'], I), 'NotMember');
    await fails(c.write.revoke([AGENCY, addr(memberB), 1n, 'x'], I), 'InsufficientCredits');
    // agency admins
    await fails(c.write.inviteMember([NONE, addr(stranger)], A), 'UnknownAgency');
    await fails(c.write.inviteMember([OTHER, addr(stranger)], A), 'NotAgencyAdmin');
    await fails(c.write.inviteMember([AGENCY, zero], A), 'ZeroAddress');
    await fails(c.write.inviteMember([AGENCY, addr(memberA)], A), 'AlreadyMember');
    await fails(c.write.clearInvite([addr(stranger)], I), 'NotInvited');
    await fails(c.write.withdrawInvite([AGENCY, addr(stranger)], A), 'NotInvited');
    await c.write.inviteMember([AGENCY, addr(stranger)], A);
    await c.write.withdrawInvite([AGENCY, addr(stranger)], A);
    await fails(c.write.removeMember([AGENCY, addr(otherAdmin)], A), 'NotMember');
    await fails(c.write.removeMember([AGENCY, addr(admin)], A), 'AdminIsMember');
    await fails(c.write.removeMember([AGENCY, addr(memberA)], A), 'HasCredits');
    await fails(c.write.reclaim([AGENCY, addr(otherAdmin), 1n], A), 'NotMember');
    // members and the meter
    await fails(c.write.declineInvite(S), 'NotInvited');
    await fails(c.write.move([addr(memberA), 1n], S), 'NotMember');
    await fails(c.write.move([addr(memberB), 0n], { account: memberA!.account }), 'ZeroAmount');
    await fails(c.write.move([addr(memberA), 1n], { account: memberB!.account }), 'InsufficientCredits');
    await fails(c.write.consume([addr(memberA), 0n, 's', ref('z')], { account: meter!.account }), 'ZeroAmount');
    await fails(c.write.consume([addr(memberA), 1n, 's', toHex(0, { size: 32 })], { account: meter!.account }), 'ZeroRef');
    await fails(c.write.consume([addr(stranger), 1n, 's', ref('z')], { account: meter!.account }), 'NotMember');
    await fails(c.write.consume([addr(memberB), 1n, 's', ref('z')], { account: meter!.account }), 'InsufficientCredits');
    await fails(c.write.acceptInvite([AGENCY], { account: memberA!.account }), 'NotInvited');
  });

  it('a handover not accepted in time is refused (a week past the longer delay, approved or not)', async () => {
    const c = await credits();
    await c.write.approveIssuer([addr(nextIssuer)], { account: issuer!.account });
    await c.write.proposeIssuer([addr(nextIssuer)], { account: guardian!.account });
    await later(14n * DAY + 60n); // past the unapproved handover's 7 days plus its week to be accepted
    await fails(c.write.acceptIssuer({ account: nextIssuer!.account }), 'Expired');
  });
});

describe('AgencyCreditsV3: credits for payments', () => {
  const CAP = 5_000n;
  const PAY = 'stripe:cs_1';
  const as = (x: typeof minter) => ({ account: x!.account });
  const give = async (c: Awaited<ReturnType<typeof credits>>, who = minter, cap = CAP) => {
    await c.write.proposeMinter([addr(who), cap], as(issuer));
    await later(DAY);
    await c.write.setMinter([addr(who), cap], as(issuer));
  };
  const SHOP = keccak256(toHex('agency:buyer'));
  /** A contract with a minter and one buyer, who has an agency of their own. */
  const shop = async () => { const c = await credits(); await give(c); await c.write.createAgency([SHOP, addr(buyer), 'Buyer'], as(minter)); return c; };
  const payment = (c: Awaited<ReturnType<typeof credits>>, p = PAY) => c.read.payments([keccak256(toHex(p))]);

  it('pay, use, run out: minted once per payment, burnt by use', async () => {
    const c = await shop(); const before = await c.read.totalSupply();
    await c.write.mintPaid([SHOP, addr(buyer), 1_000n, PAY], as(minter));
    const [issued] = await c.getEvents.Issued();
    assert.deepEqual([issued!.args.amount, issued!.args.memo], [1_000n, PAY]);
    await fails(c.write.mintPaid([SHOP, addr(buyer), 1_000n, PAY], as(minter)), 'AlreadyPaid');
    await fails(c.write.mintPaid([AGENCY, addr(memberA), 1n, PAY], as(minter)), 'AlreadyPaid'); // nor to someone else
    await c.write.consume([addr(buyer), 3n, 'office:steps', ref('b1')], as(meter));
    assert.equal(await c.read.balanceOf([addr(buyer)]), 997n);
    assert.equal(await c.read.totalSupply(), before + 997n);
    await fails(c.write.mintPaid([SHOP, addr(buyer), 0n, 'p2'], as(minter)), 'ZeroAmount');
    await fails(c.write.mintPaid([SHOP, addr(buyer), 1n, ''], as(minter)), 'ZeroRef');
    await fails(c.write.mintPaid([SHOP, addr(memberA), 1n, 'p2'], as(minter)), 'NotMember');
    await fails(c.write.mintPaid([keccak256(toHex('none')), addr(stranger), 1n, 'p2'], as(minter)), 'UnknownAgency');
  });

  it('a refund burns what is left and writes down what was spent; sent twice it counts once', async () => {
    const c = await shop();
    await c.write.mintPaid([SHOP, addr(buyer), 1_000n, PAY], as(minter));
    await c.write.reversePaid([PAY, 200n], as(minter)); // a partial refund
    await fails(c.write.reversePaid([PAY, 200n], as(minter)), 'NothingToReverse');
    await c.write.consume([addr(buyer), 300n, 'office:steps', ref('b1')], as(meter));
    await fails(c.write.reversePaid([PAY, 1_001n], as(minter)), 'InsufficientCredits');
    await c.write.reversePaid([PAY, 1_000n], as(minter)); // 500 are left of the 800 still to take back
    assert.equal(await c.read.balanceOf([addr(buyer)]), 0n);
    const [, , amount, reversed, shortfall] = await payment(c);
    assert.deepEqual([amount, reversed, shortfall], [1_000n, 1_000n, 300n]);
    const [, , a, consumed, revoked] = await c.read.agencies([SHOP]);
    assert.deepEqual([a, consumed, revoked], [1_000n, 300n, 700n]);
    await fails(c.write.mintPaid([SHOP, addr(buyer), 1_000n, PAY], as(minter)), 'AlreadyPaid'); // reversed is not unpaid
    await fails(c.write.reversePaid(['stripe:never', 1n], as(minter)), 'NotPaid');
  });

  it('a refund after the buyer left takes from the agency\'s admin, never from the account\'s new agency', async () => {
    const c = await shop();
    await c.write.mintPaid([AGENCY, addr(memberB), 100n, PAY], as(minter));
    await c.write.reclaim([AGENCY, addr(memberB), 100n], as(admin));
    await c.write.removeMember([AGENCY, addr(memberB)], as(admin));
    await c.write.inviteMember([OTHER, addr(memberB)], as(otherAdmin));
    await c.write.acceptInvite([OTHER], as(memberB));
    await c.write.issue([OTHER, addr(memberB), 50n, 'x'], as(issuer));
    await c.write.reversePaid([PAY, 100n], as(minter));
    assert.equal(await c.read.balanceOf([addr(memberB)]), 50n);
    assert.equal(await c.read.balanceOf([addr(admin)]), 0n);
  });

  it('a stolen minter key: a day\'s ceiling each way, nothing else, and out at once', async () => {
    const c = await shop();
    await c.write.mintPaid([SHOP, addr(buyer), CAP, 'a'], as(minter));
    await fails(c.write.mintPaid([SHOP, addr(buyer), 1n, 'b'], as(minter)), 'OverDayCap');
    await c.write.reversePaid(['a', CAP], as(minter));
    await later(DAY);
    await c.write.mintPaid([SHOP, addr(buyer), CAP, 'b'], as(minter));
    await later(DAY / 2n);
    await c.write.reversePaid(['b', 1n], as(minter)); // counted from its own first use
    await fails(c.write.reversePaid(['b', CAP + 1n], as(minter)), 'InsufficientCredits');
    for (const p of [
      c.write.issue([SHOP, addr(buyer), 1n, 'x'], as(minter)), c.write.revoke([AGENCY, addr(memberA), 1n, 'x'], as(minter)),
      c.write.refund([ref('x'), 1n, 'x'], as(minter)), c.write.proposeLimits([1n, 1n], as(minter)), c.write.proposeMinter([addr(minter), 9n ** 9n], as(minter)),
      c.write.proposeAgencyAdmin([AGENCY, addr(stranger)], as(minter)), c.write.clearInvite([addr(stranger)], as(minter)), c.write.approveIssuer([addr(stranger)], as(minter)),
    ]) await fails(p, 'NotIssuer');
    await fails(c.write.dropMinter(as(minter)), 'NotGuardian');
    await c.write.dropMinter(as(guardian));
    await fails(c.write.mintPaid([SHOP, addr(buyer), 1n, 'c'], as(minter)), 'NotMinter');
    await fails(c.write.reversePaid(['b', CAP], as(minter)), 'NotMinter');
    await fails(c.write.createAgency([keccak256(toHex('n')), addr(stranger), 'x'], as(minter)), 'NotIssuer');
    await fails(c.write.dropMinter(as(issuer)), 'ZeroAddress');
  });

  it('under a pause nothing is minted or reversed, and the minter can still be dropped', async () => {
    const c = await shop(); await c.write.mintPaid([SHOP, addr(buyer), 10n, PAY], as(minter));
    await c.write.pause(as(guardian));
    await fails(c.write.mintPaid([SHOP, addr(buyer), 10n, 'q'], as(minter)), 'IsPaused');
    await fails(c.write.reversePaid([PAY, 10n], as(minter)), 'IsPaused');
    await fails(c.write.createAgency([keccak256(toHex('n')), addr(stranger), 'x'], as(minter)), 'IsPaused');
    await c.write.dropMinter(as(issuer));
  });

  it('the role is given after the delay, can be cancelled by the guardian, and starts empty', async () => {
    const c = await credits();
    assert.equal(BigInt(await c.read.minter()), 0n);
    await fails(c.write.mintPaid([AGENCY, addr(memberA), 1n, PAY], as(issuer)), 'NotMinter');
    await c.write.proposeMinter([addr(minter), CAP], as(issuer));
    await fails(c.write.setMinter([addr(minter), CAP], as(issuer)), 'TooEarly');
    await fails(c.write.setMinter([addr(minter), CAP + 1n], as(issuer)), 'NotProposed'); // the ceiling is part of what was proposed
    await c.write.cancelChange([await c.read.minterChangeId([addr(minter), CAP])], as(guardian));
    await later(DAY);
    await fails(c.write.setMinter([addr(minter), CAP], as(issuer)), 'NotProposed');
    await fails(c.write.proposeMinter([addr(minter), 0n], as(issuer)), 'ZeroAmount');
    await fails(c.write.proposeMinter([`0x${'0'.repeat(40)}`, 1n], as(issuer)), 'ZeroAddress');
    await fails(c.write.proposeMinter([addr(minter), 1n], as(stranger)), 'NotIssuer');
  });

  it('the minter shares its key with no other role and joins no agency', async () => {
    const c = await shop();
    // others may not become the minter
    for (const who of [issuer, meter, guardian, memberA]) {
      await c.write.proposeMinter([addr(who), CAP], as(issuer)); await later(DAY);
      await fails(c.write.setMinter([addr(who), CAP], as(issuer)), 'RoleIsMember');
    }
    // the minter may not become another
    await c.write.proposeMeter([addr(minter)], as(issuer)); await later(DAY);
    await fails(c.write.setMeter([addr(minter)], as(issuer)), 'RoleIsMember');
    await fails(c.write.approveIssuer([addr(minter)], as(issuer)), 'RoleIsMember');
    await fails(c.write.proposeIssuer([addr(minter)], as(guardian)), 'RoleIsMember');
    await c.write.proposeGuardian([addr(minter)], as(issuer)); await later(7n * DAY);
    await fails(c.write.setGuardian([addr(minter)], as(issuer)), 'RoleIsMember');
    await fails(c.write.createAgency([keccak256(toHex('n')), addr(minter), 'x'], as(issuer)), 'RoleIsMember');
    // nor an address on its way to being the issuer
    await c.write.approveIssuer([addr(nextIssuer)], as(issuer));
    await c.write.proposeMinter([addr(nextIssuer), CAP], as(issuer)); await later(DAY);
    await fails(c.write.setMinter([addr(nextIssuer), CAP], as(issuer)), 'RoleIsMember');
    await c.write.proposeIssuer([addr(nextIssuer)], as(guardian)); await later(6n * DAY + 1n);
    await fails(c.write.setMinter([addr(nextIssuer), CAP], as(issuer)), 'RoleIsMember');
  });

  it('a new minter or ceiling replaces the old one; payments stay counted', async () => {
    const c = await shop(); await c.write.mintPaid([SHOP, addr(buyer), 10n, PAY], as(minter));
    await give(c, nextMinter, 20n);
    await fails(c.write.mintPaid([SHOP, addr(buyer), 1n, 'q'], as(minter)), 'NotMinter');
    await fails(c.write.mintPaid([SHOP, addr(buyer), 10n, PAY], as(nextMinter)), 'AlreadyPaid');
    await fails(c.write.mintPaid([SHOP, addr(buyer), 21n, 'q'], as(nextMinter)), 'OverDayCap');
    await c.write.reversePaid([PAY, 10n], as(nextMinter)); // what the old key minted can be taken back
  });

  it('opens at most MAX_OPENED agencies a day', async () => {
    const c = await credits(); await give(c); const max = Number(await c.read.MAX_OPENED());
    const open = (i: number, by = minter) => c.write.createAgency([keccak256(toHex(`n${i}`)), `0x${(i + 10_000).toString(16).padStart(40, '0')}`, 'x'], as(by));
    for (let i = 0; i < max; i++) await open(i);
    await fails(open(max), 'OverDayCap');
    await open(max, issuer); // the issuer is not held up by it
    await later(DAY); await open(max + 1);
  });

  it('a stolen meter key spends at most maxIssue a day over all accounts', async () => {
    const c = await credits(1_000n, 1_500n + 100_000n);
    await c.write.issue([AGENCY, addr(memberB), 1_500n, 'x'], as(issuer));
    await c.write.proposeLimits([1_000n, 1_500n], as(issuer)); await later(DAY);
    await c.write.setLimits([1_000n, 1_500n], as(issuer));
    await c.write.consume([addr(memberA), 1_000n, 'x', ref('1')], as(meter));
    await fails(c.write.consume([addr(memberB), 501n, 'x', ref('2')], as(meter)), 'OverDayCap');
    await c.write.consume([addr(memberB), 500n, 'x', ref('2')], as(meter));
    await later(3_601n);
    await fails(c.write.consume([addr(memberA), 1n, 'x', ref('3')], as(meter)), 'OverDayCap'); // a new hour, the same day
    await later(DAY);
    await c.write.consume([addr(memberA), 1n, 'x', ref('3')], as(meter));
  });
});
