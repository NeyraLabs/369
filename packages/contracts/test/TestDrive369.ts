/**
 * Test DRIVE on DRIVE 369 Network (contracts/testnet/drive369): the token's EIP-2612 permit through the same x402 code
 * City and the facilitator use, and the faucet's claim signed without a chainId in its domain. Runs on a Shanghai
 * chain, as the network's genesis is.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { parseEther, type Address } from 'viem';
import { X402_FEE, decodePayment, encodePayment, pay, permitArgs, requirement, splitFee, units, verify, type Asset } from '../../../src/components/city/x402.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create({ override: { hardfork: 'shanghai' } });
const client = await viem.getPublicClient();
const chainId = await client.getChainId();
const [genesis, relayer, alice, bob, facilitator, house] = (await viem.getWalletClients()) as any[];
const DAY = 86_400;
const DRIP = parseEther('36.9');
const as = (w: any) => ({ account: w.account });
const TYPES = { Claim: [{ name: 'to', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] } as const;

async function setup(fund = DRIP * 3n) {
  const token = await viem.deployContract('TestDRIVE369', [genesis.account.address]);
  const faucet = await viem.deployContract('TestDriveFaucet369', [token.address, DRIP, DAY]);
  if (fund > 0n) await token.write.transfer([faucet.address, fund], as(genesis));
  return { token, faucet };
}

function sign(w: any, faucet: Address, nonce: bigint, deadline: bigint, o: { to?: Address; chain?: bigint } = {}) {
  return w.signTypedData({
    account: w.account,
    domain: { name: 'Ghostdrive Test DRIVE Faucet', version: '1', verifyingContract: faucet },
    types: TYPES, primaryType: 'Claim', message: { to: o.to ?? w.account.address, chain: o.chain ?? BigInt(chainId), nonce, deadline },
  }) as Promise<`0x${string}`>;
}
const later = async (s: number) => BigInt(await networkHelpers.time.latest()) + BigInt(s);

describe('TestDRIVE369', () => {
  it('mints the fixed supply once to genesis and has the Base Sepolia name and symbol', async () => {
    const { token } = await setup(0n);
    assert.equal(await token.read.totalSupply(), parseEther('369000000'));
    assert.equal(await token.read.balanceOf([genesis.account.address]), parseEther('369000000'));
    assert.equal(await token.read.name(), 'Test DRIVE (testnet only, no value)');
    assert.equal(await token.read.symbol(), 'tDRIVE');
  });

  it('settles an x402 payment by permit: the payer signs, the facilitator moves it, the fee goes to the fee wallet', async () => {
    const { token } = await setup(0n);
    await token.write.transfer([alice.account.address, units(100)], as(genesis));
    const asset: Asset = { network: 'drive369', chainId, address: token.address, name: 'Test DRIVE (testnet only, no value)', version: '1', decimals: 18 };
    const req = requirement({ asset, amount: units(3), payTo: house.account.address, facilitator: facilitator.account.address, resource: 'ghost://city369/house#use', description: 'Use' });
    const p = await pay({ req, owner: alice.account.address, nonce: await token.read.nonces([alice.account.address]), sign: (data) => alice.signTypedData({ account: alice.account, ...data }) });
    assert.deepEqual(await verify(p, req), { ok: true });
    const d = decodePayment(encodePayment(p));
    await token.write.permit(permitArgs(d) as never, as(facilitator));
    const { fee, net } = splitFee(units(3));
    await token.write.transferFrom([alice.account.address, house.account.address, net], as(facilitator));
    await token.write.transferFrom([alice.account.address, X402_FEE.to, fee], as(facilitator));
    assert.equal(await token.read.balanceOf([house.account.address]), net);
    assert.equal(await token.read.balanceOf([X402_FEE.to]), fee);
    assert.equal(await token.read.balanceOf([alice.account.address]), units(97));
    // the permit's nonce moved: the same payment cannot be settled twice
    await assert.rejects(token.write.permit(permitArgs(d) as never, as(facilitator)), /ERC2612InvalidSigner/);
  });

  it('refuses a permit signed by someone else, and an expired one', async () => {
    const { token } = await setup(0n);
    const asset: Asset = { network: 'drive369', chainId, address: token.address, name: 'Test DRIVE (testnet only, no value)', version: '1', decimals: 18 };
    const req = requirement({ asset, amount: units(1), payTo: house.account.address, facilitator: facilitator.account.address, resource: 'r', description: 'd' });
    const p = await pay({ req, owner: alice.account.address, nonce: 0n, sign: (data) => bob.signTypedData({ account: bob.account, ...data }) });
    await assert.rejects(token.write.permit(permitArgs(p) as never, as(facilitator)), /ERC2612InvalidSigner/);
    const [owner, spender, value, , v, r, s] = permitArgs(await pay({ req, owner: alice.account.address, nonce: 0n, sign: (data) => alice.signTypedData({ account: alice.account, ...data }) })) as unknown as [Address, Address, bigint, bigint, number, `0x${string}`, `0x${string}`];
    await assert.rejects(token.write.permit([owner, spender, value, 1n, v, r, s], as(facilitator)), /ERC2612ExpiredSignature/);
  });
});

describe('TestDriveFaucet369', () => {
  it('drips to the wallet that signed, submitted by the relay', async () => {
    const { token, faucet } = await setup();
    const deadline = await later(600);
    await faucet.write.dripFor([alice.account.address, BigInt(chainId), deadline, await sign(alice, faucet.address, 0n, deadline)], as(relayer));
    assert.equal(await token.read.balanceOf([alice.account.address]), DRIP);
    assert.equal(await token.read.balanceOf([relayer.account.address]), 0n);
    assert.equal(await faucet.read.nonces([alice.account.address]), 1n);
    assert.equal(await faucet.read.nextDripAt([alice.account.address]), BigInt(await networkHelpers.time.latest()) + BigInt(DAY));
  });

  it('refuses another chain, another signer, a replay, an expired claim and a second claim the same day', async () => {
    const { faucet } = await setup();
    const deadline = await later(10 * DAY);
    const other = BigInt(chainId) + 1n;
    await assert.rejects(faucet.write.dripFor([alice.account.address, other, deadline, await sign(alice, faucet.address, 0n, deadline, { chain: other })], as(relayer)), /WrongChain/);
    await assert.rejects(faucet.write.dripFor([alice.account.address, BigInt(chainId), deadline, await sign(bob, faucet.address, 0n, deadline, { to: alice.account.address })], as(relayer)), /BadSignature/);
    const sig = await sign(alice, faucet.address, 0n, deadline);
    await faucet.write.dripFor([alice.account.address, BigInt(chainId), deadline, sig], as(relayer));
    const again = await sign(alice, faucet.address, 1n, deadline);
    await assert.rejects(faucet.write.dripFor([alice.account.address, BigInt(chainId), deadline, again], as(relayer)), /TooSoon/);
    await networkHelpers.time.increase(DAY);
    await assert.rejects(faucet.write.dripFor([alice.account.address, BigInt(chainId), deadline, sig], as(relayer)), /BadSignature/);
    const soon = await later(30);
    const late = await sign(alice, faucet.address, 1n, soon);
    await networkHelpers.time.increase(60);
    await assert.rejects(faucet.write.dripFor([alice.account.address, BigInt(chainId), soon, late], as(relayer)), /Expired/);
  });

  it('says Empty when it holds less than a drip', async () => {
    const { faucet } = await setup(DRIP - 1n);
    const deadline = await later(600);
    await assert.rejects(faucet.write.dripFor([bob.account.address, BigInt(chainId), deadline, await sign(bob, faucet.address, 0n, deadline)], as(relayer)), /Empty/);
  });
});
