/**
 * Deploys the founding kernel on DRIVE 369 Network (governance/FoundingKernel.sol): the 369 entries of
 * src/content/kernel/founding.json, committed by the same hash as the v3 board on Base, voted on by signature for 30
 * days from deploy; the network's nodes (config/dao-voters.json) are counted apart. Run after `npx hardhat build`:
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=… ADMIN_KEY_FILE=<key-file> \
 *     npx tsx scripts/deploy-kernel-drive369.ts
 *
 * Records `kernel` in deployments/6290369-dao.json (refuses if it is there). The steward is the board's steward.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, getAddress, http, keccak256, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';

const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const recordPath = new URL('../deployments/6290369-dao.json', import.meta.url).pathname;
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
if (record.kernel) throw new Error('the kernel is already recorded');
const founding = JSON.parse(readFileSync(new URL('../../../src/content/kernel/founding.json', import.meta.url), 'utf8')) as { sphere: string; title: string; body: string }[];
const kernelHash = keccak256(toBytes(JSON.stringify(founding.map(({ sphere, title, body }) => ({ sphere, title, body })))));
const voters = JSON.parse(readFileSync(new URL('../../../config/dao-voters.json', import.meta.url), 'utf8')) as Record<string, { address: string }>;
const nodes = Object.values(voters).map((v) => getAddress(v.address));
const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const admin = privateKeyToAccount(file(need('ADMIN_KEY_FILE')) as Hex);
const chain = defineChain({ id: 6290369, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account: admin, chain, transport });
if (Number(await pub.getChainId()) !== 6290369) throw new Error('not DRIVE 369 Network');
// the chain is Shanghai: the shared guard refuses a build for a later EVM before anything is sent
const art = loadShanghaiArtifact('governance/FoundingKernel.sol/FoundingKernel.json');
const voice = getAddress((record.voice as { address: Address }).address);
const board = getAddress((record.board as { address: Address }).address);
const steward = getAddress(await pub.readContract({ address: board, abi: [{ type: 'function', name: 'steward', inputs: [], outputs: [{ type: 'address' }], stateMutability: 'view' }], functionName: 'steward' }) as string);
const args = [kernelHash, BigInt(founding.length), 30 * 86_400, 3, voice, steward, nodes, 'https://github.com/NeyraLabs/DRIVE369/blob/main/src/content/kernel/founding.json'] as const;
console.log(`founding kernel: ${founding.length} entries, hash ${kernelHash}; voice ${voice}, steward ${steward}, ${nodes.length} nodes`);
const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: args as never });
const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
if (r.status !== 'success' || !r.contractAddress) throw new Error('deploy failed');
const kernel = getAddress(r.contractAddress);
const read = (fn: string, a: readonly unknown[] = []) => pub.readContract({ address: kernel, abi: art.abi, functionName: fn as never, args: a as never });
const checks: [string, unknown, unknown][] = [
  ['kernelHash', await read('kernelHash'), kernelHash], ['count', await read('count'), BigInt(founding.length)],
  ['steward', getAddress(await read('steward') as string), steward], ['voice', getAddress(await read('voice') as string), voice],
  ...await Promise.all(nodes.map(async (n): Promise<[string, unknown, unknown]> => [`node ${n.slice(0, 8)}`, await read('isNode', [n]), true])),
];
let failed = 0;
for (const [n, got, want] of checks) { const ok = got === want; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}`); }
record.kernel = { address: kernel, tx: hash, block: Number(r.blockNumber), closes: Number(await read('closes')) };
writeFileSync(recordPath, `${JSON.stringify(record, null, 1)}\n`);
console.log(`FoundingKernel at ${kernel}, closes ${new Date(Number(await read('closes')) * 1000).toISOString()}; recorded`);
if (failed) process.exit(1);
