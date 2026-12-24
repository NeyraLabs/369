import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, toHex, zeroAddress, type Address } from 'viem';

// DRIVE 369 Network runs Shanghai: the contract is tested on the hardfork it is deployed to
const { viem } = await network.create({ override: { hardfork: 'shanghai' } });
const [issuer, meter, pilotAdmin, pilotA, pilotB, otherAdmin, otherA, stranger, nextIssuer] = await viem.getWalletClients();
const pub = await viem.getPublicClient();
const PILOT = keccak256(toHex('agency:pilot'));
const OTHER = keccak256(toHex('agency:other'));
const NONE = toHex(0, { size: 32 });
const ref = (s: string) => keccak256(toHex(`usage:${s}`));
const addr = (w: { account: { address: Address } } | undefined): Address => w!.account.address;
const same = (a: string, b: string) => assert.equal(a.toLowerCase(), b.toLowerCase());
/** A revert with this custom error, by name or by its selector (viem does not always decode errors on writes). */
const fails = (p: Promise<unknown>, error: string): Promise<void> =>
  assert.rejects(p, (e: Error) => e.message.includes(error) || e.message.includes(keccak256(toHex(`${error}()`)).slice(0, 10)));

async function credits() {
  const c = await viem.deployContract('AgencyCredits', ['Pilot Credits', 'PLT', addr(issuer), addr(meter)]);
  const join = async (agency: Address, admin: typeof pilotAdmin, who: typeof pilotA) => {
    await c.write.inviteMember([agency, addr(who)], { account: admin!.account });
    await c.write.acceptInvite([agency], { account: who!.account });
  };
  await c.write.createAgency([PILOT, addr(pilotAdmin), 'Pilot agency'], { account: issuer!.account });
  await join(PILOT, pilotAdmin, pilotA);
  await join(PILOT, pilotAdmin, pilotB);
  await c.write.createAgency([OTHER, addr(otherAdmin), 'Another agency'], { account: issuer!.account });
  await join(OTHER, otherAdmin, otherA);
  return c;
}

/** Sum of balances equals issued − consumed − revoked, and equals totalSupply, for the accounts given. */
async function balanced(c: Awaited<ReturnType<typeof credits>>, agencies: Address[], accounts: Address[]) {
  let sum = 0n;
  for (const a of accounts) sum += await c.read.balanceOf([a]);
  let net = 0n;
  for (const g of agencies) { const [, , issued, consumed, revoked] = await c.read.agencies([g]); net += issued - consumed - revoked; }
  assert.equal(sum, net);
  assert.equal(await c.read.totalSupply(), net);
}

describe('AgencyCredits: a trial of one million credits', () => {
  it('the operator issues to the agency, its admin spreads them over its accounts, use spends them', async () => {
    const c = await credits();
    await c.write.issue([PILOT, addr(pilotAdmin), 1_000_000n, 'trial'], { account: issuer!.account });
    await c.write.move([addr(pilotA), 600_000n], { account: pilotAdmin!.account });
    await c.write.move([addr(pilotB), 150_000n], { account: pilotA!.account }); // members move within the agency too
    await c.write.consume([addr(pilotB), 2_500n, 'storage', ref('2026-11')], { account: meter!.account });
    assert.equal(await c.read.balanceOf([addr(pilotAdmin)]), 400_000n);
    assert.equal(await c.read.balanceOf([addr(pilotA)]), 450_000n);
    assert.equal(await c.read.balanceOf([addr(pilotB)]), 147_500n);
    assert.equal(await c.read.totalSupply(), 997_500n);
    const [admin, label, issued, consumed, revoked] = await c.read.agencies([PILOT]);
    same(admin, addr(pilotAdmin));
    assert.equal(label, 'Pilot agency');
    assert.equal(issued, 1_000_000n);
    assert.equal(consumed, 2_500n);
    assert.equal(revoked, 0n);
    assert.equal(await c.read.decimals(), 0);
    await balanced(c, [PILOT, OTHER], [addr(pilotAdmin), addr(pilotA), addr(pilotB), addr(otherAdmin), addr(otherA)]);
  });

  it('credits never leave an agency: no move to another agency or an outsider, no transfer or approve at all', async () => {
    const c = await credits();
    await c.write.issue([PILOT, addr(pilotA), 100n, 'trial'], { account: issuer!.account });
    await fails(c.write.move([addr(otherA), 1n], { account: pilotA!.account }), 'OtherAgency');
    await fails(c.write.move([addr(stranger), 1n], { account: pilotA!.account }), 'OtherAgency');
    await fails(c.write.move([addr(pilotB), 1n], { account: stranger!.account }), 'NotMember');
    await fails(c.write.move([addr(pilotB), 101n], { account: pilotA!.account }), 'InsufficientCredits');
    await fails(c.write.move([addr(pilotB), 0n], { account: pilotA!.account }), 'ZeroAmount');
    const abi = (await viem.getContractAt('AgencyCredits', c.address)).abi as readonly { type: string; name?: string }[];
    const fns = abi.filter((x) => x.type === 'function').map((x) => x.name);
    for (const banned of ['transfer', 'transferFrom', 'approve', 'allowance', 'mint', 'burn']) assert.ok(!fns.includes(banned), `${banned} must not exist`);
  });

  it('only the issuer issues, revokes and sets roles; only the meter spends; only an agency’s admin invites', async () => {
    const c = await credits();
    await fails(c.write.issue([PILOT, addr(pilotA), 1n, 'x'], { account: pilotAdmin!.account }), 'NotIssuer');
    await fails(c.write.issue([PILOT, addr(otherA), 1n, 'x'], { account: issuer!.account }), 'NotMember');
    await fails(c.write.issue([PILOT, addr(pilotA), 0n, 'x'], { account: issuer!.account }), 'ZeroAmount');
    await fails(c.write.revoke([PILOT, addr(pilotA), 1n, 'x'], { account: pilotAdmin!.account }), 'NotIssuer');
    await fails(c.write.setMeter([addr(stranger)], { account: pilotAdmin!.account }), 'NotIssuer');
    await fails(c.write.offerIssuer([addr(stranger)], { account: stranger!.account }), 'NotIssuer');
    await fails(c.write.setAgencyAdmin([PILOT, addr(stranger)], { account: pilotAdmin!.account }), 'NotIssuer');
    await fails(c.write.createAgency([keccak256(toHex('agency:x')), addr(stranger), 'x'], { account: stranger!.account }), 'NotIssuer');
    await fails(c.write.consume([addr(pilotA), 1n, 'ai', ref('a')], { account: issuer!.account }), 'NotMeter');
    await fails(c.write.inviteMember([PILOT, addr(stranger)], { account: otherAdmin!.account }), 'NotAgencyAdmin');
    await fails(c.write.inviteMember([PILOT, addr(otherA)], { account: pilotAdmin!.account }), 'AlreadyMember');
    await fails(c.write.inviteMember([keccak256(toHex('agency:none')), addr(stranger)], { account: pilotAdmin!.account }), 'UnknownAgency');
    await fails(c.write.createAgency([PILOT, addr(stranger), 'again'], { account: issuer!.account }), 'AgencyExists');
    await fails(c.write.createAgency([NONE, addr(stranger), 'zero'], { account: issuer!.account }), 'UnknownAgency');
    await fails(c.write.createAgency([keccak256(toHex('agency:y')), addr(otherA), 'y'], { account: issuer!.account }), 'AlreadyMember');
  });

  it('an account joins only by accepting its own invitation', async () => {
    const c = await credits();
    await fails(c.write.acceptInvite([PILOT], { account: stranger!.account }), 'NotInvited');
    await c.write.inviteMember([PILOT, addr(stranger)], { account: pilotAdmin!.account });
    assert.equal(await c.read.agencyOf([addr(stranger)]), NONE); // invited is not a member yet
    await fails(c.write.issue([PILOT, addr(stranger), 1n, 'x'], { account: issuer!.account }), 'NotMember');
    await fails(c.write.acceptInvite([OTHER], { account: stranger!.account }), 'NotInvited');
    await c.write.acceptInvite([PILOT], { account: stranger!.account });
    assert.equal(await c.read.agencyOf([addr(stranger)]), PILOT);
    assert.equal(await c.read.invited([PILOT, addr(stranger)]), false);
    await fails(c.write.acceptInvite([PILOT], { account: stranger!.account }), 'NotInvited');
  });

  it('the admin takes credits back before removing a member; a member with credits cannot be removed', async () => {
    const c = await credits();
    await c.write.issue([PILOT, addr(pilotA), 500n, 'budget Q1'], { account: issuer!.account });
    await fails(c.write.removeMember([PILOT, addr(pilotA)], { account: pilotAdmin!.account }), 'HasCredits');
    await fails(c.write.reclaim([PILOT, addr(otherA), 1n], { account: pilotAdmin!.account }), 'NotMember');
    await fails(c.write.reclaim([PILOT, addr(pilotA), 1n], { account: pilotA!.account }), 'NotAgencyAdmin');
    await c.write.reclaim([PILOT, addr(pilotA), 500n], { account: pilotAdmin!.account });
    await c.write.removeMember([PILOT, addr(pilotA)], { account: pilotAdmin!.account });
    assert.equal(await c.read.agencyOf([addr(pilotA)]), NONE);
    assert.equal(await c.read.balanceOf([addr(pilotAdmin)]), 500n);
    await fails(c.write.removeMember([PILOT, addr(pilotAdmin)], { account: pilotAdmin!.account }), 'AdminIsMember');
    await fails(c.write.removeMember([PILOT, addr(otherA)], { account: pilotAdmin!.account }), 'NotMember');
  });

  it('a lost sole admin key: the operator names a fresh admin, who takes the stranded credits back', async () => {
    const c = await credits();
    await c.write.issue([PILOT, addr(pilotAdmin), 1_000n, 'trial'], { account: issuer!.account });
    // the admin key is lost; a new head of department gets a fresh account
    await fails(c.write.setAgencyAdmin([PILOT, addr(otherA)], { account: issuer!.account }), 'OtherAgency');
    await fails(c.write.setAgencyAdmin([PILOT, zeroAddress], { account: issuer!.account }), 'ZeroAddress');
    await c.write.setAgencyAdmin([PILOT, addr(stranger)], { account: issuer!.account });
    assert.equal(await c.read.agencyOf([addr(stranger)]), PILOT);
    same((await c.read.agencies([PILOT]))[0], addr(stranger));
    // the former admin lost its powers and keeps only what it holds, until the new admin takes it back
    await fails(c.write.inviteMember([PILOT, addr(nextIssuer)], { account: pilotAdmin!.account }), 'NotAgencyAdmin');
    await fails(c.write.reclaim([PILOT, addr(pilotA), 1n], { account: pilotAdmin!.account }), 'NotAgencyAdmin');
    await c.write.reclaim([PILOT, addr(pilotAdmin), 1_000n], { account: stranger!.account });
    await c.write.removeMember([PILOT, addr(pilotAdmin)], { account: stranger!.account });
    assert.equal(await c.read.balanceOf([addr(stranger)]), 1_000n);
    // a member of the agency can be named admin too
    await c.write.setAgencyAdmin([PILOT, addr(pilotB)], { account: issuer!.account });
    await c.write.inviteMember([PILOT, addr(nextIssuer)], { account: pilotB!.account });
    await balanced(c, [PILOT, OTHER], [addr(stranger), addr(pilotAdmin), addr(pilotA), addr(pilotB), addr(otherAdmin), addr(otherA)]);
  });

  it('one agency cannot cancel another’s invitation; an admin withdraws its own, a new admin clears a former admin’s', async () => {
    const c = await credits();
    await c.write.inviteMember([PILOT, addr(stranger)], { account: pilotAdmin!.account });
    await c.write.inviteMember([OTHER, addr(stranger)], { account: otherAdmin!.account }); // both stand
    await fails(c.write.withdrawInvite([PILOT, addr(stranger)], { account: otherAdmin!.account }), 'NotAgencyAdmin');
    await c.write.withdrawInvite([OTHER, addr(stranger)], { account: otherAdmin!.account });
    await fails(c.write.withdrawInvite([OTHER, addr(stranger)], { account: otherAdmin!.account }), 'NotInvited');
    await fails(c.write.acceptInvite([OTHER], { account: stranger!.account }), 'NotInvited');
    // the former admin's invitation is cleared by the new one
    await c.write.inviteMember([PILOT, addr(nextIssuer)], { account: pilotAdmin!.account });
    await c.write.setAgencyAdmin([PILOT, addr(pilotB)], { account: issuer!.account });
    await c.write.withdrawInvite([PILOT, addr(nextIssuer)], { account: pilotB!.account });
    await fails(c.write.acceptInvite([PILOT], { account: nextIssuer!.account }), 'NotInvited');
    await c.write.acceptInvite([PILOT], { account: stranger!.account });
    // a removed member can join another agency that invites it
    await c.write.removeMember([PILOT, addr(stranger)], { account: pilotB!.account });
    await c.write.inviteMember([OTHER, addr(stranger)], { account: otherAdmin!.account });
    await c.write.acceptInvite([OTHER], { account: stranger!.account });
    assert.equal(await c.read.agencyOf([addr(stranger)]), OTHER);
  });

  it('the issuer and the meter never belong to an agency', async () => {
    const c = await credits();
    await fails(c.write.createAgency([keccak256(toHex('agency:z')), addr(meter), 'z'], { account: issuer!.account }), 'RoleIsMember');
    await fails(c.write.setAgencyAdmin([PILOT, addr(issuer)], { account: issuer!.account }), 'RoleIsMember');
    await fails(c.write.setMeter([addr(pilotA)], { account: issuer!.account }), 'RoleIsMember');
    await fails(c.write.setMeter([addr(issuer)], { account: issuer!.account }), 'RoleIsMember');
    await c.write.offerIssuer([addr(pilotA)], { account: issuer!.account });
    await fails(c.write.acceptIssuer({ account: pilotA!.account }), 'RoleIsMember');
    await c.write.inviteMember([PILOT, addr(meter)], { account: pilotAdmin!.account });
    await fails(c.write.acceptInvite([PILOT], { account: meter!.account }), 'RoleIsMember');
  });

  it('a wrong charge is refunded to the account it charged, or to the admin if that account has left', async () => {
    const c = await credits();
    await c.write.issue([PILOT, addr(pilotA), 200n, 'trial'], { account: issuer!.account });
    await c.write.consume([addr(pilotA), 100n, 'ai', ref('r-1')], { account: meter!.account }); // should have been 10
    await fails(c.write.refund([ref('r-1'), 1n, 'x'], { account: pilotAdmin!.account }), 'NotIssuer');
    await fails(c.write.refund([ref('none'), 1n, 'x'], { account: issuer!.account }), 'NotCharged');
    await fails(c.write.refund([ref('r-1'), 101n, 'x'], { account: issuer!.account }), 'InsufficientCredits');
    await c.write.refund([ref('r-1'), 90n, 'charged 100 for 10'], { account: issuer!.account });
    assert.equal(await c.read.balanceOf([addr(pilotA)]), 190n);
    await fails(c.write.refund([ref('r-1'), 11n, 'again'], { account: issuer!.account }), 'InsufficientCredits');
    let [, , issued, consumed] = await c.read.agencies([PILOT]);
    assert.deepEqual([issued, consumed], [200n, 10n]); // use goes down, nothing new is issued
    // the account leaves; the rest goes to the admin
    await c.write.reclaim([PILOT, addr(pilotA), 190n], { account: pilotAdmin!.account });
    await c.write.removeMember([PILOT, addr(pilotA)], { account: pilotAdmin!.account });
    await c.write.refund([ref('r-1'), 10n, 'job failed'], { account: issuer!.account });
    assert.equal(await c.read.balanceOf([addr(pilotAdmin)]), 200n);
    [, , issued, consumed] = await c.read.agencies([PILOT]);
    assert.deepEqual([issued, consumed], [200n, 0n]);
    await fails(c.write.consume([addr(pilotAdmin), 1n, 'ai', ref('r-1')], { account: meter!.account }), 'AlreadyCharged');
    await balanced(c, [PILOT, OTHER], [addr(pilotAdmin), addr(pilotA), addr(pilotB), addr(otherAdmin), addr(otherA)]);
  });

  it('the meter charges each usage record once; a mistaken issue is revoked, not faked as use', async () => {
    const c = await credits();
    await c.write.issue([PILOT, addr(pilotA), 100n, 'trial'], { account: issuer!.account });
    await c.write.consume([addr(pilotA), 10n, 'ai', ref('job-1')], { account: meter!.account });
    await fails(c.write.consume([addr(pilotA), 10n, 'ai', ref('job-1')], { account: meter!.account }), 'AlreadyCharged');
    await fails(c.write.consume([addr(pilotA), 10n, 'ai', NONE], { account: meter!.account }), 'ZeroRef');
    await fails(c.write.consume([addr(pilotA), 0n, 'ai', ref('job-2')], { account: meter!.account }), 'ZeroAmount');
    await fails(c.write.consume([addr(pilotA), 91n, 'ai', ref('job-2')], { account: meter!.account }), 'InsufficientCredits');
    await fails(c.write.consume([addr(stranger), 1n, 'ai', ref('job-2')], { account: meter!.account }), 'NotMember');
    assert.equal((await c.read.charges([ref('job-1')]))[2], 10n);
    assert.equal((await c.read.charges([ref('job-2')]))[1], zeroAddress); // a failed charge does not use up its record
    await fails(c.write.revoke([OTHER, addr(pilotA), 1n, 'x'], { account: issuer!.account }), 'NotMember');
    await fails(c.write.revoke([PILOT, addr(pilotA), 91n, 'x'], { account: issuer!.account }), 'InsufficientCredits');
    await c.write.revoke([PILOT, addr(pilotA), 40n, 'issued 100 instead of 50'], { account: issuer!.account });
    const [, , issued, consumed, revoked] = await c.read.agencies([PILOT]);
    assert.deepEqual([issued, consumed, revoked], [100n, 10n, 40n]);
    await balanced(c, [PILOT, OTHER], [addr(pilotAdmin), addr(pilotA), addr(pilotB), addr(otherAdmin), addr(otherA)]);
  });

  it('the issuer role changes hands in two steps, and an offer can be withdrawn', async () => {
    const c = await credits();
    await c.write.offerIssuer([addr(stranger)], { account: issuer!.account });
    await c.write.offerIssuer([zeroAddress], { account: issuer!.account }); // withdrawn
    await fails(c.write.acceptIssuer({ account: stranger!.account }), 'NotPendingIssuer');
    await c.write.offerIssuer([addr(nextIssuer)], { account: issuer!.account });
    await fails(c.write.acceptIssuer({ account: stranger!.account }), 'NotPendingIssuer');
    await c.write.acceptIssuer({ account: nextIssuer!.account });
    same(await c.read.issuer(), addr(nextIssuer));
    assert.equal(await c.read.pendingIssuer(), zeroAddress);
    await fails(c.write.issue([PILOT, addr(pilotA), 1n, 'x'], { account: issuer!.account }), 'NotIssuer');
    await c.write.setMeter([addr(stranger)], { account: nextIssuer!.account });
    await fails(c.write.consume([addr(pilotA), 1n, 'ai', ref('m')], { account: meter!.account }), 'NotMeter');
    await fails(c.write.setMeter([zeroAddress], { account: nextIssuer!.account }), 'ZeroAddress');
    await fails(viem.deployContract('AgencyCredits', ['X', 'X', zeroAddress, addr(meter)]), 'ZeroAddress');
    await fails(viem.deployContract('AgencyCredits', ['X', 'X', addr(issuer), zeroAddress]), 'ZeroAddress');
  });

  it('every issue, move, use and correction is an event an auditor can read, with ERC-20 Transfers beside them', async () => {
    const c = await credits();
    const from = await pub.getBlockNumber();
    await c.write.issue([PILOT, addr(pilotAdmin), 10n, 'trial'], { account: issuer!.account });
    await c.write.move([addr(pilotA), 4n], { account: pilotAdmin!.account });
    await c.write.consume([addr(pilotA), 1n, 'notary', ref('n-1')], { account: meter!.account });
    await c.write.revoke([PILOT, addr(pilotA), 2n, 'correction'], { account: issuer!.account });
    const [issued, moved, used, revoked, transfers] = await Promise.all([
      c.getEvents.Issued({}, { fromBlock: from }), c.getEvents.Moved({}, { fromBlock: from }), c.getEvents.Consumed({}, { fromBlock: from }),
      c.getEvents.Revoked({}, { fromBlock: from }), c.getEvents.Transfer({}, { fromBlock: from }),
    ]);
    assert.equal(issued[0]!.args.memo, 'trial');
    assert.equal(moved[0]!.args.amount, 4n);
    assert.equal(used[0]!.args.service, 'notary');
    assert.equal(used[0]!.args.ref, ref('n-1'));
    assert.equal(revoked[0]!.args.memo, 'correction');
    const t = transfers.map((e) => [e.args.from!.toLowerCase(), e.args.to!.toLowerCase(), e.args.value]);
    assert.deepEqual(t, [
      [zeroAddress, addr(pilotAdmin).toLowerCase(), 10n],
      [addr(pilotAdmin).toLowerCase(), addr(pilotA).toLowerCase(), 4n],
      [addr(pilotA).toLowerCase(), zeroAddress, 1n],
      [addr(pilotA).toLowerCase(), zeroAddress, 2n],
    ]);
  });
});
