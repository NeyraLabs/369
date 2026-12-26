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

/** `since`: the chain's height when the step was signed, so whatever used its nonce can be found. */
export type Sent = { raw: Hex; hash: Hex; nonce: number; from: Address; since?: number; block?: number };
/**
 * `reverted`: steps the chain mined and refused. `replaced`: steps whose nonce another mined transaction used (`by`).
 * Neither changed anything, their nonce is spent, and so they can never land any more.
 */
export type StepRecord = { steps: Record<string, Sent>; reverted?: (Sent & { name: string })[]; replaced?: (Sent & { name: string; by: Hex })[] };

/** Whether an error reads as the contract refusing the call, rather than a node that could not be reached. Used for what is said and retried, never to decide that a signed step is void. */
export const isRevert = (e: unknown): boolean => {
  for (let x = e as { name?: string; message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) {
    if (x.name === 'ExecutionRevertedError' || /execution reverted|reverted with/i.test(x.message ?? '')) return true;
  }
  return false;
};

/**
 * Runs named steps once each. `save` writes the whole record; the steps live in `rec.steps`. Nothing else may send from
 * a pack's keys while it runs: a step is signed with the signer's next nonce only when every earlier one has landed.
 */
export function stepper(pub: PublicClient, send: (raw: Hex) => Promise<unknown>, rec: StepRecord, save: () => void) {
  const nonceOf = async (who: Address, tag: 'pending' | 'latest') => Number(await pub.getTransactionCount({ address: who, blockTag: tag }));
  /**
   * The mined transaction that used a step's nonce, found in the blocks since it was signed; null if there is none yet.
   * Only this settles that a step can never land: a nonce count and a missing receipt may come from two different nodes.
   */
  const usedBy = async (t: Sent): Promise<Hex | null> => {
    if (t.since === undefined) return null;
    const head = Number(await pub.getBlockNumber({ cacheTime: 0 }));
    for (let from = t.since; from <= head; from += 20) {
      const blocks = await Promise.all(Array.from({ length: Math.min(20, head - from + 1) }, (_, i) => pub.getBlock({ blockNumber: BigInt(from + i), includeTransactions: true })));
      for (const b of blocks) for (const x of b.transactions) if (x.from.toLowerCase() === t.from.toLowerCase() && x.nonce === t.nonce) return x.hash;
    }
    return null;
  };
  const land = async (name: string): Promise<TransactionReceipt> => {
    const t = rec.steps[name]!;
    // a node that has the bytes answers "known"; one that mined them, "nonce too low"
    try { await send(t.raw); } catch (e) { if (!/known|nonce too low|already/i.test(String((e as Error).message))) throw e; }
    let r = await pub.waitForTransactionReceipt({ hash: t.hash, timeout: 90_000 }).catch((e: Error) => e);
    // viem also answers with the receipt of a transaction that took this one's nonce: that is not this step
    if (r instanceof Error || r.transactionHash.toLowerCase() !== t.hash.toLowerCase()) {
      const by = await usedBy(t);
      if (!by) throw r instanceof Error && await nonceOf(t.from, 'pending') <= t.nonce ? r : new Error(`${name} (${t.hash}) is not mined, and its nonce ${t.nonce} of ${t.from} looks used or waiting: run again in a minute; if this stays, look at what that account sent`);
      if (by.toLowerCase() !== t.hash.toLowerCase()) {
        (rec.replaced ??= []).push({ ...t, name, by });
        delete rec.steps[name];
        save();
        throw new Error(`${name} never ran: another transaction of ${t.from}, ${by}, used its nonce ${t.nonce}. Find out who sent it: if it was not you, the key is copied. Then run the stage again: it signs the step afresh if it is still needed`);
      }
      r = await pub.getTransactionReceipt({ hash: t.hash });
    }
    if (r.status !== 'success') {
      // mined and refused (a time window that passed while it waited, say): it changed nothing and its nonce is spent, so
      // the same bytes can never land. Only then may the step be signed afresh, by the next run and if still needed
      (rec.reverted ??= []).push({ ...t, name, block: Number(r.blockNumber) });
      delete rec.steps[name];
      save();
      throw new Error(`${name} reverted in block ${r.blockNumber} (${t.hash}) and changed nothing. Look at why; then run the stage again: it signs the step afresh if it is still needed`);
    }
    t.block = Number(r.blockNumber);
    save();
    console.log(`  ${name} → block ${r.blockNumber}`);
    return r;
  };
  const unlanded = (by?: Address): string[] => Object.keys(rec.steps).filter((k) => rec.steps[k]!.block === undefined && (!by || rec.steps[k]!.from.toLowerCase() === by.toLowerCase()));
  return {
    /** Lands whatever an earlier run signed and did not see land, before anything new is signed (`only`: one signer's). */
    async resume(only?: Address): Promise<void> {
      for (const name of unlanded(only).sort((x, y) => rec.steps[x]!.nonce - rec.steps[y]!.nonce)) await land(name);
    },
    done: (name: string): boolean => rec.steps[name]?.block !== undefined,
    /** Signs (once, saved before it is sent) and lands one step. `to` null deploys. */
    async step(name: string, signer: PrivateKeyAccount, to: Address | null, data: Hex, gas: bigint): Promise<TransactionReceipt> {
      const t = rec.steps[name];
      if (t?.block !== undefined) return pub.getTransactionReceipt({ hash: t.hash });
      if (!t) {
        if (unlanded(signer.address).length) throw new Error(`${unlanded(signer.address).join(', ')} signed but not landed: run again`);
        // read before the nonces, less a margin: a node behind the others may give the nonce, and another the height
        const since = Math.max(0, Number(await pub.getBlockNumber({ cacheTime: 0 })) - 1_000);
        const nonce = await nonceOf(signer.address, 'pending');
        if (nonce !== await nonceOf(signer.address, 'latest')) throw new Error(`${signer.address} has a transaction waiting: let it land, run again`);
        // a node behind the others can answer with a nonce that a step of this record has already used
        const used = [...Object.values(rec.steps), ...(rec.reverted ?? []), ...(rec.replaced ?? [])].filter((x) => x.from.toLowerCase() === signer.address.toLowerCase()).map((x) => x.nonce);
        if (used.some((n) => n >= nonce)) throw new Error(`the node answers nonce ${nonce} for ${signer.address}, which this record has already used: the node is behind, run again in a minute`);
        // simulated first: a step that would revert (too early, wrong key) is never signed, so its nonce is never spent
        await pub.call({ account: signer.address, data, gas, ...(to ? { to } : {}) }).catch((e: Error) => {
          throw new Error(`${name} ${isRevert(e) ? 'would revert' : 'could not be simulated'}, nothing was signed: ${(e as { shortMessage?: string }).shortMessage ?? e.message}`);
        });
        // the network takes no gas price; a local rehearsal chain is started with base fee zero as well
        const raw = await signer.signTransaction({ chainId: CHAIN_ID, type: 'legacy', nonce, gas, gasPrice: 0n, data, ...(to ? { to } : {}) });
        rec.steps[name] = { raw, hash: keccak256(raw), nonce, from: signer.address, since };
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
