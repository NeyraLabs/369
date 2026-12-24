/**
 * One registry batch (plan 044 step 4), run by hand on a host that can read DRIVE 369 Network (best with a memory and
 * CPU cap, since a proof needs about 2.5 GB and 24 s on six cores).
 *
 *   npx tsx scripts/registry-batch.ts --private <dir> --proofs <dir> [--rpc URL]
 *
 *   --private  a folder of the evaluators' `sign-entry` outputs as they sent them (any file names, *.json). They are
 *              grouped by entry; the signers of one entry must agree on its score and level. Scores are not published:
 *              this folder is never in git, must be yours and mode 0700 (the batch refuses it otherwise), and nothing
 *              here prints a score
 *   --proofs   where checkpoints are kept: <proofHash>.json (the checkpoint, to resume from) and <proofHash>.proof
 *              (the raw proof bytes to pin; their SHA-256 is the anchored proofHash and their CID is printed)
 *   --rpc      DRIVE 369 Network's RPCs, comma-separated; every read is made on each and they must all agree (default the
 *              two public RPCs, DEFAULT_RPCS in the evaluator kit; add your own node, run-5 audit REG-8)
 *
 * It reads the anchor (packages/contracts/deployments/6290369-registry-v3.json: RegistryAnchorV3; the first anchor's
 * record, 6290369-registry.json, is kept as the record of that deploy and never anchored anything), the committee
 * (config/registry-committee.json) and the manifest (config/registry/manifest.json); re-reads every manifest proposal
 * from KernelBoard v5; resumes from the anchor's last checkpoint (its proof file must hash to the anchored proofHash
 * and verify) or starts at genesis; folds the new entries; and prints the command each evaluator runs to sign the
 * checkpoint, then what the publishers run.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PublicKey } from 'o1js';
import { createPublicClient, defineChain, http, type Address } from 'viem';
import { cidFromDigest, fromHex } from '@ghostdrive/protocol';
import { REGISTRY_ANCHOR_READS } from '../src/components/zk/registryAnchorAbi';
import { committeeOf } from '../src/components/zk/registryCommittee';
import { makeCommittee, type CheckpointV2 } from '../src/components/zk/registryV2';
import { KERNELBOARD_V5, STATUS_ADOPTED, proposalContentHash, type Manifest } from '../src/components/zk/registryEntries';
import { groupSignatures, runBatch, type EntrySignatures } from '../src/components/zk/registryBatch';
import { BOARD_ABI, DEFAULT_RPCS } from './registry-evaluator/evaluator.mjs';

const arg = (name: string, d?: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : d;
  if (!v) throw new Error(`--${name} is required`);
  return v;
};
const json = <T>(rel: string): T => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as T;
const privateDir = arg('private');
// the scores and the evaluators' signatures (which carry them) are private: before anything else is read, the folder
// must be this user's, with no access for the group or others (REG-11)
{
  const st = statSync(privateDir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) throw new Error(`--private ${privateDir}: must be a folder of yours that only you can open (chmod 700): it holds the scores`);
}
const proofsDir = arg('proofs');
const rpcs = [...new Set(arg('rpc', DEFAULT_RPCS.join(',')).split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean))];
if (!rpcs.length || rpcs.some((u) => !/^https?:\/\/\S+$/.test(u))) throw new Error('--rpc: one or more http(s) URLs, comma-separated');
mkdirSync(proofsDir, { recursive: true, mode: 0o700 });

const recordUrl = new URL('../packages/contracts/deployments/6290369-registry-v3.json', import.meta.url);
if (!existsSync(recordUrl)) throw new Error('RegistryAnchorV3 is not deployed yet (no deployments/6290369-registry-v3.json)');
const record = JSON.parse(readFileSync(recordUrl, 'utf8')) as { chainId: number; vkHash: string; committeeHash: string; anchor?: { address: Address } };
if (!record.anchor) throw new Error('RegistryAnchorV3 is not deployed yet (deployments/6290369-registry-v3.json has no anchor)');
const cards = json<{ cards: unknown[] }>('../config/registry-committee.json').cards;
const params = await committeeOf(cards);
if (params.committeeHash.toLowerCase() !== record.committeeHash.toLowerCase()) throw new Error('config/registry-committee.json is not the committee the anchor was deployed with');
const committee = makeCommittee(params.pastaKeys.map((k) => PublicKey.fromBase58(k)));
const manifest = json<Manifest>('../config/registry/manifest.json');

const chain = defineChain({ id: 6290369, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: rpcs } } });
const clients = rpcs.map((rpc) => ({ rpc, c: createPublicClient({ chain, transport: http(rpc, { timeout: 20_000 }) }) }));
for (const { rpc, c } of clients) if (Number(await c.getChainId()) !== 6290369) throw new Error(`${rpc} is not DRIVE 369 Network`);
type Client = (typeof clients)[number]['c'];
/** The same read on every RPC: one that answers differently stops the batch (REG-8: no single RPC decides what is adopted). */
async function agree<T>(read: (c: Client) => Promise<T>, what: string): Promise<T> {
  const answers = await Promise.all(clients.map(({ c }) => read(c)));
  const text = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
  if (answers.some((a) => text(a) !== text(answers[0]))) throw new Error(`the RPCs disagree on ${what} (${rpcs.join(', ')}): not proving`);
  return answers[0]!;
}
if (rpcs.length === 1) console.log(`Reading through one RPC (${rpcs[0]}): you trust it; add your own node with --rpc a,b`);
const anchor = record.anchor.address;
const abi = REGISTRY_ANCHOR_READS;
if ((await agree((c) => c.readContract({ address: anchor, abi, functionName: 'vkHash' }), 'vkHash')).toLowerCase() !== record.vkHash.toLowerCase()) throw new Error('the anchor carries another verification key than its record');
const n = Number(await agree((c) => c.readContract({ address: anchor, abi, functionName: 'checkpointCount' }), 'checkpointCount'));
let anchored: { head: string; count: number; proofHash: string } | null = null;
let anchoredProof: CheckpointV2 | null = null;
if (n > 0) {
  const c = await agree((c) => c.readContract({ address: anchor, abi, functionName: 'checkpointAt', args: [BigInt(n - 1)] }), 'checkpointAt');
  anchored = { head: c.head, count: Number(c.count), proofHash: c.proofHash };
  const file = join(proofsDir, `${c.proofHash.slice(2)}.json`);
  if (!existsSync(file)) throw new Error(`the anchored checkpoint's file ${file} is not here: copy it from the host that made it`);
  anchoredProof = JSON.parse(readFileSync(file, 'utf8')) as CheckpointV2;
}

const chainOf = async (proposal: number) => {
  const status = Number(await agree((c) => c.readContract({ address: KERNELBOARD_V5, abi: BOARD_ABI as never, functionName: 'status', args: [BigInt(proposal)] }), `status(${proposal})`));
  const v = await agree((c) => c.readContract({ address: KERNELBOARD_V5, abi: BOARD_ABI as never, functionName: 'get', args: [BigInt(proposal)] }), `get(${proposal})`) as { id: bigint; status: number; title: string; body: string; link: string };
  if (BigInt(v.id) !== BigInt(proposal) || [v.title, v.body, v.link].some((x) => x.includes('�'))) return null;
  return { adopted: status === STATUS_ADOPTED && Number(v.status) === STATUS_ADOPTED, contentHash: await proposalContentHash(v) };
};
// the evaluators' outputs, grouped by entry: an entry folds with the score and level two of them signed together
const { records: byEntry, notReady } = groupSignatures(readdirSync(privateDir).filter((x) => x.endsWith('.json')).map((name) => {
  try { return { name, body: JSON.parse(readFileSync(join(privateDir, name), 'utf8')) as unknown }; } catch { throw new Error(`${name}: not JSON`); }
}), params.pastaKeys, committee.hash());
if (notReady.length) console.log(`Not ready (no two committee members verified on one score and level): ${notReady.join(', ')}`);
const privateOf = (entryHash: string): EntrySignatures | null => byEntry.get(entryHash) ?? null;

const t0 = Date.now();
const b = await runBatch({ committee, committeeKeys: params.pastaKeys, manifest, anchored, anchoredProof, privateOf, chainOf });
const hash = b.checkpoint.proofHash;
if (createHash('sha256').update(b.checkpoint.proofJson).digest('hex') !== hash) throw new Error('internal: proof hash');
writeFileSync(join(proofsDir, `${hash}.json`), `${JSON.stringify(b.checkpoint)}\n`, { mode: 0o600 });
writeFileSync(join(proofsDir, `${hash}.proof`), b.checkpoint.proofJson, { mode: 0o644 });
const a = b.publishArgs;
console.log(`Checkpoint ${n + 1}: ${b.folded} new entr${b.folded === 1 ? 'y' : 'ies'}, ${a.count} in all (${Math.round((Date.now() - t0) / 1000)} s)
  proof   ${join(proofsDir, `${hash}.proof`)}  (pin it: CID ${cidFromDigest(fromHex(hash))})
  head    ${a.head}

Each evaluator runs, with the public config/registry/manifest.json (the kit refuses a head the manifest does not fold
to), reads what it shows and adds --yes:
  node evaluator.mjs sign-checkpoint --manifest manifest.json --anchor ${anchor} --head ${a.head} --count ${a.count} --base-head ${a.baseHead} --base-count ${a.baseCount} --proof-hash ${a.proofHash}

Do not run the batch again for this checkpoint: a new run makes a new proof, and the signatures and endorsements made
for this one would not count for it. Then each publisher, with two of the signatures (each run checks the manifest and
verifies the proof before it sends anything):
  npx tsx scripts/registry-publish.ts --checkpoint ${join(proofsDir, `${hash}.json`)} --sigs a.json,b.json   (from packages/contracts)`);
process.exit(0);
