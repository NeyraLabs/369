/**
 * Earned Voice: replaces VoiceMinter v1 with VoiceMinterV2 on DRIVE 369 Network (design doc "Earned Voice"). Run after
 * `npx hardhat build`, with the DAO's admin key (the board's governance and Voice's admin):
 *
 *   DRIVE369_RPC=http://<rpc-host>:8548 DRIVE369_JWT_FILE=… ADMIN_KEY_FILE=<key-file> \
 *     npx tsx scripts/switch-voice-minter-v2.ts
 *
 * Order (each step read back before the next):
 *   0. freeze v1: the board's rewards off (it returns deposits itself meanwhile) and Voice drops v1's roles, so
 *      nothing v1 does can slip between the snapshot and the switch (a join or a mirror sent to v1 now fails and is
 *      sent again to v2 once the gateway points there);
 *   1. deploy v2 with v1's budgets and amounts (the welcome becomes 3.69, the ladder 6.9 and 9.69);
 *   2. import every account v1 knows (from its Joined and Mirrored events): mirrored stake, debt, joined; then seal;
 *   3. Voice lists v2 as minter and burner; v2 points at the board; the board's rewards point at v2;
 *   4. the board's review deposit becomes 9.69 Voice (the rest of its parameters unchanged).
 * The gateway is pointed at v2 by fleet/dao-drive369-golive.sh switch-v2, which stops it first and runs this.
 * Resumable: the record keeps the stage reached (frozen, deployed, imported, switched, done).
 * Records `minterV2` in deployments/6290369-dao.json. Rehearse with REHEARSE=1 REHEARSE_RECORD=<the rehearsal's record>.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, getAddress, http, parseAbiItem, parseEther, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadShanghaiArtifact } from './lib/shanghai.ts';
import { envFlag } from './lib/envFlag.ts';

const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
const rehearse = envFlag('REHEARSE');
const recordPath = rehearse ? need('REHEARSE_RECORD') : new URL('../deployments/6290369-dao.json', import.meta.url).pathname;
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, { address: Address; block: number } | unknown>;
const progress = (record.minterV2 ?? {}) as { address?: Address; stage?: string };
if (progress.stage === 'done') throw new Error('the switch to minterV2 is done');
const stages = ['frozen', 'deployed', 'imported', 'switched', 'done'];
const reached = (st: string): boolean => stages.indexOf(progress.stage ?? '') >= stages.indexOf(st);
const mark = (stage: string, extra: Record<string, unknown> = {}): void => {
  Object.assign(progress, extra, { stage });
  record.minterV2 = progress;
  writeFileSync(recordPath, `${JSON.stringify(record, null, 1)}\n`);
};
const at = (k: string): Address => getAddress((record[k] as { address: Address }).address);
const voiceAddr = at('voice'), v1 = at('minter'), boardAddr = at('board');
const v1Block = BigInt((record.minter as { block: number }).block);

const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const admin = privateKeyToAccount(file(need('ADMIN_KEY_FILE')) as Hex);
const chain = defineChain({ id: rehearse ? 31337 : 6290369, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account: admin, chain, transport });
if (Number(await pub.getChainId()) !== chain.id) throw new Error('wrong chain');

type Artifact = { abi: Abi; bytecode: Hex; deployedBytecode: Hex };
// the chain is Shanghai: the shared guard refuses a build for a later EVM before anything is sent
const art = (p: string): Artifact => loadShanghaiArtifact(p);
const v2Art = art('governance/VoiceMinterV2.sol/VoiceMinterV2.json');
const v1Art = art('governance/VoiceMinter.sol/VoiceMinter.json');
const voiceArt = art('governance/Voice369.sol/Voice369.json');
const boardArt = art('economy/KernelBoardV4.sol/KernelBoardV4.json');
const read = (to: Address, abi: Abi, fn: string, args: readonly unknown[] = []): Promise<unknown> => pub.readContract({ address: to, abi, functionName: fn as never, args: args as never });
const send = async (to: Address, abi: Abi, fn: string, args: readonly unknown[]): Promise<void> => {
  const hash = await wallet.writeContract({ address: to, abi, functionName: fn as never, args: args as never });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (r.status !== 'success') throw new Error(`${fn} failed (${hash})`);
  console.log(`  ${fn} ok`);
};

// ── 0. freeze v1, then read what it knows ──
if (!reached('frozen')) {
  await send(boardAddr, boardArt.abi, 'setRewards', ['0x0000000000000000000000000000000000000000']);
  await send(voiceAddr, voiceArt.abi, 'setRoles', [v1, false, false]);
  mark('frozen');
}
// ──────────────────────────────────────────────────────────────────────────────────────────
const steward = getAddress(await read(boardAddr, boardArt.abi, 'steward') as string);
const mirrorer = getAddress(await read(v1, v1Art.abi, 'mirrorer') as string);
const budget = await read(v1, v1Art.abi, 'joinBudget') as bigint;
const [voteReward, dailyPerAccount, dailyNetwork, adoptedReward, adoptedBudget, mirrorCap] = await Promise.all(
  ['voteReward', 'dailyPerAccount', 'dailyNetwork', 'adoptedReward', 'adoptedBudget', 'mirrorCap'].map((f) => read(v1, v1Art.abi, f)),
) as bigint[];
const lastBase = await read(v1, v1Art.abi, 'lastBaseBlock') as bigint;
const head = await pub.getBlockNumber();
const accounts = new Set<Address>();
for (const ev of ['event Joined(address indexed account, uint256 amount)', 'event Mirrored(address indexed account, uint256 weight, uint64 baseBlock)']) {
  for (let from = v1Block; from <= head; from += 10_000n) {
    const logs = await pub.getLogs({ address: v1, event: parseAbiItem(ev) as never, fromBlock: from, toBlock: from + 9_999n > head ? head : from + 9_999n });
    for (const l of logs as unknown as { args: { account: Address } }[]) accounts.add(getAddress(l.args.account));
  }
}
const rows = await Promise.all([...accounts].map(async (a) => ({
  a, mirrored: await read(v1, v1Art.abi, 'mirrored', [a]) as bigint, debt: await read(v1, v1Art.abi, 'debt', [a]) as bigint, joined: await read(v1, v1Art.abi, 'joined', [a]) as boolean,
})));
console.log(`v1 ${v1}: ${rows.length} accounts (${rows.filter((r) => r.joined).length} joined), budget ${budget}, last Base block ${lastBase}; steward ${steward}, mirrorer ${mirrorer}`);

// ── 1. deploy v2 with v1's budgets ──────────────────────────────────────────────────────────────────────────
let v2: Address;
if (!reached('deployed')) {
  const hash = await wallet.deployContract({ abi: v2Art.abi, bytecode: v2Art.bytecode, args: [voiceAddr, admin.address, steward, mirrorer, budget] as never });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error('v2 deploy failed');
  v2 = getAddress(receipt.contractAddress);
  mark('deployed', { address: v2, tx: hash, block: Number(receipt.blockNumber), at: new Date().toISOString() });
  console.log(`VoiceMinterV2 at ${v2} (block ${receipt.blockNumber})`);
  await send(v2, v2Art.abi, 'setBudgets', [budget, adoptedBudget, mirrorCap, dailyNetwork, parseEther('369000')]);
  await send(v2, v2Art.abi, 'setAmounts', [parseEther('3.69'), parseEther('6.9'), parseEther('9.69'), voteReward, dailyPerAccount, adoptedReward]);
} else v2 = getAddress(progress.address!);

// ── 2. import, then seal ──────────────────────────────────────────────────────────────────────────────────────
if (!reached('imported')) {
  if (!(await read(v2, v2Art.abi, 'importSealed'))) {
    for (let i = 0; i < rows.length; i += 50) {
      const part = rows.slice(i, i + 50);
      await send(v2, v2Art.abi, 'importFromV1', [part.map((r) => r.a), part.map((r) => r.mirrored), part.map((r) => r.debt), part.map((r) => r.joined), lastBase]);
    }
    await send(v2, v2Art.abi, 'sealImport', []);
  }
  mark('imported');
}

// ── 3–4. switch ───────────────────────────────────────────────────────────────────────────────────────────────
if (!reached('switched')) {
  await send(voiceAddr, voiceArt.abi, 'setRoles', [v2, true, true]);
  await send(v2, v2Art.abi, 'setRoles', [mirrorer, boardAddr, steward]);
  await send(boardAddr, boardArt.abi, 'setRewards', [v2]);
  const periods = await Promise.all([0, 1, 2].map((i) => read(boardAddr, boardArt.abi, 'periods', [i]))) as number[];
  const quorums = await Promise.all([0, 1, 2].map((i) => read(boardAddr, boardArt.abi, 'quorums', [i]))) as number[];
  const [reviewWindow, cooldown, bps] = await Promise.all([read(boardAddr, boardArt.abi, 'reviewWindow'), read(boardAddr, boardArt.abi, 'cooldown'), read(boardAddr, boardArt.abi, 'voiceQuorumBps')]) as [number, number, number];
  await send(boardAddr, boardArt.abi, 'setParams', [periods, quorums, reviewWindow, cooldown, parseEther('9.69'), bps]);
  mark('switched');
}

// ── read back ─────────────────────────────────────────────────────────────────────────────────────────────────
const checks: [string, unknown, unknown][] = [
  ['v2 can mint', await read(voiceAddr, voiceArt.abi, 'isMinter', [v2]), true],
  ['v2 can burn', await read(voiceAddr, voiceArt.abi, 'isBurner', [v2]), true],
  ['v1 cannot mint', await read(voiceAddr, voiceArt.abi, 'isMinter', [v1]), false],
  ['v1 cannot burn', await read(voiceAddr, voiceArt.abi, 'isBurner', [v1]), false],
  ['board rewards v2', getAddress(await read(boardAddr, boardArt.abi, 'rewards') as string), v2],
  ['board deposit 9.69', await read(boardAddr, boardArt.abi, 'reviewDeposit'), parseEther('9.69')],
  ['v2 board', getAddress(await read(v2, v2Art.abi, 'board') as string), boardAddr],
  ['v2 mirrorer', getAddress(await read(v2, v2Art.abi, 'mirrorer') as string), mirrorer],
  ['v2 steward', getAddress(await read(v2, v2Art.abi, 'steward') as string), steward],
  ['import sealed', await read(v2, v2Art.abi, 'importSealed'), true],
  ['last Base block', await read(v2, v2Art.abi, 'lastBaseBlock'), lastBase],
  ['welcome 3.69', await read(v2, v2Art.abi, 'welcome'), parseEther('3.69')],
  ['adopted budget kept', await read(v2, v2Art.abi, 'adoptedBudget'), adoptedBudget],
  ...await Promise.all(rows.map(async (r): Promise<[string, unknown, unknown]> => [`mirrored ${r.a.slice(0, 8)}`, await read(v2, v2Art.abi, 'mirrored', [r.a]), r.mirrored])),
  ...await Promise.all(rows.map(async (r): Promise<[string, unknown, unknown]> => [`debt ${r.a.slice(0, 8)}`, await read(v2, v2Art.abi, 'debt', [r.a]), r.debt])),
  ...await Promise.all(rows.map(async (r): Promise<[string, unknown, unknown]> => [`joined ${r.a.slice(0, 8)}`, ((await read(v2, v2Art.abi, 'members', [r.a])) as readonly unknown[])[0], r.joined])),
];
let failed = 0;
for (const [name, got, want] of checks) { const ok = got === want; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${String(got)} != ${String(want)}`}`); }
console.log(`recorded minterV2 in ${recordPath.split('/').pop()}; point the gateway, fleet/dao.ts and the app at ${v2}`);
if (failed) process.exit(1);
mark('done');
