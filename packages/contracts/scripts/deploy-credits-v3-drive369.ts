/**
 * AgencyCreditsV3 on DRIVE 369 Network (audit run-5 F4-01, F4-L2; KNOWN-ISSUES V1-1): deploys v3, opens the agency on
 * it, moves the agency's credits from AgencyCreditsV2 and retires the issuer and meter roles of v1 and v2. Owner-run,
 * after `npx hardhat build`, in stages, each its own command (the guardian's key is used only in its own stage, never
 * beside the issuer's). Modeled on deploy-credits-v2-drive369.ts (v1 → v2): every step is signed and recorded before it
 * is sent, so a run that stops carries on with the very same bytes, and a finished stage is never run twice.
 *
 * Common environment: DRIVE369_RPC, DRIVE369_JWT_FILE, and for each stage the key file it names (never printed).
 *
 *   0. GUARDIAN_KEY_FILE=… STAGE=pause-v2       the guardian pauses v2: nothing is spent, moved or issued on it from
 *                                              here (its revoke still runs while paused, which is what moves credits).
 *   1. ISSUER_KEY_FILE=… STAGE=migrate GUARDIAN=0x… METER=0x… [METER_CAP=5000 MAX_ISSUE=500000 CHANGE_DELAY=86400]
 *        AGENCY=pilot-agency AGENCY_ADMIN=0x… AGENCY_LABEL="Pilot agency" V2_ACCOUNTS=0x…,0x…
 *                                              deploys v3 (the same issuer key as v2), creates the agency, revokes
 *                                              each account's credits on v2 (memo names v3), issues the sum to the
 *                                              agency's admin on v3. Refuses unless v2 is paused and V2_ACCOUNTS hold
 *                                              every credit the agency has on v2, and if the sum is over MAX_ISSUE.
 *   2. ISSUER_KEY_FILE=… STAGE=retire-v1        v1 (deployments/6290369-credits.json): its meter becomes 0x…dEaD and
 *                                              its issuer a RetiredRole contract (offerIssuer, then take), so nobody
 *                                              can issue on v1 again. v1 has no renounce; this is the only way out.
 *   3. ISSUER_KEY_FILE=… STAGE=retire-v2-propose  refuses unless v2 holds no credit at all; deploys a RetiredGuardian
 *                                              (it can only propose the RetiredRole as issuer) and proposes it as
 *                                              v2's guardian, and 0x…dEaD as its meter. v2's guardian must go too:
 *                                              alone, it could propose a new issuer that nobody is left to veto.
 *   4a. (7 × changeDelay later) GUARDIAN_KEY_FILE=… STAGE=repause-v2  the old guardian pauses v2 afresh (lift, pause)
 *                                              just before the hand: v2 lets its issuer lift a guardian's pause once
 *                                              changeDelay has passed, so the pause from stage 0 no longer holds against
 *                                              a copied issuer key. May be run again (each pause its own steps).
 *   4b. (within changeDelay of 4a) ISSUER_KEY_FILE=… STAGE=retire-v2-hand  refuses unless v2's guardian pause is
 *                                              fresh enough that the issuer cannot lift it before the handover opens;
 *                                              sets the meter and the RetiredGuardian, approves the RetiredRole as
 *                                              issuer, and the RetiredGuardian proposes it (from then on no issuer can
 *                                              lift the guardian's pause). If v2 is found unpaused after the guardian
 *                                              moved, the RetiredGuardian pauses it again (`freeze`).
 *   5. (changeDelay later) ISSUER_KEY_FILE=… STAGE=retire-v2-finish  the RetiredRole takes v2's issuer role. v2 has
 *                                              no live issuer, guardian or meter, and stays paused for good.
 *   Then point the meter service and the explorer at v3 (packages/node/src/creditLog.ts AGENCY_CREDITS_ADDRESS,
 *   deploy/explorer CREDITS_ADDRESSES) and keep the agency's invitations going on v3: members are not carried over (an
 *   account joins only by accepting), so the admin invites them again and moves their credits to them.
 *
 * The record is deployments/6290369-credits-v3.json (REHEARSE=1: REHEARSE_RECORD, with V1 and V2 addresses from the
 * environment, on the local chain of `npx hardhat node --network drive369Local`; scripts/local/rehearse-credits-v3.ts
 * runs every stage there against a copy of the live state's shape).
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { encodeDeployData, encodeFunctionData, getAddress, keccak256, parseAbi, toHex, type Abi, type Address, type Hex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { address, addressList, artifact, assertChain, connect, keyFrom, need, rehearse, report, stepper, writeRecord, type StepRecord } from './lib/signedSteps.ts';

const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
const stage = need('STAGE');
const stages = ['pause-v2', 'migrate', 'retire-v1', 'retire-v2-propose', 'repause-v2', 'retire-v2-hand', 'retire-v2-finish'];
// stages that may run more than once: each run's steps are named after the pause they replace
// retire-v2-propose until v2's guardian has moved (a proposal not carried out within 7 days lapses and is made again), and
// retire-v2-hand too: its handover lapses if retire-v2-finish comes late, and is then opened again (it asks for v2's issuer
// key, which v2 no longer knows once the RetiredRole has the role)
const repeatable = new Set(['repause-v2', 'retire-v2-propose', 'retire-v2-hand']);
if (!stages.includes(stage)) throw new Error(`STAGE must be one of ${stages.join(', ')}`);
const whole = (k: string, d: string): bigint => { const v = process.env[k] ?? d; if (!/^\d{1,12}$/.test(v) || BigInt(v) === 0n) throw new Error(`${k} must be a whole number ≥ 1`); return BigInt(v); };

const recordPath = rehearse ? need('REHEARSE_RECORD') : new URL('../deployments/6290369-credits-v3.json', import.meta.url).pathname;
const lockPath = `${recordPath}.lock`;
try { writeFileSync(lockPath, `${process.pid}\n`, { flag: 'wx' }); } catch {
  throw new Error(`${lockPath}: another run is going, or one was killed; when none is running, remove the lock and run again`);
}
process.on('exit', () => { try { unlinkSync(lockPath); } catch { /* already gone */ } });
const kept = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) as Rec : null;
type Rec = StepRecord & { at: string; params?: Record<string, unknown>; v3?: Address; retired?: Address; retiredGuardian?: Address; moved?: string; revoked: Record<string, string>; stages: Record<string, string> };
const record: Rec = kept ?? { at: new Date().toISOString(), steps: {}, revoked: {}, stages: {} };
const save = (): void => writeRecord(recordPath, record);
if (record.stages[stage] && !repeatable.has(stage)) throw new Error(`stage ${stage} is done (${record.stages[stage]}): the record is never run twice`);
const finish = (): void => { record.stages[stage] = new Date().toISOString(); save(); };

const { pub, send } = connect();
await assertChain(pub);
const deployments = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../deployments/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;
const v1 = getAddress(rehearse ? need('V1') : (deployments('6290369-credits.json').address as string));
const v2 = getAddress(rehearse ? need('V2') : (deployments('6290369-credits-v2.json').address as string));
const V3 = artifact('credits/AgencyCreditsV3.sol/AgencyCreditsV3.json');
const V2 = artifact('credits/AgencyCreditsV2.sol/AgencyCreditsV2.json');
const SINK = artifact('credits/RetiredRole.sol/RetiredRole.json');
const GSINK = artifact('credits/RetiredRole.sol/RetiredGuardian.json');
const V1_ABI = parseAbi([
  'function issuer() view returns (address)', 'function meter() view returns (address)', 'function pendingIssuer() view returns (address)',
  'function totalSupply() view returns (uint256)', 'function setMeter(address)', 'function offerIssuer(address)',
]);
const read = (to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: to, abi, functionName, args } as never) as Promise<unknown>;
const call = (abi: Abi, functionName: string, args: unknown[] = []): Hex => encodeFunctionData({ abi, functionName, args } as never);
const run = stepper(pub, send, record, save);
await run.resume();
const signerIs = async (key: PrivateKeyAccount, contract: Address, role: 'issuer' | 'guardian') => {
  const holder = getAddress(await read(contract, V2.abi, role) as string);
  if (holder !== getAddress(key.address)) throw new Error(`the key given is not ${contract}'s ${role} (${holder})`);
};

/** The RetiredRole that takes the old issuer roles: deployed once by the issuer key, recorded. */
const retiredRole = async (issuer: PrivateKeyAccount): Promise<Address> => {
  if (record.retired) return record.retired;
  const r = await run.step('deploy RetiredRole', issuer, null, SINK.bytecode, 500_000n);
  record.retired = getAddress(r.contractAddress!);
  save();
  return record.retired;
};

/** A step that may be needed more than once: its name, numbered from the second time (a landed name is never sent again). */
const numbered = (name: string): string => {
  const nth = Object.keys(record.steps).filter((k) => k === name || k.startsWith(`${name} #`)).length;
  return nth ? `${name} #${nth + 1}` : name;
};

/** Margin the hand stage keeps before the issuer could lift the guardian's fresh pause (its steps take a few blocks). */
const HAND_MARGIN = 1800n;
const now = async (): Promise<bigint> => (await pub.getBlock({ blockTag: 'latest' })).timestamp;
/** When v2's issuer could lift the guardian's pause (no handover open): pausedAt + changeDelay. */
const liftableAt = async (): Promise<bigint> => (await read(v2, V2.abi, 'pausedAt') as bigint) + (await read(v2, V2.abi, 'changeDelay') as bigint);
/**
 * v2 paused by its guardian role, whoever holds it now: an issuer pause (or none) is lifted by the issuer key and the
 * RetiredGuardian pauses (`freeze`). A copied issuer key may pause in between; tried a few times, each attempt its own steps.
 */
const frozenByRetiredGuardian = async (issuer: PrivateKeyAccount, gsink: Address, tag: string): Promise<void> => {
  for (let n = 1; n <= 5 && !(await read(v2, V2.abi, 'pausedByGuardian')); n++) {
    const name = `v2 freeze ${tag} #${n}`;
    if (record.steps[name]) continue;
    if (await read(v2, V2.abi, 'paused')) await run.step(`v2 unpause (issuer pause) ${tag} #${n}`, issuer, v2, call(V2.abi, 'unpause'), 200_000n);
    await run.step(name, issuer, gsink, call(GSINK.abi, 'freeze', [v2]), 200_000n).catch((e: Error) => {
      if (!/would revert/.test(e.message)) throw e;
      console.log(`  attempt ${n}: paused again by someone else in between (a copied issuer key?): trying again`);
    });
  }
  if (!(await read(v2, V2.abi, 'pausedByGuardian'))) throw new Error('v2 could not be paused by its guardian role: take the issuer key off the validators\' allowlist, then run again');
};

if (stage === 'pause-v2') {
  const guardian = keyFrom('GUARDIAN_KEY_FILE');
  await signerIs(guardian, v2, 'guardian');
  // an issuer pause is lifted first by the guardian (v2 cannot lay its pause over it, run-5 F4-01), then paused again.
  // A copied issuer key may pause again in between: then the pause is refused (simulated, never signed) and the pair is
  // tried again, each attempt under its own step names, a few times before giving up
  for (let n = 1; n <= 5 && !(await read(v2, V2.abi, 'pausedByGuardian')); n++) {
    if (record.steps[`v2 pause #${n}`]) continue;
    if (await read(v2, V2.abi, 'paused')) await run.step(`v2 unpause #${n}`, guardian, v2, call(V2.abi, 'unpause'), 200_000n);
    await run.step(`v2 pause #${n}`, guardian, v2, call(V2.abi, 'pause'), 200_000n).catch((e: Error) => {
      if (!/would revert/.test(e.message)) throw e;
      console.log(`  attempt ${n}: paused again by someone else in between (a copied issuer key?): trying again`);
    });
  }
  if (report([['v2 paused by its guardian', await read(v2, V2.abi, 'pausedByGuardian'), true]])) {
    console.log('the guardian could not make the pause its own: take the issuer key off the validators\' allowlist, then run again');
    process.exit(1);
  }
  finish();
}

if (stage === 'migrate') {
  const issuer = keyFrom('ISSUER_KEY_FILE');
  await signerIs(issuer, v2, 'issuer');
  const guardian = address('GUARDIAN'), meter = address('METER');
  const roles = [issuer.address, guardian, meter].map((a) => a.toLowerCase());
  if (new Set(roles).size !== 3) throw new Error('the issuer, GUARDIAN and METER must be three different accounts');
  const meterCap = whole('METER_CAP', '5000'), maxIssue = whole('MAX_ISSUE', '500000'), changeDelay = whole('CHANGE_DELAY', '86400');
  if (changeDelay < 3600n || changeDelay > 172_800n) throw new Error('CHANGE_DELAY must be an hour to two days (the contract\'s MIN_DELAY and MAX_DELAY)');
  const name = need('AGENCY');
  if (!/^[a-z0-9-]{2,40}$/.test(name)) throw new Error('AGENCY must be 2–40 of a-z, 0-9 and -');
  const agency = keccak256(toHex(`agency:${name}`));
  const admin = address('AGENCY_ADMIN');
  if (roles.includes(admin.toLowerCase())) throw new Error('AGENCY_ADMIN must not be the issuer, the guardian or the meter');
  const label = process.env.AGENCY_LABEL ?? name;
  const accounts = addressList('V2_ACCOUNTS').sort();
  const params = { contract: 'AgencyCreditsV3', issuer: issuer.address.toLowerCase(), guardian: guardian.toLowerCase(), meter: meter.toLowerCase(), meterCap: meterCap.toString(), maxIssue: maxIssue.toString(), changeDelay: changeDelay.toString(), from: v2.toLowerCase(), accounts, agency: { id: agency, name, admin: admin.toLowerCase(), label } };
  if (record.params && JSON.stringify(record.params) !== JSON.stringify(params)) throw new Error(`the record was made with other parameters: run again with exactly ${JSON.stringify(record.params)}`);
  // v2 frozen by its guardian: nothing spends or moves on it while its credits leave (its revoke runs while paused)
  // the guardian's pause, not any pause: an issuer-only pause could be lifted by a copied issuer key mid-migration
  if (!(await read(v2, V2.abi, 'paused')) || !(await read(v2, V2.abi, 'pausedByGuardian'))) throw new Error('v2 is not paused by its guardian: run STAGE=pause-v2 with the guardian\'s key first');
  const net = async (): Promise<bigint> => { const [, , i, c, r] = await read(v2, V2.abi, 'agencies', [agency]) as [string, string, bigint, bigint, bigint]; return i - c - r; };
  if (!record.params) {
    let held = 0n;
    for (const a of accounts) {
      if (await read(v2, V2.abi, 'agencyOf', [a]) !== agency) throw new Error(`${a} is not in ${name} on v2`);
      held += await read(v2, V2.abi, 'balanceOf', [a]) as bigint;
    }
    const left = await net();
    if (held !== left) throw new Error(`the named accounts hold ${held} of the ${left} credits ${name} has on v2: name every account that holds any`);
    if (held === 0n) throw new Error('the agency holds nothing on v2: nothing to move');
    // one issue on v3, within one day's ceiling: credits are never left on neither contract across days
    if (held > maxIssue) throw new Error(`${held} credits to move is over MAX_ISSUE ${maxIssue}: raise MAX_ISSUE for the move`);
    record.params = params;
    save();
  }
  console.log(`issuer ${issuer.address}, guardian ${guardian}, meter ${meter}, ceilings ${meterCap}/h per account and ${maxIssue} a day, delay ${changeDelay}s`);
  const deployed = await run.step('deploy v3', issuer, null, encodeDeployData({ abi: V3.abi, bytecode: V3.bytecode, args: ['Pilot Credits', 'PLT', issuer.address, guardian, meter, meterCap, maxIssue, changeDelay] }), 6_000_000n);
  const v3 = record.v3 ?? getAddress(deployed.contractAddress!);
  if (!record.v3) { record.v3 = v3; save(); console.log(`AgencyCreditsV3 at ${v3}`); }
  await run.step('v3 createAgency', issuer, v3, call(V3.abi, 'createAgency', [agency, admin, label]), 500_000n);
  // taken back on v2 first, each balance read just before it is signed (v2 is paused, so it cannot change meanwhile)
  if (!run.done('v3 issue') && !record.steps['v3 issue']) {
    for (const a of accounts) {
      const step = `v2 revoke ${a}`;
      if (!record.steps[step]) {
        const now = await read(v2, V2.abi, 'balanceOf', [a]) as bigint;
        // an amount an earlier run noted for a step it never signed took nothing: it is read afresh, and forgotten here
        if (now === 0n) { delete record.revoked[step]; save(); continue; }
        record.revoked[step] = now.toString();
        save();
      }
      await run.step(step, issuer, v2, call(V2.abi, 'revoke', [agency, a, BigInt(record.revoked[step]!), `migrated to AgencyCreditsV3 ${v3}`]), 500_000n);
    }
    if (await net() !== 0n) throw new Error(`v2 still holds ${await net()} credits of ${name} after the revokes: stop and look`);
  }
  const moved = Object.values(record.revoked).reduce((n, v) => n + BigInt(v), 0n);
  record.moved = moved.toString();
  save();
  if (!record.steps['v3 issue'] && await read(v3, V3.abi, 'totalSupply') !== 0n) throw new Error('v3 already holds credits before its issue: stop and look');
  await run.step('v3 issue', issuer, v3, call(V3.abi, 'issue', [agency, admin, moved, `migrated from AgencyCreditsV2 ${v2}`]), 500_000n);
  const failed = report([
    ['v2: nothing of the agency left', await net(), 0n],
    ['v3: supply equals what moved', await read(v3, V3.abi, 'totalSupply'), moved],
    ['v3: the admin holds it', await read(v3, V3.abi, 'balanceOf', [admin]), moved],
    ['v3: issuer', await read(v3, V3.abi, 'issuer'), issuer.address],
    ['v3: guardian', await read(v3, V3.abi, 'guardian'), guardian],
    ['v3: meter', await read(v3, V3.abi, 'meter'), meter],
    ['v3: not paused', await read(v3, V3.abi, 'paused'), false],
  ]);
  if (failed) process.exit(1);
  finish();
  console.log(`moved ${moved} credits to ${v3}; next: point the meter and the explorer at v3, then the retire stages`);
}

if (stage === 'retire-v1') {
  const issuer = keyFrom('ISSUER_KEY_FILE');
  const v1Issuer = getAddress(await read(v1, V1_ABI as Abi, 'issuer') as string);
  const sink = await retiredRole(issuer);
  if (v1Issuer !== sink) {
    if (v1Issuer !== getAddress(issuer.address)) throw new Error(`the key given is not v1's issuer (${v1Issuer})`);
    const left = await read(v1, V1_ABI as Abi, 'totalSupply') as bigint;
    if (left !== 0n) throw new Error(`v1 still holds ${left} credits: revoke them first (the RetiredRole takes no contract that holds any)`);
    if (getAddress(await read(v1, V1_ABI as Abi, 'meter') as string) !== getAddress(DEAD)) await run.step('v1 setMeter dEaD', issuer, v1, call(V1_ABI as Abi, 'setMeter', [DEAD]), 200_000n);
    await run.step('v1 offerIssuer RetiredRole', issuer, v1, call(V1_ABI as Abi, 'offerIssuer', [sink]), 200_000n);
    await run.step('v1 RetiredRole take', issuer, sink, call(SINK.abi, 'take', [v1]), 200_000n);
  }
  if (report([
    ['v1 issuer is the RetiredRole', await read(v1, V1_ABI as Abi, 'issuer'), sink],
    ['v1 meter is 0x…dEaD', await read(v1, V1_ABI as Abi, 'meter'), DEAD],
    ['v1 no handover open', await read(v1, V1_ABI as Abi, 'pendingIssuer'), '0x0000000000000000000000000000000000000000'],
  ])) process.exit(1);
  finish();
}

if (stage === 'retire-v2-propose') {
  if (!record.stages.migrate) throw new Error('migrate first: v2 is retired only after its credits moved');
  const issuer = keyFrom('ISSUER_KEY_FILE');
  await signerIs(issuer, v2, 'issuer');
  // retiring is for good: any credit still on v2 (another agency, a leftover) would be stuck there
  const left = await read(v2, V2.abi, 'totalSupply') as bigint;
  if (left !== 0n) throw new Error(`v2 still holds ${left} credits: move them (STAGE=migrate per agency) before retiring it`);
  if (!(await read(v2, V2.abi, 'pausedByGuardian'))) throw new Error('v2 is not paused by its guardian: STAGE=pause-v2 first');
  const sink = await retiredRole(issuer);
  if (!record.retiredGuardian) {
    const r = await run.step('deploy RetiredGuardian', issuer, null, encodeDeployData({ abi: GSINK.abi, bytecode: GSINK.bytecode, args: [sink] }), 500_000n);
    record.retiredGuardian = getAddress(r.contractAddress!);
    save();
  }
  if (getAddress(await read(v2, V2.abi, 'guardian') as string) === record.retiredGuardian) throw new Error('v2\'s guardian is the RetiredGuardian already: STAGE=retire-v2-hand');
  const open = async (id: 'meterChangeId' | 'guardianChangeId', to: Address): Promise<boolean> => {
    const at = await read(v2, V2.abi, 'readyAt', [await read(v2, V2.abi, id, [to])]) as bigint;
    return at !== 0n && await now() < at + 7n * 86_400n;
  };
  if (getAddress(await read(v2, V2.abi, 'meter') as string) !== getAddress(DEAD) && !(await open('meterChangeId', DEAD))) await run.step(numbered('v2 proposeMeter dEaD'), issuer, v2, call(V2.abi, 'proposeMeter', [DEAD]), 200_000n);
  if (!(await open('guardianChangeId', record.retiredGuardian))) await run.step(numbered('v2 proposeGuardian RetiredGuardian'), issuer, v2, call(V2.abi, 'proposeGuardian', [record.retiredGuardian]), 200_000n);
  finish();
  const from = await read(v2, V2.abi, 'readyAt', [await read(v2, V2.abi, 'guardianChangeId', [record.retiredGuardian])]) as bigint;
  console.log(`next: STAGE=retire-v2-hand from ${new Date(Number(from) * 1000).toISOString()} (v2's guardian change waits 7 × changeDelay), within 7 days after that (later than that, run this stage again; the meter is proposed again by the next one if its own proposal lapsed)`);
}

if (stage === 'repause-v2') {
  if (!record.stages['retire-v2-propose']) throw new Error('STAGE=retire-v2-propose first');
  if (record.stages['retire-v2-hand']) throw new Error('retire-v2-hand is done: the handover is open, the issuer can no longer lift the pause');
  const guardian = keyFrom('GUARDIAN_KEY_FILE');
  await signerIs(guardian, v2, 'guardian');
  // the guardian's own pause, made now: lift whatever pause there is, pause again. Step names carry the pause they
  // replace, so this stage can be run again later (a new pause, new steps); a copied issuer key that pauses in between
  // makes the guardian's pause refused (simulated, never signed): tried again a few times, as in pause-v2
  for (let n = 1; n <= 5; n++) {
    const tag = `${await read(v2, V2.abi, 'pausedAt')}`;
    if (await read(v2, V2.abi, 'paused')) await run.step(`v2 repause: unpause ${tag} #${n}`, guardian, v2, call(V2.abi, 'unpause'), 200_000n);
    const ok = await run.step(`v2 repause: pause ${tag} #${n}`, guardian, v2, call(V2.abi, 'pause'), 200_000n).then(() => true, (e: Error) => {
      if (!/would revert/.test(e.message)) throw e;
      console.log(`  attempt ${n}: paused again by someone else in between (a copied issuer key?): trying again`);
      return false;
    });
    if (ok) break;
  }
  if (report([['v2 paused by its guardian', await read(v2, V2.abi, 'pausedByGuardian'), true]])) process.exit(1);
  finish();
  console.log(`next: STAGE=retire-v2-hand now, before ${new Date(Number(await liftableAt() - HAND_MARGIN) * 1000).toISOString()} (the issuer could lift this pause after ${new Date(Number(await liftableAt()) * 1000).toISOString()})`);
}

if (stage === 'retire-v2-hand') {
  if (!record.stages['retire-v2-propose'] || !record.retired || !record.retiredGuardian) throw new Error('STAGE=retire-v2-propose first');
  const issuer = keyFrom('ISSUER_KEY_FILE');
  await signerIs(issuer, v2, 'issuer');
  const [sink, gsink] = [record.retired, record.retiredGuardian];
  // the window this stage closes: v2's issuer may lift a guardian's pause changeDelay after it began while no handover
  // is open, and once the RetiredGuardian is guardian no live guardian could pause again. So, while the old guardian
  // still holds the role, its pause must be fresh enough to outlast this stage (STAGE=repause-v2 just before)
  if (getAddress(await read(v2, V2.abi, 'guardian') as string) !== gsink) {
    if (!(await read(v2, V2.abi, 'pausedByGuardian'))) throw new Error('v2 is not paused by its guardian: run STAGE=repause-v2 with the guardian\'s key first');
    if (await now() + HAND_MARGIN >= await liftableAt()) throw new Error(`v2's guardian pause is old enough for the issuer to lift it before the handover opens: run STAGE=repause-v2 with the guardian's key, then this stage within ${await read(v2, V2.abi, 'changeDelay')}s`);
    await run.step('v2 setGuardian RetiredGuardian', issuer, v2, call(V2.abi, 'setGuardian', [gsink]), 200_000n);
  }
  // from here the guardian is the RetiredGuardian: if v2 is not paused by the guardian role (a stage that stopped and
  // was run again after the window, or a copied issuer key), it pauses it again
  await frozenByRetiredGuardian(issuer, gsink, 'after setGuardian');
  // the meter's change was proposed with the guardian's but is ready six days earlier and lapses a day after the
  // guardian's is ready (or the old guardian cancelled it): carried out if it still can be, else proposed again here and
  // carried out by retire-v2-finish, whose wait is the same changeDelay
  if (getAddress(await read(v2, V2.abi, 'meter') as string) !== getAddress(DEAD)) {
    await run.step('v2 setMeter dEaD', issuer, v2, call(V2.abi, 'setMeter', [DEAD]), 200_000n).catch(async (e: Error) => {
      if (!/would revert/.test(e.message)) throw e;
      await run.step('v2 proposeMeter dEaD (again)', issuer, v2, call(V2.abi, 'proposeMeter', [DEAD]), 200_000n);
    });
  }
  // an issuer handover the old guardian left open (unapproved) is withdrawn by the issuer first
  if (getAddress(await read(v2, V2.abi, 'pendingIssuer') as string) !== sink && await read(v2, V2.abi, 'pendingIssuer') !== '0x0000000000000000000000000000000000000000') {
    await run.step(numbered('v2 cancelIssuer (left open)'), issuer, v2, call(V2.abi, 'cancelIssuer'), 200_000n);
  }
  // our own handover whose approval has lapsed (7 days): withdrawn and opened again. Approving it afresh would not do:
  // v2 counts its acceptance window from the proposal, so an approval given late closes the window at once
  if (getAddress(await read(v2, V2.abi, 'pendingIssuer') as string) === sink && !(await read(v2, V2.abi, 'issuerHandoverApproved'))) {
    await run.step(numbered('v2 cancelIssuer (lapsed)'), issuer, v2, call(V2.abi, 'cancelIssuer'), 200_000n);
  }
  // an approval counts for 7 days: a run taken up later than that gives it again, as a step of its own
  const approvedAt = await read(v2, V2.abi, 'issuerApprovedAt', [sink]) as bigint;
  if (approvedAt === 0n || (await pub.getBlock()).timestamp >= approvedAt + 7n * 86_400n) {
    await run.step(numbered('v2 approveIssuer RetiredRole'), issuer, v2, call(V2.abi, 'approveIssuer', [sink]), 200_000n);
  }
  // anyone may call hand: if someone already did, the proposal is there and the step is not needed
  if (getAddress(await read(v2, V2.abi, 'pendingIssuer') as string) !== sink) await run.step(numbered('v2 RetiredGuardian hand'), issuer, gsink, call(GSINK.abi, 'hand', [v2]), 200_000n);
  // the handover is open: the issuer can no longer lift a guardian's pause. Checked once more (a pause lifted between
  // the freeze and the hand is made again here, and then holds)
  await frozenByRetiredGuardian(issuer, gsink, 'after hand');
  if (report([
    ['v2 paused by its guardian role', await read(v2, V2.abi, 'pausedByGuardian'), true],
    ['v2 guardian is the RetiredGuardian', await read(v2, V2.abi, 'guardian'), gsink],
    ['v2 handover to the RetiredRole approved by both', await read(v2, V2.abi, 'issuerHandoverApproved'), true],
  ])) process.exit(1);
  finish();
  console.log(`next: STAGE=retire-v2-finish ${await read(v2, V2.abi, 'changeDelay')}s from now, within 7 days of now; later than that, run this stage again first`);
}

if (stage === 'retire-v2-finish') {
  if (!record.stages['retire-v2-hand'] || !record.retired || !record.retiredGuardian) throw new Error('STAGE=retire-v2-hand first');
  const issuer = keyFrom('ISSUER_KEY_FILE');
  const sink = record.retired;
  if (getAddress(await read(v2, V2.abi, 'issuer') as string) !== sink) {
    // a meter proposed again by retire-v2-hand is carried out first: once the RetiredRole is issuer, nobody can
    // if that proposal lapsed too, the take goes ahead anyway: v2 stays paused with no live guardian or issuer, so
    // its meter can spend nothing (it is noted below, not fatal)
    if (getAddress(await read(v2, V2.abi, 'meter') as string) !== getAddress(DEAD)) {
      await run.step('v2 setMeter dEaD (again)', issuer, v2, call(V2.abi, 'setMeter', [DEAD]), 200_000n).catch((e: Error) => {
        if (!/would revert/.test(e.message)) throw e;
        console.log('  note: the meter change lapsed; the RetiredRole takes the issuer role anyway (v2 stays paused, so the old meter can spend nothing)');
      });
    }
    // the last moment anyone could still lift a pause: v2 must be paused by its guardian role before the take, after
    // which nobody can pause or resume it again
    await frozenByRetiredGuardian(issuer, record.retiredGuardian, 'before take');
    // for good from here: a credit issued while the pause was open (a copied issuer key) would be stuck
    const left = await read(v2, V2.abi, 'totalSupply') as bigint;
    if (left !== 0n) throw new Error(`v2 holds ${left} credits again: revoke them with the issuer key (it works while v2 is paused), then run this stage again`);
    await run.step('v2 RetiredRole take', issuer, sink, call(SINK.abi, 'take', [v2]), 200_000n);
  }
  if (getAddress(await read(v2, V2.abi, 'meter') as string) !== getAddress(DEAD)) console.log('  note: v2\'s meter is not 0x…dEaD; with v2 paused for good and no live issuer or guardian it can spend nothing');
  if (report([
    ['v2 issuer is the RetiredRole', await read(v2, V2.abi, 'issuer'), sink],
    ['v2 guardian is the RetiredGuardian', await read(v2, V2.abi, 'guardian'), record.retiredGuardian],
    ['v2 paused by its guardian, for good', await read(v2, V2.abi, 'pausedByGuardian'), true],
    ['v2 no handover open', await read(v2, V2.abi, 'pendingIssuer'), '0x0000000000000000000000000000000000000000'],
    ['v2 holds nothing', await read(v2, V2.abi, 'totalSupply'), 0n],
  ])) process.exit(1);
  finish();
}
