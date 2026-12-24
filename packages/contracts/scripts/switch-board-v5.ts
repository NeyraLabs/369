/**
 * Board v5 (KernelBoardV5: v4 + an author's own vote earns nothing and does not count toward the ladder) replaces v4
 * on DRIVE 369 Network. Run after every v4 vote has closed (the minter takes reward calls from one board only, so a
 * v4 vote after the switch would earn nothing), with the DAO's admin key:
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=… ADMIN_KEY_FILE=<key-file> \
 *     npx tsx scripts/switch-board-v5.ts
 *
 * It refuses while any v4 proposal is in review, returned, with the steward or voting. Then: deploy v5 with v4's
 * settings (rewards = the live minter, steward, reviewer, clocks, quorums, deposit, nodes); Voice lists v5 as minter
 * and burner; the minter's board becomes v5; v4 loses its Voice roles. Records `boardV5` in deployments/6290369-dao.json.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, getAddress, http, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';

const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const recordPath = new URL('../deployments/6290369-dao.json', import.meta.url).pathname;
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, { address: Address } | unknown>;
if (record.boardV5) throw new Error('boardV5 is already recorded');
const at = (k: string): Address => getAddress((record[k] as { address: Address }).address);
const v4 = at('board'), voiceAddr = at('voice');
const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const admin = privateKeyToAccount(file(need('ADMIN_KEY_FILE')) as Hex);
const chain = defineChain({ id: 6290369, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account: admin, chain, transport });
if (Number(await pub.getChainId()) !== 6290369) throw new Error('not DRIVE 369 Network');
type Artifact = { abi: Abi; bytecode: Hex };
// the chain is Shanghai: the shared guard refuses a build for a later EVM before anything is sent
const art = (p: string): Artifact => loadShanghaiArtifact(p);
const v4Art = art('economy/KernelBoardV4.sol/KernelBoardV4.json'), v5Art = art('economy/KernelBoardV5.sol/KernelBoardV5.json');
const voiceArt = art('governance/Voice369.sol/Voice369.json'), minterArt = art('governance/VoiceMinterV2.sol/VoiceMinterV2.json');
const read = (to: Address, abi: Abi, fn: string, args: readonly unknown[] = []): Promise<unknown> => pub.readContract({ address: to, abi, functionName: fn as never, args: args as never });
const send = async (to: Address, abi: Abi, fn: string, args: readonly unknown[]): Promise<void> => {
  const hash = await wallet.writeContract({ address: to, abi, functionName: fn as never, args: args as never });
  if ((await pub.waitForTransactionReceipt({ hash, timeout: 60_000 })).status !== 'success') throw new Error(`${fn} failed (${hash})`);
  console.log(`  ${fn} ok`);
};

// every v4 vote must be over: review 0, returned 1, escalated 2, open 4 (whose clock has not run out)
const n = Number(await read(v4, v4Art.abi, 'count'));
const now = Math.floor(Date.now() / 1000);
for (let i = 0; i < n; i++) {
  const v = await read(v4, v4Art.abi, 'get', [BigInt(i)]) as { status: number; closes: number };
  if ([0, 1, 2].includes(Number(v.status)) || (Number(v.status) === 4 && Number(v.closes) > now)) throw new Error(`v4 #${i} is still live (status ${v.status}): wait until every v4 vote has closed`);
}

const minter = getAddress(await read(v4, v4Art.abi, 'rewards') as string);
const [steward, reviewer] = await Promise.all([read(v4, v4Art.abi, 'steward'), read(v4, v4Art.abi, 'reviewer')]) as [Address, Address];
const periods = await Promise.all([0, 1, 2].map((i) => read(v4, v4Art.abi, 'periods', [i]))) as number[];
const quorums = await Promise.all([0, 1, 2].map((i) => read(v4, v4Art.abi, 'quorums', [i]))) as number[];
const [reviewWindow, cooldown, deposit, bps] = await Promise.all(['reviewWindow', 'cooldown', 'reviewDeposit', 'voiceQuorumBps'].map((f) => read(v4, v4Art.abi, f))) as [number, number, bigint, number];
const voters = JSON.parse(readFileSync(new URL('../../../config/dao-voters.json', import.meta.url), 'utf8')) as Record<string, { address: string }>;
const nodes = Object.values(voters).map((v) => getAddress(v.address));
const hash = await wallet.deployContract({ abi: v5Art.abi, bytecode: v5Art.bytecode, args: [voiceAddr, minter, admin.address, steward, reviewer, periods, quorums, reviewWindow, cooldown, deposit, bps, nodes] as never });
const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
if (r.status !== 'success' || !r.contractAddress) throw new Error('v5 deploy failed');
const v5 = getAddress(r.contractAddress);
record.boardV5 = { address: v5, tx: hash, block: Number(r.blockNumber) };
writeFileSync(recordPath, `${JSON.stringify(record, null, 1)}\n`);
console.log(`KernelBoardV5 at ${v5}`);
const mirrorer = getAddress(await read(minter, minterArt.abi, 'mirrorer') as string);
await send(voiceAddr, voiceArt.abi, 'setRoles', [v5, true, true]);
await send(minter, minterArt.abi, 'setRoles', [mirrorer, v5, steward]);
await send(voiceAddr, voiceArt.abi, 'setRoles', [v4, false, false]);
const checks: [string, unknown, unknown][] = [
  ['v5 can mint', await read(voiceAddr, voiceArt.abi, 'isMinter', [v5]), true], ['v4 cannot mint', await read(voiceAddr, voiceArt.abi, 'isMinter', [v4]), false],
  ['minter board v5', getAddress(await read(minter, minterArt.abi, 'board') as string), v5], ['v5 rewards', getAddress(await read(v5, v5Art.abi, 'rewards') as string), minter],
  ['v5 reviewer', getAddress(await read(v5, v5Art.abi, 'reviewer') as string), getAddress(reviewer)], ['v5 deposit', await read(v5, v5Art.abi, 'reviewDeposit'), deposit],
];
let failed = 0;
for (const [name, got, want] of checks) { const ok = got === want; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`); }
console.log(`next: the gateway, the reviewer, fleet/dao.ts boardV4 and the app's DAO_V4.board → ${v5}`);
if (failed) process.exit(1);
