/**
 * Rehearses deploy-credits-v3-drive369.ts on a local Shanghai chain, against the shape of the live credits state:
 * AgencyCredits v1 (the pilot agency, its credits revoked when they moved to v2) and AgencyCreditsV2 (the pilot agency,
 * three member accounts holding credits, some spent), with the same roles split as on DRIVE 369 Network (issuer,
 * guardian, meter, agency admin: separate keys). Then runs every stage of the pack in order, moving the clock for v2's
 * changeDelay, and checks what each stage promises. No live key or address is used: the keys are Hardhat's well-known
 * development keys.
 *
 *   npx hardhat build && npx hardhat node --network drive369Local &
 *   npx tsx scripts/local/rehearse-credits-v3.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, toHex, type Abi, type Address, type Hex } from 'viem';
import { hardhat } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

// Hardhat's well-known development keys (never use them anywhere else)
const KEYS: Hex[] = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a', '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e',
];
const [issuer, guardian, meter, admin, a1, a2, a3] = KEYS.map((k) => privateKeyToAccount(k));
/** Another port when 8545 is taken: `npx hardhat node --network drive369Local --port 8546`, REHEARSE_RPC=http://127.0.0.1:8546. */
const RPC = process.env.REHEARSE_RPC ?? 'http://127.0.0.1:8545';
const transport = http(RPC);
const pub = createPublicClient({ chain: hardhat, transport });
const testClient = createTestClient({ chain: hardhat, transport, mode: 'hardhat' });
const art = (p: string) => JSON.parse(readFileSync(new URL(`../../artifacts/contracts/${p}`, import.meta.url), 'utf8')) as { abi: Abi; bytecode: Hex };
const V1 = art('credits/AgencyCredits.sol/AgencyCredits.json');
const V2 = art('credits/AgencyCreditsV2.sol/AgencyCreditsV2.json');
const V3 = art('credits/AgencyCreditsV3.sol/AgencyCreditsV3.json');
const AGENCY = keccak256(toHex('agency:pilot-agency'));
const DAY = 86_400n;

const as = (k: ReturnType<typeof privateKeyToAccount>) => createWalletClient({ chain: hardhat, transport, account: k });
const deploy = async (who: ReturnType<typeof privateKeyToAccount>, a: { abi: Abi; bytecode: Hex }, args: unknown[]): Promise<Address> => {
  const hash = await as(who).deployContract({ abi: a.abi, bytecode: a.bytecode, args: args as never });
  return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
};
const tx = async (who: ReturnType<typeof privateKeyToAccount>, to: Address, a: { abi: Abi }, fn: string, args: unknown[] = []) => {
  const hash = await as(who).writeContract({ address: to, abi: a.abi, functionName: fn as never, args: args as never, gasPrice: 0n });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${fn} failed`);
};
const read = (to: Address, a: { abi: Abi }, fn: string, args: unknown[] = []) => pub.readContract({ address: to, abi: a.abi, functionName: fn as never, args: args as never, gasPrice: 0n });

if (await pub.getChainId() !== 31337) throw new Error('start `npx hardhat node --network drive369Local` first');

// ── the live shape: v1 with the pilot agency, moved to v2; v2 with three accounts holding credits, some spent ──
const v1 = await deploy(issuer, V1, ['Pilot Credits', 'PLT', issuer.address, meter.address]);
await tx(issuer, v1, V1, 'createAgency', [AGENCY, admin.address, 'Pilot agency (test)']);
await tx(issuer, v1, V1, 'issue', [AGENCY, admin.address, 369_000n, 'trial']);
await tx(issuer, v1, V1, 'revoke', [AGENCY, admin.address, 369_000n, 'migrated to AgencyCreditsV2']);
const v2 = await deploy(issuer, V2, ['Pilot Credits', 'PLT', issuer.address, guardian.address, meter.address, 5_000n, 500_000n, DAY]);
await tx(issuer, v2, V2, 'createAgency', [AGENCY, admin.address, 'Pilot agency']);
for (const m of [a1, a2, a3]) {
  await tx(admin, v2, V2, 'inviteMember', [AGENCY, m.address]);
  await tx(m, v2, V2, 'acceptInvite', [AGENCY]);
}
await tx(issuer, v2, V2, 'issue', [AGENCY, admin.address, 369_000n, 'migrated from AgencyCredits v1']);
for (const [m, n] of [[a1, 123_000n], [a2, 100_000n], [a3, 50_000n]] as const) await tx(admin, v2, V2, 'move', [m.address, n]);
await tx(meter, v2, V2, 'consume', [a1.address, 1_234n, 'office:steps', keccak256(toHex('usage:1'))]);
await tx(meter, v2, V2, 'consume', [a2.address, 4_321n, 'notary:signed', keccak256(toHex('usage:2'))]);
const holders = [admin, a1, a2, a3].map((k) => k.address);
let onV2 = 0n;
for (const h of holders) onV2 += await read(v2, V2, 'balanceOf', [h]) as bigint;
console.log(`live shape: v1 ${v1} (empty), v2 ${v2} with ${onV2} credits on ${holders.length} accounts`);

// ── the pack, stage by stage ──
const dir = mkdtempSync(join(tmpdir(), 'credits-v3-rehearsal-'));
const keyFile = (name: string, k: Hex) => { const p = join(dir, `${name}.key`); writeFileSync(p, k, { mode: 0o600 }); return p; };
const env: NodeJS.ProcessEnv & { V2_ACCOUNTS: string; REHEARSE_RECORD: string } = {
  ...process.env, REHEARSE: '1', REHEARSE_RECORD: join(dir, 'record.json'), DRIVE369_RPC: RPC, V1: v1, V2: v2,
  ISSUER_KEY_FILE: keyFile('issuer', KEYS[0]!), GUARDIAN_KEY_FILE: keyFile('guardian', KEYS[1]!),
  GUARDIAN: guardian.address, METER: meter.address, AGENCY: 'pilot-agency', AGENCY_ADMIN: admin.address, AGENCY_LABEL: 'Pilot agency',
  V2_ACCOUNTS: holders.join(','),
};
const stage = (name: string, expectFail: false | true | RegExp = false) => {
  console.log(`\n── STAGE=${name}`);
  try {
    execFileSync('npx', ['tsx', 'scripts/deploy-credits-v3-drive369.ts'], { env: { ...env, STAGE: name }, stdio: expectFail ? ['ignore', 'inherit', 'pipe'] : 'inherit', cwd: new URL('../..', import.meta.url).pathname });
  } catch (e) {
    if (!expectFail) throw e;
    const why = String((e as { stderr?: Buffer }).stderr ?? '');
    const said = /^Error: (.*)$/m.exec(why)?.[1] ?? '';
    if (!said || (expectFail instanceof RegExp && !expectFail.test(why))) throw new Error(`STAGE=${name} failed for another reason:\n${why}`);
    console.log(`  (refused, as it should: ${said.slice(0, 140)})`);
    return;
  }
  if (expectFail) throw new Error(`STAGE=${name} should have refused`);
};
stage('migrate', true); // refuses while v2 is not paused
await tx(issuer, v2, V2, 'pause'); // the issuer paused first (run-5 F4-01): the guardian's stage must still make it its own
stage('pause-v2');
const later = async (s: bigint) => { await testClient.increaseTime({ seconds: Number(s) }); await testClient.mine({ blocks: 1 }); };
// the hard case: nobody migrated for a day and the issuer key lifted the pause: the guardian's stage makes it again
await later(DAY + 60n);
await tx(issuer, v2, V2, 'unpause');
stage('migrate', /not paused by its guardian/);
stage('pause-v2');
// the hard case: the move stops part way (an account is left out of reach of the run: the machine slept after the first
// revoke), a copied issuer key lifts the old pause, and a member moves credits into the account already emptied
{
  const all = env.V2_ACCOUNTS.toLowerCase().split(',').sort();
  env.STOP_AFTER = `v2 revoke ${all[0]}`;
  stage('migrate', /rehearsal: stopped after/);
  delete env.STOP_AFTER;
  await later(DAY + 60n);
  await tx(issuer, v2, V2, 'unpause');
  const byAddress = new Map([admin, a1, a2, a3].map((k) => [k.address.toLowerCase(), k]));
  await tx(byAddress.get(all[1]!)!, v2, V2, 'move', [byAddress.get(all[0]!)!.address, 777n]);
  await tx(issuer, v2, V2, 'issue', [AGENCY, byAddress.get(all[1]!)!.address, 200_000n, 'by a copied key']);
  await tx(meter, v2, V2, 'consume', [byAddress.get(all[1]!)!.address, 10n, 'office:steps', keccak256(toHex('usage:3'))]);
  stage('migrate', /not paused by its guardian/);
  stage('pause-v2');
  // credits spent meanwhile: nothing more is taken back until the new total is accepted, exactly
  stage('migrate', /ACCEPT_TOTAL=/);
  onV2 -= 10n;
  env.ACCEPT_TOTAL = String(onV2 + 1n);
  stage('migrate', /ACCEPT_TOTAL=/);
  // and a copied issuer key issued 200,000 there, which the owner revoked again: together over MAX_ISSUE, and never moved
  await tx(issuer, v2, V2, 'revoke', [AGENCY, byAddress.get(all[1]!)!.address, 200_000n, 'issued falsely']);
  env.ACCEPT_TOTAL = String(onV2);
  stage('migrate', /LEAVE_OUT=/);
  env.LEAVE_OUT = '200000';
  // a wrong address named by mistake is left aside and does no harm
  const named = env.V2_ACCOUNTS;
  env.V2_ACCOUNTS = `${named},${privateKeyToAccount(keccak256(toHex('nobody'))).address}`;
  env.STOP_AFTER = `v2 revoke ${all[2]}`;
  stage('migrate', /rehearsal: stopped after/);
  for (const k of ['STOP_AFTER', 'ACCEPT_TOTAL', 'LEAVE_OUT']) delete env[k];
  // the agency's admin removes an account that is empty now: the move goes on without it
  await tx(admin, v2, V2, 'removeMember', [AGENCY, byAddress.get(all[2]!)!.address]);
  // a copied issuer key issues a credit on v3 early: the pack stops until it is revoked, and then goes on
  const early = (JSON.parse(readFileSync(env.REHEARSE_RECORD, 'utf8')) as { v3: Address }).v3;
  await tx(issuer, early, V3, 'issue', [AGENCY, admin.address, 1n, 'by a copied key']);
  stage('migrate', /v3 already holds credits/);
  await tx(issuer, early, V3, 'revoke', [AGENCY, admin.address, 1n, 'issued falsely']);
  stage('migrate');
}
stage('migrate', /never run twice/);
stage('retire-v1');
stage('retire-v2-propose');
stage('pause-v2', /repause-v2/);
// the hard case: nobody came for 15 days and the guardian's proposal lapsed: the same stage makes it again
await later(15n * DAY);
stage('retire-v2-propose');
stage('retire-v2-hand', /TooEarly|repause-v2/); // too early: v2's guardian change waits 7 × changeDelay
// the hard case: the old guardian cancels the meter's change meanwhile, and hand runs after that change would have lapsed
await tx(guardian, v2, V2, 'cancelChange', [await read(v2, V2, 'meterChangeId', ['0x000000000000000000000000000000000000dEaD'])]);
await later(8n * DAY + 60n);
// the stage-0 pause is days old: the issuer could lift it before the handover opens, so the hand stage refuses
stage('retire-v2-hand', true);
const canLift = async () => tx(issuer, v2, V2, 'unpause').then(() => true, () => false);
stage('repause-v2');
const liftedFresh = await canLift(); // a copied issuer key, right after the guardian's fresh pause: refused
// the window lapses before the hand stage ran: refused again; the guardian pauses afresh once more (repeatable)
await later(DAY);
stage('retire-v2-hand', true);
stage('repause-v2');
// the hard case: the hand stage stopped right after its setGuardian step, and was run again only after the window, by
// when a copied issuer key had lifted the guardian's pause: the run sees v2 unpaused and the RetiredGuardian freezes it
await tx(issuer, v2, V2, 'setGuardian', [JSON.parse(readFileSync(env.REHEARSE_RECORD, 'utf8')).retiredGuardian]);
await later(DAY + 60n);
const liftedLate = await canLift();
stage('retire-v2-hand');
const frozenAfterHand = await read(v2, V2, 'pausedByGuardian');
const liftedAfterHand = await canLift();
stage('retire-v2-finish', /TooEarly|ready only from/); // the handover waits changeDelay
// the hard case: finish comes 15 days later, when the handover has expired: refused; hand opens it again, finish carries on
await later(15n * DAY);
stage('retire-v2-finish', /Expired/);
stage('retire-v2-hand');
stage('retire-v2-finish', /TooEarly|ready only from/); // the new handover waits changeDelay again
await later(DAY + 60n);
stage('retire-v2-finish');
stage('retire-v2-hand', /the key given is not/); // v2's issuer is the RetiredRole now: nothing left to hand over

const record = JSON.parse(readFileSync(env.REHEARSE_RECORD, 'utf8')) as { v3: Address; moved: string };
const v3 = record.v3;
const checks: [string, unknown, unknown][] = [
  ['moved everything that was on v2', BigInt(record.moved), onV2],
  ['v3 admin holds it', await read(v3, V3, 'balanceOf', [admin.address]), onV2],
  ['v2 holds nothing', await read(v2, V2, 'totalSupply'), 0n],
  ['the issuer could not lift the guardian\'s fresh pause', liftedFresh, false],
  ['after the window it could (the case freeze answers)', liftedLate, true],
  ['the hand stage left v2 paused by its guardian role', frozenAfterHand, true],
  ['and the issuer could not lift it once the handover was open', liftedAfterHand, false],
  ['v2 paused by its guardian role at the end', await read(v2, V2, 'pausedByGuardian'), true],
];
let failed = 0;
for (const [n, got, want] of checks) { const ok = got === want; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}`); }
// the old contracts are dead for the issuer key: nothing can be issued on v1 or v2 again
for (const [name, c, a] of [['v1', v1, V1], ['v2', v2, V2]] as const) {
  const refused = await tx(issuer, c, a, 'issue', [AGENCY, admin.address, 1n, 'after retirement']).then(() => false, () => true);
  console.log(`  ${refused ? 'ok  ' : 'FAIL'} ${name}: the old issuer key can no longer issue`);
  if (!refused) failed++;
}
// v2's old guardian key cannot bring an issuer back (the lost-key path needs a live guardian; it is retired)
{
  const refused = await tx(guardian, v2, V2, 'proposeIssuer', [a2.address]).then(() => false, () => true);
  console.log(`  ${refused ? 'ok  ' : 'FAIL'} v2: the old guardian key can no longer propose an issuer`);
  if (!refused) failed++;
  const unpaused = await tx(guardian, v2, V2, 'unpause').then(() => true, () => false);
  console.log(`  ${!unpaused ? 'ok  ' : 'FAIL'} v2: nor resume it`);
  if (unpaused) failed++;
}
// and v3 runs: the meter spends once the admin moves credits to a member who joined again
await tx(admin, v3, V3, 'inviteMember', [AGENCY, a1.address]);
await tx(a1, v3, V3, 'acceptInvite', [AGENCY]);
await tx(admin, v3, V3, 'move', [a1.address, 1_000n]);
await tx(meter, v3, V3, 'consume', [a1.address, 10n, 'office:steps', keccak256(toHex('usage:v3'))]);
console.log('  ok   v3: a member joins again, receives credits and the meter spends them');
// ── a payment becomes credits, use burns them, a refund takes back the rest ──
{
  const minter = privateKeyToAccount(keccak256(toHex('rehearsal minter'))), buyer = privateKeyToAccount(keccak256(toHex('rehearsal buyer')));
  const SHOP = keccak256(toHex('agency:rehearsal-buyer')), PAY = 'stripe:cs_rehearsal';
  const refused = (p: Promise<unknown>) => p.then(() => false, () => true);
  stage('minter-set', /minter-propose first/);
  env.MINT_CAP = '50000';
  env.MINTER = minter.address;
  stage('minter-propose', /at least 100000/);
  env.MINT_CAP = '100000';
  env.MINTER = meter.address;
  stage('minter-propose', /another role/);
  env.MINTER = minter.address;
  stage('minter-propose');
  stage('minter-propose'); // run twice: the same proposal, nothing new is sent
  stage('minter-set', /TooEarly/);
  await later(DAY + 60n);
  stage('minter-set');
  const supply = await read(v3, V3, 'totalSupply') as bigint;
  await tx(minter, v3, V3, 'createAgency', [SHOP, buyer.address, 'Buyer']);
  await tx(minter, v3, V3, 'mintPaid', [SHOP, buyer.address, 1_000n, PAY]);
  const twice = await refused(tx(minter, v3, V3, 'mintPaid', [SHOP, buyer.address, 1_000n, PAY]));
  await tx(meter, v3, V3, 'consume', [buyer.address, 3n, 'office:steps', keccak256(toHex('usage:paid'))]);
  const left = await read(v3, V3, 'balanceOf', [buyer.address]);
  const burnt = await read(v3, V3, 'totalSupply');
  await tx(minter, v3, V3, 'reversePaid', [PAY, 1_000n]);
  const [, , , reversed, shortfall] = await read(v3, V3, 'payments', [keccak256(toHex(PAY))]) as [Hex, Address, bigint, bigint, bigint];
  // the guardian's emergency stage, with a step of the issuer's that can never land (its key taken off the allowlist)
  const rec = JSON.parse(readFileSync(env.REHEARSE_RECORD, 'utf8')) as { steps: Record<string, unknown> };
  const nonce = await pub.getTransactionCount({ address: issuer.address }) + 5;
  const raw = await issuer.signTransaction({ chainId: 31337, type: 'legacy', nonce, gas: 21_000n, gasPrice: 0n, to: issuer.address });
  rec.steps['v3 stuck'] = { raw, hash: keccak256(raw), nonce, from: issuer.address, since: 0 };
  writeFileSync(env.REHEARSE_RECORD, JSON.stringify(rec));
  // and a new ceiling for the same key, proposed and its setMinter signed but not landed: it must not bring the key back
  await tx(issuer, v3, V3, 'proposeMinter', [minter.address, 200_000n]);
  await later(DAY + 60n);
  stage('minter-drop');
  const back = await refused(tx(issuer, v3, V3, 'setMinter', [minter.address, 200_000n]));
  for (const [n, ok] of [
    ['v3: 1,000 credits paid, 3 used: 997 left, 3 burnt', left === 997n && burnt === supply + 997n],
    ['v3: the same payment is not minted twice', twice],
    ['v3: the refund burnt the 997 and recorded the 3', reversed === 1_000n && shortfall === 3n && await read(v3, V3, 'totalSupply') === supply],
    ['v3: a change signed before the drop does not bring the minter back', back],
    ['v3: a dropped minter mints nothing', await refused(tx(minter, v3, V3, 'mintPaid', [SHOP, buyer.address, 1n, 'stripe:cs_after']))],
  ] as const) { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}`); if (!ok) failed++; }
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nrehearsal passed');
if (failed) process.exit(1);
