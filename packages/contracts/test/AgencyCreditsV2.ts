import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, toHex, type Address } from 'viem';

// DRIVE 369 Network runs Shanghai: the contract is tested on the hardfork it is deployed to
const { viem } = await network.create({ override: { hardfork: 'shanghai' } });
const [issuer, guardian, meter, admin, memberA, memberB, otherAdmin, stranger, nextMeter, nextIssuer, nextGuardian] = await viem.getWalletClients();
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
  const c = await viem.deployContract('AgencyCreditsV2', ['Pilot Credits', 'PLT', addr(issuer), addr(guardian), addr(meter), meterCap, maxIssue, DAY]);
  await c.write.createAgency([AGENCY, addr(admin), 'Pilot agency'], { account: issuer!.account });
  for (const who of [memberA, memberB]) {
    await c.write.inviteMember([AGENCY, addr(who)], { account: admin!.account });
    await c.write.acceptInvite([AGENCY], { account: who!.account });
  }
  await c.write.createAgency([OTHER, addr(otherAdmin), 'Another agency'], { account: issuer!.account });
  await c.write.issue([AGENCY, addr(memberA), 100_000n, 'trial'], { account: issuer!.account });
  return c;
}

describe('AgencyCreditsV2: what v1 already promised still holds', () => {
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
    await fails(viem.deployContract('AgencyCreditsV2', ['x', 'x', addr(issuer), addr(issuer), addr(meter), 1n, 1n, DAY]), 'RoleIsMember');
    await fails(viem.deployContract('AgencyCreditsV2', ['x', 'x', addr(issuer), addr(guardian), addr(meter), 0n, 1n, DAY]), 'ZeroAmount');
    await fails(viem.deployContract('AgencyCreditsV2', ['x', 'x', addr(issuer), addr(guardian), addr(meter), 1n, 1n, 0n]), 'BadDelay');
    // a delay past MAX_DELAY would outlast an approval: refused too
    await fails(viem.deployContract('AgencyCreditsV2', ['x', 'x', addr(issuer), addr(guardian), addr(meter), 1n, 1n, 2n * DAY + 1n]), 'BadDelay');
  });
});

describe('AgencyCreditsV2: ceilings', () => {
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

describe('AgencyCreditsV2: pause', () => {
  it('the guardian stops issuing, moving, reclaiming, joining and spending; only the issuer resumes; corrections still work', async () => {
    const c = await credits();
    await c.write.consume([addr(memberA), 5n, 'notary:signed', ref('n1')], { account: meter!.account });
    await fails(c.write.pause({ account: stranger!.account }), 'NotGuardian');
    await c.write.pause({ account: guardian!.account });
    await fails(c.write.consume([addr(memberA), 1n, 'office:hire', ref('p1')], { account: meter!.account }), 'IsPaused');
    await fails(c.write.move([addr(memberB), 1n], { account: memberA!.account }), 'IsPaused');
    await fails(c.write.reclaim([AGENCY, addr(memberA), 1n], { account: admin!.account }), 'IsPaused');
    await fails(c.write.issue([AGENCY, addr(memberA), 1n, 'x'], { account: issuer!.account }), 'IsPaused');
    await fails(c.write.inviteMember([AGENCY, addr(stranger)], { account: admin!.account }), 'IsPaused');
    // a revoke (it only takes credits away) still works; a refund brings credits back, so it waits
    await c.write.revoke([AGENCY, addr(memberA), 1n, 'correction'], { account: issuer!.account });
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

describe('AgencyCreditsV2: delayed changes', () => {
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

describe('AgencyCreditsV2: invitations and the audit trail', () => {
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

describe('AgencyCreditsV2: the books balance', () => {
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
