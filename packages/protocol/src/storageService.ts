/**
 * Proof-of-Utility for storage. A provider earns DRIVE for
 * an epoch only when StorageEscrow verified its possession proof on chain (`EpochProven`). An operator on the pinned
 * list reads those events from an allow-listed escrow and signs one `storage_service` receipt per proven epoch; the
 * ledger weighs it by what was kept — bytes × seconds — with no quality score, because a storage proof is a measured
 * service, not a judgment. Anyone can check every receipt against the chain: the transaction, the deal, the epoch.
 *
 * The commitment is (chain, escrow, deal, epoch), so a proven epoch is paid at most once, whoever signs it.
 */
import type { Signer } from './identity.js';
import { PIN_TERM_DISCOUNT, PIN_TIERS, tierLayout, tokenBaseUnits } from './pinning.js';
import { hashOf, signObject, verifyObject, type Signed } from './signed.js';

export interface StorageServiceBody {
  readonly [k: string]: string | number;
  readonly chain_id: number;
  /** StorageEscrow address, lower-case. */
  readonly escrow: string;
  readonly deal_id: string;
  readonly epoch: number;
  /** The provider's wallet (lower-case): the payout account. */
  readonly provider: string;
  /** segmentCount × 1 KiB: the bytes the deal commits to (ciphertext). */
  readonly bytes: number;
  /** Length of the proven epoch in seconds (drand-on escrows) — the time the bytes were kept. */
  readonly epoch_seconds: number;
  /** The transaction that carried the verified proof. */
  readonly tx_hash: string;
  readonly block_number: number;
}
export type StorageReceipt = Signed<'storage_service', StorageServiceBody>;

export class StorageServiceError extends Error {
  constructor(message: string) { super(message); this.name = 'StorageServiceError'; }
}

const ADDR = /^0x[0-9a-f]{40}$/;
const TX = /^0x[0-9a-f]{64}$/;

export function checkStorageBody(b: StorageServiceBody): void {
  if (!Number.isSafeInteger(b.chain_id) || b.chain_id <= 0) throw new StorageServiceError('bad chain id');
  if (!ADDR.test(b.escrow) || !ADDR.test(b.provider)) throw new StorageServiceError('addresses must be lower-case 20-byte hex');
  if (!/^(0|[1-9][0-9]*)$/.test(b.deal_id)) throw new StorageServiceError('deal id is a canonical decimal integer');
  if (!Number.isSafeInteger(b.epoch) || b.epoch < 0) throw new StorageServiceError('bad epoch');
  if (!Number.isSafeInteger(b.bytes) || b.bytes <= 0 || b.bytes % 1024 !== 0) throw new StorageServiceError('bytes must be a positive multiple of 1 KiB');
  if (!Number.isSafeInteger(b.epoch_seconds) || b.epoch_seconds < 30) throw new StorageServiceError('epoch seconds must be at least 30');
  if (!TX.test(b.tx_hash)) throw new StorageServiceError('bad transaction hash');
  if (!Number.isSafeInteger(b.block_number) || b.block_number <= 0) throw new StorageServiceError('bad block number');
}

export async function signStorageReceipt(operator: Signer, body: StorageServiceBody): Promise<StorageReceipt> {
  checkStorageBody(body);
  return signObject(operator, 'storage_service', body);
}

/** One proven epoch of one deal: the ledger's commitment for it. */
export const storageCommitment = (b: Pick<StorageServiceBody, 'chain_id' | 'escrow' | 'deal_id' | 'epoch'>): Promise<string> =>
  hashOf({ kind: 'storage_service', chain_id: b.chain_id, escrow: b.escrow, deal_id: b.deal_id, epoch: b.epoch });

/**
 * What may count while the escrow's challenge proves possession of the data but not of its declared size (a tree of
 * 2^k identical segments proves with one): a deal's size counts up to `maxDealBytes`, and a provider's deals up to
 * `maxDealsPerProvider` in one ledger. A self-deal of 4 PiB at price 0 took nearly the whole storage pool before
 * this cap existed. A replication proof (a per-provider encoding committed in the root) lifts this.
 */
export const STORAGE_COUNT = Object.freeze({ maxDealBytes: 64 * 2 ** 30, maxDealsPerProvider: 16 });

/** A payment token whose deals are worth something: `usd` is its dollar price (nominal on a test network). */
export interface DealToken { readonly chainId: number; readonly address: string; readonly decimals: number; readonly usd: number }

const suite = (usdc: string, drive: string): DealToken[] => [
  { chainId: 84532, address: usdc, decimals: 6, usd: 1 },
  { chainId: 84532, address: drive, decimals: 18, usd: 0.01 },
];
/**
 * The tokens a counted deal may pay in: tUSDC and Test DRIVE of every suite whose escrow config/mining-escrows.json
 * lists (a test holds the two together; owner decision R5, 22 Dec 2026). A provider can deploy a token of its own, so
 * any other token is worth nothing here. A mainnet escrow adds its USDC and DRIVE. The committee's agent carries this
 * list in its bundle and never takes it from the operator.
 */
export const STORAGE_DEAL_TOKENS: readonly DealToken[] = Object.freeze([
  ...suite('0x3690C329902A74f810287d5BeDB79a5f58fe9369', '0x369A87AFe11f6c7bfb36f778528914DFCDD6c369'), // v6
  ...suite('0x3698A9a874f2DBCB00af35204cE4e1564f6FA369', '0x3694aF6203FFA076574c4662541918b6F6316369'), // v5
  ...suite('0x6a8BffcCb44C187ae20A19067b1e988d753A3d89', '0xFB8b7c32FCAB131e99E2d8e76a2d61CB39484B78'), // v4
  ...suite('0x1f5C9FB1eaD3758B0B8dad37b6bD0c5865D29c91', '0x4CCEeeC0C4F01A4FF52C36F8dccE85A49914BA5b'), // the market of 6 Nov 2026
  ...suite('0xCE05d6B1d0A66555bb4b4d2D5dD57B4A56775937', '0xE877A02642D8603a5107342a3aeA11b8BaEA0dDB'), // v3
]);

/**
 * The least a counted deal pays, in dollars per TiB-month of the shard: half the lowest price our own quotes ask
 * (pinning.ts quotePin: the tier's price split over k + m shards, less the longest term's discount), about $0.49. Half,
 * so that no honest quote is near it, whatever the rounding to the token's base unit.
 */
export const DEAL_FLOOR_USD_PER_TIB_MONTH = Math.min(...(['cold', 'hot'] as const).flatMap((tier) =>
  Array.from({ length: 10 }, (_, i) => { const { k, m } = tierLayout(tier, i + 1); return (PIN_TIERS[tier].usdPerTiBMonth * k) / (k + m); }),
)) * (1 - Math.max(...Object.values(PIN_TERM_DISCOUNT))) / 2;
const MONTH_SECONDS = 30 * 86_400;
const SEGMENTS_PER_GIB = 2n ** 20n;

/** The floor above for one epoch of a deal, in `token`'s base units: per whole GiB (at least one), as deals are priced. */
export function dealFloor(token: DealToken, segmentCount: bigint, epochSeconds: number): bigint {
  const gib = (segmentCount + SEGMENTS_PER_GIB - 1n) / SEGMENTS_PER_GIB;
  return tokenBaseUnits((DEAL_FLOOR_USD_PER_TIB_MONTH / 1024) * (epochSeconds / MONTH_SECONDS) / token.usd, token.decimals) * (gib > 0n ? gib : 1n);
}

/** A deal as the escrow reads it, for whoever counts its proven epochs (storageDealTerms builds it). */
export interface StorageDealTerms {
  readonly owner: string; readonly provider: string; readonly token: string; readonly chainId: number; readonly epochSeconds: number;
  readonly pricePerEpoch: bigint; readonly stake: bigint; readonly segmentCount: bigint;
}

/** What `StorageEscrow.deals(id)` answers, up to the stake. */
export type EscrowDeal = readonly [
  owner: string, provider: string, token: string, root: string, segmentCount: bigint, epochs: bigint, epochBlocks: bigint, startBlock: bigint,
  pricePerEpoch: bigint, stake: bigint, ...rest: unknown[],
];

/** `blockSeconds` is the escrow's BLOCK_SECONDS: 0 counts epochs in blocks (2 s each on Base), anything else in seconds. */
export function storageDealTerms(d: EscrowDeal, chainId: number, blockSeconds: bigint): StorageDealTerms {
  return {
    owner: d[0], provider: d[1], token: d[2], chainId, epochSeconds: Number(blockSeconds === 0n ? d[6] * 2n : d[6]),
    pricePerEpoch: d[8], stake: d[9], segmentCount: d[4],
  };
}

/**
 * Why a deal is worth nothing, or null: anyone may open a StorageEscrow deal, in any token, at any price, so a provider
 * can deal with itself. The one rule for reputation (node market.ts), storage weight and the committee (run-5 O2-01,
 * Z-V1, Z-V2).
 */
export function dealWorthProblem(d: StorageDealTerms, tokens: readonly DealToken[] = STORAGE_DEAL_TOKENS): string | null {
  if (d.owner.toLowerCase() === d.provider.toLowerCase()) return 'the owner is the provider';
  if (d.segmentCount <= 0n) return 'the deal stores nothing';
  if (d.pricePerEpoch <= 0n) return 'the deal pays no price';
  const token = tokens.find((t) => t.chainId === d.chainId && t.address.toLowerCase() === d.token.toLowerCase());
  if (!token) return `the deal pays in a token that does not count (${d.token})`;
  const floor = dealFloor(token, d.segmentCount, d.epochSeconds);
  if (d.pricePerEpoch < floor) return `the deal's price per epoch (${d.pricePerEpoch}) is under the least that counts (${floor})`;
  return null;
}

/** Why a deal's proven epochs must not earn storage weight, or null: a deal worth nothing, or one without a stake. */
export function storageDealProblem(d: StorageDealTerms, tokens: readonly DealToken[] = STORAGE_DEAL_TOKENS): string | null {
  return dealWorthProblem(d, tokens) ?? (d.stake <= 0n ? 'the provider put no stake on the deal' : null);
}

/** bytes × seconds: what the receipt weighs in the storage pool, its bytes capped at STORAGE_COUNT.maxDealBytes. */
export const storageWeight = (b: Pick<StorageServiceBody, 'bytes' | 'epoch_seconds'>): bigint =>
  BigInt(Math.min(b.bytes, STORAGE_COUNT.maxDealBytes)) * BigInt(b.epoch_seconds);

/** Verifies the signature and the body; the chain check (the tx emitted EpochProven) is the caller's. */
export async function verifyStorageReceipt(r: StorageReceipt): Promise<void> {
  if (r.kind !== 'storage_service') throw new StorageServiceError('not a storage_service receipt');
  checkStorageBody(r.body);
  if (!(await verifyObject(r))) throw new StorageServiceError('signature does not verify');
}
