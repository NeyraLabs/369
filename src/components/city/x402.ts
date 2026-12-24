/**
 * x402 for Ghost City on the testnet (R&D doc "продукт 360", payments). A house answers a paid action with HTTP 402
 * and its payment requirements; the visiting agent pays by signing, never by sending a transaction; a facilitator
 * (a network node, fleet/x402-facilitator.mts) checks the payment and settles it on chain, paying the gas.
 *
 * Scheme "exact" in Test DRIVE on the chain config/faucet.json names (src/lib/testDriveNetwork.ts): DRIVE 369 Network,
 * our own chain with no gas, or Base Sepolia before it. x402's EVM "exact" scheme signs an EIP-3009 transfer authorisation;
 * Test DRIVE implements EIP-2612 permit instead (OpenZeppelin ERC20Permit), so the payload carries a permit to the
 * facilitator, which settles with permit() then transferFrom(owner → payTo). Everything else follows x402 v1: the
 * requirements object, the X-PAYMENT header (base64 JSON), verify then settle.
 *
 * Pure: viem and the network config only, no app imports, so the app, the facilitator and the contract tests share it.
 */
import { parseSignature, verifyTypedData, type Address, type Hex } from 'viem';
import { BASE_SEPOLIA_CHAIN_ID, DRIVE369_CHAIN_ID, TEST_DRIVE_NETWORK } from '../../lib/testDriveNetwork';

export const X402_VERSION = 1 as const;

export interface Asset { readonly network: string; readonly chainId: number; readonly address: Address; readonly name: string; readonly version: string; readonly decimals: number }

/**
 * Test DRIVE where it lives now (TestDRIVE369 on DRIVE 369 Network, or suite v6 on Base Sepolia; src/lib/testnetSuite.test.ts
 * checks the address). Both sign permits with the same EIP-712 name and version. No value.
 */
export const TEST_DRIVE: Asset = {
  network: TEST_DRIVE_NETWORK.x402, chainId: TEST_DRIVE_NETWORK.chainId, address: TEST_DRIVE_NETWORK.token,
  name: 'Test DRIVE (testnet only, no value)', version: '1', decimals: 18,
};

/**
 * The protocol fee on every agent-to-agent payment: 3.69% (docs/ECONOMICS.md). On the testnet it goes to one
 * testnet wallet (decision 2026-11-07), so every paid visit shows on chain as two transfers: the
 * house's owner gets the rest. When x402 settles through FeeRouter, the fee goes to FeeVault instead.
 */
export const X402_FEE = { bps: 369, to: '0x462cce7a68e60118a4e2bc65c80b62d861c4b199' as `0x${string}` } as const;

/** The fee and what the house's owner receives, in base units; the two always add up to the amount paid. */
export function splitFee(value: bigint, bps = X402_FEE.bps): { fee: bigint; net: bigint } {
  const fee = (value * BigInt(bps)) / 10_000n;
  return { fee, net: value - fee };
}

/** The facilitator's own address (never the deployer's): the one spender a permit of this app names. */
export const X402_FACILITATOR = '0xE7b0a02E10E42CFf3bF6cc78AeD0be4a4E618247' as const;

export interface PaymentRequirements {
  readonly scheme: 'exact';
  readonly network: string;
  /** Base units, decimal string. */
  readonly maxAmountRequired: string;
  readonly resource: string;
  readonly description: string;
  readonly mimeType: string;
  readonly payTo: Address;
  readonly maxTimeoutSeconds: number;
  readonly asset: Address;
  readonly extra: { readonly name: string; readonly version: string; readonly chainId: number; readonly transfer: 'eip2612-permit'; readonly facilitator: Address };
}

export interface Permit { readonly owner: Address; readonly spender: Address; readonly value: string; readonly nonce: string; readonly deadline: string }

export interface PaymentPayload {
  readonly x402Version: typeof X402_VERSION;
  readonly scheme: 'exact';
  readonly network: string;
  readonly payload: { readonly signature: Hex; readonly permit: Permit; readonly payTo: Address; readonly resource: string };
}

export const units = (amount: number | string, decimals = 18): bigint => {
  const [w = '0', f = ''] = String(amount).split('.');
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
};

/** What a house answers with HTTP 402. */
export function requirement(o: { asset: Asset; amount: bigint; payTo: Address; facilitator: Address; resource: string; description: string; timeout?: number }): PaymentRequirements {
  return {
    scheme: 'exact', network: o.asset.network, maxAmountRequired: o.amount.toString(), resource: o.resource, description: o.description,
    mimeType: 'application/json', payTo: o.payTo, maxTimeoutSeconds: o.timeout ?? 300, asset: o.asset.address,
    extra: { name: o.asset.name, version: o.asset.version, chainId: o.asset.chainId, transfer: 'eip2612-permit', facilitator: o.facilitator },
  };
}

const PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
  ],
} as const;

export function permitTypedData(req: PaymentRequirements, p: Permit) {
  return {
    domain: { name: req.extra.name, version: req.extra.version, chainId: req.extra.chainId, verifyingContract: req.asset },
    types: PERMIT_TYPES, primaryType: 'Permit' as const,
    message: { owner: p.owner, spender: p.spender, value: BigInt(p.value), nonce: BigInt(p.nonce), deadline: BigInt(p.deadline) },
  };
}

export type TypedSigner = (data: ReturnType<typeof permitTypedData>) => Promise<Hex>;

/**
 * Test DRIVE lives on test chains only: a requirement that names another chain is never signed here. 31337 is the
 * simulated chain of the contract tests (packages/contracts/test/X402.ts, TestDrive369.ts), which pay with this function.
 */
const TEST_CHAINS: readonly number[] = [BASE_SEPOLIA_CHAIN_ID, DRIVE369_CHAIN_ID, 31337];

/** The payer signs a permit for exactly the required amount, to the facilitator, valid for the requirement's timeout. */
export async function pay(o: { req: PaymentRequirements; owner: Address; nonce: bigint; sign: TypedSigner; now?: number }): Promise<PaymentPayload> {
  if (!TEST_CHAINS.includes(o.req.extra.chainId)) throw new Error('This payment is not on a test network. Nothing was signed.');
  const deadline = BigInt(Math.floor((o.now ?? Date.now()) / 1000) + o.req.maxTimeoutSeconds);
  const permit: Permit = { owner: o.owner, spender: o.req.extra.facilitator, value: o.req.maxAmountRequired, nonce: o.nonce.toString(), deadline: deadline.toString() };
  const signature = await o.sign(permitTypedData(o.req, permit));
  return { x402Version: X402_VERSION, scheme: 'exact', network: o.req.network, payload: { signature, permit, payTo: o.req.payTo, resource: o.req.resource } };
}

export type Verdict = { ok: true } | { ok: false; reason: string };

/** What a house and the facilitator both check before anything touches the chain. */
export async function verify(p: PaymentPayload, req: PaymentRequirements, now = Date.now()): Promise<Verdict> {
  if (p.x402Version !== X402_VERSION || p.scheme !== 'exact' || p.network !== req.network) return { ok: false, reason: 'unsupported scheme or network' };
  const { permit, payTo, resource, signature } = p.payload;
  if (payTo.toLowerCase() !== req.payTo.toLowerCase()) return { ok: false, reason: 'pays someone else' };
  if (resource !== req.resource) return { ok: false, reason: 'pays for something else' };
  if (permit.spender.toLowerCase() !== req.extra.facilitator.toLowerCase()) return { ok: false, reason: 'wrong facilitator' };
  if (BigInt(permit.value) < BigInt(req.maxAmountRequired)) return { ok: false, reason: 'pays too little' };
  if (BigInt(permit.value) > BigInt(req.maxAmountRequired)) return { ok: false, reason: 'pays more than asked' };
  if (Number(permit.deadline) * 1000 <= now) return { ok: false, reason: 'expired' };
  const good = await verifyTypedData({ address: permit.owner, ...permitTypedData(req, permit), signature }).catch(() => false);
  return good ? { ok: true } : { ok: false, reason: 'bad signature' };
}

/** The permit() arguments the facilitator sends. */
export function permitArgs(p: PaymentPayload): readonly [Address, Address, bigint, bigint, number, Hex, Hex] {
  const { permit, signature } = p.payload;
  const s = parseSignature(signature);
  const v = s.v !== undefined ? Number(s.v) : 27 + (s.yParity ?? 0);
  return [permit.owner, permit.spender, BigInt(permit.value), BigInt(permit.deadline), v, s.r, s.s];
}

const b64 = (s: string): string => (typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64'));
const unb64 = (s: string): string => (typeof atob === 'function' ? atob(s) : Buffer.from(s, 'base64').toString('binary'));

/** The X-PAYMENT header value. */
export const encodePayment = (p: PaymentPayload): string => b64(JSON.stringify(p));
export const decodePayment = (h: string): PaymentPayload => JSON.parse(unb64(h)) as PaymentPayload;

/** A spending mandate the person gives their agent: per payment and per day, in base units. */
export interface Mandate { readonly perPayment: bigint; readonly perDay: bigint }
export function withinMandate(m: Mandate, amount: bigint, spentToday: bigint): Verdict {
  if (amount > m.perPayment) return { ok: false, reason: 'over the per-payment limit you set' };
  if (spentToday + amount > m.perDay) return { ok: false, reason: 'over today’s limit you set' };
  return { ok: true };
}
