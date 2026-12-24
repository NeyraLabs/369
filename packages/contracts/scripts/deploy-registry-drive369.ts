/**
 * Deploys RegistryAnchor on DRIVE 369 Network (plan 044 step 2b): the anchor of the golden registry's zero-knowledge
 * checkpoints. Every constructor argument comes from a file in this repository, never from the command line:
 *   vkHash        src/components/zk/registry-v2-vk.json (the pinned v2 key; a test proves it equals a fresh compile)
 *   committeeHash and signers   config/registry-committee.json: three evaluator cards, each checked (both keys signed
 *                 it, chain 6290369, distinct names and keys). Fewer than three real cards: nothing is sent.
 *   threshold 2 (of the three signers), publisherThreshold 2 (two publishers must publish the same checkpoint; they
 *                 are added later with setPublisher, plan 044 step 4), admin = the DAO admin, which also deploys.
 * Run after `npx hardhat build`, from packages/contracts, through fleet/registry-drive369-golive.sh deploy:
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=… ADMIN_KEY_FILE=<key-file> \
 *     npx tsx scripts/deploy-registry-drive369.ts [--check]
 *
 * --check prints the arguments and checks the cards, the chain and the admin, and sends nothing. The record
 * (deployments/6290369-registry.json) is written before waiting for the transaction: a re-run after a timeout waits
 * for the same one, never deploys twice. A recorded anchor is only read back.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, getAddress, http, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { committeeOf } from '../../../src/components/zk/registryCommittee.ts';
import { fieldToBytes32 } from '../../../src/components/zk/registryAnchor.ts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';

const CHAIN_ID = 6290369;
const THRESHOLD = 2n;
const PUBLISHER_THRESHOLD = 2n;
const checkOnly = process.argv.includes('--check');
const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const json = <T>(rel: string): T => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as T;

// ── every argument, checked before anything is sent ─────────────────────────────────────────────────────────────
const vk = json<{ hash: string }>('../../../src/components/zk/registry-v2-vk.json');
const vkHash = fieldToBytes32(vk.hash);
const committee = await committeeOf(json<{ cards: unknown[] }>('../../../config/registry-committee.json').cards).catch((e: unknown) => {
  console.error(`STOP: config/registry-committee.json: ${e instanceof Error ? e.message : String(e)}. Each evaluator makes a card where their key stays (scripts/registry-evaluator/README.md); nothing was sent.`);
  process.exit(1);
});
const recordPath = new URL('../deployments/6290369-registry.json', import.meta.url).pathname;
interface Record {
  chainId: number; vkHash: Hex; committeeHash: Hex; committeeHashField: string; evaluators: string[]; pastaKeys: string[];
  signers: Address[]; threshold: number; publisherThreshold: number; admin: Address;
  anchor?: { address: Address; tx: Hex; block: number };
  pending?: { tx: Hex };
}

const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const admin = privateKeyToAccount(file(need('ADMIN_KEY_FILE')) as Hex);
/** The DAO admin of DRIVE 369 Network (fleet/dao-drive369-golive.sh): the anchor's admin must be it, not any key given. */
const DAO_ADMIN = '0x43CcBA765fA9C92C0922B02A73dc231F042b1F9A';
if (admin.address.toLowerCase() !== DAO_ADMIN.toLowerCase()) throw new Error(`ADMIN_KEY_FILE is ${admin.address}, not the DAO admin ${DAO_ADMIN}`);
const chain = defineChain({ id: CHAIN_ID, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
if (Number(await pub.getChainId()) !== CHAIN_ID) throw new Error('not DRIVE 369 Network');

const fresh: Record = {
  chainId: CHAIN_ID, vkHash, committeeHash: committee.committeeHash, committeeHashField: committee.committeeHashField,
  evaluators: committee.names, pastaKeys: committee.pastaKeys, signers: committee.signers,
  threshold: Number(THRESHOLD), publisherThreshold: Number(PUBLISHER_THRESHOLD), admin: admin.address,
};
const record: Record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) as Record : fresh;
// a record from an earlier run must be for exactly these arguments: a changed committee or key is a new deployment
for (const k of ['vkHash', 'committeeHash', 'admin'] as const) {
  if (String(record[k]).toLowerCase() !== String(fresh[k]).toLowerCase()) throw new Error(`deployments/6290369-registry.json was made for another ${k}; a new anchor needs its own record (move the old one aside)`);
}
if (record.signers.join() !== fresh.signers.join()) throw new Error('deployments/6290369-registry.json names other signers');
const save = (): void => writeFileSync(recordPath, `${JSON.stringify(record, null, 1)}\n`);

console.log(`RegistryAnchor on DRIVE 369 Network (${CHAIN_ID})
  vkHash         ${vkHash}  (pinned registry v2 key)
  committeeHash  ${committee.committeeHash}
  evaluators     ${committee.names.map((n: string, i: number) => `${i + 1}. ${n} ${committee.signers[i]}`).join('\n                 ')}
  threshold      ${THRESHOLD} of ${committee.signers.length} signers · publisherThreshold ${PUBLISHER_THRESHOLD}
  admin          ${admin.address} (deploys too)`);
// the chain is Shanghai: before a new deploy (and in --check) the shared guard refuses a build for a later EVM. A recorded
// anchor, or a deploy already sent and waited on, only needs the ABI
const deploying = !record.anchor && !record.pending?.tx;
if (checkOnly && deploying) loadShanghaiArtifact('RegistryAnchor.sol/RegistryAnchor.json');
if (checkOnly) { console.log(record.anchor ? `already deployed at ${record.anchor.address}` : 'check only: nothing sent'); process.exit(0); }

const art = deploying
  ? loadShanghaiArtifact('RegistryAnchor.sol/RegistryAnchor.json')
  : JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchor.sol/RegistryAnchor.json', import.meta.url), 'utf8')) as { abi: Abi; bytecode: Hex };
if (!record.anchor) {
  let tx = record.pending?.tx;
  if (!tx) {
    const wallet = createWalletClient({ account: admin, chain, transport });
    tx = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: [vkHash, committee.committeeHash, committee.signers, THRESHOLD, PUBLISHER_THRESHOLD, admin.address] as never, chain });
    record.pending = { tx }; save();
  } else console.log(`waiting for the deploy transaction sent before (${tx})`);
  const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 120_000 }).catch((e: unknown) => {
    throw new Error(`no receipt for ${tx} yet; run again to keep waiting, or, if the explorer has no such transaction, delete "pending" from deployments/6290369-registry.json and run again (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`);
  });
  delete record.pending;
  if (r.status !== 'success' || !r.contractAddress) { save(); throw new Error(`the deploy failed (${tx})`); }
  record.anchor = { address: getAddress(r.contractAddress), tx, block: Number(r.blockNumber) };
  save();
  console.log(`RegistryAnchor at ${record.anchor.address}`);
} else console.log(`RegistryAnchor already at ${record.anchor.address}`);

// ── read back every argument from the chain ──────────────────────────────────────────────────────────────────────
const at = record.anchor.address;
const read = (fn: string) => pub.readContract({ address: at, abi: art.abi, functionName: fn } as never);
const low = (x: unknown) => String(x).toLowerCase();
const checks: [string, boolean][] = [
  ['vkHash', low(await read('vkHash')) === low(vkHash)],
  ['committeeHash', low(await read('committeeHash')) === low(committee.committeeHash)],
  ['signers', (await read('signers') as Address[]).map(low).join() === committee.signers.map(low).join()],
  ['threshold', await read('threshold') === THRESHOLD],
  ['publisherThreshold', await read('publisherThreshold') === PUBLISHER_THRESHOLD],
  ['admin', low(await read('admin')) === low(admin.address)],
];
let failed = 0;
for (const [n, ok] of checks) { if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}`); }
console.log('recorded in deployments/6290369-registry.json');
if (failed) process.exit(1);
