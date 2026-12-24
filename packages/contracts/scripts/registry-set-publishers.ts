/**
 * Reads back the publishers of config/registry-publishers.json on RegistryAnchorV3. Read only: V3's admin is the 72 h
 * timelock, so a publisher is changed with scripts/registry-v3-admin.ts (schedule --fn setPublisher, execute 72 h later;
 * docs/ops/REGISTRY-ADMIN.md), never with one key at once. Run through fleet/registry-publishers-golive.sh check.
 *
 *   DRIVE369_RPC=… [DRIVE369_JWT_FILE=…] npx tsx scripts/registry-set-publishers.ts --check
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, defineChain, getAddress, http, type Abi, type Address } from 'viem';

const CHAIN_ID = 6290369;
const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const json = <T>(rel: string): T => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as T;

if (!process.argv.includes('--check')) { console.error('STOP: RegistryAnchorV3 publishers change only through the Safe and the 72 h timelock: scripts/registry-v3-admin.ts schedule --fn setPublisher (docs/ops/REGISTRY-ADMIN.md)'); process.exit(2); }
const record = json<{ chainId: number; admin: Address; anchor?: { address: Address } }>('../deployments/6290369-registry-v3.json');
if (record.chainId !== CHAIN_ID || !record.anchor?.address) throw new Error('deployments/6290369-registry-v3.json has no anchor on chain 6290369');
const anchor = getAddress(record.anchor.address);
const pubs = json<{ publishers: Record<string, string> }>('../../../config/registry-publishers.json').publishers;
const wanted = Object.entries(pubs).map(([host, a]) => ({ host, address: getAddress(a) }));
if (wanted.length !== 2 || wanted[0]!.address === wanted[1]!.address) throw new Error('config/registry-publishers.json must name two different publishers');

const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const chain = defineChain({ id: CHAIN_ID, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
if ((await pub.getChainId()) !== CHAIN_ID) throw new Error(`the RPC is not chain ${CHAIN_ID}`);
const abi = (JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchorV3.sol/RegistryAnchorV3.json', import.meta.url), 'utf8')) as { abi: Abi }).abi;

const admin = getAddress(await pub.readContract({ address: anchor, abi, functionName: 'admin' }) as Address);
const isPublisher = async (a: Address): Promise<boolean> => (await pub.readContract({ address: anchor, abi, functionName: 'publishers', args: [a] })) as boolean;

console.log(`RegistryAnchorV3 ${anchor} on DRIVE 369 Network, admin ${admin} (the 72 h timelock)`);
for (const w of wanted) {
  const ok = await isPublisher(w.address);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${w.host} ${w.address} ${ok ? 'reads back as a publisher' : 'is not a publisher'}`);
  if (!ok) process.exitCode = 1;
}
console.log(`  publisherThreshold ${String(await pub.readContract({ address: anchor, abi, functionName: 'publisherThreshold' }))}\ncheck only: nothing sent`);
