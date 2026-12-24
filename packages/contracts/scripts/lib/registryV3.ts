/**
 * Shared pieces of the RegistryAnchorV3 pack (scripts/deploy-registry-v3-drive369.ts, scripts/registry-v3-admin.ts,
 * scripts/rehearse-registry-v3.ts): artifacts through the shared opcode guard, the Safe 1.4.1 artifacts and calls, the timelock calls, and the
 * checks on the Safe parameters. No I/O beyond reading artifacts, so the tests use the same code.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { encodeFunctionData, getAddress, isAddress, pad, parseAbi, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { assertShanghaiBytecode, loadShanghaiArtifact, type Artifact } from './shanghai.ts';

export type { Artifact };

export const CHAIN_ID = 6290369;
/** RegistryTimelock.DELAY: 72 hours. */
export const TIMELOCK_DELAY = 72n * 3600n;
/** The DAO admin key (CN1): it may deploy, and must never be a Safe owner. */
export const DAO_ADMIN: Address = '0x43CcBA765fA9C92C0922B02A73dc231F042b1F9A';

// ── opcode guard: scripts/lib/shanghai.ts (DEP-1), shared by every deploy script for chain 6290369 ──────────────────

/** An artifact of this package (`artifacts/contracts/<path>`): built for shanghai and free of post-Shanghai opcodes. */
export function loadArtifact(path: string): Artifact {
  return loadShanghaiArtifact(path);
}

// ── Safe 1.4.1 ──────────────────────────────────────────────────────────────────────────────────────────────────

/** sha256 of each vendored deployedBytecode, equal to Safe's canonical deployment (vendor-artifacts/safe-1.4.1/README.md). */
export const SAFE_CODE_SHA256 = {
  SafeL2: 'c44b4d05d68c38405960653358247a004d6cf74c9ee508c250b7999f1aa8d524',
  SafeProxyFactory: 'a01f78c95e8982e0dfc891d0e26ded7547d0d1d1a2d73ad5e43e157340aa24ff',
  CompatibilityFallbackHandler: '8143b6ff3cf48028121244d88321907a1bddc24f1a6f12db01364511e816259a',
} as const;
export type SafeContract = keyof typeof SAFE_CODE_SHA256;

/** A vendored Safe artifact, refused unless its runtime is the pinned canonical code and it passes the opcode guard. */
export function loadSafeArtifact(name: SafeContract): Artifact {
  const a = JSON.parse(readFileSync(new URL(`../../vendor-artifacts/safe-1.4.1/${name}.json`, import.meta.url), 'utf8')) as Artifact;
  const sha = createHash('sha256').update(Buffer.from(a.deployedBytecode.slice(2), 'hex')).digest('hex');
  if (sha !== SAFE_CODE_SHA256[name]) throw new Error(`vendor-artifacts/safe-1.4.1/${name}.json is not Safe 1.4.1's canonical code (sha256 ${sha})`);
  // Safe's artifacts carry no build-info of this repository: the bytes are checked (they come from solc 0.7.6, istanbul)
  assertShanghaiBytecode(name, a.bytecode, a.deployedBytecode);
  return a;
}

export const SAFE_ABI = parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function approveHash(bytes32 hashToApprove)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)',
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function changeThreshold(uint256 _threshold)',
]);
export const SAFE_FACTORY_ABI = parseAbi([
  'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
  'event ProxyCreation(address indexed proxy, address singleton)',
]);

/** Safe.setup calldata: these owners and threshold, the fallback handler, nothing else. */
export function safeSetupData(owners: readonly Address[], threshold: bigint, fallbackHandler: Address): Hex {
  return encodeFunctionData({ abi: SAFE_ABI, functionName: 'setup', args: [[...owners], threshold, zeroAddress, '0x', fallbackHandler, zeroAddress, 0n, zeroAddress] });
}

/**
 * Safe.execTransaction calldata for a plain call (no refund, no gas token), signed by `owners` with "pre-validated"
 * signatures (v = 1): valid for the owner that sends the transaction, and for each other owner that has called
 * approveHash on its Safe transaction hash. This is how a 1-of-1 Safe is used from the owner's own wallet, and how
 * more owners approve later without any off-chain signing tool. Signatures are sorted by owner, as the Safe requires.
 */
export function safeExecData(to: Address, data: Hex, owners: readonly Address[]): Hex {
  const sorted = [...owners].map((o) => getAddress(o)).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const signatures = `0x${sorted.map((o) => `${pad(o, { size: 32 }).slice(2)}${zeroHash.slice(2)}01`).join('')}` as Hex;
  return encodeFunctionData({ abi: SAFE_ABI, functionName: 'execTransaction', args: [to, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, signatures] });
}

export const TIMELOCK_ABI = parseAbi([
  'function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)',
  'function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable',
  'function cancel(bytes32 id)',
  'function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) view returns (bytes32)',
  'function getMinDelay() view returns (uint256)',
  'function getTimestamp(bytes32 id) view returns (uint256)',
  'function isOperationPending(bytes32 id) view returns (bool)',
  'function isOperationReady(bytes32 id) view returns (bool)',
  'function isOperationDone(bytes32 id) view returns (bool)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function PROPOSER_ROLE() view returns (bytes32)',
  'function EXECUTOR_ROLE() view returns (bytes32)',
  'function CANCELLER_ROLE() view returns (bytes32)',
  'function DEFAULT_ADMIN_ROLE() view returns (bytes32)',
]);

/** Timelock calldata for one admin call on `target`: schedule (with the full 72 h delay) or execute. */
export function timelockData(kind: 'schedule' | 'execute', target: Address, data: Hex, salt: Hex): Hex {
  return kind === 'schedule'
    ? encodeFunctionData({ abi: TIMELOCK_ABI, functionName: 'schedule', args: [target, 0n, data, zeroHash, salt, TIMELOCK_DELAY] })
    : encodeFunctionData({ abi: TIMELOCK_ABI, functionName: 'execute', args: [target, 0n, data, zeroHash, salt] });
}

/**
 * The Safe's owners and threshold from the pack's parameters (SAFE_OWNERS comma-separated, SAFE_THRESHOLD default 1).
 * Owner decision 2026-12-20: a 1-of-1 Safe for now; 2-of-3 later is an owner change on the Safe, not a redeploy.
 * Refused: no owner, a malformed or repeated address, a threshold outside 1..owners, and any owner that is the DAO admin
 * key or the deploying key (the registry admin must not be reachable from either).
 */
export function safeParams(env: { SAFE_OWNERS?: string; SAFE_THRESHOLD?: string }, deployer: Address): { owners: Address[]; threshold: bigint } {
  const list = (env.SAFE_OWNERS ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  if (list.length === 0) throw new Error('SAFE_OWNERS is required: the Safe owners\' addresses, comma-separated (their keys stay on their own devices)');
  const bad = list.find((a) => !isAddress(a, { strict: false }));
  if (bad) throw new Error(`SAFE_OWNERS: ${bad} is not an address`);
  const owners = list.map((a) => getAddress(a));
  if (new Set(owners).size !== owners.length) throw new Error('SAFE_OWNERS names an address twice');
  for (const o of owners) {
    if (o === getAddress(DAO_ADMIN)) throw new Error(`SAFE_OWNERS includes the DAO admin ${DAO_ADMIN}: it must not hold the registry admin`);
    if (o === getAddress(deployer)) throw new Error(`SAFE_OWNERS includes the deploying key ${deployer}`);
  }
  const t = env.SAFE_THRESHOLD ?? '1';
  if (!/^[1-9]\d*$/.test(t) || BigInt(t) > BigInt(owners.length)) throw new Error(`SAFE_THRESHOLD must be a whole number from 1 to ${owners.length}`);
  return { owners, threshold: BigInt(t) };
}

/**
 * The oversight Safe's owners and threshold (OVERSIGHT_OWNERS, OVERSIGHT_THRESHOLD), or null without them. It can only
 * cancel. At least two must agree, or one stolen key could block every change; and nobody who administers oversees.
 */
export function oversightParams(env: { OVERSIGHT_OWNERS?: string; OVERSIGHT_THRESHOLD?: string }, deployer: Address, admins: readonly Address[]): { owners: Address[]; threshold: bigint } | null {
  if (!env.OVERSIGHT_OWNERS && !env.OVERSIGHT_THRESHOLD) return null;
  if (!env.OVERSIGHT_OWNERS || !env.OVERSIGHT_THRESHOLD) throw new Error('OVERSIGHT_OWNERS and OVERSIGHT_THRESHOLD go together');
  let p: { owners: Address[]; threshold: bigint };
  try { p = safeParams({ SAFE_OWNERS: env.OVERSIGHT_OWNERS, SAFE_THRESHOLD: env.OVERSIGHT_THRESHOLD }, deployer); } catch (e) { throw new Error((e as Error).message.replaceAll('SAFE_', 'OVERSIGHT_')); }
  if (p.threshold < 2n) throw new Error('OVERSIGHT_THRESHOLD must be at least 2: one stolen key could otherwise block every change');
  const both = p.owners.find((o) => admins.includes(o));
  if (both) throw new Error(`${both} is in SAFE_OWNERS and OVERSIGHT_OWNERS: those who propose a change must not be those who can stop it`);
  return p;
}
