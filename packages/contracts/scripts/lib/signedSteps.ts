/**
 * The machinery the owner-run packs for DRIVE 369 Network share (deploy-credits-v3-drive369.ts, switch-dao-v3.ts):
 * connecting to the chain (or a local rehearsal chain), reading keys from files, loading artifacts through the shared
 * Shanghai opcode guard, and running each step exactly once. Each step is signed and saved in the pack's record before it is sent; a
 * run that stops anywhere (a crash, a lost answer) carries on by sending the very same signed bytes again, whose nonce
 * lets them land at most once (the pattern of deploy-credits-v2-drive369.ts).
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, http, isAddress, keccak256, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import { loadShanghaiArtifact, type Artifact } from './shanghai.ts';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { envFlag } from './envFlag.ts';

export const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
export const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
export const address = (k: string): Address => { const v = need(k); if (!isAddress(v)) throw new Error(`${k} must be an address`); return v; };
export const addressList = (k: string): Address[] => {
  const list = [...new Set(need(k).split(',').map((a) => a.trim().toLowerCase()).filter(Boolean))];
  if (!list.length || !list.every((a) => isAddress(a))) throw new Error(`${k} must be a comma list of addresses`);
  return list as Address[];
};
export const keyFrom = (k: string): PrivateKeyAccount => {
  const key = file(need(k));
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${k} must hold one 0x-prefixed 32-byte hex key`);
  return privateKeyToAccount(key as Hex);
};

/** REHEARSE=1: a local chain (31337, `npx hardhat node --network drive369Local`) and a record outside the repository. */
export const rehearse = envFlag('REHEARSE');
export const CHAIN_ID = rehearse ? 31337 : 6290369;

export type { Artifact } from './shanghai.ts';
/**
 * Loads `artifacts/contracts/<path>` through the shared opcode guard (scripts/lib/shanghai.ts): it refuses an artifact
 * compiled for an EVM later than Shanghai, or whose executable code holds a post-Shanghai opcode, before anything is
 * sent. Every artifact a pack reads goes through it, deployed or only called.
 */
export const artifact = (p: string): Artifact => loadShanghaiArtifact(p);

export function connect(): { pub: PublicClient; send: (raw: Hex) => Promise<unknown> } {
  const rpc = need('DRIVE369_RPC');
  const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
  const chain = defineChain({ id: CHAIN_ID, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
  const pub = createPublicClient({ chain, transport }) as PublicClient;
  const wallet = createWalletClient({ chain, transport });
  return { pub, send: (raw) => wallet.sendRawTransaction({ serializedTransaction: raw }) };
}

export async function assertChain(pub: PublicClient): Promise<void> {
  if (Number(await pub.getChainId()) !== CHAIN_ID) throw new Error(rehearse ? 'REHEARSE needs a local chain (31337)' : 'not DRIVE 369 Network');
}

export type Sent = { raw: Hex; hash: Hex; nonce: number; from: Address; block?: number };
export type StepRecord = { steps: Record<string, Sent> };

/**
 * Runs named steps once each. `save` writes the whole record; the steps live in `rec.steps`. Nothing else may send from
 * a pack's keys while it runs: a step is signed with the signer's next nonce only when every earlier one has landed.
 */
export function stepper(pub: PublicClient, send: (raw: Hex) => Promise<unknown>, rec: StepRecord, save: () => void) {
  const nonceOf = async (who: Address, tag: 'pending' | 'latest') => Number(await pub.getTransactionCount({ address: who, blockTag: tag }));
  const land = async (name: string): Promise<TransactionReceipt> => {
    const t = rec.steps[name]!;
    // a node that has the bytes answers "known"; one that mined them, "nonce too low"
    try { await send(t.raw); } catch (e) { if (!/known|nonce too low|already/i.test(String((e as Error).message))) throw e; }
    const r = await pub.waitForTransactionReceipt({ hash: t.hash, timeout: 90_000 }).catch(async (e) => {
      if (await nonceOf(t.from, 'pending') > t.nonce) throw new Error(`${name}: nonce ${t.nonce} of ${t.from} was used by another transaction than ${t.hash}, or it is still waiting: stop and look`);
      throw e;
    });
    if (r.status !== 'success') throw new Error(`${name} reverted (${t.hash}): look at why before anything else; the record keeps it (delete the step from the record to sign it afresh)`);
    t.block = Number(r.blockNumber);
    save();
    console.log(`  ${name} → block ${r.blockNumber}`);
    return r;
  };
  const unlanded = (): string[] => Object.keys(rec.steps).filter((k) => rec.steps[k]!.block === undefined);
  return {
    /** Lands whatever an earlier run signed and did not see land, before anything new is signed. */
    async resume(): Promise<void> {
      for (const name of unlanded().sort((x, y) => rec.steps[x]!.nonce - rec.steps[y]!.nonce)) await land(name);
    },
    done: (name: string): boolean => rec.steps[name]?.block !== undefined,
    /** Signs (once, saved before it is sent) and lands one step. `to` null deploys. */
    async step(name: string, signer: PrivateKeyAccount, to: Address | null, data: Hex, gas: bigint): Promise<TransactionReceipt> {
      const t = rec.steps[name];
      if (t?.block !== undefined) return pub.getTransactionReceipt({ hash: t.hash });
      if (!t) {
        if (unlanded().length) throw new Error(`${unlanded().join(', ')} signed but not landed: run again`);
        const nonce = await nonceOf(signer.address, 'pending');
        if (nonce !== await nonceOf(signer.address, 'latest')) throw new Error(`${signer.address} has a transaction waiting: let it land, run again`);
        // simulated first: a step that would revert (too early, wrong key) is never signed, so its nonce is never spent
        await pub.call({ account: signer.address, data, gas, ...(to ? { to } : {}) }).catch((e: Error) => {
          throw new Error(`${name} would revert, nothing was signed: ${(e as { shortMessage?: string }).shortMessage ?? e.message}`);
        });
        // the network takes no gas price; a local rehearsal chain is started with base fee zero as well
        const raw = await signer.signTransaction({ chainId: CHAIN_ID, type: 'legacy', nonce, gas, gasPrice: 0n, data, ...(to ? { to } : {}) });
        rec.steps[name] = { raw, hash: keccak256(raw), nonce, from: signer.address };
        save();
      }
      return land(name);
    },
  };
}

/** Writes a record as the packs do (one space indent, newline at the end). */
export const writeRecord = (path: string, rec: unknown): void => {
  // whole or not at all: a write cut short must not leave a record that cannot be read
  writeFileSync(`${path}.tmp`, `${JSON.stringify(rec, null, 1)}\n`);
  renameSync(`${path}.tmp`, path);
};

/** Prints named checks; returns how many failed. */
export function report(checks: [string, unknown, unknown][]): number {
  let failed = 0;
  for (const [name, got, want] of checks) {
    const norm = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : v);
    const ok = norm(got) === norm(want);
    if (!ok) failed++;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${String(got)} != ${String(want)}`}`);
  }
  return failed;
}
