/**
 * Rehearses the whole RegistryAnchorV3 go-live on a local Hardhat node standing in for DRIVE 369 Network (chain
 * 6290369, Shanghai), with throwaway keys only. Nothing here can reach the real chain: it refuses any RPC that is not
 * 127.0.0.1 or localhost.
 *
 *   npx hardhat node --network drive369Rehearsal          (one terminal, from packages/contracts)
 *   npx tsx packages/contracts/scripts/rehearse-registry-v3.ts   (another, from the repository root, which resolves
 *                                                          @ghostdrive/protocol; REHEARSAL_RPC defaults to
 *                                                          http://127.0.0.1:8545)
 *
 * It runs, in order and as the owner would:
 *   1. three evaluators make keys and cards with the evaluator kit (scripts/registry-evaluator);
 *   2. the deploy pack (scripts/deploy-registry-v3-drive369.ts): --check, the deploy, and a second run that only reads
 *      back (no step is sent twice); Safe owner = a throwaway key, threshold 1;
 *   3. a real registry batch (src/components/zk/registryBatch.ts runBatch, o1js proving against the pinned key) over a
 *      two-entry manifest, each entry signed by two evaluators for its position and this committee;
 *   4. two evaluators sign the checkpoint with the kit's sign-checkpoint (it checks the manifest folds to the head);
 *   5. the two publishers publish it: the first endorses, the second anchors;
 *   6. the light client (src/components/zk/anchorClient.ts syncFromAnchor) reads it back and verifies the SNARK;
 *   7. an admin change through the Safe and the timelock (scripts/registry-v3-admin.ts): refused directly, scheduled,
 *      refused before 72 h, executed after; and a second change cancelled by the owner's own canceller role;
 *   8. the owner's real path: the script prints the transaction (no key file, --from) and the owner's wallet sends it;
 *   9. 1-of-1 → 2-of-2: a second owner is added, then a call needs both (approve, then send), and the new owner gets
 *      the cancel role through the timelock.
 * Exits 1 on the first step that does not hold.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createPublicClient, createWalletClient, defineChain, http, keccak256, toHex, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Field, PrivateKey, PublicKey } from 'o1js';
import { MemoryBlockstore, VerifyingBlockstore } from '@ghostdrive/protocol';
import { committeeOf, type CommitteeCard } from '../../../src/components/zk/registryCommittee.ts';
import { makeCommittee, signEntry, verifyCheckpointV2, PINNED_V2_VK } from '../../../src/components/zk/registryV2.ts';
import { KERNELBOARD_V5, proposalEntryHash, type Manifest } from '../../../src/components/zk/registryEntries.ts';
import { runBatch, type EntrySignatures } from '../../../src/components/zk/registryBatch.ts';
import { checkpointSignatures } from '../../../src/components/zk/registryAnchorAbi.ts';
import { proofCid, syncFromAnchor } from '../../../src/components/zk/anchorClient.ts';
import { CHAIN_ID } from './lib/registryV3.ts';

const RPC = process.env.REHEARSAL_RPC ?? 'http://127.0.0.1:8545';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(RPC)) throw new Error('the rehearsal runs only against a local node');
// Hardhat's well-known development keys (mnemonic "test test … junk"): public, worthless, local only
const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', // deployer
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', // Safe owner
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', // publisher A
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6', // publisher B
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a', // second Safe owner, added later
] as const;
type Account = ReturnType<typeof privateKeyToAccount>;
const [, owner, pubA, pubB, owner2] = KEYS.map((k) => privateKeyToAccount(k)) as [Account, Account, Account, Account, Account];

const chain = defineChain({ id: CHAIN_ID, name: 'rehearsal', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
if (Number(await pub.getChainId()) !== CHAIN_ID) throw new Error(`${RPC} is not a chain ${CHAIN_ID} rehearsal node: start it with npx hardhat node --network drive369Rehearsal`);
// the real chain can also answer on a loopback URL (a tunnel): only a Hardhat node is a rehearsal node
if (!/^HardhatNetwork\//.test(String(await pub.request({ method: 'web3_clientVersion' as never }).catch(() => '')))) throw new Error(`${RPC} is not a Hardhat node`);

const dir = mkdtempSync(join(tmpdir(), 'registry-v3-rehearsal-'));
const keyFile = (name: string, k: string) => { const f = join(dir, name); writeFileSync(f, `${k}\n`, { mode: 0o600 }); return f; };
const ok = (what: string, cond: boolean) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) process.exit(1); };
const here = new URL('.', import.meta.url).pathname;
const TSX = new URL('../node_modules/.bin/tsx', import.meta.url).pathname;
const KIT = new URL('../../../scripts/registry-evaluator/evaluator.mjs', import.meta.url).pathname;
const kit = (home: string, ...args: string[]) => execFileSync(process.execPath, [KIT, ...args], { env: { ...process.env, EVALUATOR_HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tsx = (script: string, env: Record<string, string>, ...args: string[]) => execFileSync(TSX, [join(here, script), ...args], { cwd: join(here, '..'), env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const fails = (f: () => unknown): string => { try { f(); return ''; } catch (e) { return String((e as { stderr?: string }).stderr ?? e); } };

// 1. three evaluators, their keys and cards
const homes = [0, 1, 2].map((i) => { const h = join(dir, `evaluator-${i}`); kit(h, 'init'); return h; });
const cards = homes.map((h, i) => JSON.parse(kit(h, 'card', '--name', `Rehearsal Evaluator ${i + 1}`)) as CommitteeCard);
const params = await committeeOf(cards);
const committeeFile = join(dir, 'committee.json'); writeFileSync(committeeFile, JSON.stringify({ version: 1, cards }));
const publishersFile = join(dir, 'publishers.json'); writeFileSync(publishersFile, JSON.stringify({ publishers: { a: pubA.address, b: pubB.address } }));
ok('three evaluator cards from the kit make a committee', params.signers.length === 3);

// 2. the deploy pack
const recordFile = join(dir, 'record.json');
const deployEnv = { REHEARSAL: '1', DRIVE369_RPC: RPC, DEPLOYER_KEY_FILE: keyFile('deployer.key', KEYS[0]), SAFE_OWNERS: owner.address, REHEARSAL_COMMITTEE_FILE: committeeFile, REHEARSAL_PUBLISHERS_FILE: publishersFile, REHEARSAL_RECORD: recordFile };
ok('the pack refuses to run without Safe owners', /SAFE_OWNERS is required/.test(fails(() => tsx('deploy-registry-v3-drive369.ts', { ...deployEnv, SAFE_OWNERS: '' }, '--check'))));
ok('the pack refuses the DAO admin as a Safe owner', /DAO admin/.test(fails(() => tsx('deploy-registry-v3-drive369.ts', { ...deployEnv, SAFE_OWNERS: '0x43CcBA765fA9C92C0922B02A73dc231F042b1F9A' }, '--check'))));
ok('--check sends nothing', /check only: nothing sent/.test(tsx('deploy-registry-v3-drive369.ts', deployEnv, '--check')));
const out = tsx('deploy-registry-v3-drive369.ts', deployEnv);
process.stdout.write(out.split('\n').filter((l) => /^ {2}(ok|FAIL)/.test(l)).map((l) => `     deploy read-back:${l}\n`).join(''));
ok('deploy: every read-back holds', !/FAIL/.test(out) && /anchor eip712Domain\(\) runs/.test(out));
const again = tsx('deploy-registry-v3-drive369.ts', deployEnv);
ok('a second run sends nothing and reads everything back again', /done {11}anchor at/.test(again) && !/FAIL/.test(again));
// an organisation's own layout, by the same pack: 3 of 5 administrators, and a separate oversight Safe 2 of 3
{
  const person = (n: number): Address => privateKeyToAccount(keccak256(toHex(`rehearsal person ${n}`))).address;
  const orgRecord = join(dir, 'record-org.json');
  const org = { ...deployEnv, REHEARSAL_RECORD: orgRecord, SAFE_OWNERS: [1, 2, 3, 4, 5].map(person).join(), SAFE_THRESHOLD: '3', OVERSIGHT_OWNERS: [6, 7, 8].map(person).join(), OVERSIGHT_THRESHOLD: '2' };
  ok('organisation: an administrator cannot also oversee', /must not be those who can stop it/.test(fails(() => tsx('deploy-registry-v3-drive369.ts', { ...org, OVERSIGHT_OWNERS: [5, 6, 7].map(person).join() }, '--check'))));
  ok('organisation: oversight by one key is refused', /at least 2/.test(fails(() => tsx('deploy-registry-v3-drive369.ts', { ...org, OVERSIGHT_THRESHOLD: '1' }, '--check'))));
  const o = tsx('deploy-registry-v3-drive369.ts', org);
  ok('organisation: 3 of 5 administer, 2 of 3 oversee, no single person can cancel', !/FAIL/.test(o) && /ok {3}timelock: no single person can cancel/.test(o) && /ok {3}oversight Safe: owners and threshold/.test(o));
  const o2 = tsx('deploy-registry-v3-drive369.ts', org);
  ok('organisation: a second run sends nothing', /done {11}oversightSafe at/.test(o2) && !/FAIL/.test(o2));
  ok('organisation: the record cannot be taken for a deployment without oversight', /made for another/.test(fails(() => tsx('deploy-registry-v3-drive369.ts', { ...org, OVERSIGHT_OWNERS: '', OVERSIGHT_THRESHOLD: '' }))));
}
const record = JSON.parse(readFileSync(recordFile, 'utf8')) as { anchor: { address: Address }; timelock: { address: Address }; safe: { address: Address }; signers: Address[]; committeeHashField: string };
const anchor = record.anchor.address;
const abi = (JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchorV3.sol/RegistryAnchorV3.json', import.meta.url), 'utf8')) as { abi: Abi }).abi;

// 3. a real batch: two entries, each signed by two evaluators for its position and this committee
const committee = makeCommittee(params.pastaKeys.map((k) => PublicKey.fromBase58(k)));
const pasta = homes.map((h) => PrivateKey.fromBase58(readFileSync(join(h, 'pasta.key'), 'utf8').trim()));
const entries = [11, 12].map((proposal, i) => {
  const contentHash = createHash('sha256').update(`rehearsal proposal ${proposal}`).digest('hex');
  return { proposal, contentHash, entryHash: proposalEntryHash({ board: KERNELBOARD_V5, proposal, contentHash }).toString(), level: 3 + i };
});
const manifest: Manifest = { version: 1, chainId: 6290369, board: KERNELBOARD_V5, entries };
const manifestFile = join(dir, 'manifest.json'); writeFileSync(manifestFile, JSON.stringify(manifest));
const records = new Map<string, EntrySignatures>(entries.map((e, index) => [e.entryHash, {
  entryHash: e.entryHash, index, score: 90 + index, level: e.level,
  signatures: [0, 2].map((s) => ({ pasta: params.pastaKeys[s]!, signature: signEntry(pasta[s]!, committee.hash(), index, Field(BigInt(e.entryHash)), 90 + index, e.level).toBase58() })),
}]));
const t0 = Date.now();
const batch = await runBatch({
  committee, committeeKeys: params.pastaKeys, manifest, anchored: null, anchoredProof: null,
  privateOf: (h) => records.get(h) ?? null, chainOf: async (p) => ({ adopted: true, contentHash: entries.find((e) => e.proposal === p)!.contentHash }),
});
ok(`a real batch proves 2 entries against the pinned key ${PINNED_V2_VK.hash.slice(0, 12)}… (${Math.round((Date.now() - t0) / 1000)} s)`, batch.folded === 2 && batch.checkpoint.count === '2');
const a = batch.publishArgs;
// REHEARSAL_KEEP=<dir>: keep the public checkpoint and committee there, so other machines can verify the same proof
if (process.env.REHEARSAL_KEEP) {
  writeFileSync(join(process.env.REHEARSAL_KEEP, 'checkpoint.json'), JSON.stringify(batch.checkpoint));
  writeFileSync(join(process.env.REHEARSAL_KEEP, 'committee.json'), JSON.stringify({ version: 1, cards }));
}

// 4. two evaluators sign the checkpoint with the kit
const signCp = (i: number) => {
  const text = kit(homes[i]!, 'sign-checkpoint', '--manifest', manifestFile, '--anchor', anchor, '--head', a.head, '--count', a.count, '--base-head', a.baseHead, '--base-count', a.baseCount, '--proof-hash', a.proofHash, '--yes');
  const path = join(dir, `checkpoint-signature-${i}.json`); writeFileSync(path, text);
  return { name: `evaluator-${i}`, path, body: JSON.parse(text) as unknown };
};
const args = { head: a.head, count: BigInt(a.count), baseHead: a.baseHead, baseCount: BigInt(a.baseCount), proofHash: a.proofHash };
const signed = [signCp(0), signCp(1)];
const sigs = await checkpointSignatures(anchor, record.signers, args, signed);
ok('two evaluators signed the checkpoint with the kit (EIP-712 version 3)', sigs.length === 2);

// 5. the publishers: each runs registry-publish.ts, the script they run for real; the first endorses, the second anchors
ok('the checkpoint verifies against the pinned key, committee and E2', (await verifyCheckpointV2(batch.checkpoint, record.committeeHashField, batch.checkpoint.proofHash, 2)).length === 0);
const checkpointFile = join(dir, 'checkpoint.json'); writeFileSync(checkpointFile, JSON.stringify(batch.checkpoint));
const publishEnv = { REHEARSAL: '1', DRIVE369_RPC: RPC, REHEARSAL_MANIFEST_FILE: manifestFile, REHEARSAL_RECORD: recordFile };
const publish = (key: string, ...more: string[]) => tsx('registry-publish.ts', { ...publishEnv, PUBLISHER_KEY_FILE: key }, '--checkpoint', checkpointFile, '--sigs', signed.map((x) => x.path).join(), ...more);
const keyA = keyFile('publisher-a.key', KEYS[2]); const keyB = keyFile('publisher-b.key', KEYS[3]);
const count = () => pub.readContract({ address: anchor, abi, functionName: 'checkpointCount' });
ok('the publishing script refuses one evaluator\'s signature', fails(() => tsx('registry-publish.ts', { ...publishEnv, PUBLISHER_KEY_FILE: keyA }, '--checkpoint', checkpointFile, '--sigs', signed[0]!.path)) !== '');
const other = join(dir, 'other-manifest.json'); writeFileSync(other, JSON.stringify({ ...manifest, entries: [] }));
ok('the publishing script refuses a checkpoint that is not the manifest\'s', /not the manifest's/.test(fails(() => tsx('registry-publish.ts', { ...publishEnv, REHEARSAL_MANIFEST_FILE: other, PUBLISHER_KEY_FILE: keyA }, '--checkpoint', checkpointFile, '--sigs', signed.map((x) => x.path).join()))));
ok('publisher A: --check sends nothing', /check only/.test(publish(keyA, '--check')) && await count() === 0n);
ok('publisher A endorses', /^endorsed/m.test(publish(keyA)) && await count() === 0n);
ok('publisher A again: nothing is sent', /already endorsed/.test(publish(keyA)) && await count() === 0n);
ok('publisher B anchors it', /^anchored: checkpoint count 2/m.test(publish(keyB)) && await count() === 1n);
ok('publisher B again: nothing is sent', /anchored already/.test(publish(keyB)) && await count() === 1n);

// 6. the light client reads it back and verifies the SNARK
const blocks = new MemoryBlockstore();
await blocks.put(proofCid(batch.checkpoint.proofHash), new TextEncoder().encode(batch.checkpoint.proofJson));
const report = await syncFromAnchor({ client: pub as Parameters<typeof syncFromAnchor>[0]['client'], address: anchor, proofSource: new VerifyingBlockstore(blocks), pinnedVkHash: PINNED_V2_VK.hash, verify: verifyCheckpointV2 });
ok(`the light client verifies the anchored checkpoint (${report.verifyMs} ms): ${report.status}${report.problems.length ? ` ${report.problems.join('; ')}` : ''}`, report.status === 'verified' && report.latest?.count === 2n);

// 7. an admin change through the Safe and the 72 h timelock
const adminEnv = { DRIVE369_RPC: RPC, REGISTRY_V3_RECORD: recordFile, KEY_FILE: keyFile('owner.key', KEYS[1]) };
const call = ['--fn', 'setPublisherThreshold', '--args', '[1]', '--salt', 'rehearsal: one publisher'];
const ownerWallet = createWalletClient({ account: owner, chain, transport: http(RPC) });
ok('the Safe owner cannot call the anchor directly', /NotAdmin|0x7bfa4b9f|revert/i.test(await ownerWallet.writeContract({ address: anchor, abi, functionName: 'setPublisherThreshold', args: [1n], chain }).then(() => '', (e: unknown) => String(e))));
tsx('registry-v3-admin.ts', adminEnv, 'schedule', ...call);
ok('scheduled through the Safe; it waits', /waiting until/.test(tsx('registry-v3-admin.ts', adminEnv, 'status', ...call)));
ok('execute before 72 h is refused', /not ready/.test(fails(() => tsx('registry-v3-admin.ts', adminEnv, 'execute', ...call))));
const later = async (s: number) => { await pub.request({ method: 'evm_increaseTime' as never, params: [s] as never }); await pub.request({ method: 'evm_mine' as never, params: [] as never }); };
await later(72 * 3600);
tsx('registry-v3-admin.ts', adminEnv, 'execute', ...call);
ok('executed after 72 h: publisherThreshold is 1', await pub.readContract({ address: anchor, abi, functionName: 'publisherThreshold' }) === 1n);
const back = ['--fn', 'setPublisherThreshold', '--args', '[2]', '--salt', 'rehearsal: back to two'];
tsx('registry-v3-admin.ts', adminEnv, 'schedule', ...back);
tsx('registry-v3-admin.ts', adminEnv, 'cancel', ...back); // the owner's own address is a canceller
await later(72 * 3600);
ok('a cancelled change never runs', /not scheduled/.test(tsx('registry-v3-admin.ts', adminEnv, 'status', ...back)) && await pub.readContract({ address: anchor, abi, functionName: 'publisherThreshold' }) === 1n);
// 8. the owner's real path: no key file here; the script prints to/data and the owner's own wallet sends them
const noKey = { DRIVE369_RPC: RPC, REGISTRY_V3_RECORD: recordFile };
const printed = (text: string) => { const to = /\n {2}to {3}(0x[0-9a-fA-F]{40})/.exec(text)?.[1]; const data = /\n {2}data (0x[0-9a-fA-F]+)/.exec(text)?.[1]; if (!to || !data) throw new Error(`no transaction printed:\n${text}`); return { to: to as Address, data: data as Hex }; };
const sendFrom = async (who: Account, t: { to: Address; data: Hex }) => { const w = createWalletClient({ account: who, chain, transport: http(RPC) }); return (await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ ...t, chain }) })).status; };
const viaWallet = ['--fn', 'setPublisherThreshold', '--args', '[2]', '--salt', 'rehearsal: printed for a wallet'];
ok('without a key file the script needs --from', /--from <owner address>/.test(fails(() => tsx('registry-v3-admin.ts', noKey, 'schedule', ...viaWallet))));
ok('a printed schedule, sent from the owner\'s wallet, is scheduled', await sendFrom(owner, printed(tsx('registry-v3-admin.ts', noKey, 'schedule', ...viaWallet, '--from', owner.address))) === 'success'
  && /waiting until/.test(tsx('registry-v3-admin.ts', noKey, 'status', ...viaWallet)));
await sendFrom(owner, printed(tsx('registry-v3-admin.ts', noKey, 'cancel', ...viaWallet, '--from', owner.address)));

// 9. a second owner: 1-of-1 becomes 2-of-2, then every Safe transaction needs both
const SAFE_READ = [{ type: 'function', name: 'getThreshold', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] }, { type: 'function', name: 'getOwners', stateMutability: 'view', inputs: [], outputs: [{ type: 'address[]' }] }] as const;
tsx('registry-v3-admin.ts', adminEnv, 'add-owner', '--owner', owner2.address, '--threshold', '2');
ok('the Safe is now 2 of 2, with no redeploy', await pub.readContract({ address: record.safe.address, abi: SAFE_READ, functionName: 'getThreshold' }) === 2n
  && (await pub.readContract({ address: record.safe.address, abi: SAFE_READ, functionName: 'getOwners' })).length === 2);
const owner2Env = { ...adminEnv, KEY_FILE: keyFile('owner2.key', KEYS[4]) };
const grant = ['--target', 'timelock', '--fn', 'grantRole', '--args', JSON.stringify(['CANCELLER_ROLE', owner2.address]), '--salt', 'rehearsal: owner 2 cancels'];
ok('one owner alone can no longer schedule', /needs 2 owners/.test(fails(() => tsx('registry-v3-admin.ts', adminEnv, 'schedule', ...grant))));
tsx('registry-v3-admin.ts', owner2Env, 'approve', '--step', 'schedule', ...grant);
tsx('registry-v3-admin.ts', adminEnv, 'schedule', ...grant);
tsx('registry-v3-admin.ts', owner2Env, 'approve', '--step', 'execute', ...grant); // approved while it waits
await later(72 * 3600);
tsx('registry-v3-admin.ts', adminEnv, 'execute', ...grant);
const TL_READ = [{ type: 'function', name: 'hasRole', stateMutability: 'view', inputs: [{ type: 'bytes32' }, { type: 'address' }], outputs: [{ type: 'bool' }] }] as const;
ok('with both owners: scheduled, approved while waiting, executed after 72 h; owner 2 now cancels', await pub.readContract({ address: record.timelock.address, abi: TL_READ, functionName: 'hasRole', args: [keccak256(toHex('CANCELLER_ROLE')), owner2.address] }));
console.log(`rehearsal passed (files in ${dir})`);
process.exit(0);
