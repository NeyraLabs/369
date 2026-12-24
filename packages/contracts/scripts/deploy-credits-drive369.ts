/**
 * Deploys AgencyCredits on DRIVE 369 Network (the private QBFT chain, chain id 6290369, no gas) and, optionally, creates
 * the pilot agency and issues its trial credits. Run after `npx hardhat build`:
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=<jwt-file> ISSUER_KEY_FILE=<key-file> \
 *   METER=0x… [AGENCY=pilot AGENCY_ADMIN=0x… AGENCY_LABEL="Pilot agency" TRIAL=1000000] \
 *   npx tsx scripts/deploy-credits-drive369.ts
 *
 * The issuer key must be on the network's account allowlist (validators' perm_addAccountsToAllowlist and the RPC
 * node's permissions file). Keys are read from files, never from arguments, and never printed.
 *
 * Every parameter is checked before anything is sent. The record (deployments/6290369-credits.json) is written right
 * after the deploy and again after each step, so a run that stops halfway still says what exists; an existing record
 * is never overwritten (move it aside to deploy again on purpose).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, http, isAddress, keccak256, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';

const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const address = (k: string): Address => { const v = need(k); if (!isAddress(v)) throw new Error(`${k} must be an address`); return v; };

// ── every parameter, before anything is sent ──────────────────────────────────────────────────────────────────────
const recordUrl = new URL('../deployments/6290369-credits.json', import.meta.url);
if (existsSync(recordUrl)) throw new Error('deployments/6290369-credits.json exists: AgencyCredits is already deployed (move the record aside to deploy again)');
const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const key = file(need('ISSUER_KEY_FILE'));
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('ISSUER_KEY_FILE must hold one 0x-prefixed 32-byte hex key');
const issuer = privateKeyToAccount(key as Hex);
const meter = address('METER');
if (meter.toLowerCase() === issuer.address.toLowerCase()) throw new Error('METER must be a different account from the issuer');
const pilot = process.env.AGENCY ? (() => {
  const name = process.env.AGENCY!;
  if (!/^[a-z0-9-]{2,40}$/.test(name)) throw new Error('AGENCY must be 2–40 of a-z, 0-9 and -');
  const admin = address('AGENCY_ADMIN');
  if ([issuer.address, meter].some((a) => a.toLowerCase() === admin.toLowerCase())) throw new Error('AGENCY_ADMIN must not be the issuer or the meter');
  const trial = process.env.TRIAL ?? '0';
  if (!/^\d{1,12}$/.test(trial)) throw new Error('TRIAL must be a whole number of credits');
  return { id: keccak256(toHex(`agency:${name}`)), name, admin, label: process.env.AGENCY_LABEL ?? name, trial: BigInt(trial) };
})() : null;

const chain = defineChain({ id: 6290369, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account: issuer, chain, transport });
// the chain is Shanghai: the shared guard refuses a build for a later EVM before anything is sent
const artifact = loadShanghaiArtifact('credits/AgencyCredits.sol/AgencyCredits.json');
if (Number(await pub.getChainId()) !== 6290369) throw new Error('not DRIVE 369 Network');
console.log(`issuer ${issuer.address}, meter ${meter}${pilot ? `, pilot ${pilot.name} admin ${pilot.admin} trial ${pilot.trial}` : ''}`);

// ── deploy, recording after each step ─────────────────────────────────────────────────────────────────────────────
const record: Record<string, unknown> = { chainId: 6290369, contract: 'AgencyCredits', issuer: issuer.address, meter, at: new Date().toISOString() };
const save = (): void => writeFileSync(recordUrl, `${JSON.stringify(record, null, 2)}\n`);
// claimed before anything is sent ('wx' fails if it exists): a second run at the same time stops here, and a send whose
// answer was lost still leaves a record with the nonce to look up instead of a silent second deploy
record.nonce = await pub.getTransactionCount({ address: issuer.address, blockTag: 'pending' });
record.status = 'sending';
writeFileSync(recordUrl, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });

// the ABI is read from the build artifact, so viem cannot type the arguments; the contract checks them itself
const deployTx = await wallet.deployContract({ chain, abi: artifact.abi, bytecode: artifact.bytecode, args: ['Pilot Credits', 'PLT', issuer.address, meter], gas: 3_000_000n, gasPrice: 0n } as Parameters<typeof wallet.deployContract>[0]);
record.tx = deployTx;
save(); // sent: even if the receipt never comes, the record names the transaction to look up
const receipt = await pub.waitForTransactionReceipt({ hash: deployTx, timeout: 60_000 });
if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`deploy failed (${deployTx})`);
const contract = receipt.contractAddress;
Object.assign(record, { address: contract, block: Number(receipt.blockNumber), status: 'deployed' });
save();
console.log(`AgencyCredits at ${contract} (block ${receipt.blockNumber})`);

if (pilot) {
  const steps: Record<string, string> = {};
  record.agency = { id: pilot.id, name: pilot.name, admin: pilot.admin, label: pilot.label, trial: pilot.trial.toString(), steps };
  const write = async (functionName: string, args: unknown[]): Promise<void> => {
    const hash = await wallet.writeContract({ chain, account: issuer, address: contract, abi: artifact.abi, functionName, args, gas: 500_000n, gasPrice: 0n } as Parameters<typeof wallet.writeContract>[0]);
    steps[functionName] = hash;
    save();
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (r.status !== 'success') throw new Error(`${functionName} failed (${hash})`);
    steps[functionName] = `${hash} block ${r.blockNumber}`;
    save();
    console.log(`${functionName} → block ${r.blockNumber}`);
  };
  await write('createAgency', [pilot.id, pilot.admin, pilot.label]);
  if (pilot.trial > 0n) await write('issue', [pilot.id, pilot.admin, pilot.trial, 'trial']);
}
record.status = 'done';
save();
console.log('recorded deployments/6290369-credits.json');
