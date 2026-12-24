/**
 * Deploys AgencyCreditsV2 on DRIVE 369 Network (chain id 6290369, no gas), opens the pilot agency on it and moves the
 * pilot's credits over from AgencyCredits (v1): each named account's credits are taken back on v1 with a memo naming
 * v2 (revoke: an explicit correction, never a fake use), its balance read again just before, and then exactly what was
 * taken back is issued on v2 to the agency's admin. Credits are never on both contracts; a run that stops in between
 * leaves them on neither for a moment, and running the script again carries on from its record (never a second v2).
 * Stop the meter first, so nothing is spent on v1 meanwhile. Run after `npx hardhat build`:
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=<jwt-file> ISSUER_KEY_FILE=<key-file> \
 *   GUARDIAN=0x… METER=0x… [METER_CAP=5000 MAX_ISSUE=500000 CHANGE_DELAY=86400] \
 *   AGENCY=pilot-agency AGENCY_ADMIN=0x… AGENCY_LABEL="Pilot agency (test)" \
 *   V1=0x813c… V1_ACCOUNTS=0x…,0x…,0x… npx tsx scripts/deploy-credits-v2-drive369.ts
 *
 * The issuer is the same key as on v1 (it must be on the network's account allowlist). Keys are read from files, never
 * from arguments, and never printed. Every parameter is checked before anything is sent, and V1_ACCOUNTS must hold
 * every credit the agency has on v1 (its issued − consumed − revoked). The record (deployments/6290369-credits-v2.json)
 * holds every parameter and, for each step, the signed transaction before it is sent: a run that stops anywhere (a
 * crash, a lost answer) carries on by sending the very same signed bytes again, whose nonce lets them land at most
 * once, so nothing is sent twice and no revoke goes unrecorded. Nothing else may send from the issuer key meanwhile. A
 * record that says 'done' is never touched again.
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, encodeDeployData, encodeFunctionData, http, isAddress, keccak256, parseAbi, toHex, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';

const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const address = (k: string): Address => { const v = need(k); if (!isAddress(v)) throw new Error(`${k} must be an address`); return v; };
const whole = (k: string, d: string): bigint => { const v = process.env[k] ?? d; if (!/^\d{1,12}$/.test(v) || BigInt(v) === 0n) throw new Error(`${k} must be a whole number ≥ 1`); return BigInt(v); };

// ── every parameter, before anything is sent ──────────────────────────────────────────────────────────────────────
const recordUrl = new URL('../deployments/6290369-credits-v2.json', import.meta.url);
// one run at a time, taken before the record is read: two would sign different transactions for the same step
const lockUrl = new URL('../deployments/6290369-credits-v2.lock', import.meta.url);
try { writeFileSync(lockUrl, `${process.pid}\n`, { flag: 'wx' }); } catch {
  throw new Error('deployments/6290369-credits-v2.lock: another run is going, or one was killed; when none is running, remove the lock and run again');
}
process.on('exit', () => { try { unlinkSync(lockUrl); } catch { /* already gone */ } });
// a record from a run that stopped is carried on; a finished one is never touched
const kept = existsSync(recordUrl) ? JSON.parse(readFileSync(recordUrl, 'utf8')) as Record<string, unknown> : null;
if (kept?.status === 'done') throw new Error('deployments/6290369-credits-v2.json says done: v2 is deployed and the credits moved');
const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const key = file(need('ISSUER_KEY_FILE'));
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('ISSUER_KEY_FILE must hold one 0x-prefixed 32-byte hex key');
const issuer = privateKeyToAccount(key as Hex);
const guardian = address('GUARDIAN');
const meter = address('METER');
const roles = [issuer.address, guardian, meter].map((a) => a.toLowerCase());
if (new Set(roles).size !== 3) throw new Error('the issuer, GUARDIAN and METER must be three different accounts');
const meterCap = whole('METER_CAP', '5000');
const maxIssue = whole('MAX_ISSUE', '500000');
const changeDelay = whole('CHANGE_DELAY', '86400');
if (changeDelay < 3600n || changeDelay > 172_800n) throw new Error('CHANGE_DELAY must be an hour to two days (the contract\'s MIN_DELAY and MAX_DELAY)');
const name = need('AGENCY');
if (!/^[a-z0-9-]{2,40}$/.test(name)) throw new Error('AGENCY must be 2–40 of a-z, 0-9 and -');
const agency = keccak256(toHex(`agency:${name}`));
const admin = address('AGENCY_ADMIN');
if (roles.includes(admin.toLowerCase())) throw new Error('AGENCY_ADMIN must not be the issuer, the guardian or the meter');
const label = process.env.AGENCY_LABEL ?? name;
const v1 = address('V1');
const v1Accounts = [...new Set(need('V1_ACCOUNTS').split(',').map((a) => a.trim().toLowerCase()))];
if (!v1Accounts.length || !v1Accounts.every((a) => isAddress(a))) throw new Error('V1_ACCOUNTS must be a comma list of addresses');

const chain = defineChain({ id: 6290369, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account: issuer, chain, transport });
// the chain is Shanghai: the shared guard refuses a build for a later EVM before anything is sent
const artifact = loadShanghaiArtifact('credits/AgencyCreditsV2.sol/AgencyCreditsV2.json');
if (Number(await pub.getChainId()) !== 6290369) throw new Error('not DRIVE 369 Network');

// v1 as it is now: the same issuer, every named account in the pilot agency, and together all the agency's credits
const V1_ABI = parseAbi(['function issuer() view returns (address)', 'function agencyOf(address) view returns (bytes32)', 'function balanceOf(address) view returns (uint256)', 'function agencies(bytes32) view returns (address admin, string label, uint256 issued, uint256 consumed, uint256 revoked)', 'function revoke(bytes32 agency, address from, uint256 amount, string memo)']);
const v1Read = (functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: v1, abi: V1_ABI, functionName, args } as never) as Promise<unknown>;
if (String(await v1Read('issuer')).toLowerCase() !== issuer.address.toLowerCase()) throw new Error('ISSUER_KEY_FILE is not v1’s issuer');
let held = 0n;
for (const a of v1Accounts) {
  if (await v1Read('agencyOf', [a]) !== agency) throw new Error(`${a} is not in ${name} on v1`);
  held += await v1Read('balanceOf', [a]) as bigint;
}
const [, , v1Issued, v1Consumed, v1Revoked] = await v1Read('agencies', [agency]) as [string, string, bigint, bigint, bigint];
const v1Net = v1Issued - v1Consumed - v1Revoked;
if (!kept && held !== v1Net) throw new Error(`the named accounts hold ${held} of the ${v1Net} credits ${name} has on v1: name every account that holds any`);
if (!kept && held === 0n) throw new Error('the agency holds nothing on v1: nothing to move');
if (!kept && held > maxIssue) throw new Error(`${held} credits to move is over MAX_ISSUE ${maxIssue}`);
// every parameter of the run, as recorded; carrying on, they must be the very same, or nothing is sent
const params = {
  chainId: 6290369, contract: 'AgencyCreditsV2', issuer: issuer.address.toLowerCase(), guardian: guardian.toLowerCase(), meter: meter.toLowerCase(),
  meterCap: meterCap.toString(), maxIssue: maxIssue.toString(), changeDelay: changeDelay.toString(), from: v1.toLowerCase(),
  accounts: [...v1Accounts].sort(), agency: { id: agency, name, admin: admin.toLowerCase(), label },
};
if (kept && JSON.stringify(kept.params) !== JSON.stringify(params)) {
  throw new Error(`the record was made with other parameters: run again with exactly ${JSON.stringify(kept.params)}`);
}
console.log(`issuer ${issuer.address}, guardian ${guardian}, meter ${meter}, ceilings ${meterCap}/h per account and ${maxIssue} a day, delay ${changeDelay}s`);
console.log(kept ? `carrying on the run recorded at ${String(kept.at)}` : `moving ${held} credits of ${name} from v1 to its admin ${admin} on v2`);

// ── deploy and migrate: each step signed and recorded before it is sent ──────────────────────────────────────────
type Sent = { raw: Hex; hash: Hex; nonce: number; block?: number };
/** revoked: what each signed revoke step takes back (step name → credits); reverted: revokes that took nothing. */
type Rec = { params: typeof params; at: string; status: string; address?: Address; steps: Record<string, Sent>; revoked: Record<string, string>; reverted?: Hex[]; moved?: string };
const record: Rec = (kept as Rec | null) ?? { params, at: new Date().toISOString(), status: 'started', steps: {}, revoked: {} };
const save = (): void => writeFileSync(recordUrl, `${JSON.stringify(record, null, 2)}\n`);
if (!kept) writeFileSync(recordUrl, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });

const nonceNow = async (): Promise<number> => Number(await pub.getTransactionCount({ address: issuer.address, blockTag: 'pending' }));
/** Sends a signed step's bytes (again, if carrying on) and waits for its receipt; they land once at most, by their nonce. */
const land = async (name: string) => {
  const t = record.steps[name]!;
  // a node that has them answers "known"; one that mined them, "nonce too low"
  try { await wallet.sendRawTransaction({ serializedTransaction: t.raw }); } catch (e) { if (!/known|nonce too low|already/i.test(String((e as Error).message))) throw e; }
  const r = await pub.waitForTransactionReceipt({ hash: t.hash, timeout: 90_000 }).catch(async (e) => {
    if (await nonceNow() > t.nonce) throw new Error(`${name}: nonce ${t.nonce} was used by another transaction than ${t.hash}, or it is still waiting: stop and look at the issuer's transactions`);
    throw e;
  });
  if (r.status !== 'success') {
    // a revoke that reverted took nothing (its balance changed after it was read): it is forgotten, and read afresh
    if (name.startsWith('revoke ') && !record.steps.issue) {
      (record.reverted ??= []).push(t.hash); delete record.steps[name]; delete record.revoked[name]; save();
      throw new Error(`${name} reverted (${t.hash}), taking nothing: is the meter stopped? run again to read the balance afresh`);
    }
    throw new Error(`${name} reverted (${t.hash}): look at why before anything else; the record keeps it`);
  }
  t.block = Number(r.blockNumber);
  save();
  console.log(`${name} → block ${r.blockNumber}`);
  return r;
};
const unlanded = (): string[] => Object.keys(record.steps).filter((k) => record.steps[k]!.block === undefined).sort((x, y) => record.steps[x]!.nonce - record.steps[y]!.nonce);
// carrying on: whatever was signed lands first, in nonce order, before anything new is signed with a later nonce
for (const name of unlanded()) await land(name);

/** Runs one step: signs it once (saved before it is sent), then lands it. */
const step = async (name: string, to: Address | null, data: Hex, gas: bigint) => {
  const t = record.steps[name];
  if (t?.block !== undefined) return pub.getTransactionReceipt({ hash: t.hash });
  if (!t) {
    if (unlanded().length) throw new Error(`${unlanded().join(', ')} signed but not landed: run again`);
    // the next nonce is this run's: every earlier step is mined, and nothing else sends from the issuer key
    const nonce = await nonceNow();
    const latest = Number(await pub.getTransactionCount({ address: issuer.address, blockTag: 'latest' }));
    if (nonce !== latest) throw new Error(`the issuer has a transaction waiting (nonce ${latest}…${nonce - 1}): let it land, run again`);
    const raw = await issuer.signTransaction({ chainId: 6290369, type: 'legacy', nonce, gas, gasPrice: 0n, data, ...(to ? { to } : {}) });
    record.steps[name] = { raw, hash: keccak256(raw), nonce };
    save();
  }
  return land(name);
};

const deployed = await step('deploy', null, encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: ['Pilot Credits', 'PLT', issuer.address, guardian, meter, meterCap, maxIssue, changeDelay] }), 6_000_000n);
if (!deployed.contractAddress) throw new Error('the deploy has no contract address');
const v2 = deployed.contractAddress;
if (!record.address) { record.address = v2; record.status = 'deployed'; save(); console.log(`AgencyCreditsV2 at ${v2}`); }
const call = (abi: Abi, functionName: string, args: unknown[]): Hex => encodeFunctionData({ abi, functionName, args } as never);
const v2Read = (functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: v2, abi: artifact.abi, functionName, args } as never) as Promise<unknown>;

await step('createAgency', v2, call(artifact.abi, 'createAgency', [agency, admin, label]), 500_000n);
// taken back on v1 first, each balance read just before signing: what was spent meanwhile is never issued again. The
// amount is fixed in each signed revoke. An account takes another revoke step while it still holds credits (one moved
// in meanwhile), and none once the issue is signed: from then on v1 is only read
const v1Left = async (): Promise<bigint> => { const [, , i, c, r] = await v1Read('agencies', [agency]) as [string, string, bigint, bigint, bigint]; return i - c - r; };
if (!record.steps.issue) {
  for (const a of v1Accounts) {
    for (let k = 1; ; k++) {
      const name = k === 1 ? `revoke v1 ${a}` : `revoke v1 ${a} #${k}`;
      if (!record.steps[name]) {
        // never signed: whatever amount an earlier run noted for it took nothing, and is read afresh
        delete record.revoked[name];
        const now = await v1Read('balanceOf', [a]) as bigint;
        if (now === 0n) { save(); break; }
        record.revoked[name] = now.toString();
        save();
      }
      await step(name, v1, call(V1_ABI as Abi, 'revoke', [agency, a, BigInt(record.revoked[name]!), `migrated to AgencyCreditsV2 ${v2}`]), 500_000n);
    }
  }
  const left = await v1Left();
  if (left !== 0n) throw new Error(`v1 still holds ${left} credits of ${name} after the revokes: one moved meanwhile, or an account is not in V1_ACCOUNTS; stop what moves them, run again`);
}
const moved = Object.values(record.revoked).reduce((n, v) => n + BigInt(v), 0n);
record.moved = moved.toString();
save();
if (moved > 0n) {
  // v2 holds nothing before its one issue (a second one is refused by its saved nonce, and by this)
  if (!record.steps.issue && await v2Read('totalSupply') !== 0n) throw new Error('v2 already holds credits before its issue: stop and look');
  await step('issue', v2, call(artifact.abi, 'issue', [agency, admin, moved, `migrated from AgencyCredits v1 ${v1}`]), 500_000n);
}
// the books, read back: nothing of the agency left on v1, exactly what moved on v2
const left = await v1Left();
const v2Supply = await v2Read('totalSupply') as bigint;
if (left !== 0n || v2Supply !== moved) throw new Error(`the books do not close: v1 still holds ${left}, v2 supply ${v2Supply} for ${moved} moved`);
record.status = 'done';
save();
console.log(`moved ${moved} credits; recorded deployments/6290369-credits-v2.json`);
