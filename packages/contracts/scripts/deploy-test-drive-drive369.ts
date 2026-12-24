/**
 * Deploys Test DRIVE on DRIVE 369 Network (testnet/drive369/TestDRIVE369.sol + TestDriveFaucet369.sol) for City,
 * Office and the Wallet (owner 2026-11-16: City runs on our chain). The genesis is the DAO admin; FAUCET_FUND of it
 * goes into the faucet, the rest stays with the admin. Test DRIVE has no value and no bridge; the faucet is practice
 * and never counts toward points or rewards (docs/ECONOMICS.md, "Not mirrored"). Run after `npx hardhat build`:
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=… ADMIN_KEY_FILE=<key-file> \
 *     npx tsx scripts/deploy-test-drive-drive369.ts
 *
 * Env: FAUCET_DRIP (Test DRIVE per wallet per day, default 36.9, as on Base Sepolia), FAUCET_FUND (default 369000).
 * Records deployments/6290369-test-drive.json after each step, and each transaction before waiting for it: run again
 * (after a failure or a timeout) and it goes on from the last step done, never sending a step twice.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, formatEther, getAddress, http, parseEther, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';

const CHAIN_ID = 6290369;
const DAY = 86_400;
const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const recordPath = new URL('../deployments/6290369-test-drive.json', import.meta.url).pathname;
interface Step { address: Address; tx: Hex; block: number }
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as {
  chainId: number; token?: Step & { genesis: Address }; faucet?: Step & { drip: string; interval: number }; funded?: { amount: string; tx: Hex };
  /** A transaction sent but not yet seen mined: a re-run waits for it instead of sending another. */
  pending?: { step: 'token' | 'faucet' | 'funded'; tx: Hex };
};
const save = (): void => writeFileSync(recordPath, `${JSON.stringify(record, null, 1)}\n`);

const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const admin = privateKeyToAccount(file(need('ADMIN_KEY_FILE')) as Hex);
const drip = parseEther(process.env.FAUCET_DRIP ?? '36.9');
const fund = parseEther(process.env.FAUCET_FUND ?? '369000');
const chain = defineChain({ id: CHAIN_ID, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account: admin, chain, transport });
if (Number(await pub.getChainId()) !== CHAIN_ID) throw new Error('not DRIVE 369 Network');

// the chain is Shanghai: the shared guard refuses a build for a later EVM before anything is sent
const artifact = (path: string): { abi: Abi; bytecode: Hex } => loadShanghaiArtifact(`testnet/drive369/${path}`);
const TOKEN = artifact('TestDRIVE369.sol/TestDRIVE369.json');
const FAUCET = artifact('TestDriveFaucet369.sol/TestDriveFaucet369.json');

/** Sends a step's transaction once: recorded before the wait, so a re-run after a timeout waits for the same one. */
async function once(step: 'token' | 'faucet' | 'funded', send: () => Promise<Hex>) {
  let tx = record.pending?.step === step ? record.pending.tx : null;
  if (!tx) { tx = await send(); record.pending = { step, tx }; save(); }
  else console.log(`waiting for the ${step} transaction sent before (${tx})`);
  const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 120_000 }).catch((e: unknown) => {
    throw new Error(`no receipt for the ${step} transaction ${tx} yet; run again to keep waiting, or, if the explorer has no such transaction, delete "pending" from deployments/6290369-test-drive.json and run again (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`);
  });
  delete record.pending;
  if (r.status !== 'success') { save(); throw new Error(`${step} failed (${tx})`); }
  return { tx, r };
}

async function deploy(step: 'token' | 'faucet', art: { abi: Abi; bytecode: Hex }, args: readonly unknown[]): Promise<Step> {
  const { tx, r } = await once(step, () => wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: args as never, chain }));
  if (!r.contractAddress) throw new Error('deploy failed');
  return { address: getAddress(r.contractAddress), tx, block: Number(r.blockNumber) };
}

if (!record.token) {
  record.token = { ...await deploy('token', TOKEN, [admin.address]), genesis: admin.address };
  save();
  console.log(`TestDRIVE369 at ${record.token.address}`);
} else console.log(`TestDRIVE369 already at ${record.token.address}`);
const token = record.token.address;

if (!record.faucet) {
  record.faucet = { ...await deploy('faucet', FAUCET, [token, drip, DAY]), drip: drip.toString(), interval: DAY };
  save();
  console.log(`TestDriveFaucet369 at ${record.faucet.address}, ${formatEther(drip)} a wallet a day`);
} else console.log(`TestDriveFaucet369 already at ${record.faucet.address}`);
const faucet = record.faucet.address;

const read = (address: Address, abi: Abi, fn: string, args: readonly unknown[] = []) => pub.readContract({ address, abi, functionName: fn, args } as never);
if (!record.funded && fund > 0n) {
  if (record.pending?.step !== 'funded') {
    const have = await read(token, TOKEN.abi, 'balanceOf', [admin.address]) as bigint;
    if (have < fund) throw new Error(`the admin holds ${formatEther(have)} Test DRIVE, less than FAUCET_FUND ${formatEther(fund)}`);
  }
  const { tx } = await once('funded', () => wallet.writeContract({ address: token, abi: TOKEN.abi, functionName: 'transfer', args: [faucet, fund] } as never));
  record.funded = { amount: fund.toString(), tx };
  save();
  console.log(`moved ${formatEther(fund)} Test DRIVE into the faucet`);
}

const checks: [string, unknown, unknown][] = [
  ['token supply', await read(token, TOKEN.abi, 'totalSupply'), parseEther('369000000')],
  ['token name', await read(token, TOKEN.abi, 'name'), 'Test DRIVE (testnet only, no value)'],
  ['faucet token', getAddress(await read(faucet, FAUCET.abi, 'token') as string), token],
  ['faucet drip', await read(faucet, FAUCET.abi, 'amount'), BigInt(record.faucet.drip)],
  ['faucet interval', Number(await read(faucet, FAUCET.abi, 'interval')), DAY],
  ['faucet funded', (await read(token, TOKEN.abi, 'balanceOf', [faucet]) as bigint) >= BigInt(record.faucet.drip), true],
];
let failed = 0;
for (const [n, got, want] of checks) { const ok = got === want; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}`); }
console.log(`recorded in deployments/6290369-test-drive.json`);
if (failed) process.exit(1);
