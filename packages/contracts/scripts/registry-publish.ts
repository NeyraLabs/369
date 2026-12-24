/**
 * Publish one registry checkpoint to RegistryAnchorV3 on DRIVE 369 Network (deployments/6290369-registry-v3.json) (plan 044 step 4), run by each of the two
 * publishers with their own key. The anchor takes the checkpoint once both have published the same arguments.
 *
 *   DRIVE369_RPC=… [DRIVE369_JWT_FILE=…] PUBLISHER_KEY_FILE=<key-file> \
 *     npx tsx scripts/registry-publish.ts --checkpoint <proofHash>.json --sigs a.json,b.json [--check]
 *
 *   --checkpoint  the checkpoint file the batch wrote (scripts/registry-batch.ts)
 *   --sigs        evaluators' `sign-checkpoint` outputs; each must recover to a signer of the anchor and name exactly
 *                 these arguments; at least two
 *   --check       simulate only; send nothing
 *
 * Before anything is signed for or sent, every publisher, every time, checks two things and refuses on either:
 *   - the checkpoint is the manifest's: its first baseCount and count entries fold, in the manifest's order, to the
 *     checkpoint's base and head, and the manifest holds no entry twice (the circuit folds a signature
 *     only at its own position, but cannot stop the committee from signing one entry twice: plan 044, REG-4);
 *   - the proof verifies against the pinned key, the committee and its hash, at evidence level E2 or more, so a
 *     checkpoint is checked by someone other than its prover. Measured 2026-12-08: about 1.3 GB peak and 2 s (proving
 *     needs ~2.5 GB; publishing does not prove).
 * The manifest is config/registry/manifest.json in this checkout (pull it first). There is no flag to skip either
 * check; a `--verify` left in an older runbook is accepted and changes nothing.
 *
 * The call is simulated before it is sent: a checkpoint this publisher already endorsed, or one that no longer extends
 * the anchor, is reported and nothing is sent, so running it twice is harmless. RegistryAnchorV3 voids the
 * endorsements of a removed publisher itself (REG-9: a new generation on every admin change); the script still counts
 * only the recorded publishers that are publishers now and refuses a call that would complete the checkpoint on anyone
 * else's endorsement, a second check that costs one read per publisher.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { checkpointSignatures, staleEndorsementProblem } from '../../../src/components/zk/registryAnchorAbi.ts';
import { DEFAULT_MIN_LEVEL, verifyCheckpointV2, type CheckpointV2 } from '../../../src/components/zk/registryV2.ts';
import { fieldToBytes32 } from '../../../src/components/zk/registryAnchor.ts';
import { checkpointManifestProblems } from '../../../src/components/zk/registryBatch.ts';
import type { Manifest } from '../../../src/components/zk/registryEntries.ts';

const CHAIN_ID = 6290369;
const arg = (name: string): string | undefined => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const cpPath = arg('checkpoint'); const sigPaths = arg('sigs');
if (!cpPath || !sigPaths) throw new Error('usage: --checkpoint <file> --sigs a.json,b.json [--check]');
const cp = JSON.parse(readFileSync(cpPath, 'utf8')) as CheckpointV2;
const args = { head: fieldToBytes32(cp.head), count: BigInt(cp.count), baseHead: fieldToBytes32(cp.baseHead), baseCount: BigInt(cp.baseCount), proofHash: `0x${cp.proofHash}` as Hex };

// always, before the signatures are read or the chain is asked anything: the checkpoint is the manifest's, and it verifies
const manifest = JSON.parse(readFileSync(new URL('../../../config/registry/manifest.json', import.meta.url), 'utf8')) as Manifest;
const off = checkpointManifestProblems(manifest, cp);
if (off.length) throw new Error(`the checkpoint is not the manifest's: ${off.join('; ')}. Not publishing.`);
const recordUrl = new URL('../deployments/6290369-registry-v3.json', import.meta.url);
if (!existsSync(recordUrl)) throw new Error('RegistryAnchorV3 is not deployed yet (no deployments/6290369-registry-v3.json)');
const record = JSON.parse(readFileSync(recordUrl, 'utf8')) as { committeeHashField: string; signers: Address[]; anchor?: { address: Address } };
if (!record.anchor) throw new Error('RegistryAnchorV3 is not deployed yet');
const anchor = record.anchor.address;
const problems: string[] = await verifyCheckpointV2(cp, record.committeeHashField, cp.proofHash, DEFAULT_MIN_LEVEL);
if (problems.length) throw new Error(`the checkpoint does not verify: ${problems.join(', ')}. Not publishing.`);
console.log(`verified: the manifest's first ${cp.count} entries fold to this head, and the proof holds against the pinned key, the committee and its hash, at E2 or more`);

// the evaluators' signatures: each by a distinct anchor signer, over exactly these arguments
const sigs = await checkpointSignatures(anchor, record.signers, args, sigPaths.split(',').map((p) => ({ name: p.trim(), body: JSON.parse(readFileSync(p.trim(), 'utf8')) as unknown })));

const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const chain = defineChain({ id: CHAIN_ID, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
if (Number(await pub.getChainId()) !== CHAIN_ID) throw new Error('not DRIVE 369 Network');
const publisher = privateKeyToAccount(file(need('PUBLISHER_KEY_FILE')) as Hex);
const ABI = JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchorV3.sol/RegistryAnchorV3.json', import.meta.url), 'utf8')).abi;
const callArgs = [args.head, args.count, args.baseHead, args.baseCount, args.proofHash, sigs] as const;
let request;
try {
  ({ request } = await pub.simulateContract({ account: publisher, address: anchor, abi: ABI, functionName: 'publish', args: callArgs } as never));
} catch (e) {
  const m = e instanceof Error ? e.message : String(e);
  // the anchor's latest is this very checkpoint: it is anchored already, whatever the revert says
  const latest = await Promise.all([
    pub.readContract({ address: anchor, abi: ABI, functionName: 'latestHead' } as never) as Promise<string>,
    pub.readContract({ address: anchor, abi: ABI, functionName: 'latestCount' } as never) as Promise<bigint>,
  ]).catch(() => null);
  if (latest && String(latest[0]).toLowerCase() === args.head && latest[1] === args.count) { console.log(`not sent: checkpoint count ${args.count} is anchored already`); process.exit(0); }
  const why = /AlreadyEndorsed/.test(m) ? 'this publisher already endorsed this checkpoint' : /DoesNotExtend/.test(m) ? 'the anchor has moved on: this checkpoint does not extend its latest (run a new batch)' : /NotPublisher/.test(m) ? `${publisher.address} is not a publisher of the anchor` : m.split('\n')[0];
  console.log(`not sent: ${why}`);
  process.exit(/AlreadyEndorsed/.test(m) ? 0 : 1);
}
// V3 counts only the current generation's endorsements (REG-9); this re-checks it from the publishers' side
{
  const id = await pub.readContract({ address: anchor, abi: ABI, functionName: 'checkpointId', args: [args.head, args.count, args.baseHead, args.baseCount, args.proofHash] } as never) as Hex;
  const recorded = Object.values(JSON.parse(readFileSync(new URL('../../../config/registry-publishers.json', import.meta.url), 'utf8')).publishers as Record<string, string>);
  const known = [...new Set([...recorded.map((a) => a.toLowerCase()), publisher.address.toLowerCase()])] as Address[];
  let current = 0;
  for (const a of known) {
    const [isPublisher, didEndorse] = await Promise.all([
      pub.readContract({ address: anchor, abi: ABI, functionName: 'publishers', args: [a] } as never) as Promise<boolean>,
      pub.readContract({ address: anchor, abi: ABI, functionName: 'endorsed', args: [id, a] } as never) as Promise<boolean>,
    ]);
    if (isPublisher && didEndorse) current += 1;
  }
  const [endorsements, threshold] = await Promise.all([
    pub.readContract({ address: anchor, abi: ABI, functionName: 'endorsements', args: [id] } as never) as Promise<bigint>,
    pub.readContract({ address: anchor, abi: ABI, functionName: 'publisherThreshold' } as never) as Promise<bigint>,
  ]);
  const stale = staleEndorsementProblem({ endorsements, current, threshold });
  if (stale) { console.log(`not sent: ${stale}`); process.exit(1); }
}
if (process.argv.includes('--check')) { console.log(`check only: ${publisher.address} would publish checkpoint count ${args.count}`); process.exit(0); }
const wallet = createWalletClient({ account: publisher, chain, transport });
const hash = await wallet.writeContract(request as never);
const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
if (r.status !== 'success') throw new Error(`publish failed (${hash})`);
const latest = await pub.readContract({ address: anchor, abi: ABI, functionName: 'latestCount' } as never) as bigint;
console.log(latest === args.count ? `anchored: checkpoint count ${args.count} (transaction ${hash})` : `endorsed (transaction ${hash}); the anchor takes it once the second publisher publishes the same`);
process.exit(0);
