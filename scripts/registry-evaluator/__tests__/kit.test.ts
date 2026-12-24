/**
 * The evaluator kit (plan 044 step 2a), run the way an evaluator runs it: as a program, in its own key folder. Its
 * cards must check with src/components/zk/registryCommittee.ts, its entry signatures with the circuit's message, its
 * checkpoint signatures with RegistryAnchor's EIP-712 digest.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Field, Poseidon, PublicKey, Signature } from 'o1js';
import { hashTypedData, recoverTypedDataAddress, type Hex } from 'viem';
import { anchorTypedData } from '../../../packages/contracts/scripts/lib/signing';
import { attestationMessage } from '../../../src/components/zk/RegistryV2Program';
import { cardProblem, committeeOf, parseCard, type CommitteeCard } from '../../../src/components/zk/registryCommittee';
import { BOARD_ABI, checkpointTypedData, committeeHashOf, entryMessage, foldHead as kitFoldHead, KERNELBOARD_V5, manifestProblems as kitManifestProblems, proposalContentHash as kitContentHash, proposalEntryText as kitEntryText } from '../evaluator.mjs';
import { foldHead } from '../../../src/components/zk/registryBatch';
import { fieldToBytes32 } from '../../../src/components/zk/registryAnchor';
import { manifestProblems, proposalContentHash, proposalEntryHash, proposalEntryText, type Manifest } from '../../../src/components/zk/registryEntries';
import { fakeBoard } from './fakeBoard';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const PINNED_ENTRY_HASH = '16822477571885548333419879695937067008462631934946921832636850153567008752403';

const KIT = new URL('../evaluator.mjs', import.meta.url).pathname;
const run = (home: string, ...args: string[]) => execFileSync(process.execPath, [KIT, ...args], { env: { ...process.env, EVALUATOR_HOME: home }, encoding: 'utf8' });
const fails = (home: string, ...args: string[]) => { try { run(home, ...args); return ''; } catch (e) { return String((e as { stderr?: string }).stderr ?? e); } };
const evaluator = (name: string) => {
  const home = join(mkdtempSync(join(tmpdir(), 'evaluator-')), 'keys');
  const init = run(home, 'init');
  const card = JSON.parse(run(home, 'card', '--name', name)) as CommitteeCard;
  return { home, init, card };
};
const out = (s: string) => JSON.parse(s) as { signature: string };
// the kit as a child that does not block this process (the fake board answers on this event loop)
const runAsync = async (home: string, ...args: string[]) => (await promisify(execFile)(process.execPath, [KIT, ...args], { env: { ...process.env, EVALUATOR_HOME: home }, encoding: 'utf8' })).stdout;
const failsAsync = async (home: string, ...args: string[]) => { try { await runAsync(home, ...args); return ''; } catch (e) { return String((e as { stderr?: string }).stderr ?? e); } };
const [a, b, c] = [evaluator('Owner'), evaluator('Second Person'), evaluator('Third Person')];
/** A public manifest of these proposals (each with its own content), and the file an evaluator would pass. */
const manifestOf = async (proposals: number[]): Promise<Manifest> => ({ version: 1, chainId: 6290369, board: KERNELBOARD_V5, entries: await Promise.all(proposals.map(async (proposal, i) => {
  const contentHash = await proposalContentHash({ title: `proposal ${proposal}`, body: 'adopted', link: '' });
  return { proposal, contentHash, entryHash: proposalEntryHash({ board: KERNELBOARD_V5, proposal, contentHash }).toString(), level: 2 + (i % 5) };
})) });
const writeManifest = (m: Manifest) => { const f = join(mkdtempSync(join(tmpdir(), 'manifest-')), 'manifest.json'); writeFileSync(f, JSON.stringify(m)); return f; };
const writeJson = (v: unknown) => { const f = join(mkdtempSync(join(tmpdir(), 'committee-')), 'committee.json'); writeFileSync(f, JSON.stringify(v)); return f; };

describe('the registry evaluator kit', () => {
  it('makes its two keys once, private to the user, and never prints them', () => {
    expect(statSync(a.home).mode & 0o777).toBe(0o700);
    for (const f of ['pasta.key', 'evm.key']) {
      expect(statSync(join(a.home, f)).mode & 0o777).toBe(0o600);
      const secret = readFileSync(join(a.home, f), 'utf8').trim();
      expect(a.init).not.toContain(secret);
      expect(JSON.stringify(a.card)).not.toContain(secret);
    }
    expect(fails(a.home, 'init')).toMatch(/never overwritten/);
    // an init that stopped between its two writes says what to do, and never makes a second key beside the first
    const half = join(mkdtempSync(join(tmpdir(), 'evaluator-half-')), 'keys');
    run(half, 'init');
    renameSync(join(half, 'evm.key'), join(half, 'evm.key.gone'));
    expect(fails(half, 'init')).toMatch(/only the pasta key .* move that folder aside/);
  }, 60_000);

  it('runs when its path goes through a symlink', () => {
    // the kit's own folder reached through a symlink (like /tmp → /private/tmp on macOS)
    const dir = mkdtempSync(join(tmpdir(), 'kit-link-'));
    symlinkSync(new URL('..', import.meta.url).pathname, join(dir, 'link'));
    const out = execFileSync(process.execPath, [join(dir, 'link', 'evaluator.mjs'), 'init'], { env: { ...process.env, EVALUATOR_HOME: join(dir, 'keys') }, encoding: 'utf8' });
    expect(out).toMatch(/keys made/);
  }, 60_000);

  it('prints a card both keys signed, bound to chain 6290369', async () => {
    expect(parseCard(a.card.card)?.name).toBe('Owner');
    expect(parseCard(a.card.card)?.made).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(a.card.card).toContain('\nchain 6290369\n');
    expect(await cardProblem(a.card)).toBeNull();
    expect(await cardProblem({ ...a.card, card: a.card.card.replace('name Owner', 'name 0wner') })).toMatch(/Pasta key did not sign/);
    expect(await cardProblem({ ...a.card, pastaSig: b.card.pastaSig })).toMatch(/Pasta key/);
    expect(await cardProblem({ ...a.card, evmSig: b.card.evmSig })).toMatch(/EVM key/);
    expect(await cardProblem({ ...a.card, card: a.card.card.replace('chain 6290369', 'chain 1') })).toMatch(/format/);
    expect(await cardProblem({ card: 'x' })).toMatch(/not a card/);
  }, 60_000);

  it('builds the committee only from three distinct, checked cards', async () => {
    const p = await committeeOf([a.card, b.card, c.card]);
    expect(p.names).toEqual(['Owner', 'Second Person', 'Third Person']);
    expect(p.committeeHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(p.signers.map((s) => s.toLowerCase())).toEqual([a, b, c].map((e) => parseCard(e.card.card)!.evm.toLowerCase()));
    await expect(committeeOf([a.card, b.card])).rejects.toThrow(/exactly 3/);
    await expect(committeeOf([a.card, b.card, a.card])).rejects.toThrow(/share/);
    await expect(committeeOf([a.card, b.card, { ...c.card, evmSig: a.card.evmSig }])).rejects.toThrow(/card 3/);
  }, 60_000);

  it('signs only an adopted proposal it read itself, for its manifest position and committee, with the message the circuit checks', async () => {
    const board = await fakeBoard({ 3: { status: 5, title: 'Pin proofs on two nodes', body: 'Both publishers keep every proof.', link: 'https://example.org/p3' }, 4: { status: 4, title: 'Open', body: 'still voting', link: '' } });
    const contentHash = await proposalContentHash({ title: 'Pin proofs on two nodes', body: 'Both publishers keep every proof.', link: 'https://example.org/p3' });
    const entry = proposalEntryHash({ board: KERNELBOARD_V5, proposal: 3, contentHash });
    // proposal 3 is the second entry of the manifest (position 1), at level E4
    const listed = { proposal: 3, contentHash, entryHash: entry.toString(), level: 4 };
    const first = (await manifestOf([9])).entries[0]!;
    const m: Manifest = { version: 1, chainId: 6290369, board: KERNELBOARD_V5, entries: [first, listed] };
    const committeeFile = writeJson({ cards: [a.card, b.card, c.card] });
    const files = ['--manifest', writeManifest(m), '--committee', committeeFile];
    const committee = (await committeeOf([a.card, b.card, c.card])).committeeHashField;
    // the kit hashes the committee exactly as the circuit does
    expect(committeeHashOf({ Poseidon, PublicKey }, [a, b, c].map((e) => parseCard(e.card.card)!.pasta))).toBe(committee);
    try {
      const signed = JSON.parse(await runAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', board.url, '--yes')) as { entry: string; contentHash: string; signature: string; private: string; index: number; committee: string };
      expect(signed.contentHash).toBe(contentHash);
      expect(signed.entry).toBe(entry.toString());
      expect(signed.private).toMatch(/never publish/);
      expect(signed.index).toBe(1);
      expect(signed.committee).toBe(committee);
      const msg = attestationMessage(Field(committee), Field(1), entry, Field(91), Field(4));
      const pasta = PublicKey.fromBase58(parseCard(b.card.card)!.pasta);
      expect(Signature.fromBase58(signed.signature).verify(pasta, msg).toBoolean()).toBe(true);
      // the kit's message is the circuit's, field for field; and a signature for another position or committee fails
      expect(entryMessage({ Field }, { committee, index: 1, entry: entry.toString(), score: 91, level: 4 }).map(String)).toEqual(msg.map(String));
      expect(Signature.fromBase58(signed.signature).verify(pasta, attestationMessage(Field(committee), Field(0), entry, Field(91), Field(4))).toBoolean()).toBe(false);
      expect(Signature.fromBase58(signed.signature).verify(pasta, attestationMessage(Field(committee).add(1), Field(1), entry, Field(91), Field(4))).toBoolean()).toBe(false);
      // the manifest decides position and level; the committee file must name this evaluator, with cards that check
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '5', ...files, '--rpc', board.url, '--yes')).toMatch(/at level E4, not E5/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', '--manifest', writeManifest({ ...m, entries: [first] }), '--committee', committeeFile, '--rpc', board.url, '--yes')).toMatch(/not in the manifest/);
      const stranger = evaluator('Stranger');
      expect(await failsAsync(stranger.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', board.url, '--yes')).toMatch(/not on any card/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', '--manifest', writeManifest(m), '--committee', writeJson({ cards: [a.card, b.card, { ...c.card, evmSig: a.card.evmSig }] }), '--rpc', board.url, '--yes')).toMatch(/card 3 is not signed/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', '--committee', committeeFile, '--rpc', board.url, '--yes')).toMatch(/--manifest/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', '--manifest', writeManifest(m), '--rpc', board.url, '--yes')).toMatch(/--committee/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '4', '--score', '91', '--level', '4', ...files, '--rpc', board.url)).toMatch(/is Open, not Adopted/);
      // nothing is signed until the evaluator has read it and says --yes
      expect(await runAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', board.url)).toBe('');
      // the board is pinned
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', board.url, '--board', '0x000000000000000000000000000000000000dead', '--yes')).toMatch(/--board is not offered/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '84', '--level', '4', ...files, '--rpc', board.url)).toMatch(/not admitted/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '1', ...files, '--rpc', board.url)).toMatch(/evidence level/);
    } finally { await board.close(); }
    // an RPC that answers another proposal, another status, bytes that are not UTF-8, or disagrees with a second RPC
    const liar = await fakeBoard({ 3: { status: 5, title: 'Proposal SEVEN', body: 'b', link: '', getId: 7 }, 5: { status: 5, title: 't', body: 'b', link: '', getStatus: 6 }, 6: { status: 5, title: 'bad \uFFFD', body: 'b', link: '' } });
    const honest = await fakeBoard({ 3: { status: 5, title: 'Pin proofs on two nodes', body: 'Both publishers keep every proof.', link: 'https://example.org/p3' } });
    const twin = await fakeBoard({ 3: { status: 5, title: 'Pin proofs on two nodes!', body: 'Both publishers keep every proof.', link: 'https://example.org/p3' } });
    try {
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', liar.url, '--yes')).toMatch(/another proposal or another status/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '5', '--score', '91', '--level', '4', ...files, '--rpc', liar.url, '--yes')).toMatch(/another proposal or another status/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '6', '--score', '91', '--level', '4', ...files, '--rpc', liar.url, '--yes')).toMatch(/U\+FFFD/);
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', `${honest.url},${twin.url}`, '--yes')).toMatch(/RPCs disagree/);
      // the same RPC twice is one RPC: it says so; --rpc given twice is refused (comma form only)
      expect(JSON.parse(await runAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', `${honest.url},${honest.url}/`, '--yes'))).toMatchObject({ proposal: 3 });
      expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', honest.url, '--rpc', twin.url, '--yes')).toMatch(/--rpc once/);
    } finally { await liar.close(); await honest.close(); await twin.close(); }
    const other = await fakeBoard({ 3: { status: 5, title: 't', body: 'b', link: '' } }, 1);
    try { expect(await failsAsync(b.home, 'sign-entry', '--proposal', '3', '--score', '91', '--level', '4', ...files, '--rpc', other.url)).toMatch(/not DRIVE 369 Network/); } finally { await other.close(); }
  }, 60_000);

  it('decodes KernelBoard v5 as the contract defines it', () => {
    const sol = readFileSync(new URL('../../../packages/contracts/contracts/economy/KernelBoardV5.sol', import.meta.url), 'utf8');
    const view = /struct View \{([\s\S]*?)\}/.exec(sol)![1]!.split(';').map((l) => l.trim()).filter(Boolean).map((l) => l.split(/\s+/).pop());
    const fields = ((BOARD_ABI as { name: string; outputs: { components: { name: string }[] }[] }[]).find((f) => f.name === 'get')!.outputs[0]!.components).map((c) => c.name);
    expect(fields).toEqual(view);
    expect(sol).toMatch(/enum Status \{ Review, Returned, Escalated, Refused, Open, Adopted, NotAdopted, Withdrawn \}/);
    expect(sol).toMatch(/function status\(uint256 id\) public view returns \(Status\)/);
    expect(sol).toMatch(/function get\(uint256 id\) public view returns \(View memory v\)/);
  });

  it('makes the same entry text and hash as the repository, pinned forever', async () => {
    const e = { board: KERNELBOARD_V5, proposal: 7, contentHash: 'ab'.repeat(32) };
    expect(kitEntryText(e)).toBe(proposalEntryText(e));
    expect(kitContentHash({ title: 'é', body: 'b\n', link: '' })).toBe(await proposalContentHash({ title: 'é', body: 'b\n', link: '' }));
    // folded entries are permanent: this vector must never change
    expect(proposalEntryHash(e).toString()).toBe(PINNED_ENTRY_HASH);
  });

  it('signs a checkpoint with RegistryAnchorV3\'s EIP-712 domain and type, only for the manifest\'s head and after --yes', async () => {
    const sol = readFileSync(new URL('../../../packages/contracts/contracts/RegistryAnchorV3.sol', import.meta.url), 'utf8');
    expect(sol).toContain('string private constant NAME = "Ghostdrive RegistryAnchor";');
    expect(sol).toContain('string private constant VERSION = "3";');
    expect(sol).toContain('"Checkpoint(bytes32 head,uint64 count,bytes32 baseHead,uint64 baseCount,bytes32 proofHash)"');
    const m = await manifestOf([3, 4, 5]);
    const manifest = writeManifest(m);
    const args = { anchor: '0x00000000000000000000000000000000000a4c01', head: fieldToBytes32(foldHead(m, 3)), count: '3', baseHead: `0x${'00'.repeat(32)}`, baseCount: '0', proofHash: `0x${'22'.repeat(32)}` };
    const sign = (a: typeof args, ...extra: string[]) => ['sign-checkpoint', '--manifest', manifest, '--anchor', a.anchor, '--head', a.head, '--count', a.count, '--base-head', a.baseHead, '--base-count', a.baseCount, '--proof-hash', a.proofHash, ...extra];
    // without --yes it shows what would be signed and signs nothing
    expect(run(c.home, ...sign(args))).toBe('');
    const cp = out(run(c.home, ...sign(args, '--yes')));
    // the same digest as the contract suite's own signer (packages/contracts/test/RegistryAnchor.ts signs with it)
    const theirs = anchorTypedData(args.anchor as Hex, 6290369, { head: args.head, count: 3n, baseHead: args.baseHead as Hex, baseCount: 0n, proofHash: args.proofHash as Hex }, '3');
    expect(hashTypedData(checkpointTypedData(args))).toBe(hashTypedData(theirs));
    const signer = await recoverTypedDataAddress({ ...checkpointTypedData(args), signature: cp.signature as Hex });
    expect(signer.toLowerCase()).toBe(parseCard(c.card.card)!.evm.toLowerCase());
    expect(fails(c.home, ...sign({ ...args, count: '0' }, '--yes'))).toMatch(/above --base-count/);
    // a base that is the manifest's too: entries 2–3 on top of entry 1
    expect(out(run(c.home, ...sign({ ...args, baseHead: fieldToBytes32(foldHead(m, 1)), baseCount: '1' }, '--yes'))).signature).toMatch(/^0x/);
  }, 60_000);

  it('refuses to sign a checkpoint the manifest does not fold to: an entry twice, another order, too many, another base (REG-4)', async () => {
    const m = await manifestOf([3, 4]);
    const manifest = writeManifest(m);
    const [e3] = m.entries;
    const sign = (head: string, count: string, baseHead = `0x${'00'.repeat(32)}`, baseCount = '0', file = manifest) => fails(c.home, 'sign-checkpoint', '--manifest', file, '--anchor', '0x00000000000000000000000000000000000a4c01', '--head', head, '--count', count, '--base-head', baseHead, '--base-count', baseCount, '--proof-hash', `0x${'22'.repeat(32)}`, '--yes');
    // one signed entry folded twice: a proof of it verifies, but it is not the manifest's head
    expect(sign(fieldToBytes32(foldHead({ ...m, entries: [e3!, e3!] }, 2)), '2')).toMatch(/do not fold to --head\. Not signing/);
    expect(sign(fieldToBytes32(foldHead({ ...m, entries: [m.entries[1]!, e3!] }, 2)), '2')).toMatch(/do not fold to --head/);
    expect(sign(fieldToBytes32(foldHead(m, 2)), '3')).toMatch(/holds only 2/);
    expect(sign(fieldToBytes32(foldHead(m, 2)), '2', `0x${'11'.repeat(32)}`, '1')).toMatch(/do not fold to --base-head/);
    // a manifest that repeats an entry is refused whole
    expect(sign(fieldToBytes32(foldHead(m, 1)), '1', undefined, undefined, writeManifest({ ...m, entries: [e3!, e3!] }))).toMatch(/twice/);
    expect(fails(c.home, 'sign-checkpoint', '--anchor', '0x00000000000000000000000000000000000a4c01', '--head', fieldToBytes32(foldHead(m, 1)), '--count', '1', '--base-head', `0x${'00'.repeat(32)}`, '--base-count', '0', '--proof-hash', `0x${'22'.repeat(32)}`, '--yes')).toMatch(/--manifest/);
  }, 60_000);

  it('checks a manifest and folds it exactly as the repository does', async () => {
    const m = await manifestOf([3, 4, 9]);
    const o1 = { Field, Poseidon };
    for (const x of [m, { ...m, entries: [m.entries[0]!, m.entries[0]!] }, { ...m, entries: [{ ...m.entries[0]!, proposal: 8 }] }, { ...m, entries: [{ ...m.entries[0]!, level: 7 }] }, { ...m, board: '0x00000000000000000000000000000000000000ff' }]) {
      expect(kitManifestProblems(o1, x).length > 0).toBe(manifestProblems(x).length > 0);
    }
    for (const n of [0, 1, 2, 3]) expect(kitFoldHead(o1, m, n)).toBe(fieldToBytes32(foldHead(m, n)));
  }, 60_000);
});

describe('config/registry-committee.json', () => {
  it('holds only cards that check, and is a full committee once it holds three', async () => {
    const file = JSON.parse(readFileSync(new URL('../../../config/registry-committee.json', import.meta.url), 'utf8')) as { version: number; cards: unknown[] };
    expect(file.version).toBe(1);
    expect(file.cards.length).toBeLessThanOrEqual(3);
    for (const card of file.cards) expect(await cardProblem(card)).toBeNull();
    if (file.cards.length === 3) expect((await committeeOf(file.cards)).signers).toHaveLength(3);
  }, 60_000);
});

describe('config/registry/manifest.json (public: no score, no signature)', () => {
  it('holds only entries whose hash is their proposal and content, once each, at E2–E6', async () => {
    const m = JSON.parse(readFileSync(new URL('../../../config/registry/manifest.json', import.meta.url), 'utf8')) as Manifest;
    expect(manifestProblems(m)).toEqual([]);
    expect(JSON.stringify(m)).not.toMatch(/score|signature/i);
    const contentHash = await proposalContentHash({ title: 't', body: 'b', link: '' });
    const e = { proposal: 3, contentHash, entryHash: proposalEntryHash({ board: KERNELBOARD_V5, proposal: 3, contentHash }).toString(), level: 4 };
    const good: Manifest = { ...m, entries: [e] };
    expect(manifestProblems(good)).toEqual([]);
    expect(manifestProblems({ ...good, entries: [e, e] })[0]).toMatch(/twice/);
    // the same entry hash twice is named as such, even under another proposal number (REG-4)
    expect(manifestProblems({ ...good, entries: [e, { ...e, proposal: 4 }] })).toContain('entry 1: entry hash twice');
    expect(manifestProblems({ ...good, entries: [{ ...e, level: 1 }] })[0]).toMatch(/level/);
    expect(manifestProblems({ ...good, entries: [{ ...e, proposal: 4 }] })[0]).toMatch(/does not match/);
    expect(manifestProblems({ ...good, board: '0x00000000000000000000000000000000000000ff' })[0]).toMatch(/not KernelBoard v5/);
    expect(manifestProblems({ ...good, entries: [{ ...e, score: 91 } as never] })[0]).toMatch(/unexpected field score/);
    expect(manifestProblems({ ...good, signatures: [] } as never)[0]).toMatch(/unexpected field signatures/);
    expect(manifestProblems({ version: 1 } as never)).toEqual(['not a manifest (version, chainId, board, entries[])']);
    expect(manifestProblems({ ...good, entries: [null as never] })[0]).toMatch(/entry 0: not an entry/);
  });
});
