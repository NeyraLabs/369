/**
 * Loads config/economy.json (the vault shares) and config/testnet.json (roles, timings, governance, market) into one
 * checked SuiteConfig. Everything the deploy, the checks, the epoch runner and the tests need comes from here.
 *
 * Hard checks: each economy profile sums to exactly 100,000 pcm and to exactly 369,000,000e18 wei with no remainder
 * anywhere; early-contributor parts split their vault exactly (largest remainder, so no dust either).
 */
import { readFileSync } from 'node:fs';
import { getAddress, isAddress, keccak256, parseEther, stringToHex, zeroAddress, type Address } from 'viem';

export const WEI = 10n ** 18n;
export const SUPPLY = 369_000_000n * WEI;
export const PCM = 100_000n;

export const VAULT_KEYS = ['utilityMining', 'knowledgeMining', 'devInfra', 'community', 'treasury', 'earlyContributors'] as const;
export type VaultKey = (typeof VAULT_KEYS)[number];

export interface Timings {
  miningChallengeWindow: number; waveLength: number; waveChallengeWindow: number;
  devCliff: number; devDuration: number; treasuryPeriod: number; ecCliff: number; ecDuration: number;
  votingDelay: number; votingPeriod: number; timelockDelay: number; highRiskExtraDelay: number; unbondingSeconds: number;
}

export interface SuiteConfig {
  chainId: number;
  profile: string;
  timingProfile: string;
  amounts: Record<VaultKey, bigint>;
  utilitySplitBps: { storage: bigint; compute: bigint; retrieval: bigint };
  guardian: Address;
  communityPublisher: Address;
  evaluators: Address[];
  threshold: bigint;
  expectedDeployer?: Address;
  earlyContributors: { beneficiary: Address; amount: bigint }[];
  t: Timings;
  proposalThreshold: bigint;
  quorumBps: bigint;
  treasuryPeriodCap: bigint;
  market: { token: 'usdc' | 'drive'; minStake: bigint; slashBps: number; drandBlockSeconds: bigint };
  /** Suite v3: anchor deployed first, vaults bound to it at construction. */
  registry?: { publishers: Address[]; publisherThreshold: bigint; fixture: string };
  /** keccak256 of the canonical config: a deployment record refuses to continue under a different one. */
  hash: `0x${string}`;
}

/** A typo'd or invented key is refused by name instead of silently ignored: the hash would not reflect it either. */
export const refuseUnknownKeys = (where: string, obj: unknown, known: readonly string[]): void => {
  if (!obj || typeof obj !== 'object') return;
  for (const k of Object.keys(obj)) if (k !== '$comment' && !known.includes(k)) throw new Error(`${where}: unknown config key "${k}"`);
};

const dir = new URL('../../config/', import.meta.url);
const readJson = (name: string): unknown => JSON.parse(readFileSync(new URL(name, dir), 'utf8'));

export interface EconomyFile {
  active: string;
  supplyDrive: string;
  profiles: Record<string, { source: string; vaults: Record<VaultKey, number> }>;
  utilitySplitBps: { storage: number; compute: number; retrieval: number };
}

/** The six vault amounts in wei for one economy profile. Throws unless they sum to the supply exactly. */
export function vaultAmounts(economy: EconomyFile, profile = economy.active): Record<VaultKey, bigint> {
  const p = economy.profiles[profile];
  if (!p) throw new Error(`no economy profile "${profile}"`);
  if (BigInt(economy.supplyDrive) * WEI !== SUPPLY) throw new Error('supply must be 369,000,000 DRIVE');
  const out = {} as Record<VaultKey, bigint>;
  let pcm = 0n;
  for (const k of VAULT_KEYS) {
    const share = BigInt(p.vaults[k] ?? 0);
    if (share <= 0n) throw new Error(`profile ${profile}: ${k} must be positive`);
    if ((SUPPLY * share) % PCM !== 0n) throw new Error(`profile ${profile}: ${k} leaves dust`);
    out[k] = (SUPPLY * share) / PCM;
    pcm += share;
  }
  if (Object.keys(p.vaults).some((k) => !(VAULT_KEYS as readonly string[]).includes(k))) throw new Error(`profile ${profile}: unknown vault`);
  if (pcm !== PCM) throw new Error(`profile ${profile}: shares sum to ${pcm} pcm, not ${PCM}`);
  const sum = VAULT_KEYS.reduce((s, k) => s + out[k], 0n);
  if (sum !== SUPPLY) throw new Error(`profile ${profile}: amounts sum to ${sum}, not ${SUPPLY}`);
  return out;
}

/** Splits `total` by integer parts with the largest-remainder rule; the result sums to `total` exactly. */
export function splitByParts(total: bigint, parts: readonly bigint[]): bigint[] {
  const sum = parts.reduce((a, b) => a + b, 0n);
  if (total < 0n) throw new Error('total must not be negative');
  if (sum <= 0n || parts.some((p) => p <= 0n)) throw new Error('parts must be positive');
  const out = parts.map((p) => (total * p) / sum);
  let left = total - out.reduce((a, b) => a + b, 0n);
  const order = parts.map((p, i) => ({ i, r: (total * p) % sum })).sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of order) { if (left === 0n) break; out[i]! += 1n; left -= 1n; }
  return out;
}

export interface TestnetFile {
  chainId: number;
  roles: { guardian: string; communityPublisher: string; evaluators: string[]; threshold: number; expectedDeployer?: string };
  earlyContributors: { beneficiary: string; parts: number }[];
  timing: string;
  timings: Record<string, Timings>;
  governance: { proposalThresholdDrive: string; quorumBps: Record<string, number> };
  treasury: { periodCapBps: number };
  market: { token: 'usdc' | 'drive'; minStake: string; slashBps: number; drandBlockSeconds: number };
  /** Optional: deploy a RegistryAnchor first and bind both mining vaults to it at construction (suite v3). */
  registry?: { publishers: string[]; publisherThreshold: number; fixture: string };
}

/** Builds the checked config. `overrides` lets tests swap roles (local accounts) and the timing profile. */
export function loadSuiteConfig(overrides: {
  economy?: EconomyFile; testnet?: TestnetFile; profile?: string; timing?: string;
  roles?: Partial<{ guardian: Address; communityPublisher: Address; evaluators: Address[]; threshold: number }>;
  earlyContributors?: { beneficiary: Address; parts: number }[];
  drandBlockSeconds?: number;
  chainId?: number;
  /** null: no anchor, vaults unbound (tests of the economy alone). */
  registry?: null;
} = {}): SuiteConfig {
  const economy = overrides.economy ?? (readJson('economy.json') as EconomyFile);
  const net = overrides.testnet ?? (readJson('testnet.json') as TestnetFile);
  refuseUnknownKeys('economy', economy, ['active', 'supplyDrive', 'profiles', 'utilitySplitBps']);
  for (const p of Object.values(economy.profiles ?? {})) refuseUnknownKeys('economy profile', p, ['source', 'vaults']);
  refuseUnknownKeys('economy utilitySplitBps', economy.utilitySplitBps, ['storage', 'compute', 'retrieval']);
  refuseUnknownKeys('testnet', net, ['chainId', 'network', 'roles', 'earlyContributors', 'timing', 'timings', 'governance', 'treasury', 'market', 'registry']);
  refuseUnknownKeys('roles', net.roles, ['guardian', 'communityPublisher', 'evaluators', 'threshold', 'expectedDeployer']);
  for (const r of net.earlyContributors ?? []) refuseUnknownKeys('early contributor', r, ['beneficiary', 'parts']);
  for (const t of Object.values(net.timings ?? {})) refuseUnknownKeys('timing', t, ['miningChallengeWindow', 'waveLength', 'waveChallengeWindow', 'devCliff', 'devDuration', 'treasuryPeriod', 'ecCliff', 'ecDuration', 'votingDelay', 'votingPeriod', 'timelockDelay', 'highRiskExtraDelay', 'unbondingSeconds']);
  refuseUnknownKeys('governance', net.governance, ['proposalThresholdDrive', 'quorumBps']);
  refuseUnknownKeys('treasury', net.treasury, ['periodCapBps']);
  refuseUnknownKeys('market', net.market, ['token', 'minStake', 'slashBps', 'drandBlockSeconds']);
  if (net.registry) refuseUnknownKeys('registry', net.registry, ['publishers', 'publisherThreshold', 'fixture']);
  // The chain id is hashed into the config, written into deployment records and bound into CreateX's
  // salt guard as a uint256: a zero, negative or fractional id is a chain no deploy can ever match.
  const chainId = overrides.chainId ?? net.chainId;
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error(`chainId must be a positive integer, got ${chainId}`);
  const profile = overrides.profile ?? process.env.ECONOMY_PROFILE ?? economy.active;
  const timingProfile = overrides.timing ?? process.env.TIMING_PROFILE ?? net.timing;
  const t = net.timings[timingProfile];
  if (!t) throw new Error(`no timing profile "${timingProfile}"`);
  // Every timing is a duration in seconds handed to a uint constructor argument (the governor, the timelocks,
  // the vaults, the registry); a negative or fractional one only fails mid-deploy, and a missing one there as
  // a bare BigInt error. Refuse them here, where the config is checked.
  for (const k of ['miningChallengeWindow', 'waveLength', 'waveChallengeWindow', 'devCliff', 'devDuration',
    'treasuryPeriod', 'ecCliff', 'ecDuration', 'votingDelay', 'votingPeriod', 'timelockDelay',
    'highRiskExtraDelay', 'unbondingSeconds'] as const) {
    if (!Number.isSafeInteger(t[k]) || t[k] < 0) throw new Error(`timing ${timingProfile}: ${k} must be a non-negative integer number of seconds`);
  }
  // ReserveVault refuses a dev cliff past its duration (BadParams) and ContributorVesting a cliff past its
  // duration; both deploy well into the suite, so refuse the timing here. A zero dev duration is ReserveVault's
  // "no vesting" (the whole allocation at the cliff), so only a positive duration bounds the dev cliff.
  if (t.devDuration !== 0 && t.devCliff > t.devDuration) throw new Error(`timing ${timingProfile}: devCliff ${t.devCliff} is past devDuration ${t.devDuration}`);
  if (t.ecCliff > t.ecDuration) throw new Error(`timing ${timingProfile}: ecCliff ${t.ecCliff} is past ecDuration ${t.ecDuration}`);
  // MiningVault and MiningVaultV4 refuse a challenge window outside 1 hour to 30 days (BadWindow), and they
  // deploy after the genesis, timelocks, staking and governor; refuse it here, before anything is deployed.
  if (!(t.miningChallengeWindow >= 3_600 && t.miningChallengeWindow <= 30 * 86_400)) {
    throw new Error(`timing ${timingProfile}: miningChallengeWindow must be 3,600-2,592,000 seconds (1 hour to 30 days), got ${t.miningChallengeWindow}`);
  }
  // DriveGovernor takes votingDelay as uint48 and votingPeriod as uint32 (and GovernorSettings rejects a
  // zero period): refuse values it cannot take here, instead of failing mid-deploy after earlier contracts.
  if (!Number.isSafeInteger(t.votingDelay) || t.votingDelay < 0 || t.votingDelay > 2 ** 48 - 1) throw new Error(`timing ${timingProfile}: votingDelay must be an integer 0..2^48-1 seconds`);
  if (!Number.isSafeInteger(t.votingPeriod) || t.votingPeriod < 1 || t.votingPeriod > 2 ** 32 - 1) throw new Error(`timing ${timingProfile}: votingPeriod must be an integer 1..2^32-1 seconds`);
  // CommunityWaves reverts BadParams on a zero waveLength, and ReserveVault reverts when exactly one of the
  // treasury period and its cap is zero; both deploy deep into the suite, so refuse a zero here instead.
  if (!(t.waveLength > 0)) throw new Error(`timing ${timingProfile}: waveLength must be positive seconds, got ${t.waveLength}`);
  if (!(t.treasuryPeriod > 0) && net.treasury.periodCapBps !== 0) {
    throw new Error(`timing ${timingProfile}: treasuryPeriod must be positive seconds while treasury.periodCapBps is ${net.treasury.periodCapBps}, got ${t.treasuryPeriod}`);
  }
  const amounts = vaultAmounts(economy, profile);
  const split = economy.utilitySplitBps;
  // A share is bps: a negative or fractional one that still sums to 10,000 is not a split (and BigInt() below
  // would throw a bare RangeError on the fraction instead of naming the config error).
  if ([split.storage, split.compute, split.retrieval].some((s) => !Number.isInteger(s) || s < 0 || s > 10_000)
    || split.storage + split.compute + split.retrieval !== 10_000) throw new Error('utility split shares must each be 0-10,000 bps and sum to 10,000 bps');

  // A local rehearsal chain (31337) may name its own evaluators, since the testnet evaluators' keys are not local.
  // SUITE_EVALUATORS is a hand-written list: entries may carry copy-paste spaces or a trailing comma,
  // which used to reach getAddress as " 0x…" or "" and throw an error naming neither. Trim, drop the
  // empty entries, and refuse a bad one by the variable's name.
  const suiteEvaluators = process.env.SUITE_EVALUATORS?.split(',').map((a) => a.trim()).filter(Boolean);
  if (overrides.chainId === 31337 && suiteEvaluators?.some((a) => !isAddress(a))) throw new Error('SUITE_EVALUATORS must list evaluator addresses, comma-separated');
  const localEvaluators = overrides.chainId === 31337 && suiteEvaluators?.length ? { evaluators: suiteEvaluators } : {};
  const roles = { ...net.roles, ...localEvaluators, ...overrides.roles };
  const evaluators = (roles.evaluators as string[]).map((a) => getAddress(a));
  if (new Set(evaluators).size !== evaluators.length) throw new Error('duplicate evaluator');
  const guardian = getAddress(roles.guardian as string);
  const communityPublisher = getAddress(roles.communityPublisher as string);
  const expectedDeployer = roles.expectedDeployer ? getAddress(roles.expectedDeployer) : undefined;
  // The zero address can never sign, publish or veto: a guardian named zero can never cancel a proposal,
  // a publisher named zero can never publish a wave, and a zero evaluator may put the threshold out of reach.
  for (const [role, address] of [['guardian', guardian], ['communityPublisher', communityPublisher], ['expectedDeployer', expectedDeployer]] as const)
    if (address === zeroAddress) throw new Error(`${role} must not be the zero address`);
  if (evaluators.includes(zeroAddress)) throw new Error('evaluator must not be the zero address');
  const threshold = BigInt(roles.threshold);
  if (threshold < 1n || threshold > BigInt(evaluators.length)) throw new Error('bad evaluator threshold');

  const ecRows = overrides.earlyContributors ?? net.earlyContributors;
  const ecAmounts = splitByParts(amounts.earlyContributors, ecRows.map((r) => BigInt(r.parts)));
  const earlyContributors = ecRows.map((r, i) => ({ beneficiary: getAddress(r.beneficiary), amount: ecAmounts[i]! }));
  // a vesting wallet owned by the zero address can never release: its share would be locked for good
  if (earlyContributors.some((r) => r.beneficiary === zeroAddress)) throw new Error('early contributor beneficiary must not be the zero address');
  // A parts ratio past the pool in wei rounds a named beneficiary to 0, and Genesis refuses a zero row
  // (BadTable): the suite would fail at its first contract, in v5 after mining that contract's vanity salt.
  if (earlyContributors.some((r) => r.amount === 0n)) throw new Error('early contributor amount is zero: the parts ratio rounds a beneficiary to nothing');
  if (earlyContributors.reduce((s, r) => s + r.amount, 0n) !== amounts.earlyContributors) throw new Error('early contributors leave dust');
  if (earlyContributors.length > 26) throw new Error('at most 26 early-contributor wallets (Genesis MAX_ROWS = 32)');
  // Every early-contributor vesting shares the same cliff and duration, so a repeated beneficiary is never two
  // different grants: it is a copy-paste row that would pay one wallet twice and the intended wallet nothing.
  if (new Set(earlyContributors.map((r) => r.beneficiary)).size !== earlyContributors.length) throw new Error('duplicate early-contributor beneficiary');

  // parseEther, as configV5 already does for its own threshold, so a fractional one parses too (the same wei as
  // BigInt * WEI for a whole number); zero would let anyone propose, and a negative threshold cannot even encode
  // as the Governor's uint256.
  const proposalThreshold = parseEther(net.governance.proposalThresholdDrive);
  if (proposalThreshold <= 0n) throw new Error('proposal threshold must be positive');
  // a threshold past the whole supply makes every governance proposal impossible
  if (proposalThreshold > SUPPLY) throw new Error('proposal threshold exceeds the total supply');
  const quorumBps = net.governance.quorumBps[timingProfile];
  if (quorumBps === undefined) throw new Error(`no quorum for timing ${timingProfile}`);
  // ProviderRegistry refuses a slashBps outside 1-10,000 (BadParams) and is deployed near the end of the suite,
  // after genesis.distribute; refuse it here, before anything is deployed.
  if (!Number.isInteger(net.market.slashBps) || net.market.slashBps < 1 || net.market.slashBps > 10_000) throw new Error('slashBps must be an integer 1-10,000 bps (ProviderRegistry would revert BadParams)');
  const registry = overrides.registry !== null && net.registry ? {
    publishers: net.registry.publishers.map((a) => getAddress(a)),
    publisherThreshold: BigInt(net.registry.publisherThreshold),
    fixture: net.registry.fixture,
  } : undefined;
  if (registry && new Set(registry.publishers).size !== registry.publishers.length) throw new Error('duplicate publisher');
  if (registry && (registry.publisherThreshold < 1n || registry.publisherThreshold > BigInt(registry.publishers.length))) throw new Error('bad publisher threshold');
  // The fixture names the checkpoints anchored first; an empty one loads here and only fails mid-deploy, reading a directory.
  if (registry && (typeof registry.fixture !== 'string' || !registry.fixture.trim())) throw new Error('registry fixture must be a non-empty path');
  // A zero registry publisher can never publish a checkpoint, so a threshold counting it may never anchor.
  if (registry?.publishers.includes(zeroAddress)) throw new Error('registry publisher must not be the zero address');
  // The suite treats anything that is not 'usdc' as 'drive' (suite.ts deploys TestUSDC only for 'usdc'), and
  // minStake below is scaled by that same test, so a typo like "usdc " would silently settle deals in DRIVE
  // with a stake a trillion times the intended USDC amount. Refuse a token name the suite cannot deploy.
  if (net.market.token !== 'usdc' && net.market.token !== 'drive')
    throw new Error(`market token must be "usdc" or "drive", got ${JSON.stringify(net.market.token)}`);
  // ProviderRegistry refuses a zero MIN_STAKE (BadParams) and takes it as uint128, and it is deployed near the
  // end of the suite, after genesis.distribute; refuse an unusable minStake here, before anything is deployed.
  if (!/^\d+$/.test(net.market.minStake)) throw new Error('market minStake must be a non-negative integer string');
  const minStake = BigInt(net.market.minStake) * (net.market.token === 'usdc' ? 10n ** 6n : WEI);
  if (minStake < 1n || minStake > (1n << 128n) - 1n) throw new Error('market minStake must be positive and fit the uint128 MIN_STAKE ProviderRegistry takes');
  // Zero disables the drand verifier (suite.ts only deploys it above zero); a negative value cannot encode as
  // StorageEscrow's uint BLOCK_SECONDS and a fractional one only throws a bare BigInt error, both mid-deploy.
  const drandBlockSeconds = overrides.drandBlockSeconds ?? net.market.drandBlockSeconds;
  if (!Number.isSafeInteger(drandBlockSeconds) || drandBlockSeconds < 0)
    throw new Error('market drandBlockSeconds must be a non-negative integer number of seconds');
  const cfg: Omit<SuiteConfig, 'hash'> = {
    ...(registry ? { registry } : {}),
    chainId,
    profile,
    timingProfile,
    amounts,
    utilitySplitBps: { storage: BigInt(split.storage), compute: BigInt(split.compute), retrieval: BigInt(split.retrieval) },
    guardian,
    communityPublisher,
    evaluators,
    threshold,
    ...(expectedDeployer ? { expectedDeployer } : {}),
    earlyContributors,
    t,
    proposalThreshold,
    quorumBps: BigInt(quorumBps),
    treasuryPeriodCap: (amounts.treasury * BigInt(net.treasury.periodCapBps)) / 10_000n,
    market: {
      token: net.market.token,
      minStake,
      slashBps: net.market.slashBps,
      drandBlockSeconds: BigInt(drandBlockSeconds),
    },
  };
  return { ...cfg, hash: keccak256(stringToHex(stringify(cfg))) };
}

/** JSON with bigints as "123n" strings; `parse` reverses it. Used for config hashes and deployment records. */
export const stringify = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x), 2);
export const parse = <T>(s: string): T =>
  JSON.parse(s, (_k, x) => (typeof x === 'string' && /^-?\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x)) as T;

/** Genesis rows in table order: the six vaults, the early-contributor row split into one row per wallet. */
export function genesisRows(cfg: SuiteConfig): { key: string; label: `0x${string}`; amount: bigint }[] {
  const rows: { key: string; amount: bigint }[] = [
    { key: 'utilityMining', amount: cfg.amounts.utilityMining },
    { key: 'knowledgeMining', amount: cfg.amounts.knowledgeMining },
    { key: 'devInfra', amount: cfg.amounts.devInfra },
    { key: 'community', amount: cfg.amounts.community },
    { key: 'treasury', amount: cfg.amounts.treasury },
    ...cfg.earlyContributors.map((r, i) => ({ key: `vesting${i}`, amount: r.amount })),
  ];
  const sum = rows.reduce((s, r) => s + r.amount, 0n);
  if (sum !== SUPPLY) throw new Error(`genesis rows sum to ${sum}, not the supply`);
  return rows.map((r) => ({ ...r, label: stringToHex(r.key, { size: 32 }) }));
}
