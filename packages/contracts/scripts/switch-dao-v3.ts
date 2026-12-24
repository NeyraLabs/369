/**
 * The DAO on DRIVE 369 Network moves to VoiceMinterV3 + KernelBoardV6 and its admin moves to a
 * TimelockController (72 h) owned by a Safe (pre-audit items 11 and 14: CN1, F4-L1, F4-02, C6, CN4, mirrorer apart from the gateway). Owner-run,
 * after `npx hardhat build`, in stages (modeled on switch-voice-minter-v2.ts and switch-board-v5.ts; every step is
 * signed and recorded before it is sent, and simulated before it is signed, so a run that stops carries on with the
 * same bytes and a step that would revert is never signed). Runbook: docs/ops/DAO-ADMIN-V3.md.
 *
 * Common environment: DRIVE369_RPC, DRIVE369_JWT_FILE,
 *   SAFE=0x…  SAFE_SIGNERS=0x…[,0x…]  [SAFE_THRESHOLD=1]   the Safe that schedules admin calls; the pack refuses to run
 *                                                        without signers, or if the Safe's owners and threshold differ
 *   TIMELOCK=0x…   the DAO's TimelockController, a RegistryTimelock (fixed 72 h, the Safe its only proposer and
 *                  executor): one timelock contract type, and ideally one timelock, for all the DAO's contracts on this
 *                  network. Nothing is picked silently: either SAFE and TIMELOCK are given, or --use-registry-timelock
 *                  takes both from the registry pack's record (deployments/6290369-registry-v3.json); the pack prints
 *                  which it uses and where each came from. STAGE=timelock makes one only if there is none.
 *
 *   STAGE=check                     read-only: the Safe, the timelock, the live board's proposals, the live minter's
 *                                   mirrorer (is it still the gateway's key?), what the switch would carry
 *   ADMIN_KEY_FILE=… STAGE=timelock deploys a RegistryTimelock (72 h, proposer and executor the Safe, every Safe
 *                                   signer a canceller, nobody its admin but itself, all in its constructor); prints
 *                                   TIMELOCK
 *   ADMIN_KEY_FILE=… STAGE=switch MIRRORER=0x… [JOIN_RELAYER=0x… | OPEN_JOIN=1] [JOINS_PER_DAY=369]
 *     [MIRROR_TOTAL_CAP=3690000 MIRROR_DAILY_CAP=369000 (whole Voice)] [ALLOW_RETURNED=1]
 *                                   with the gateway stopped (fleet/dao-drive369-golive.sh dao-v3):
 *                                   0. refuses while any v5 proposal is in review, with the steward or voting, or was
 *                                      returned less than 7 days ago (it could still be appealed); claims v5's
 *                                      unclaimed adoption rewards while v5 can still pay them;
 *                                   1. freezes v2: the board's rewards off, Voice drops v2's roles;
 *                                   2. deploys v3 (mirrorer = MIRRORER, never the gateway's key) with v2's budgets and
 *                                      amounts, imports every account found in Voice, join, mirror and hold events, then seals;
 *                                   3. deploys v6 with v5's settings and nodes; Voice lists v3 and v6, drops v5;
 *                                   4. proposes the timelock as admin of v3, governance of v6 and admin of Voice369;
 *                                      writes the Safe transaction (timelock.scheduleBatch, then executeBatch 72 h later)
 *   STAGE=verify                    read-only, after the Safe executed: the timelock holds every admin role, nothing is
 *                                   pending, the mirrorer is MIRRORER and not the gateway, the old key holds nothing on
 *                                   v3, v6 and Voice369 (it stays the admin of the retired v2 and v5)
 *
 * Records `dao-v3` in deployments/6290369-dao.json (REHEARSE=1: REHEARSE_RECORD, a copy of that record's shape on the
 * local chain of `npx hardhat node --network drive369Local`; scripts/local/rehearse-dao-v3.ts runs every stage).
 */
import { existsSync, readFileSync } from 'node:fs';
import { encodeDeployData, encodeFunctionData, getAddress, keccak256, parseAbi, parseAbiItem, parseEther, toHex, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { addressList, artifact, assertChain, connect, keyFrom, need, rehearse, report, stepper, writeRecord, type StepRecord } from './lib/signedSteps.ts';
import { importBatches, rowsToImport, type ImportRow } from './lib/importV2.ts';
import { envFlag } from './lib/envFlag.ts';

const MIN_DELAY = 259_200n; // 72 hours
const BOARD_GAS = 15_000_000n; // half a block: KernelBoardV6 needs about 6M and 55,000 more for each node
const stage = need('STAGE');
if (!['check', 'timelock', 'switch', 'verify'].includes(stage)) throw new Error('STAGE must be check, timelock, switch or verify');
const zero: Address = '0x0000000000000000000000000000000000000000';
const optAddress = (k: string): Address | null => {
  const v = process.env[k];
  if (!v) return null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${k} must be an address`);
  return getAddress(v);
};
const wholeVoice = (k: string, d: string): bigint => { const v = process.env[k] ?? d; if (!/^\d{1,12}$/.test(v)) throw new Error(`${k} must be a whole number of Voice`); return parseEther(v); };

// ── the Safe and its signers: the pack refuses to run without them ───────────────────────────────────────────────
const signers = addressList('SAFE_SIGNERS').map((a) => getAddress(a));
const threshold = BigInt(process.env.SAFE_THRESHOLD ?? '1');
if (threshold < 1n || threshold > BigInt(signers.length)) throw new Error(`SAFE_THRESHOLD must be 1…${signers.length} (the number of SAFE_SIGNERS)`);
// one Safe and one timelock for all the DAO's contracts on this network, ideally the registry pack's
// (deploy-registry-v3-drive369.ts, deployments/6290369-registry-v3.json). Never taken silently: the owner either names
// SAFE and TIMELOCK, or asks for the registry's with --use-registry-timelock (USE_REGISTRY_TIMELOCK=1)
const useRegistry = process.argv.includes('--use-registry-timelock') || envFlag('USE_REGISTRY_TIMELOCK');
const registryRecordUrl = new URL('../deployments/6290369-registry-v3.json', import.meta.url);
const registryPath = rehearse && process.env.REGISTRY_RECORD ? process.env.REGISTRY_RECORD : registryRecordUrl.pathname;
const fromRegistry = (v: { address?: string } | string | undefined): string | undefined => (typeof v === 'string' ? v : v?.address);
const source: Record<'SAFE' | 'TIMELOCK', string> = { SAFE: 'SAFE', TIMELOCK: 'TIMELOCK' };
if (useRegistry) {
  if (process.env.SAFE || process.env.TIMELOCK) throw new Error('--use-registry-timelock takes SAFE and TIMELOCK from the registry record: do not also set them');
  if (!existsSync(registryPath)) throw new Error(`--use-registry-timelock: ${registryPath} does not exist (the registry pack has not run): name SAFE (and TIMELOCK) instead`);
  const reg = JSON.parse(readFileSync(registryPath, 'utf8')) as { safe?: { address?: string } | string; timelock?: { address?: string } | string };
  const [rs, rt] = [fromRegistry(reg.safe), fromRegistry(reg.timelock)];
  if (!rs || !rt) throw new Error(`--use-registry-timelock: ${registryPath} names no Safe and timelock`);
  process.env.SAFE = rs; process.env.TIMELOCK = rt;
  source.SAFE = source.TIMELOCK = `the registry record ${registryPath}`;
} else if (!process.env.SAFE) {
  throw new Error('SAFE is required: name the Safe (and TIMELOCK), or pass --use-registry-timelock to use the registry pack\'s Safe and timelock');
}
const safe = getAddress(need('SAFE'));
console.log(`Safe ${safe} (from ${source.SAFE})${process.env.TIMELOCK ? `, timelock ${getAddress(process.env.TIMELOCK)} (from ${source.TIMELOCK})` : ', TIMELOCK not given (this pack\'s own record names it once STAGE=timelock ran)'}`);

const recordPath = rehearse ? need('REHEARSE_RECORD') : new URL('../deployments/6290369-dao.json', import.meta.url).pathname;
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
type V3Rec = StepRecord & {
  stage?: string; timelock?: Address; minter?: Address; board?: Address; safeTx?: Record<string, unknown>; imported?: number;
  /** The accounts imported, fixed the first time they are read: a run that carries on imports exactly the same ones. */
  accounts?: Address[];
  /** What the switch set, read back by STAGE=verify: the old key could still change it until the Safe executes. */
  expected?: Record<string, string>;
  /** The block the switch ended at: from here until the Safe executes, the old key must change nothing. */
  proposedBlock?: number;
};
const rec = (record['dao-v3'] ?? { steps: {} }) as V3Rec;
const save = (): void => { record['dao-v3'] = rec; writeRecord(recordPath, record); };
const at = (k: string): Address => getAddress((record[k] as { address: Address }).address);
const voiceAddr = at('voice'), v2 = at('minterV2'), v5 = at('boardV5'), v1 = at('minter');
const admin = getAddress(record.admin as string), gateway = getAddress(record.gateway as string);

const { pub, send } = connect();
await assertChain(pub);
const VOICE = artifact('governance/Voice369.sol/Voice369.json');
const V2 = artifact('governance/VoiceMinterV2.sol/VoiceMinterV2.json');
const V3 = artifact('governance/VoiceMinterV3.sol/VoiceMinterV3.json');
const V5 = artifact('economy/KernelBoardV5.sol/KernelBoardV5.json');
const V6 = artifact('economy/KernelBoardV6.sol/KernelBoardV6.json');
const TL = artifact('governance/RegistryTimelock.sol/RegistryTimelock.json');
const SAFE_ABI = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)']);
const read = (to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: to, abi, functionName, args } as never) as Promise<unknown>;
const addrOf = async (to: Address, abi: Abi, fn: string, args: readonly unknown[] = []) => getAddress(await read(to, abi, fn, args) as string);
const call = (abi: Abi, functionName: string, args: unknown[] = []): Hex => encodeFunctionData({ abi, functionName, args } as never);
const run = stepper(pub, send, rec, save);

/** The Safe's owners and threshold are exactly what the owner said; none of them is a key this pack signs with. */
async function checkSafe(): Promise<number> {
  if ((await pub.getCode({ address: safe }) ?? '0x') === '0x') throw new Error(`SAFE ${safe} has no code on this chain`);
  const owners = (await read(safe, SAFE_ABI as Abi, 'getOwners') as Address[]).map((a) => getAddress(a)).sort();
  const want = [...signers].sort();
  return report([
    ['Safe owners are SAFE_SIGNERS', owners.join(','), want.join(',')],
    ['Safe threshold is SAFE_THRESHOLD', await read(safe, SAFE_ABI as Abi, 'getThreshold'), threshold],
    ['no Safe owner is the DAO admin key', owners.includes(admin), false],
    ['no Safe owner is the gateway key', owners.includes(gateway), false],
  ]);
}

/** The timelock waits 72 h, only the Safe proposes and executes, each signer can cancel, nobody holds its admin role. */
async function checkTimelock(tl: Address): Promise<number> {
  const role = async (fn: string) => await read(tl, TL.abi, fn) as Hex;
  const [P, E, C, A] = await Promise.all(['PROPOSER_ROLE', 'EXECUTOR_ROLE', 'CANCELLER_ROLE', 'DEFAULT_ADMIN_ROLE'].map(role));
  const has = (r: Hex, who: Address) => read(tl, TL.abi, 'hasRole', [r, who]);
  return report([
    ['timelock minDelay ≥ 72 h', (await read(tl, TL.abi, 'getMinDelay') as bigint) >= MIN_DELAY, true],
    ['the Safe proposes', await has(P!, safe), true],
    ['the Safe executes', await has(E!, safe), true],
    ['nobody else executes (open executor off)', await has(E!, zero), false],
    ...await Promise.all(signers.map(async (s): Promise<[string, unknown, unknown]> => [`signer ${s.slice(0, 8)} can cancel`, await has(C!, s), true])),
    ['the DAO admin key holds no timelock role', (await Promise.all([P, E, C, A].map((r) => has(r!, admin)))).some(Boolean), false],
    ['the timelock is its own admin', await has(A!, tl), true],
  ]);
}

const timelockAddr = (): Address => {
  const t = optAddress('TIMELOCK') ?? rec.timelock;
  if (!t) throw new Error('TIMELOCK is required (STAGE=timelock makes one)');
  console.log(`timelock used: ${getAddress(t)} (from ${optAddress('TIMELOCK') ? source.TIMELOCK : 'this pack\'s own record, made by STAGE=timelock'})`);
  return getAddress(t);
};

/**
 * The Base clock for VoiceMinterV3.setBaseClock: a Base block, its Base timestamp and Base's blocks a day, read from
 * Base (BASE_RPC, default Base Sepolia's public RPC, where the mirror reads LockStaking; its chain id must be
 * BASE_CHAIN_ID, default 84532), or given as
 * BASE_CLOCK=<block>:<timestamp>:<blocks a day> (the rehearsal). The rate is measured over the last 100,000 blocks.
 */
async function baseClock(): Promise<[bigint, number, number]> {
  if (process.env.BASE_CLOCK) {
    const m = /^(\d{1,15}):(\d{9,11}):(\d{1,7})$/.exec(process.env.BASE_CLOCK);
    if (!m) throw new Error('BASE_CLOCK must be <block>:<timestamp>:<blocks a day>');
    return [BigInt(m[1]!), Number(m[2]), Number(m[3])];
  }
  const url = process.env.BASE_RPC ?? 'https://sepolia.base.org';
  const block = async (tag: string) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: [tag, false] }), signal: AbortSignal.timeout(20_000) });
    const b = (await r.json() as { result?: { number: Hex; timestamp: Hex } }).result;
    if (!b) throw new Error(`BASE_RPC ${url} gave no block ${tag}`);
    return { n: BigInt(b.number), t: Number(BigInt(b.timestamp)) };
  };
  // the Base the mirror reads (fleet/dao-mirror.ts: Base Sepolia, 84532); another Base would set a clock and a last
  // block the mirror's rounds can never meet
  const want = BigInt(process.env.BASE_CHAIN_ID ?? '84532');
  const idRes = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(20_000) });
  const got = BigInt((await idRes.json() as { result?: Hex }).result ?? '0x0');
  if (got !== want) throw new Error(`BASE_RPC ${url} is chain ${got}, not ${want} (the Base the mirror reads; BASE_CHAIN_ID names another)`);
  const head = await block('latest');
  const back = await block(toHex(head.n - 100_000n));
  const perDay = Math.round(Number(head.n - back.n) * 86_400 / (head.t - back.t));
  console.log(`Base clock from ${url}: block ${head.n} at ${head.t}, ${perDay} blocks a day`);
  return [head.n, head.t, perDay];
}

/** v6's deployment with v5's settings and nodes as they are now. */
async function boardDeploy(rewards: Address, governance: Address, steward: Address) {
  const reviewer = await addrOf(v5, V5.abi, 'reviewer');
  const periods = await Promise.all([0n, 1n, 2n].map((i) => read(v5, V5.abi, 'periods', [i])));
  const quorums = await Promise.all([0n, 1n, 2n].map((i) => read(v5, V5.abi, 'quorums', [i])));
  const [reviewWindow, cooldown, deposit, bps] = await Promise.all(['reviewWindow', 'cooldown', 'reviewDeposit', 'voiceQuorumBps'].map((f) => read(v5, V5.abi, f)));
  const listed = new Set<Address>();
  for (const l of await pub.getLogs({ address: v5, event: parseAbiItem('event NodeSet(address indexed account, bool node)'), fromBlock: BigInt((record.boardV5 as { block: number }).block), toBlock: 'latest' })) listed.add(getAddress(l.args.account!));
  const nodes: Address[] = [];
  for (const n of listed) if (await read(v5, V5.abi, 'isNode', [n])) nodes.push(n);
  return { nodes, reviewer, periods, quorums, reviewWindow, cooldown, deposit, bps, data: encodeDeployData({ abi: V6.abi, bytecode: V6.bytecode, args: [voiceAddr, rewards, governance, steward, reviewer, periods, quorums, reviewWindow, cooldown, deposit, bps, nodes] }) };
}

/** Every proposal on the live board, as the switch sees it. */
async function liveProposals() {
  const n = Number(await read(v5, V5.abi, 'count'));
  const now = BigInt((await pub.getBlock()).timestamp);
  const out: { id: number; status: number; closes: number; settledAt: bigint }[] = [];
  for (let i = 0; i < n; i++) {
    const v = await read(v5, V5.abi, 'get', [BigInt(i)]) as { status: number; closes: number };
    out.push({ id: i, status: Number(v.status), closes: Number(v.closes), settledAt: BigInt(await read(v5, V5.abi, 'settledAt', [BigInt(i)]) as number) });
  }
  // Review 0, Returned 1, Escalated 2, Refused 3, Open 4, Adopted 5, NotAdopted 6, Withdrawn 7
  const blocking = out.filter((p) => p.status === 0 || p.status === 2 || p.status === 4
    || (p.status === 1 && p.settledAt + 7n * 86_400n >= now && !envFlag('ALLOW_RETURNED')));
  return { all: out, blocking };
}

if (stage === 'check') {
  let failed = await checkSafe();
  const tl = optAddress('TIMELOCK') ?? rec.timelock;
  if (tl) failed += await checkTimelock(tl);
  else console.log('  (no TIMELOCK yet: STAGE=timelock makes one)');
  const { all, blocking } = await liveProposals();
  console.log(`board v5 ${v5}: ${all.length} proposals: ${all.map((p) => `#${p.id} status ${p.status}`).join(', ') || 'none'}`);
  console.log(blocking.length ? `  the switch would wait for: ${blocking.map((p) => `#${p.id}`).join(', ')}` : '  nothing on v5 holds the switch');
  const mirrorer = await addrOf(v2, V2.abi, 'mirrorer');
  // read on chain: the live minter's mirrorer should be the mirror unit's own key, not the gateway's
  console.log(`minter v2 ${v2}: mirrorer ${mirrorer} ${mirrorer === gateway ? '— STILL THE GATEWAY KEY' : '(not the gateway key)'}`);
  // before the switch the live minter and board should be the only ones; anything else is found now, not after 72 h
  const holders = await voiceRoleHolders();
  console.log(`Voice369 minters/burners: ${holders.join(', ') || 'none'}`);
  if (!rec.minter) failed += report([['Voice369 minters/burners are v2 and v5 only', holders.join(','), [v2, v5].sort().join(',')]]);
  console.log(`admin of Voice369 ${await addrOf(voiceAddr, VOICE.abi, 'admin')}, of v2 ${await addrOf(v2, V2.abi, 'admin')}, governance of v5 ${await addrOf(v5, V5.abi, 'governance')}`);
  if (failed) process.exit(1);
}

if (stage === 'timelock') {
  const deployer = keyFrom('ADMIN_KEY_FILE');
  if (await checkSafe()) process.exit(1);
  if (optAddress('TIMELOCK')) throw new Error('TIMELOCK is given: that one is used (STAGE=check reads it); no second timelock');
  // the registry's timelock contract (the stricter one): the 72 h, the Safe as only proposer and executor, each signer
  // a canceller on its own key, and no admin but itself are fixed in its constructor, so there is no step to forget
  const r = await run.step('deploy RegistryTimelock', deployer, null, encodeDeployData({ abi: TL.abi, bytecode: TL.bytecode, args: [safe, signers] }), 4_000_000n);
  const tl = rec.timelock ?? getAddress(r.contractAddress!);
  rec.timelock = tl; save();
  if (await checkTimelock(tl)) process.exit(1);
  console.log(`RegistryTimelock at ${tl}: pass TIMELOCK=${tl} from here on`);
}

if (stage === 'switch') {
  const key = keyFrom('ADMIN_KEY_FILE');
  if (getAddress(key.address) !== admin) throw new Error(`ADMIN_KEY_FILE is not the DAO admin ${admin}`);
  const tl = timelockAddr();
  if ((await checkSafe()) + (await checkTimelock(tl))) throw new Error('the Safe or the timelock is not as given: nothing sent');
  const mirrorer = getAddress(need('MIRRORER'));
  // the mirror mints voting weight; the internet-facing gateway's key must never hold that role again
  if (mirrorer === gateway) throw new Error('MIRRORER is the DAO gateway\'s key: use the mirror unit\'s own key (docs/ops/DAO-MIRROR-KEY.md)');
  if (mirrorer === admin || mirrorer === zero) throw new Error('MIRRORER must be the mirror unit\'s own key');
  const openJoin = envFlag('OPEN_JOIN');
  const relayer = openJoin ? zero : (optAddress('JOIN_RELAYER') ?? gateway);
  const joinsPerDay = BigInt(process.env.JOINS_PER_DAY ?? '369');
  if (joinsPerDay < 1n || joinsPerDay > 100_000n) throw new Error('JOINS_PER_DAY must be 1…100000');
  const totalCap = wholeVoice('MIRROR_TOTAL_CAP', '3690000'), dailyCap = wholeVoice('MIRROR_DAILY_CAP', '369000');
  const reached = (s: string) => ['frozen', 'minter', 'imported', 'board', 'wired', 'proposed'].indexOf(rec.stage ?? '') >= ['frozen', 'minter', 'imported', 'board', 'wired', 'proposed'].indexOf(s);
  const mark = (s: string) => { rec.stage = s; save(); };
  if (rec.stage === 'proposed') throw new Error('the switch is done; the Safe executes the handover (record dao-v3.safeTx), then STAGE=verify');

  // a step an earlier run signed and did not see land goes first: nothing new is signed over it. No proposal may be live on
  // v5 then: the step may switch its rewards off or take the Voice roles it returns deposits with
  if (Object.values(rec.steps).some((t) => t.block === undefined) && await read(voiceAddr, VOICE.abi, 'isMinter', [v5])) {
    const { blocking } = await liveProposals();
    if (blocking.length) throw new Error(`v5 proposals became live meanwhile: ${blocking.map((p) => `#${p.id}`).join(', ')}; keep the gateway and the reviewer stopped, wait, run again`);
  }
  await run.resume();

  // ── 0. nothing live on v5; its adoption rewards claimed while it can still pay them ──
  if (!reached('frozen')) {
    const { all, blocking } = await liveProposals();
    if (blocking.length) throw new Error(`v5 proposals still live: ${blocking.map((p) => `#${p.id} (status ${p.status})`).join(', ')}; wait until each vote has closed and returned ones are 7 days old (ALLOW_RETURNED=1 drops returned ones)`);
    // v3 refuses amounts v2 may hold: said here, while nothing is frozen yet (VoiceMinterV3.setAmounts)
    const names = ['welcome', 'step 2', 'step 3', 'voteReward', 'dailyPerAccount', 'adoptedReward'];
    const amounts = await Promise.all([read(v2, V2.abi, 'welcome'), read(v2, V2.abi, 'steps', [0n]), read(v2, V2.abi, 'steps', [1n]), read(v2, V2.abi, 'voteReward'), read(v2, V2.abi, 'dailyPerAccount'), read(v2, V2.abi, 'adoptedReward')]) as bigint[];
    const E = 10n ** 18n;
    const [w, s2, s3, vote, perDay, adoption] = amounts as [bigint, bigint, bigint, bigint, bigint, bigint];
    if (w > 100n * E || s2 > 100n * E || s3 > 100n * E || vote > 100n * E || vote > perDay || vote % 10n ** 15n !== 0n || adoption > 1000n * E) throw new Error(`v3 would refuse v2's amounts (${names.map((n, i) => `${n} ${amounts[i]}`).join(', ')}): set them with v2.setAmounts first; nothing sent`);
    // v6 as it will be deployed (v2 stands in for the minter, not deployed yet): a setting v6 refuses, such as v5 with no
    // reviewer, is found by this dry run
    const steward0 = await addrOf(v5, V5.abi, 'steward');
    await pub.call({ account: key.address, gas: BOARD_GAS, data: (await boardDeploy(v2, key.address, steward0)).data })
      .catch((e: Error) => { throw new Error(`KernelBoardV6 cannot be deployed with v5's settings (is a reviewer set on v5?): nothing sent. ${e.message.split('\n')[0]}`); });
    // a v5 adoption reward is paid by v2 from its adoption budget; v5 marks it paid even when v2 pays 0 (Slither
    // triage 2026-12-20), so the claims run only if the budget covers every one of them
    // only the ones not claimed yet: a run that stopped half way does not count a paid one again
    const adopted: typeof all = [];
    for (const x of all.filter((y) => y.status === 5)) {
      const due = await pub.simulateContract({ account: key.address, address: v5, abi: V5.abi, functionName: 'claimAdopted', args: [BigInt(x.id)] })
        .then(() => true, (e: Error) => { if (/AlreadyRewarded/.test(e.message)) return false; throw e; });
      if (due) adopted.push(x); else console.log(`  v5 #${x.id}: reward already claimed`);
    }
    const [budgetLeft, perReward] = await Promise.all([read(v2, V2.abi, 'adoptedBudget'), read(v2, V2.abi, 'adoptedReward')]) as bigint[];
    if (budgetLeft! < perReward! * BigInt(adopted.length)) throw new Error(`v2's adoption budget ${budgetLeft} does not cover ${adopted.length} v5 claims of ${perReward}: raise it with v2.setBudgets first`);
    for (const p of adopted) await run.step(`v5 claimAdopted #${p.id}`, key, v5, call(V5.abi, 'claimAdopted', [BigInt(p.id)]), 400_000n);
    await run.step('v5 rewards off', key, v5, call(V5.abi, 'setRewards', [zero]), 200_000n);
    await run.step('Voice drops v2', key, voiceAddr, call(VOICE.abi, 'setRoles', [v2, false, false]), 200_000n);
    mark('frozen');
  }

  // ── 1–2. v3 with v2's budgets and amounts, every account imported, sealed ──
  const steward = await addrOf(v5, V5.abi, 'steward');
  const [joinBudget, adoptedBudget, mirrorCap, dailyNetwork, ladderBudget, welcome, step2, step3, voteReward, dailyPerAccount, adoptedReward] = await Promise.all([
    read(v2, V2.abi, 'joinBudget'), read(v2, V2.abi, 'adoptedBudget'), read(v2, V2.abi, 'mirrorCap'), read(v2, V2.abi, 'dailyNetwork'), read(v2, V2.abi, 'ladderBudget'),
    read(v2, V2.abi, 'welcome'), read(v2, V2.abi, 'steps', [0n]), read(v2, V2.abi, 'steps', [1n]), read(v2, V2.abi, 'voteReward'), read(v2, V2.abi, 'dailyPerAccount'), read(v2, V2.abi, 'adoptedReward'),
  ]) as bigint[];
  const deployed = await run.step('deploy VoiceMinterV3', key, null, encodeDeployData({ abi: V3.abi, bytecode: V3.bytecode, args: [voiceAddr, key.address, steward, mirrorer, joinBudget, totalCap, dailyCap, joinsPerDay] }), 6_000_000n);
  const v3 = rec.minter ?? getAddress(deployed.contractAddress!);
  if (!rec.minter) { rec.minter = v3; save(); console.log(`VoiceMinterV3 at ${v3}`); }
  if (!reached('minter')) {
    await run.step('v3 setBudgets', key, v3, call(V3.abi, 'setBudgets', [joinBudget, adoptedBudget, mirrorCap, dailyNetwork, ladderBudget]), 300_000n);
    await run.step('v3 setAmounts', key, v3, call(V3.abi, 'setAmounts', [welcome, step2, step3, voteReward, dailyPerAccount, adoptedReward]), 300_000n);
    await run.step('v3 setJoinRules', key, v3, call(V3.abi, 'setJoinRules', [relayer, joinsPerDay]), 200_000n);
    mark('minter');
  }
  // the caps are the ones given now, also when an earlier run set others (each change is a step of its own, numbered)
  if (await read(v3, V3.abi, 'mirrorTotalCap') !== totalCap || await read(v3, V3.abi, 'mirrorDailyCap') !== dailyCap) {
    if (await read(v3, V3.abi, 'mirroredTotal') as bigint > totalCap) throw new Error(`v3 already holds more stake-backed Voice than MIRROR_TOTAL_CAP ${totalCap}: raise it and run again`);
    const nth = Object.keys(rec.steps).filter((k) => k.startsWith('v3 setMirrorCaps')).length + 1;
    await run.step(`v3 setMirrorCaps ${nth}`, key, v3, call(V3.abi, 'setMirrorCaps', [totalCap, dailyCap]), 200_000n);
  }
  if (!reached('imported')) {
    // every account the DAO ever gave Voice (Voice369 Minted) and every account a minter mirrored (v1 imports into v2
    // emitted Mirrored only for stake > 0, and v1-joined wallets got their welcome from v1): v1 and v2 events together
    const head = await pub.getBlockNumber({ cacheTime: 0 });
    const from = BigInt((record.voice as { block: number }).block);
    const accounts = new Set<Address>(rec.accounts ?? []);
    const scan = async (address: Address, ev: string, arg: string) => {
      for (let b = from; b <= head; b += 10_000n) {
        const logs = await pub.getLogs({ address, event: parseAbiItem(ev) as never, fromBlock: b, toBlock: b + 9_999n > head ? head : b + 9_999n });
        for (const l of logs as unknown as { args: Record<string, Address> }[]) accounts.add(getAddress(l.args[arg]!));
      }
    };
    if (!rec.accounts) {
      await scan(voiceAddr, 'event Minted(address indexed to, uint256 amount, bytes32 indexed reason)', 'to');
      for (const m of [v1, v2]) {
        await scan(m, 'event Joined(address indexed account, uint256 amount)', 'account');
        await scan(m, 'event Mirrored(address indexed account, uint256 weight, uint64 baseBlock)', 'account');
      }
      await scan(v2, 'event Held(address indexed account, bool held)', 'account'); // a hold alone is state too
      rec.accounts = [...accounts].sort();
      save();
    }
    type Row = ImportRow;
    const rows: Row[] = [];
    for (const a of rec.accounts) {
      const m = await read(v2, V2.abi, 'members', [a]) as readonly unknown[];
      const mirrored = await read(v2, V2.abi, 'mirrored', [a]) as bigint, debt = await read(v2, V2.abi, 'debt', [a]) as bigint;
      if (m[0] || m[1] || mirrored > 0n || debt > 0n || Number(m[6]) > 0) rows.push({ a, m, mirrored, debt });
    }
    const total = rows.reduce((n, r) => n + r.mirrored, 0n);
    if (total > totalCap) throw new Error(`v2 holds ${total} stake-backed Voice, over MIRROR_TOTAL_CAP ${totalCap}: raise it and run again`);
    const lastBase = await read(v2, V2.abi, 'lastBaseBlock') as bigint;
    const struct = (m: readonly unknown[]) => ({ joined: m[0], held: m[1], dormant: m[2], step: m[3], votesSinceStep: m[4], stepAt: m[5], lastActive: m[6], xpVotes: m[7], xpAdopted: m[8], rewardDay: m[9], rewardMilli: m[10] });
    // the rows whose state on v3 is not v2's yet: read from the chain every time, so the import goes on from wherever
    // an earlier run stopped (a crash, a reverted batch, a row v2 changed meanwhile) and re-sends only what is missing
    const v3Reader = {
      member: (a: Address) => read(v3, V3.abi, 'members', [a]) as Promise<readonly unknown[]>,
      mirrored: (a: Address) => read(v3, V3.abi, 'mirrored', [a]) as Promise<bigint>,
      debt: (a: Address) => read(v3, V3.abi, 'debt', [a]) as Promise<bigint>,
    };
    const pendingRows = (): Promise<Row[]> => rowsToImport(rows, v3Reader);
    const differs = async (): Promise<string[]> => {
      const bad = (await pendingRows()).map((r) => r.a as string);
      if (await read(v3, V3.abi, 'mirroredTotal') !== total) bad.push('mirroredTotal');
      return bad;
    };
    if (!(await read(v3, V3.abi, 'importSealed'))) {
      // 25 accounts a transaction: well inside 8M gas (a full member row is a handful of fresh slots each). Each batch
      // step is named by its calldata's hash, not its offset: a later run that finds other rows missing signs new
      // batches under new names instead of finding an old name "done" over a different slice (importFromV2 sets
      // absolute values, so a row sent twice is harmless)
      for (const part of importBatches(await pendingRows(), 25)) {
        const data = call(V3.abi, 'importFromV2', [part.map((r) => r.a), part.map((r) => struct(r.m)), part.map((r) => r.mirrored), part.map((r) => r.debt), lastBase]);
        await run.step(`v3 import ${keccak256(data).slice(0, 18)}`, key, v3, data, 8_000_000n);
      }
      // compared before the seal: a difference is imported again by the next run (only the rows still differing)
      const bad = await differs();
      if (bad.length) throw new Error(`imported state differs for ${bad.join(', ')}: nothing sealed; run again to import only those`);
      await run.step('v3 sealImport', key, v3, call(V3.abi, 'sealImport'), 200_000n);
    }
    const bad = await differs();
    if (bad.length) throw new Error(`imported state differs for ${bad.join(', ')}`);
    // the mirror's Base clock (VoiceMinterV3.baseBlockLimit): a Base block with its own timestamp, read from Base now.
    // Not v2's last round: the mirror sends only when a weight changed, so that may be days behind Base
    if (!rec.steps['v3 setBaseClock']) {
      const [b, t, perDay] = await baseClock();
      if (b < lastBase) throw new Error(`Base's head ${b} is below v2's last round ${lastBase}: BASE_RPC is not the Base the mirror reads`);
      await run.step('v3 setBaseClock', key, v3, call(V3.abi, 'setBaseClock', [b, t, perDay]), 200_000n);
    }
    rec.imported = rows.length;
    mark('imported');
    console.log(`imported ${rows.length} accounts (${rows.filter((r) => r.m[0]).length} joined), ${total} stake-backed Voice`);
  }

  // ── 3. v6 with v5's settings and nodes; Voice lists v3 and v6, drops v5 ──
  const { data: boardData, nodes, reviewer, periods, quorums, reviewWindow, cooldown, deposit, bps } = await boardDeploy(v3, key.address, steward);
  const b = await run.step('deploy KernelBoardV6', key, null, boardData, BOARD_GAS);
  const v6 = rec.board ?? getAddress(b.contractAddress!);
  if (!rec.board) { rec.board = v6; save(); console.log(`KernelBoardV6 at ${v6} (${nodes.length} nodes)`); }
  if (!reached('wired')) {
    // checked again when carrying on: once Voice drops v5, a proposal still live there could not get its deposit back
    const { blocking } = await liveProposals();
    if (blocking.length && !run.done('Voice drops v5')) throw new Error(`v5 proposals became live meanwhile: ${blocking.map((p) => `#${p.id}`).join(', ')}; keep the gateway and the reviewer stopped, wait, run again`);
    await run.step('Voice lists v3', key, voiceAddr, call(VOICE.abi, 'setRoles', [v3, true, true]), 200_000n);
    await run.step('Voice lists v6', key, voiceAddr, call(VOICE.abi, 'setRoles', [v6, true, true]), 200_000n);
    await run.step('v3 setRoles', key, v3, call(V3.abi, 'setRoles', [mirrorer, v6, steward]), 200_000n);
    // once more, right before: an allowlisted sender can submit to v5 directly while the gateway is stopped
    const again = (await liveProposals()).blocking;
    if (again.length && !run.done('Voice drops v5')) throw new Error(`v5 proposals became live meanwhile: ${again.map((p) => `#${p.id}`).join(', ')}; wait, run again`);
    await run.step('Voice drops v5', key, voiceAddr, call(VOICE.abi, 'setRoles', [v5, false, false]), 200_000n);
    // one that landed in between: its deposit is owed back before the switch goes on (docs/ops/DAO-ADMIN-V3.md)
    const caught = (await liveProposals()).blocking;
    if (caught.length && !envFlag('ALLOW_CAUGHT')) throw new Error(`v5 took ${caught.map((p) => `#${p.id}`).join(', ')} just before it lost its Voice roles: give the deposit back first (docs/ops/DAO-ADMIN-V3.md, "One transaction's width"), then run again (ALLOW_CAUGHT=1 goes on without)`);
    mark('wired');
  }

  // ── 4. the handover: proposed by the old key, accepted by the timelock when the Safe runs it ──
  await run.step('v3 proposeAdmin timelock', key, v3, call(V3.abi, 'proposeAdmin', [tl]), 200_000n);
  await run.step('v6 proposeGovernance timelock', key, v6, call(V6.abi, 'proposeGovernance', [tl]), 200_000n);
  await run.step('Voice proposeAdmin timelock', key, voiceAddr, call(VOICE.abi, 'proposeAdmin', [tl]), 200_000n);
  const targets = [v3, v6, voiceAddr];
  const payloads = [call(V3.abi, 'acceptAdmin'), call(V6.abi, 'acceptGovernance'), call(VOICE.abi, 'acceptAdmin')];
  const salt = keccak256(toHex(`dao-v3 handover ${v3}`));
  const batch = [targets, [0n, 0n, 0n], payloads, zeroHash, salt] as const;
  rec.safeTx = {
    note: 'Safe transaction 1 now (schedule), transaction 2 once the timelock delay (at least 72 h) has passed (execute); both to the timelock, value 0',
    to: tl,
    schedule: call(TL.abi, 'scheduleBatch', [...batch, await read(tl, TL.abi, 'getMinDelay')]),
    execute: call(TL.abi, 'executeBatch', [...batch]),
    operationId: await read(tl, TL.abi, 'hashOperationBatch', [...batch]),
  };
  // what the switch set: STAGE=verify reads it all back after the Safe executed (the old key could change it until then)
  rec.expected = {
    mirrorTotalCap: String(await read(v3, V3.abi, 'mirrorTotalCap')), mirrorDailyCap: String(await read(v3, V3.abi, 'mirrorDailyCap')),
    joinRelayer: String(await read(v3, V3.abi, 'joinRelayer')), joinsPerDay: String(await read(v3, V3.abi, 'joinsPerDay')),
    mirrorCap: String(await read(v3, V3.abi, 'mirrorCap')), joinBudget: String(await read(v3, V3.abi, 'joinBudget')),
    adoptedBudget: String(await read(v3, V3.abi, 'adoptedBudget')), ladderBudget: String(await read(v3, V3.abi, 'ladderBudget')),
    dailyNetwork: String(await read(v3, V3.abi, 'dailyNetwork')), welcome: String(await read(v3, V3.abi, 'welcome')),
    board: v6, steward, reviewer, rewards: v3, reviewDeposit: String(deposit), cooldown: String(cooldown), reviewWindow: String(reviewWindow),
    voiceQuorumBps: String(bps), periods: periods.map(String).join(','), quorums: quorums.map(String).join(','),
  };
  rec.proposedBlock = Number(await pub.getBlockNumber({ cacheTime: 0 })); // not the client's cached head
  save();
  const failed = report([
    ['v3 mirrorer is MIRRORER', await read(v3, V3.abi, 'mirrorer'), mirrorer],
    ['v3 mirrorer is not the gateway', getAddress(await read(v3, V3.abi, 'mirrorer') as string) !== gateway, true],
    ['v3 board is v6', await read(v3, V3.abi, 'board'), v6],
    ['v3 join relayer', await read(v3, V3.abi, 'joinRelayer'), relayer],
    ['v6 rewards is v3', await read(v6, V6.abi, 'rewards'), v3],
    ['v6 steward kept', await read(v6, V6.abi, 'steward'), steward],
    ['v6 reviewer kept', await read(v6, V6.abi, 'reviewer'), reviewer],
    ['v6 deposit kept', await read(v6, V6.abi, 'reviewDeposit'), deposit],
    ['Voice: v3 mints', await read(voiceAddr, VOICE.abi, 'isMinter', [v3]), true],
    ['Voice: v6 mints', await read(voiceAddr, VOICE.abi, 'isMinter', [v6]), true],
    ['Voice: v2 does not', await read(voiceAddr, VOICE.abi, 'isMinter', [v2]), false],
    ['Voice: v5 does not', await read(voiceAddr, VOICE.abi, 'isMinter', [v5]), false],
    ['v5 rewards off', await read(v5, V5.abi, 'rewards'), zero],
    ['timelock pending on v3', await read(v3, V3.abi, 'pendingAdmin'), tl],
    ['timelock pending on v6', await read(v6, V6.abi, 'pendingGovernance'), tl],
    ['timelock pending on Voice', await read(voiceAddr, VOICE.abi, 'pendingAdmin'), tl],
    ['Voice369 minters/burners are v3 and v6 only', (await voiceRoleHolders()).join(','), [v3, v6].sort().join(',')],
  ]);
  // recorded as done only when every line above holds: the wrapper starts the services on a switch that is done
  if (failed) process.exit(1);
  mark('proposed');
  console.log(`\nSafe ${safe}, transaction 1 (now): to ${tl}, value 0, data\n${rec.safeTx.schedule as string}`);
  console.log(`transaction 2 (once the timelock delay, at least 72 h, has passed): to ${tl}, value 0, data\n${rec.safeTx.execute as string}`);
  console.log(`next: point the gateway, the mirror unit, the reviewer, fleet/dao.ts and the app at minter ${v3} and board ${v6}`);
}

/** Every address Voice369 lists as minter or burner now (each RoleSet ever emitted, read back). */
async function voiceRoleHolders(): Promise<Address[]> {
  const head = await pub.getBlockNumber({ cacheTime: 0 });
  const from = BigInt((record.voice as { block: number }).block);
  const seen = new Set<Address>();
  for (let b = from; b <= head; b += 10_000n) {
    for (const l of await pub.getLogs({ address: voiceAddr, event: parseAbiItem('event RoleSet(address indexed account, bool minter, bool burner)'), fromBlock: b, toBlock: b + 9_999n > head ? head : b + 9_999n })) seen.add(getAddress(l.args.account!));
  }
  const out: Address[] = [];
  for (const a of seen) if (await read(voiceAddr, VOICE.abi, 'isMinter', [a]) || await read(voiceAddr, VOICE.abi, 'isBurner', [a])) out.push(a);
  return out.sort();
}

/**
 * After the handover: nothing the old key could still do in the 72 hours before the Safe executed was done. Voice369's
 * minters and burners are exactly v3 and v6 (every RoleSet ever emitted, read back), v3 and v6 hold what the switch
 * set, v6 has no steward handover open, and the timelock's roles are held by the Safe, its signers and itself only.
 */
async function checkUnchanged(v3: Address, v6: Address, tl: Address): Promise<number> {
  const exp = rec.expected ?? {};
  const head = await pub.getBlockNumber({ cacheTime: 0 });
  const from = BigInt((record.voice as { block: number }).block);
  const minters = await voiceRoleHolders();
  const holders = new Map<Hex, Set<Address>>();
  const tlFrom = BigInt((rec.steps['deploy RegistryTimelock']?.block) ?? Number(from));
  for (let b = tlFrom; b <= head; b += 10_000n) {
    const to = b + 9_999n > head ? head : b + 9_999n;
    for (const l of await pub.getLogs({ address: tl, event: parseAbiItem('event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)'), fromBlock: b, toBlock: to })) (holders.get(l.args.role!) ?? holders.set(l.args.role!, new Set()).get(l.args.role!)!).add(getAddress(l.args.account!));
  }
  const now = async (role: string): Promise<Address[]> => {
    const r = await read(tl, TL.abi, role) as Hex;
    const out: Address[] = [];
    for (const a of holders.get(r) ?? []) if (await read(tl, TL.abi, 'hasRole', [r, a])) out.push(a);
    return out.sort();
  };
  const allowedCancel = new Set([safe, ...signers]);
  // not only the end state: any admin setter called after the switch (and perhaps undone) shows in its events
  const changed: string[] = [];
  if (rec.proposedBlock !== undefined) {
    const after = BigInt(rec.proposedBlock) + 1n;
    const watch: [Address, string[]][] = [
      [voiceAddr, ['event RoleSet(address indexed account, bool minter, bool burner)']],
      [v3, ['event RolesSet(address mirrorer, address board, address steward)', 'event BudgetsSet(uint256 joinBudget, uint256 adoptedBudget, uint256 mirrorCap, uint256 dailyNetwork, uint256 ladderBudget)', 'event AmountsSet(uint256 welcome, uint256 step2, uint256 step3, uint256 voteReward, uint256 dailyPerAccount, uint256 adoptedReward)', 'event MirrorCapsSet(uint256 total, uint256 daily)', 'event JoinRulesSet(address relayer, uint256 perDay)', 'event BaseClockSet(uint64 anchorBlock, uint40 anchorTime, uint256 blocksPerDay)']],
      [v6, ['event ParamsSet(uint32[3] periods, uint32[3] quorums, uint32 reviewWindow, uint32 cooldown, uint128 reviewDeposit, uint16 voiceQuorumBps)', 'event RewardsSet(address rewards)', 'event ReviewerSet(address indexed reviewer)', 'event StewardProposed(address indexed next)']],
    ];
    for (const [address, events] of watch) {
      for (const ev of events) {
        for (let b = after; b <= head; b += 10_000n) {
          const logs = await pub.getLogs({ address, event: parseAbiItem(ev) as never, fromBlock: b, toBlock: b + 9_999n > head ? head : b + 9_999n });
          for (const l of logs as unknown as { blockNumber: bigint; transactionHash: Hex }[]) changed.push(`${ev.split('(')[0]!.replace('event ', '')} at block ${l.blockNumber} (${l.transactionHash})`);
        }
      }
    }
    if (changed.length) console.log(`  admin changes after the switch:\n    ${changed.join('\n    ')}`);
  }
  const v3s = async (fn: string) => String(await read(v3, V3.abi, fn));
  const v6s = async (fn: string) => String(await read(v6, V6.abi, fn));
  return report([
    ['no admin setter called after the switch', changed.length, 0],
    ['Voice369 minters/burners are v3 and v6 only', minters.sort().join(','), [v3, v6].sort().join(',')],
    ['timelock proposers: the Safe only', (await now('PROPOSER_ROLE')).join(','), safe],
    ['timelock executors: the Safe only', (await now('EXECUTOR_ROLE')).join(','), safe],
    ['timelock cancellers: the Safe and its signers only', (await now('CANCELLER_ROLE')).every((a) => allowedCancel.has(a)), true],
    ['timelock admin: itself only', (await now('DEFAULT_ADMIN_ROLE')).join(','), tl],
    ...await Promise.all(['mirrorTotalCap', 'mirrorDailyCap', 'joinRelayer', 'joinsPerDay', 'mirrorCap', 'dailyNetwork', 'welcome']
      .map(async (k): Promise<[string, unknown, unknown]> => [`v3 ${k} as switched`, (await v3s(k)).toLowerCase(), (exp[k] ?? '?').toLowerCase()])),
    // budgets are spent by use after the switch (joins, steps, adoptions): they may only have gone down, never up
    ...await Promise.all(['joinBudget', 'adoptedBudget', 'ladderBudget']
      .map(async (k): Promise<[string, unknown, unknown]> => [`v3 ${k} not raised since the switch`, exp[k] !== undefined && BigInt(await v3s(k)) <= BigInt(exp[k]), true])),
    ['v3 board as switched', await v3s('board'), exp.board],
    ['v3 steward as switched', await v3s('steward'), exp.steward],
    ['v6 rewards as switched', await v6s('rewards'), exp.rewards],
    ['v6 steward as switched', await v6s('steward'), exp.steward],
    ['v6 no steward handover open', await v6s('pendingSteward'), zero],
    ['v6 reviewer as switched', await v6s('reviewer'), exp.reviewer],
    ['v6 deposit as switched', await v6s('reviewDeposit'), exp.reviewDeposit],
    ['v6 cooldown as switched', await v6s('cooldown'), exp.cooldown],
    ['v6 review window as switched', await v6s('reviewWindow'), exp.reviewWindow],
    ['v6 Voice quorum as switched', await v6s('voiceQuorumBps'), exp.voiceQuorumBps],
    ['v6 periods as switched', (await Promise.all([0n, 1n, 2n].map((i) => read(v6, V6.abi, 'periods', [i])))).map(String).join(','), exp.periods],
    ['v6 quorums as switched', (await Promise.all([0n, 1n, 2n].map((i) => read(v6, V6.abi, 'quorums', [i])))).map(String).join(','), exp.quorums],
  ]);
}

if (stage === 'verify') {
  const tl = timelockAddr();
  if (!rec.minter || !rec.board) throw new Error('STAGE=switch first');
  const mirrorer = getAddress(need('MIRRORER'));
  const failed = (await checkSafe()) + (await checkTimelock(tl)) + report([
    ['v3 admin is the timelock', await read(rec.minter, V3.abi, 'admin'), tl],
    ['v6 governance is the timelock', await read(rec.board, V6.abi, 'governance'), tl],
    ['Voice369 admin is the timelock', await read(voiceAddr, VOICE.abi, 'admin'), tl],
    ['nothing pending on v3', await read(rec.minter, V3.abi, 'pendingAdmin'), zero],
    ['nothing pending on v6', await read(rec.board, V6.abi, 'pendingGovernance'), zero],
    ['nothing pending on Voice', await read(voiceAddr, VOICE.abi, 'pendingAdmin'), zero],
    // verified on chain: the mirror's own key mints stake-backed Voice; the gateway's key cannot
    ['v3 mirrorer is the mirror unit\'s key', await read(rec.minter, V3.abi, 'mirrorer'), mirrorer],
    ['v3 mirrorer is not the gateway', getAddress(await read(rec.minter, V3.abi, 'mirrorer') as string) !== gateway, true],
    ['Voice: v2 cannot mint', await read(voiceAddr, VOICE.abi, 'isMinter', [v2]), false],
    ['Voice: v5 cannot mint', await read(voiceAddr, VOICE.abi, 'isMinter', [v5]), false],
  ]) + await checkUnchanged(rec.minter, rec.board, tl);
  if (failed) process.exit(1);
  console.log('the DAO admin key no longer administers Voice369, the minter or the board on this network');
}
