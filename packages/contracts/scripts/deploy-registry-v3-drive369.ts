/**
 * Deploys RegistryAnchorV3 on DRIVE 369 Network with its admin behind a 72 h timelock and a Safe (pre-audit items 9 and
 * 10: CN2, C4, REG-9, REG-1, DEP-1, REG-4/5). Run by the owner through fleet/registry-v3-drive369-golive.sh, from
 * packages/contracts after `npx hardhat build`:
 *
 *   DRIVE369_RPC=… DRIVE369_JWT_FILE=… DEPLOYER_KEY_FILE=<key-file> \
 *   SAFE_OWNERS=0xOwner[,0x…] [SAFE_THRESHOLD=1] npx tsx scripts/deploy-registry-v3-drive369.ts [--check]
 *
 * In order, each step recorded in deployments/6290369-registry-v3.json before its receipt is awaited, so a re-run after
 * a timeout waits for the same transaction and never sends a step twice:
 *   1. Safe 1.4.1 (singleton SafeL2, proxy factory, fallback handler) from vendor-artifacts/safe-1.4.1: the chain has
 *      none. Each runtime code is compared with the vendored file after deploying.
 *   2. The registry admin Safe: owners SAFE_OWNERS, threshold SAFE_THRESHOLD (default 1: owner decision 2026-12-20,
 *      a 1-of-1 Safe for now; moving to 2-of-3 is an owner change on this Safe, no redeploy). No owner may be the DAO
 *      admin or the deploying key. Read back: owners and threshold.
 *      With OVERSIGHT_OWNERS and OVERSIGHT_THRESHOLD (at least 2; nobody who is in SAFE_OWNERS), a second Safe that can only cancel.
 *   3. RegistryTimelock(safe, cancellers = the Safe owners, or the oversight Safe alone if there is one): 72 h, the
 *      registry admin Safe the only proposer and executor, no admin. A canceller can cancel its own removal, so with
 *      several owners the oversight Safe is the safer choice (docs/ops/REGISTRY-ADMIN.md).
 *      Read back: delay and every role.
 *   4. RegistryAnchorV3(vkHash, committeeHash, signers, 2, publishers, 2, admin = the timelock). The deploying key never
 *      holds the admin. Read back: every argument, and eip712Domain() runs.
 * Every argument but the Safe owners comes from a file in this repository: vkHash from src/components/zk/
 * registry-v2-vk.json (the circuit with entry index and committee in the signed message), committee and signers from
 * config/registry-committee.json (three checked cards), publishers from config/registry-publishers.json. Every artifact
 * passes the opcode guard (no post-Shanghai opcode can run; the chain is Shanghai) before anything is sent.
 *
 * --check prints the plan and checks every input, the chain and the deployer, and sends nothing.
 * REHEARSAL=1 (scripts/rehearse-registry-v3.ts, against a local Hardhat node only: the RPC must be 127.0.0.1 or
 * localhost) takes the committee, the publishers and the record from REHEARSAL_COMMITTEE_FILE, REHEARSAL_PUBLISHERS_FILE
 * and REHEARSAL_RECORD instead of the repository's files, since a rehearsal holds its own evaluator and publisher keys.
 * The old anchor's record (deployments/6290369-registry.json) is not touched: it is the record of that deploy.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, decodeEventLog, defineChain, getAddress, http, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { committeeOf } from '../../../src/components/zk/registryCommittee.ts';
import { fieldToBytes32 } from '../../../src/components/zk/registryAnchor.ts';
import {
  CHAIN_ID, SAFE_ABI, SAFE_FACTORY_ABI, TIMELOCK_ABI, TIMELOCK_DELAY, loadArtifact, loadSafeArtifact, oversightParams, safeParams, safeSetupData, type Artifact,
} from './lib/registryV3.ts';
import { envFlag } from './lib/envFlag.ts';

const THRESHOLD = 2n;
const PUBLISHER_THRESHOLD = 2n;
const checkOnly = process.argv.includes('--check');
const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const json = <T>(rel: string): T => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as T;
const low = (x: unknown): string => String(x).toLowerCase();

// ── every input, checked before the chain is asked anything ─────────────────────────────────────────────────────
const rpc = need('DRIVE369_RPC');
const rehearsal = envFlag('REHEARSAL');
if (rehearsal && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(rpc)) throw new Error('REHEARSAL=1 runs only against a local node (http://127.0.0.1:…)');
const input = <T>(env: string, rel: string): T => (rehearsal ? JSON.parse(readFileSync(need(env), 'utf8')) as T : json<T>(rel));
const deployer = privateKeyToAccount(file(need('DEPLOYER_KEY_FILE')) as Hex);
const safe = safeParams(process.env, deployer.address);
const oversight = oversightParams(process.env, deployer.address, safe.owners);
const vkHash = fieldToBytes32(json<{ hash: string }>('../../../src/components/zk/registry-v2-vk.json').hash);
const committee = await committeeOf(input<{ cards: unknown[] }>('REHEARSAL_COMMITTEE_FILE', '../../../config/registry-committee.json').cards);
const publishers = Object.values(input<{ publishers: Record<string, string> }>('REHEARSAL_PUBLISHERS_FILE', '../../../config/registry-publishers.json').publishers).map((a) => getAddress(a));
if (publishers.length < Number(PUBLISHER_THRESHOLD)) throw new Error(`config/registry-publishers.json names ${publishers.length} publishers; ${PUBLISHER_THRESHOLD} are needed`);
const art = {
  SafeL2: loadSafeArtifact('SafeL2'),
  SafeProxyFactory: loadSafeArtifact('SafeProxyFactory'),
  CompatibilityFallbackHandler: loadSafeArtifact('CompatibilityFallbackHandler'),
  RegistryTimelock: loadArtifact('governance/RegistryTimelock.sol/RegistryTimelock.json'),
  RegistryAnchorV3: loadArtifact('RegistryAnchorV3.sol/RegistryAnchorV3.json'),
};

const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const chain = defineChain({ id: CHAIN_ID, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
if (Number(await pub.getChainId()) !== CHAIN_ID) throw new Error('not DRIVE 369 Network');
// a loopback URL can still be the real chain (a tunnel, or 127.0.0.1 on a node of the network), and the rehearsal node
// uses the real chain id: a rehearsal must also be talking to a Hardhat node, which the real chain never is
if (rehearsal) {
  const client = await pub.request({ method: 'web3_clientVersion' as never }).catch(() => '') as string;
  if (!/^HardhatNetwork\//.test(String(client))) throw new Error(`REHEARSAL=1 needs a local Hardhat node; ${rpc} answers "${client}"`);
}
const wallet = createWalletClient({ account: deployer, chain, transport });

// ── the record: one file for this anchor, its timelock and its Safe ─────────────────────────────────────────────
const recordPath = rehearsal ? need('REHEARSAL_RECORD') : new URL('../deployments/6290369-registry-v3.json', import.meta.url).pathname;
interface Step { address: Address; tx: Hex; block: number }
interface RegistryRecord {
  chainId: number; contract: 'RegistryAnchorV3'; vkHash: Hex; committeeHash: Hex; committeeHashField: string; evaluators: string[];
  pastaKeys: string[]; signers: Address[]; threshold: number; publishers: Address[]; publisherThreshold: number;
  safeOwners: Address[]; safeThreshold: number; oversightOwners?: Address[]; oversightThreshold?: number; timelockDelay: number; deployer: Address;
  safeSingleton?: Step; safeFactory?: Step; safeFallbackHandler?: Step; safe?: Step; oversightSafe?: Step; timelock?: Step; anchor?: Step;
  /** The anchor's admin (= the timelock), under the name the explorer's REGISTRY_ROLES test reads. */
  admin?: Address;
  pending?: { [step: string]: Hex };
}
const fresh: RegistryRecord = {
  chainId: CHAIN_ID, contract: 'RegistryAnchorV3', vkHash, committeeHash: committee.committeeHash, committeeHashField: committee.committeeHashField,
  evaluators: committee.names, pastaKeys: committee.pastaKeys, signers: committee.signers, threshold: Number(THRESHOLD),
  publishers, publisherThreshold: Number(PUBLISHER_THRESHOLD), safeOwners: safe.owners, safeThreshold: Number(safe.threshold),
  ...(oversight ? { oversightOwners: oversight.owners, oversightThreshold: Number(oversight.threshold) } : {}),
  timelockDelay: Number(TIMELOCK_DELAY), deployer: deployer.address,
};
const record: RegistryRecord = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) as RegistryRecord : fresh;
// a record from an earlier run must be for exactly these arguments: anything else is a different deployment
for (const k of ['vkHash', 'committeeHash', 'signers', 'publishers', 'safeOwners', 'safeThreshold', 'oversightOwners', 'oversightThreshold', 'deployer'] as const) {
  if (low(JSON.stringify(record[k])) !== low(JSON.stringify(fresh[k]))) throw new Error(`deployments/6290369-registry-v3.json was made for another ${k}; a different deployment needs its own record (move this one aside)`);
}
const save = (): void => writeFileSync(recordPath, `${JSON.stringify(record, null, 1)}\n`);

console.log(`RegistryAnchorV3 on DRIVE 369 Network (${CHAIN_ID}) via ${rpc}
  vkHash         ${vkHash}  (pinned registry v2 key: entry index and committee in every entry signature)
  committeeHash  ${committee.committeeHash}
  signers        ${committee.names.map((n: string, i: number) => `${i + 1}. ${n} ${committee.signers[i]}`).join('\n                 ')}
                 threshold ${THRESHOLD} of ${committee.signers.length}
  publishers     ${publishers.join(', ')} · publisherThreshold ${PUBLISHER_THRESHOLD}
  admin          RegistryTimelock (72 h) ← Safe ${safe.threshold} of ${safe.owners.length}: ${safe.owners.join(', ')}
  can cancel     ${oversight ? `oversight Safe ${oversight.threshold} of ${oversight.owners.length}: ${oversight.owners.join(', ')}; and the admin Safe` : `the admin Safe, and each owner alone${safe.owners.length > 1 ? ' (one stolen owner key could then block every change: see OVERSIGHT_OWNERS at the top of this file)' : ''}`}
  deployer       ${deployer.address} (sends the transactions, holds no role)`);
for (const [step, s] of Object.entries({ safeSingleton: record.safeSingleton, safeFactory: record.safeFactory, safeFallbackHandler: record.safeFallbackHandler, safe: record.safe, oversightSafe: record.oversightSafe, timelock: record.timelock, anchor: record.anchor })) {
  if (s) console.log(`  done           ${step} at ${s.address}`);
}
if (checkOnly) { console.log('check only: nothing sent'); process.exit(0); }

/** Sends one recorded step once: a pending transaction from an earlier run is awaited, never sent again. */
async function step(name: 'safeSingleton' | 'safeFactory' | 'safeFallbackHandler' | 'safe' | 'oversightSafe' | 'timelock' | 'anchor', send: () => Promise<Hex>, addressOf: (r: Awaited<ReturnType<typeof pub.waitForTransactionReceipt>>) => Address | null | undefined): Promise<Address> {
  const done = record[name];
  if (done) return done.address;
  let tx = record.pending?.[name];
  if (!tx) { tx = await send(); record.pending = { ...record.pending, [name]: tx }; save(); } else console.log(`waiting for ${name}'s transaction sent before (${tx})`);
  const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 120_000 }).catch((e: unknown) => {
    throw new Error(`no receipt for ${name} (${tx}) yet; run again to keep waiting, or, if the explorer has no such transaction, delete pending.${name} from deployments/6290369-registry-v3.json and run again (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`);
  });
  const address = r.status === 'success' ? addressOf(r) : null;
  if (!address) throw new Error(`${name} failed (${tx}): find why, then delete pending.${name} from the record and run again`);
  delete record.pending![name];
  record[name] = { address: getAddress(address), tx, block: Number(r.blockNumber) };
  save();
  console.log(`  ${name} at ${record[name]!.address}`);
  return record[name]!.address;
}
const deploy = (a: Artifact, args: readonly unknown[]) => () => wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args: args as never, chain });
const created = (r: { contractAddress?: Address | null }) => r.contractAddress;
/** Runtime code on chain equals the artifact's (immutables are zero in RegistryAnchorV3's artifact: compared apart). */
async function sameCode(name: string, at: Address, a: Artifact): Promise<void> {
  const code = await pub.getCode({ address: at });
  if (low(code) !== low(a.deployedBytecode)) throw new Error(`${name} at ${at}: the code on chain is not the artifact's`);
}

// 1. Safe 1.4.1
const singleton = await step('safeSingleton', deploy(art.SafeL2, []), created);
await sameCode('SafeL2', singleton, art.SafeL2);
const factory = await step('safeFactory', deploy(art.SafeProxyFactory, []), created);
await sameCode('SafeProxyFactory', factory, art.SafeProxyFactory);
const handler = await step('safeFallbackHandler', deploy(art.CompatibilityFallbackHandler, []), created);
await sameCode('CompatibilityFallbackHandler', handler, art.CompatibilityFallbackHandler);

// 2. the registry admin Safe
const makeSafe = (name: 'safe' | 'oversightSafe', p: { owners: Address[]; threshold: bigint }, nonce: bigint) => step(name, () => wallet.writeContract({ address: factory, abi: SAFE_FACTORY_ABI, functionName: 'createProxyWithNonce', args: [singleton, safeSetupData(p.owners, p.threshold, handler), nonce], chain }), (r) => {
  for (const l of r.logs) {
    if (low(l.address) !== low(factory)) continue;
    try { const e = decodeEventLog({ abi: SAFE_FACTORY_ABI, data: l.data, topics: l.topics }); if (e.eventName === 'ProxyCreation') return e.args.proxy; } catch { /* another event */ }
  }
  return null;
});

const safeAddress = await makeSafe('safe', safe, 0n);
const oversightSafe = oversight ? await makeSafe('oversightSafe', oversight, 1n) : null;

// 3. the timelock: the Safe proposes and executes; besides it, the oversight Safe can cancel, or else each owner's own address
const cancellers = oversightSafe ? [oversightSafe] : safe.owners;
const timelock = await step('timelock', deploy(art.RegistryTimelock, [safeAddress, cancellers]), created);

// 4. the anchor, its admin the timelock from the first block
const anchor = await step('anchor', deploy(art.RegistryAnchorV3, [vkHash, committee.committeeHash, committee.signers, THRESHOLD, publishers, PUBLISHER_THRESHOLD, timelock]), created);
if (record.admin !== timelock) { record.admin = timelock; save(); }

// ── read back everything ────────────────────────────────────────────────────────────────────────────────────────
const read = (address: Address, abi: Abi | readonly unknown[], functionName: string, args: readonly unknown[] = []) => pub.readContract({ address, abi, functionName, args } as never) as Promise<unknown>;
const roles = Object.fromEntries(await Promise.all((['PROPOSER_ROLE', 'EXECUTOR_ROLE', 'CANCELLER_ROLE', 'DEFAULT_ADMIN_ROLE'] as const).map(async (r) => [r, await read(timelock, TIMELOCK_ABI, r) as Hex]))) as Record<string, Hex>;
const has = (role: string, who: Address) => read(timelock, TIMELOCK_ABI, 'hasRole', [roles[role], who]) as Promise<boolean>;
const A = art.RegistryAnchorV3.abi;
const domain = await read(anchor, A, 'eip712Domain').catch(() => null) as readonly unknown[] | null;
const checks: [string, boolean][] = [
  ['safe owners', (await read(safeAddress, SAFE_ABI, 'getOwners') as Address[]).map(low).sort().join() === safe.owners.map(low).sort().join()],
  ['safe threshold', await read(safeAddress, SAFE_ABI, 'getThreshold') === safe.threshold],
  ['safe version 1.4.1', await read(safeAddress, SAFE_ABI, 'VERSION') === '1.4.1'],
  ['timelock delay 72 h', await read(timelock, TIMELOCK_ABI, 'getMinDelay') === TIMELOCK_DELAY],
  ['timelock: Safe proposes', await has('PROPOSER_ROLE', safeAddress)],
  ['timelock: Safe executes', await has('EXECUTOR_ROLE', safeAddress)],
  [oversightSafe ? 'timelock: Safe and oversight Safe cancel' : 'timelock: Safe and each owner cancel', (await Promise.all([safeAddress, ...cancellers].map((o) => has('CANCELLER_ROLE', o)))).every(Boolean)],
  ...(oversight && oversightSafe ? [
    ['oversight Safe: owners and threshold', (await read(oversightSafe, SAFE_ABI, 'getOwners') as Address[]).map(low).sort().join() === oversight.owners.map(low).sort().join() && await read(oversightSafe, SAFE_ABI, 'getThreshold') === oversight.threshold],
    ['timelock: no single person can cancel', !(await Promise.all([...safe.owners, ...oversight.owners].map((o) => has('CANCELLER_ROLE', o)))).some(Boolean)],
    ['timelock: the oversight Safe neither proposes nor executes', !(await has('PROPOSER_ROLE', oversightSafe)) && !(await has('EXECUTOR_ROLE', oversightSafe))],
  ] as [string, boolean][] : []),
  ['timelock: no admin but itself', !(await has('DEFAULT_ADMIN_ROLE', deployer.address)) && !(await has('DEFAULT_ADMIN_ROLE', safeAddress)) && await has('DEFAULT_ADMIN_ROLE', timelock)],
  ['timelock: deployer has no role', !(await Promise.all(['PROPOSER_ROLE', 'EXECUTOR_ROLE', 'CANCELLER_ROLE'].map((r) => has(r, deployer.address)))).some(Boolean)],
  ['anchor vkHash', low(await read(anchor, A, 'vkHash')) === low(vkHash)],
  ['anchor committeeHash', low(await read(anchor, A, 'committeeHash')) === low(committee.committeeHash)],
  ['anchor signers', (await read(anchor, A, 'signers') as Address[]).map(low).join() === committee.signers.map(low).join()],
  ['anchor threshold', await read(anchor, A, 'threshold') === THRESHOLD],
  ['anchor publishers', (await Promise.all(publishers.map((p) => read(anchor, A, 'publishers', [p])))).every((x) => x === true) && await read(anchor, A, 'publisherCount') === BigInt(publishers.length)],
  ['anchor publisherThreshold', await read(anchor, A, 'publisherThreshold') === PUBLISHER_THRESHOLD],
  ['anchor admin is the timelock', low(await read(anchor, A, 'admin')) === low(timelock)],
  ['anchor pendingAdmin is zero', BigInt(await read(anchor, A, 'pendingAdmin') as Hex) === 0n],
  ['anchor eip712Domain() runs (version 3, this chain)', !!domain && domain[2] === '3' && domain[3] === BigInt(CHAIN_ID) && low(domain[4]) === low(anchor)],
  ['anchor holds no checkpoint', await read(anchor, A, 'checkpointCount') === 0n],
];
let failed = 0;
for (const [n, ok] of checks) { if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}`); }
console.log(`recorded in deployments/6290369-registry-v3.json${failed ? '' : `

Next, in one pull request (fleet/registry-v3-drive369-golive.sh prints the same list):
  - deploy/explorer/chain.mjs REGISTRY_ROLES: anchor ${low(anchor)}, admin ${low(timelock)}
  - the explorer's REGISTRY_ANCHOR / REGISTRY_VK_HASH / REGISTRY_COMMITTEE_HASH (in the settings of every explorer
    instance): ${anchor} / ${vkHash} / ${committee.committeeHash}
  - VITE_REGISTRY_ANCHOR_ADDRESS for the app's light client: ${anchor} (it reads DRIVE 369 Network's public RPC by
    default; VITE_REGISTRY_RPC_URL names another)`}`);
process.exit(failed ? 1 : 0);
