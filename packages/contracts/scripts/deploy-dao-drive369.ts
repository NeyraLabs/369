/**
 * Deploys the DAO on DRIVE 369 Network (chain 6290369, no gas; design "DAO on the DRIVE 369 Network"): 369 Voice,
 * VoiceMinter and KernelBoard v4, then wires their roles. Run after `npx hardhat build`:
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=<jwt-file> ADMIN_KEY_FILE=<key-file> \
 *   GATEWAY=0x… REVIEWER=0x… [STEWARD=0x…] [JOIN_BUDGET=369000] npx tsx scripts/deploy-dao-drive369.ts
 *
 * The admin key deploys and keeps the testnet admin roles (Voice's admin, the minter's admin, the board's
 * governance); before mainnet they move to the DAO's own timelock. The admin, the gateway, the reviewer and the
 * node voter keys (config/dao-voters.json) must be on the network's account allowlist. The steward defaults to the
 * suite's guardian: it decides by signing (stewardSigned), it needs no key here.
 *
 * Every parameter is checked and every artifact scanned for post-Shanghai opcodes before anything is sent. The
 * record (deployments/6290369-dao.json) is written after each step and never overwritten.
 *
 * Rehearse on a local chain: REHEARSE=1 DRIVE369_RPC=http://127.0.0.1:8545 (chain 31337; the record goes to
 * REHEARSE_RECORD, outside the repo).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, getAddress, http, isAddress, parseEther, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadSuiteConfig } from './lib/config.ts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';
import { envFlag } from './lib/envFlag.ts';

const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const address = (k: string, fallback?: string): Address => { const v = process.env[k] ?? fallback; if (!v || !isAddress(v, { strict: false })) throw new Error(`${k} must be an address`); return getAddress(v); };

const rehearse = envFlag('REHEARSE');
const recordUrl = rehearse ? new URL(`file://${need('REHEARSE_RECORD')}`) : new URL('../deployments/6290369-dao.json', import.meta.url);
if (existsSync(recordUrl)) throw new Error('deployments/6290369-dao.json exists: the DAO is already deployed (move the record aside to deploy again)');
const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const key = file(need('ADMIN_KEY_FILE'));
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('ADMIN_KEY_FILE must hold one 0x-prefixed 32-byte hex key');
const admin = privateKeyToAccount(key as Hex);
const gateway = address('GATEWAY');
const reviewer = address('REVIEWER');
const steward = address('STEWARD', loadSuiteConfig().guardian);
const joinBudget = parseEther(process.env.JOIN_BUDGET ?? '369000');
const voters = JSON.parse(readFileSync(new URL('../../../config/dao-voters.json', import.meta.url), 'utf8')) as Record<string, { address: string }>;
const nodes = Object.values(voters).map((v) => getAddress(v.address));
if (new Set([admin.address, gateway, reviewer, steward].map((a) => a.toLowerCase())).size !== 4) throw new Error('admin, gateway, reviewer and steward must be four different accounts');

const DAY = 86_400;
const periods = [3 * DAY, 6 * DAY, 9 * DAY];
const quorums = [3, 6, 9];
const deposit = parseEther('36.9');

const chain = defineChain({ id: envFlag('REHEARSE') ? 31337 : 6290369, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account: admin, chain, transport });

type Artifact = { abi: Abi; bytecode: Hex; deployedBytecode: Hex };
// the chain is Shanghai: the shared guard checks the build setting and the executable bytes of each artifact
const load = (path: string): Artifact => loadShanghaiArtifact(path);
const voiceArt = load('governance/Voice369.sol/Voice369.json');
const minterArt = load('governance/VoiceMinter.sol/VoiceMinter.json');
const boardArt = load('economy/KernelBoardV4.sol/KernelBoardV4.json');

if (Number(await pub.getChainId()) !== (rehearse ? 31337 : 6290369)) throw new Error(rehearse ? 'REHEARSE needs a local chain (31337)' : 'not DRIVE 369 Network');
console.log(`admin ${admin.address}, gateway ${gateway}, reviewer ${reviewer}, steward ${steward}, ${nodes.length} nodes`);

const record: Record<string, unknown> = { chainId: rehearse ? 31337 : 6290369, at: new Date().toISOString(), admin: admin.address, gateway, reviewer, steward, nodes };
const save = (): void => writeFileSync(recordUrl, `${JSON.stringify(record, null, 1)}\n`);

const deploy = async (name: string, art: Artifact, args: readonly unknown[]): Promise<Address> => {
  const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: args as never });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`${name} deploy failed (${hash})`);
  const at = getAddress(r.contractAddress);
  record[name] = { address: at, tx: hash, block: Number(r.blockNumber) };
  save();
  console.log(`${name} at ${at} (block ${r.blockNumber})`);
  return at;
};
const call = async (to: Address, abi: Abi, fn: string, args: readonly unknown[]): Promise<void> => {
  const hash = await wallet.writeContract({ address: to, abi, functionName: fn as never, args: args as never });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (r.status !== 'success') throw new Error(`${fn} failed (${hash})`);
  console.log(`  ${fn}(${args.map(String).join(', ').slice(0, 90)}) ok`);
};

const voice = await deploy('voice', voiceArt, [admin.address]);
const minter = await deploy('minter', minterArt, [voice, admin.address, gateway, joinBudget]);
const board = await deploy('board', boardArt, [voice, minter, admin.address, steward, reviewer, periods, quorums, DAY, DAY, deposit, 369, nodes]);
await call(voice, voiceArt.abi, 'setRoles', [minter, true, true]);
await call(voice, voiceArt.abi, 'setRoles', [board, true, true]);
await call(minter, minterArt.abi, 'setRoles', [gateway, board]);
record.wired = true;
save();

// read everything back before saying it is done
const read = (to: Address, abi: Abi, fn: string, args: readonly unknown[] = []): Promise<unknown> => pub.readContract({ address: to, abi, functionName: fn as never, args: args as never });
const checks: [string, unknown, unknown][] = [
  ['voice admin', getAddress(await read(voice, voiceArt.abi, 'admin') as string), admin.address],
  ['minter can mint', await read(voice, voiceArt.abi, 'isMinter', [minter]), true],
  ['minter can burn', await read(voice, voiceArt.abi, 'isBurner', [minter]), true],
  ['board can mint', await read(voice, voiceArt.abi, 'isMinter', [board]), true],
  ['board can burn', await read(voice, voiceArt.abi, 'isBurner', [board]), true],
  ['admin is no minter', await read(voice, voiceArt.abi, 'isMinter', [admin.address]), false],
  ['minter admin', getAddress(await read(minter, minterArt.abi, 'admin') as string), admin.address],
  ['minter voice', getAddress(await read(minter, minterArt.abi, 'voice') as string), voice],
  ['board voice', getAddress(await read(board, boardArt.abi, 'voice') as string), voice],
  ['board rewards', getAddress(await read(board, boardArt.abi, 'rewards') as string), minter],
  ['board governance', getAddress(await read(board, boardArt.abi, 'governance') as string), admin.address],
  ['join budget', await read(minter, minterArt.abi, 'joinBudget'), joinBudget],
  ['minter mirrorer', getAddress(await read(minter, minterArt.abi, 'mirrorer') as string), gateway],
  ['minter board', getAddress(await read(minter, minterArt.abi, 'board') as string), board],
  ['board steward', getAddress(await read(board, boardArt.abi, 'steward') as string), steward],
  ['board reviewer', getAddress(await read(board, boardArt.abi, 'reviewer') as string), reviewer],
  ['board deposit', await read(board, boardArt.abi, 'reviewDeposit'), deposit],
  ...await Promise.all(nodes.map(async (n): Promise<[string, unknown, unknown]> => [`node ${n.slice(0, 8)}`, await read(board, boardArt.abi, 'isNode', [n]), true])),
];
let failed = 0;
for (const [name, got, want] of checks) { const ok = got === want; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${String(got)} != ${String(want)}`}`); }
console.log(`recorded deployments/6290369-dao.json; set fleet/dao.ts and the app's board module to these addresses`);
if (failed) process.exit(1);
