/**
 * Light client for the golden registry, anchored on DRIVE 369 Network (RegistryAnchorV3.sol; the read functions are
 * those of the first RegistryAnchor.sol).
 *
 * Trusts nothing it cannot check:
 *   1. the anchor's vkHash must equal the PINNED v2 key (otherwise it is someone else's deployment);
 *   2. the anchored list must form one append-only chain (base = previous head/count);
 *   3. the latest checkpoint's proof is fetched by content address: proofHash is SHA-256 of the proof JSON, so
 *      the proof is the raw IPFS block whose CID is derived from that hash — any gateway or peer may serve it,
 *      none can substitute it;
 *   4. the proof's public input must equal the anchored head/count/base and the anchored committee, and declare the
 *      evidence threshold this app pins (E2 unless told otherwise; audit O7-06: a proof is valid for whatever minLevel
 *      its genesis declared, so a history built at E0 would verify too);
 *   5. the SNARK must verify against the pinned key (injected, so o1js loads only when needed).
 * What it cannot check by itself is that the RPC it reads tells the truth about the anchor (a lying RPC could serve
 * an older checkpoint, or none). So it reads through two RPCs by default, each asked every question on its own, and
 * any disagreement rejects (run-5 audit REG-8, as the registry evaluator kit does). The two defaults are served by
 * different nodes but both run by the 369 team; add your own node with VITE_REGISTRY_RPC_URL=a,b.
 */
import type { Address, PublicClient } from 'viem';
import { cidFromDigest, fromHex, type Blockstore } from '@ghostdrive/protocol';
import { checkAnchorChain, fieldToBytes32, type AnchorRecord } from './registryAnchor';

export const REGISTRY_ANCHOR_ABI = [
  { type: 'function', name: 'vkHash', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'committeeHash', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'checkpointCount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function', name: 'checkpointAt', stateMutability: 'view', inputs: [{ name: 'index', type: 'uint256' }],
    outputs: [{
      type: 'tuple',
      components: [
        { name: 'head', type: 'bytes32' }, { name: 'count', type: 'uint64' }, { name: 'baseHead', type: 'bytes32' },
        { name: 'baseCount', type: 'uint64' }, { name: 'proofHash', type: 'bytes32' }, { name: 'blockNumber', type: 'uint64' },
        { name: 'timestamp', type: 'uint64' }, { name: 'publisher', type: 'address' },
      ],
    }],
  },
] as const;

export interface AnchoredCheckpoint extends AnchorRecord {
  readonly blockNumber: bigint;
  readonly timestamp: bigint;
  readonly publisher: Address;
}

export interface AnchorConfig {
  /** Every RPC the light client reads through; each is asked on its own and they must agree. */
  readonly rpcUrls: readonly string[];
  readonly address: Address;
}

/**
 * From VITE_REGISTRY_ANCHOR_ADDRESS (+ optional VITE_REGISTRY_RPC_URL, comma-separated). Null when not
 * deployed/configured. The anchor lives on DRIVE 369 Network, so the defaults are its two public read-only RPCs; the old
 * VITE_BASE_RPC_URL is no longer read (it pointed at Base, where RegistryAnchorV3 does not exist).
 */
export function anchorConfigFromEnv(env: Record<string, unknown> = import.meta.env): AnchorConfig | null {
  const address = typeof env.VITE_REGISTRY_ANCHOR_ADDRESS === 'string' ? env.VITE_REGISTRY_ANCHOR_ADDRESS : '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  const given = typeof env.VITE_REGISTRY_RPC_URL === 'string' ? env.VITE_REGISTRY_RPC_URL.split(',').map((u) => u.trim()).filter(Boolean) : [];
  return { rpcUrls: [...new Set(given.length ? given : REGISTRY_DEFAULT_RPCS)], address: address as Address };
}

/** The raw IPFS block that holds a checkpoint's proof JSON. */
export function proofCid(proofHash: string): string {
  return cidFromDigest(fromHex(proofHash));
}

/** Publisher side: the block to pin and the first five arguments for RegistryAnchor.publish; the sixth is the signer
 *  committee's EIP-712 signatures over them (packages/contracts/scripts/lib/signing.ts, anchorTypedData). */
export function anchorArtifacts(cp: { head: string; count: string; baseHead: string; baseCount: string; proofHash: string; proofJson: string }) {
  return {
    proofCid: proofCid(cp.proofHash),
    proofBlock: new TextEncoder().encode(cp.proofJson),
    publishArgs: [fieldToBytes32(cp.head), BigInt(cp.count), fieldToBytes32(cp.baseHead), BigInt(cp.baseCount), `0x${cp.proofHash}`] as const,
  };
}

/** What the light client reads with; getBlockNumber, when there, lets several RPCs be read at one common block. */
type Reader = Pick<PublicClient, 'readContract'> & Partial<Pick<PublicClient, 'getBlockNumber'>>;

/**
 * One reader over several: every read goes to each, and the answers must be equal, else it throws (no single RPC
 * decides what the anchor holds). With one reader it is that reader: then you trust it.
 */
export function agreeingReader(readers: readonly Reader[], names: readonly string[] = readers.map((_r, i) => `RPC ${i + 1}`)): Reader {
  if (!readers.length) throw new Error('no RPC to read the anchor through');
  if (readers.length === 1) return readers[0]!;
  const text = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
  const readContract = (async (args: Parameters<Reader['readContract']>[0]) => {
    const answers = await Promise.all(readers.map((r) => r.readContract(args as never)));
    if (answers.some((a) => text(a) !== text(answers[0]))) throw new Error(`the RPCs disagree on ${String((args as { functionName?: unknown }).functionName)} (${names.join(', ')})`);
    return answers[0];
  }) as Reader['readContract'];
  return { readContract };
}

export async function readAnchoredChain(client: Reader, address: Address, blockNumber?: bigint): Promise<{ vkHash: string; committeeHash: string; checkpoints: AnchoredCheckpoint[] }> {
  const at = blockNumber === undefined ? {} : { blockNumber };
  const [vkHash, committeeHash, n] = await Promise.all([
    client.readContract({ address, abi: REGISTRY_ANCHOR_ABI, functionName: 'vkHash', ...at }),
    client.readContract({ address, abi: REGISTRY_ANCHOR_ABI, functionName: 'committeeHash', ...at }),
    client.readContract({ address, abi: REGISTRY_ANCHOR_ABI, functionName: 'checkpointCount', ...at }),
  ]);
  const checkpoints: AnchoredCheckpoint[] = [];
  for (let i = 0n; i < n; i++) {
    const c = await client.readContract({ address, abi: REGISTRY_ANCHOR_ABI, functionName: 'checkpointAt', args: [i], ...at });
    checkpoints.push({
      head: c.head, count: c.count, baseHead: c.baseHead, baseCount: c.baseCount, proofHash: c.proofHash,
      blockNumber: c.blockNumber, timestamp: c.timestamp, publisher: c.publisher,
    });
  }
  return { vkHash, committeeHash, checkpoints };
}

export type VerifyCheckpoint = (
  cp: { head: string; count: string; baseHead: string; baseCount: string; committeeHash: string; minLevel: string; proofJson: string; proofHash: string },
  expectedCommitteeHash: string,
  anchoredProofHash: string,
  expectedMinLevel: number,
) => Promise<string[]>;

/**
 * DRIVE 369 Network's two public read-only RPCs, where RegistryAnchorV3 lives: the same two as src/lib/drive369Wallet.ts
 * (written out here, not imported, so the scripts that load this file without the app's path aliases still can; a test
 * keeps them equal).
 */
export const REGISTRY_DEFAULT_RPCS: readonly string[] = ['https://explorer.ghostdrive.com/rpc', 'https://rpc.ghostdrive.com/rpc'];
/** The first of them (kept for callers that name one). */
export const REGISTRY_DEFAULT_RPC = REGISTRY_DEFAULT_RPCS[0]!;

/** How far apart (in blocks) the RPCs' heads may be for one common read (a few seconds of DRIVE 369 Network blocks). */
export const MAX_HEAD_SPREAD = 5n;

/** The evidence threshold every registry checkpoint must declare (registryV2.ts DEFAULT_MIN_LEVEL, the paper's E2). */
export const REGISTRY_MIN_LEVEL = 2;

export interface LightClientReport {
  readonly status: 'verified' | 'rejected' | 'empty';
  readonly problems: readonly string[];
  readonly latest?: AnchoredCheckpoint;
  readonly checkpoints: number;
  readonly verifyMs?: number;
}

const toDecimal = (bytes32: string): string => BigInt(bytes32).toString();

export async function syncFromAnchor(opts: {
  /** One reader, or several that must agree on every read (agreeingReader). */
  client: Reader | readonly Reader[];
  address: Address;
  /** Where proof blocks come from: a VerifyingBlockstore over the swarm and/or IPFS gateways. */
  proofSource: Blockstore;
  pinnedVkHash: string;
  verify: VerifyCheckpoint;
  /** The evidence threshold the proof must declare; pinned by the app like the key. Default E2. */
  minLevel?: number;
}): Promise<LightClientReport> {
  const minLevel = opts.minLevel ?? REGISTRY_MIN_LEVEL;
  const readers = Array.isArray(opts.client) ? opts.client as readonly Reader[] : [opts.client as Reader];
  const client = readers.length > 1 ? agreeingReader(readers) : readers[0]!;
  // several RPCs are read at one block, the lowest any of them has, so two nodes a block apart around a publish do not
  // read as disagreeing. Their heads must be within MAX_HEAD_SPREAD of each other: otherwise one RPC (lying, or a
  // stalled node) would choose an old block, and the others, read there too, would agree to an older history
  let blockNumber: bigint | undefined;
  if (readers.length > 1 && readers.every((r) => typeof r.getBlockNumber === 'function')) {
    const heads = await Promise.all(readers.map((r) => r.getBlockNumber!()));
    const low = heads.reduce((a, b) => (b < a ? b : a));
    const high = heads.reduce((a, b) => (b > a ? b : a));
    if (high - low > MAX_HEAD_SPREAD) return { status: 'rejected', problems: [`the RPCs' heads are ${high - low} blocks apart (${heads.join(', ')}): one is stalled or not telling the truth; not read`], checkpoints: 0 };
    blockNumber = low;
  }
  let read: Awaited<ReturnType<typeof readAnchoredChain>>;
  try { read = await readAnchoredChain(client, opts.address, blockNumber); } catch (e) {
    if (/the RPCs disagree/.test(String((e as Error).message))) return { status: 'rejected', problems: [(e as Error).message], checkpoints: 0 };
    throw e;
  }
  const { vkHash, committeeHash, checkpoints } = read;
  const problems: string[] = [];
  if (vkHash.toLowerCase() !== fieldToBytes32(opts.pinnedVkHash).toLowerCase()) problems.push('anchor uses a different verification key than this app pins');
  if (checkpoints.length === 0) return { status: problems.length ? 'rejected' : 'empty', problems, checkpoints: 0 };
  if (!checkAnchorChain(checkpoints)) problems.push('anchored checkpoints do not form one append-only chain');
  const latest = checkpoints[checkpoints.length - 1] as AnchoredCheckpoint;
  if (problems.length) return { status: 'rejected', problems, latest, checkpoints: checkpoints.length };

  const block = await opts.proofSource.get(proofCid(latest.proofHash)).catch(() => undefined);
  if (!block) return { status: 'rejected', problems: ['proof not available from any source'], latest, checkpoints: checkpoints.length };
  const proofJson = new TextDecoder().decode(block);
  let input: unknown;
  try { input = (JSON.parse(proofJson) as { publicInput?: unknown }).publicInput; } catch { input = null; }
  if (!Array.isArray(input) || input.length !== 6 || input.some((v) => typeof v !== 'string')) {
    return { status: 'rejected', problems: ['proof is malformed'], latest, checkpoints: checkpoints.length };
  }
  const [head, count, baseHead, baseCount, cpCommittee, cpMinLevel] = input as string[];
  if (fieldToBytes32(head as string).toLowerCase() !== latest.head.toLowerCase() || BigInt(count as string) !== latest.count
    || fieldToBytes32(baseHead as string).toLowerCase() !== latest.baseHead.toLowerCase() || BigInt(baseCount as string) !== latest.baseCount) {
    problems.push('proof does not prove the anchored head, count and base');
  }
  if (cpMinLevel !== String(minLevel)) problems.push(`proof declares evidence level E${cpMinLevel}, not the required E${minLevel}`);
  if (problems.length) return { status: 'rejected', problems, latest, checkpoints: checkpoints.length };

  const t0 = performance.now();
  const snarkProblems = await opts.verify(
    { head: head as string, count: count as string, baseHead: baseHead as string, baseCount: baseCount as string, committeeHash: cpCommittee as string, minLevel: cpMinLevel as string, proofJson, proofHash: latest.proofHash.replace(/^0x/, '') },
    toDecimal(committeeHash),
    latest.proofHash,
    minLevel,
  );
  const verifyMs = Math.round(performance.now() - t0);
  return { status: snarkProblems.length ? 'rejected' : 'verified', problems: snarkProblems, latest, checkpoints: checkpoints.length, verifyMs };
}
