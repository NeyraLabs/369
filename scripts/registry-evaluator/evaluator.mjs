#!/usr/bin/env node
/**
 * Registry evaluator kit (plan 044 step 2a): run by each of the three evaluators of the golden registry on their own
 * device. Standalone: it needs only Node 22+ and two packages (see package.json beside it), never this repository.
 *
 *   node evaluator.mjs init                       make your two keys (once): a Pasta key that signs registry entries
 *                                                 and an EVM key that signs checkpoints for the chain 369 anchor
 *   node evaluator.mjs card --name "Your Name"    print your card: both public keys, signed by both keys, for chain
 *                                                 6290369. Send the card to the owner; it holds no secret
 *   node evaluator.mjs sign-entry --proposal <id> --score <85..100> --level <2..6> --manifest manifest.json
 *                      --committee registry-committee.json [--rpc URL[,URL…]] [--yes]
 *                                                 read an adopted KernelBoard v5 proposal from the chain (every RPC
 *                                                 given must answer the same), find its position in the public
 *                                                 manifest, show it, and with --yes sign the entry for that position
 *                                                 and that committee. The output holds your score: send it privately
 *   node evaluator.mjs sign-checkpoint --manifest manifest.json --anchor 0x… --head 0x… --count <n> --base-head 0x…
 *                      --base-count <n> --proof-hash 0x… [--yes]
 *                                                 check that the public manifest's first base-count and count entries
 *                                                 fold, in its order and each once, to the base head and head; show
 *                                                 what is signed, and with --yes sign that checkpoint for RegistryAnchorV3
 *                                                 on chain 6290369 (EIP-712)
 *
 * The keys live in ~/.drive369-evaluator (or EVALUATOR_HOME): a 0700 folder, two 0600 files, created once and never
 * overwritten. Nothing this kit prints contains a private key. Keep a backup of the folder offline: a lost key means the
 * committee must be replaced (a new registry genesis).
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const CHAIN_ID = 6290369;
/**
 * Domain tag inside every entry signature (RegistryV2Program ATTESTATION_DOMAIN). An entry signature names the chain,
 * the committee (its hash) and the entry's 0-based position in the registry: the circuit folds it only at that
 * position, so one signature cannot be folded twice or out of order (audit REG-4/5), nor used by another committee.
 */
export const ATTESTATION_DOMAIN = 0x369_0004n;
export const GOLDEN_THRESHOLD = 85;
export const MAX_SCORE = 100;
export const MIN_LEVEL = 2;
export const MAX_LEVEL = 6;
export const CARD_HEAD = 'drive369 registry evaluator card v1';
/** KernelBoard v5 on chain 6290369. */
export const KERNELBOARD_V5 = '0x4ce0495cf9b6b925ee37623a14c262a46f14395f';
/**
 * The public read-only RPCs the kit reads through by default, each asked on its own: they must all agree (run-5 audit
 * REG-8). They are served by different RPC nodes, but the second can fail over to the first's and both are run by the
 * 369 team: two project-run endpoints that must agree, not an independent source. An evaluator adds their own node with --rpc a,b,c.
 */
export const DEFAULT_RPCS = ['https://explorer.ghostdrive.com/rpc', 'https://rpc.ghostdrive.com/rpc'];
/** The first of DEFAULT_RPCS (kept for callers that name one). */
export const DEFAULT_RPC = DEFAULT_RPCS[0];
const STATUS_ADOPTED = 5;
const STATUS_NAMES = ['Review', 'Returned', 'Escalated', 'Refused', 'Open', 'Adopted', 'NotAdopted', 'Withdrawn'];
/** KernelBoardV5.get(uint256) and status(uint256), as the kit decodes them (a test keeps this equal to the contract). */
export const BOARD_ABI = [
  { type: 'function', name: 'status', stateMutability: 'view', inputs: [{ name: 'id', type: 'uint256' }], outputs: [{ name: '', type: 'uint8' }] },
  { type: 'function', name: 'get', stateMutability: 'view', inputs: [{ name: 'id', type: 'uint256' }], outputs: [{ name: 'v', type: 'tuple', components: [
    { name: 'id', type: 'uint256' }, { name: 'author', type: 'address' }, { name: 'posted', type: 'uint40' }, { name: 'opened', type: 'uint40' },
    { name: 'closes', type: 'uint40' }, { name: 'track', type: 'uint8' }, { name: 'tier', type: 'uint8' }, { name: 'extensions', type: 'uint8' },
    { name: 'rule', type: 'uint8' }, { name: 'status', type: 'uint8' },
    { name: 'people', type: 'tuple', components: [{ name: 'forVotes', type: 'uint32' }, { name: 'against', type: 'uint32' }, { name: 'abstain', type: 'uint32' }] },
    { name: 'nodes', type: 'tuple', components: [{ name: 'forVotes', type: 'uint32' }, { name: 'against', type: 'uint32' }, { name: 'abstain', type: 'uint32' }] },
    { name: 'voices', type: 'tuple', components: [{ name: 'forVotes', type: 'uint256' }, { name: 'against', type: 'uint256' }, { name: 'abstain', type: 'uint256' }] },
    { name: 'voiceQuorum', type: 'uint256' }, { name: 'verdictHash', type: 'bytes32' },
    { name: 'title', type: 'string' }, { name: 'body', type: 'string' }, { name: 'link', type: 'string' },
  ] }] },
];
/** SHA-256 (hex) of a proposal's content: JSON of [title, body, link] (src/components/zk/registryEntries.ts). */
export function proposalContentHash({ title, body, link }) {
  return createHash('sha256').update(JSON.stringify([title, body, link]), 'utf8').digest('hex');
}
/** The text an entry hash commits to, version 1 (src/components/zk/registryEntries.ts proposalEntryText). */
export function proposalEntryText({ board, proposal, contentHash }) {
  return `drive369 registry entry v1\nchain ${CHAIN_ID}\nkernelboard ${board}\nproposal ${proposal}\ncontent ${contentHash}\n`;
}
const NAME = /^[\p{L}\p{M}0-9 .'-]{1,64}$/u;

/** The exact card text both keys sign: one field per line, nothing else. */
export function cardText({ name, pasta, evm, made }) {
  if (!NAME.test(name) || name.trim() !== name) throw new RangeError('name: 1-64 letters, digits, spaces, . \' -');
  if (!/^B62[1-9A-HJ-NP-Za-km-z]{52}$/.test(pasta)) throw new RangeError('pasta: a B62… public key');
  if (!/^0x[0-9a-f]{40}$/.test(evm)) throw new RangeError('evm: a lower-case 0x address');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(made)) throw new RangeError('made: YYYY-MM-DD');
  return `${CARD_HEAD}\nchain ${CHAIN_ID}\nname ${name}\npasta ${pasta}\nevm ${evm}\nmade ${made}\n`;
}
/** A text as Pasta field elements (31 bytes each, big-endian), how the card is signed with the Pasta key. */
export function textFields(Field, text) {
  const bytes = new TextEncoder().encode(text);
  const out = [];
  for (let i = 0; i < bytes.length; i += 31) {
    let v = 0n;
    for (const b of bytes.subarray(i, i + 31)) v = (v << 8n) | BigInt(b);
    out.push(Field(v));
  }
  return out;
}
/**
 * Why a manifest (config/registry/manifest.json) does not hold, empty when it does: the same rules as the repository's
 * manifestProblems (src/components/zk/registryEntries.ts; a test keeps them equal), with the entry hashes recomputed
 * here: version 1 for chain 6290369 and KernelBoard v5, each entry only its four fields, no proposal and no entry hash
 * twice, levels E2–E6. `o1` is o1js ({ Field, Poseidon }), passed in so this file imports it only when run.
 */
export function manifestProblems(o1, m) {
  if (!m || typeof m !== 'object' || !Array.isArray(m.entries)) return ['not a manifest (version, chainId, board, entries[])'];
  const out = [];
  const extra = Object.keys(m).filter((k) => !['version', 'chainId', 'board', 'entries'].includes(k));
  if (extra.length) out.push(`unexpected field ${extra.join(', ')}`);
  if (m.version !== 1 || m.chainId !== CHAIN_ID) out.push('not a version 1 manifest for chain 6290369');
  if (m.board !== KERNELBOARD_V5) out.push('the board is not KernelBoard v5');
  const proposals = new Set(); const hashes = new Set();
  for (const [i, e] of m.entries.entries()) {
    if (!e || typeof e !== 'object') { out.push(`entry ${i}: not an entry`); continue; }
    const ek = Object.keys(e).filter((k) => !['proposal', 'contentHash', 'entryHash', 'level'].includes(k));
    if (ek.length) out.push(`entry ${i}: unexpected field ${ek.join(', ')}`);
    if (proposals.has(e.proposal)) out.push(`entry ${i}: proposal ${e.proposal} twice`);
    proposals.add(e.proposal);
    if (hashes.has(String(e.entryHash))) out.push(`entry ${i}: entry hash twice`);
    hashes.add(String(e.entryHash));
    if (!Number.isInteger(e.level) || e.level < MIN_LEVEL || e.level > MAX_LEVEL) out.push(`entry ${i}: level outside E${MIN_LEVEL}–E${MAX_LEVEL}`);
    const ok = Number.isSafeInteger(e.proposal) && e.proposal >= 0 && typeof e.contentHash === 'string' && /^[0-9a-f]{64}$/.test(e.contentHash);
    const h = ok ? o1.Poseidon.hash(textFields(o1.Field, proposalEntryText({ board: m.board, proposal: e.proposal, contentHash: e.contentHash }))).toString() : null;
    if (h !== e.entryHash) out.push(`entry ${i}: entryHash does not match its proposal and content`);
  }
  return out;
}
/** The committee hash (decimal) of three Pasta public keys in slot order: RegistryV2Program Committee.hash(). */
export function committeeHashOf(o1, pastaKeys) {
  return o1.Poseidon.hash(pastaKeys.flatMap((k) => o1.PublicKey.fromBase58(k).toFields())).toString();
}
/** The fields an evaluator signs for one entry (RegistryV2Program attestationMessage). */
export function entryMessage(o1, { committee, index, entry, score, level }) {
  return [ATTESTATION_DOMAIN, BigInt(CHAIN_ID), BigInt(committee), BigInt(index), BigInt(entry), BigInt(score), BigInt(level)].map((v) => o1.Field(v));
}
const CARD_RE = /^drive369 registry evaluator card v1\nchain 6290369\nname ([^\n]{1,64})\npasta (B62[1-9A-HJ-NP-Za-km-z]{52})\nevm (0x[0-9a-f]{40})\nmade (\d{4}-\d{2}-\d{2})\n$/u;
/**
 * The committee in a registry-committee.json ({ cards: [three cards] }, from the repository): each card in the kit's
 * format and signed by both its keys (as src/components/zk/registryCommittee.ts checks), three distinct keys. Returns
 * the Pasta keys in slot order and the committee hash; throws with the reason otherwise.
 */
export async function readCommittee(o1, file) {
  const cards = file && Array.isArray(file.cards) ? file.cards : null;
  if (!cards || cards.length !== 3) throw new Error('the committee file needs exactly three cards ({ "cards": [...] })');
  const { verifyMessage } = await import('viem');
  const pastaKeys = [];
  for (const [i, c] of cards.entries()) {
    const m = c && typeof c.card === 'string' ? CARD_RE.exec(c.card) : null;
    if (!m) throw new Error(`card ${i + 1} is not in the kit's format for chain ${CHAIN_ID}`);
    let ok = false;
    try { ok = o1.Signature.fromBase58(c.pastaSig).verify(o1.PublicKey.fromBase58(m[2]), textFields(o1.Field, c.card)).toBoolean(); } catch { ok = false; }
    try { ok = ok && /^0x[0-9a-fA-F]{130}$/.test(c.evmSig) && await verifyMessage({ address: m[3], message: c.card, signature: c.evmSig }); } catch { ok = false; }
    if (!ok) throw new Error(`card ${i + 1} is not signed by both of its keys`);
    pastaKeys.push(m[2]);
  }
  if (new Set(pastaKeys).size !== 3) throw new Error('two cards share a Pasta key');
  return { pastaKeys, committee: committeeHashOf(o1, pastaKeys) };
}
/** The head a manifest's first n entries fold to from genesis, as 0x bytes32 (head_i = Poseidon(head_{i-1}, entry_i, level_i)). */
export function foldHead(o1, m, n) {
  let h = o1.Field(0);
  for (const e of m.entries.slice(0, n)) h = o1.Poseidon.hash([h, o1.Field(BigInt(e.entryHash)), o1.Field(e.level)]);
  return `0x${h.toBigInt().toString(16).padStart(64, '0')}`;
}
/** The EIP-712 typed data RegistryAnchorV3.digest() hashes (domain "Ghostdrive RegistryAnchor", version "3"). */
export function checkpointTypedData({ anchor, head, count, baseHead, baseCount, proofHash }) {
  return {
    domain: { name: 'Ghostdrive RegistryAnchor', version: '3', chainId: CHAIN_ID, verifyingContract: anchor },
    types: { Checkpoint: [
      { name: 'head', type: 'bytes32' }, { name: 'count', type: 'uint64' }, { name: 'baseHead', type: 'bytes32' },
      { name: 'baseCount', type: 'uint64' }, { name: 'proofHash', type: 'bytes32' },
    ] },
    primaryType: 'Checkpoint',
    message: { head, count: BigInt(count), baseHead, baseCount: BigInt(baseCount), proofHash },
  };
}

const home = () => process.env.EVALUATOR_HOME || join(homedir(), '.drive369-evaluator');
const keyPath = (k) => join(home(), k === 'pasta' ? 'pasta.key' : 'evm.key');
function readKey(k) {
  const p = keyPath(k);
  if (!existsSync(p)) throw new Error(`no ${k} key in ${home()}: run "node evaluator.mjs init" first`);
  return readFileSync(p, 'utf8').trim();
}
function arg(args, name, test, what) {
  const i = args.indexOf(`--${name}`);
  const v = i >= 0 ? args[i + 1] : undefined;
  if (v === undefined || !test(v)) throw new Error(`--${name}: ${what}`);
  return v;
}
const HEX32 = (v) => /^0x[0-9a-fA-F]{64}$/.test(v);
const UINT64 = (v) => /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 2n ** 64n;

async function main(argv) {
  const [cmd, ...args] = argv;
  const { Field, PrivateKey, Signature } = await import('o1js');
  const { privateKeyToAccount } = await import('viem/accounts');
  if (cmd === 'init') {
    mkdirSync(home(), { recursive: true, mode: 0o700 });
    chmodSync(home(), 0o700);
    const have = ['pasta', 'evm'].filter((k) => existsSync(keyPath(k)));
    if (have.length === 2) throw new Error(`keys already exist in ${home()}: they are never overwritten`);
    // an init stopped between its two writes: one key alone was never on a card, so it is safe to set aside by hand
    if (have.length === 1) throw new Error(`only the ${have[0]} key is in ${home()} (an earlier init stopped part way). No card was made from it: move that folder aside and run init again`);
    // 'wx': fails rather than replace a file that appeared meanwhile
    writeFileSync(keyPath('pasta'), `${PrivateKey.random().toBase58()}\n`, { mode: 0o600, flag: 'wx' });
    writeFileSync(keyPath('evm'), `0x${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
    const pasta = PrivateKey.fromBase58(readKey('pasta')).toPublicKey().toBase58();
    const evm = privateKeyToAccount(readKey('evm')).address.toLowerCase();
    console.log(`keys made in ${home()} (0600). Public keys:\n  pasta ${pasta}\n  evm   ${evm}\nBack the folder up offline. Next: node evaluator.mjs card --name "Your Name"`);
    return;
  }
  if (cmd === 'card') {
    const name = arg(args, 'name', (v) => NAME.test(v) && v.trim() === v, '1-64 letters, digits, spaces, . \' -');
    const pk = PrivateKey.fromBase58(readKey('pasta'));
    const account = privateKeyToAccount(readKey('evm'));
    const text = cardText({ name, pasta: pk.toPublicKey().toBase58(), evm: account.address.toLowerCase(), made: new Date().toISOString().slice(0, 10) });
    const pastaSig = Signature.create(pk, textFields(Field, text)).toBase58();
    const evmSig = await account.signMessage({ message: text });
    console.log(JSON.stringify({ card: text, pastaSig, evmSig }, null, 2));
    return;
  }
  if (cmd === 'sign-entry') {
    const proposal = Number(arg(args, 'proposal', (v) => /^(0|[1-9]\d{0,9})$/.test(v), 'the KernelBoard v5 proposal id'));
    const score = Number(arg(args, 'score', (v) => /^\d{1,3}$/.test(v) && Number(v) >= GOLDEN_THRESHOLD && Number(v) <= MAX_SCORE, `a whole score from ${GOLDEN_THRESHOLD} to ${MAX_SCORE} (below ${GOLDEN_THRESHOLD} the entry is not admitted: sign nothing)`));
    const level = Number(arg(args, 'level', (v) => /^\d$/.test(v) && Number(v) >= MIN_LEVEL && Number(v) <= MAX_LEVEL, `an evidence level from ${MIN_LEVEL} to ${MAX_LEVEL}`));
    const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
    if (args.includes('--board')) throw new Error('--board is not offered: entries come only from KernelBoard v5, which is pinned in this kit');
    // the public manifest gives the entry its position, the committee file the registry it is signed for; both are
    // checked before the chain is asked anything
    const o1 = await import('o1js');
    const readJson = (name, what) => {
      const path = arg(args, name, (v) => v.length > 0 && !v.startsWith('--'), what);
      try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error(`--${name}: ${path} is not a JSON file`); }
    };
    const manifest = readJson('manifest', 'the public manifest (config/registry/manifest.json from the repository)');
    const badManifest = manifestProblems(o1, manifest);
    if (badManifest.length) throw new Error(`the manifest does not hold: ${badManifest.join('; ')}. Not signing.`);
    const { pastaKeys, committee } = await readCommittee(o1, readJson('committee', 'the committee (config/registry-committee.json from the repository)'));
    const myPasta = PrivateKey.fromBase58(readKey('pasta')).toPublicKey().toBase58();
    if (!pastaKeys.includes(myPasta)) throw new Error('your Pasta key is not on any card of this committee: not signing');
    // each RPC is asked on its own and all must agree; the default is the project's two public RPCs, which you then trust
    if (args.filter((a) => a === '--rpc').length > 1) throw new Error('--rpc once, with the URLs comma-separated: --rpc a,b');
    const rpcs = [...new Set(String(opt('rpc', DEFAULT_RPCS.join(','))).split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean))];
    if (!rpcs.length || rpcs.some((u) => !/^https?:\/\/\S+$/.test(u))) throw new Error('--rpc: one or more http(s) URLs, comma-separated');
    const board = KERNELBOARD_V5;
    const { createPublicClient, http } = await import('viem');
    const reads = [];
    for (const rpc of rpcs) {
      const client = createPublicClient({ transport: http(rpc, { timeout: 20_000 }) });
      if (Number(await client.getChainId()) !== CHAIN_ID) throw new Error(`${rpc} is not DRIVE 369 Network (chain ${CHAIN_ID})`);
      const status = Number(await client.readContract({ address: board, abi: BOARD_ABI, functionName: 'status', args: [BigInt(proposal)] }));
      if (status !== STATUS_ADOPTED) throw new Error(`proposal ${proposal} is ${STATUS_NAMES[status] ?? status}, not Adopted (${rpc}): only an adopted proposal is an entry`);
      const v = await client.readContract({ address: board, abi: BOARD_ABI, functionName: 'get', args: [BigInt(proposal)] });
      // the proposal returned must be the one asked for, in the same state
      if (BigInt(v.id) !== BigInt(proposal) || Number(v.status) !== STATUS_ADOPTED) throw new Error(`${rpc} answered another proposal or another status for ${proposal}: not signing`);
      for (const k of ['title', 'body', 'link']) if (String(v[k]).includes('\uFFFD')) throw new Error(`proposal ${proposal}'s ${k} holds U+FFFD (invalid UTF-8 on the chain, or that character itself): not signing`);
      reads.push({ rpc, v, contentHash: proposalContentHash(v) });
    }
    if (new Set(reads.map((r) => r.contentHash)).size !== 1) throw new Error(`the RPCs disagree about proposal ${proposal}: ${reads.map((r) => `${r.rpc} → ${r.contentHash}`).join(', ')}`);
    const { v, contentHash } = reads[0];
    const text = proposalEntryText({ board, proposal, contentHash });
    const bytes = new TextEncoder().encode(text);
    const fields = [];
    for (let i = 0; i < bytes.length; i += 31) { let x = 0n; for (const b of bytes.subarray(i, i + 31)) x = (x << 8n) | BigInt(b); fields.push(Field(x)); }
    const { Poseidon } = await import('o1js');
    const e = Poseidon.hash(fields);
    // the entry's position is where the public manifest lists it, with the same content and level
    const index = manifest.entries.findIndex((m) => m.proposal === proposal);
    if (index < 0) throw new Error(`proposal ${proposal} is not in the manifest: it is added there (with its level) before anyone signs it`);
    const listed = manifest.entries[index];
    if (listed.contentHash !== contentHash || listed.entryHash !== e.toString()) throw new Error(`the manifest lists proposal ${proposal} with other content than the chain holds: not signing`);
    if (listed.level !== level) throw new Error(`the manifest lists proposal ${proposal} at level E${listed.level}, not E${level}: agree on the level first`);
    // what is signed, shown in full first: the evaluator reads the proposal here, then signs with --yes
    console.error(`Proposal ${proposal} on KernelBoard v5 (${board}), Adopted, read from ${rpcs.join(' and ')}${rpcs.length === 1 ? ' (one RPC: you trust it; add your own node with --rpc a,b)' : rpcs.every((u) => DEFAULT_RPCS.includes(u)) ? ' (the 369 team\'s two RPCs: add your own node with --rpc a,b,c)' : ''}\n  title: ${JSON.stringify(v.title)}\n  body:  ${JSON.stringify(v.body)}\n  link:  ${JSON.stringify(v.link)}\n  content sha256 ${contentHash}\n  entry ${e.toString()}, position ${index} of the manifest\n  committee ${committee}\n  your score ${score}, level E${level}`);
    if (!args.includes('--yes')) { console.error('Nothing signed. Read the proposal above; to sign it with this score and level, run the same command with --yes.'); return; }
    const pk = PrivateKey.fromBase58(readKey('pasta'));
    const sig = Signature.create(pk, entryMessage(o1, { committee, index, entry: e.toString(), score, level }));
    console.log(JSON.stringify({ private: 'holds your score: send it to the owner privately, never publish it', pasta: pk.toPublicKey().toBase58(), board, proposal, contentHash, entry: e.toString(), index, committee, score, level, signature: sig.toBase58() }, null, 2));
    return;
  }
  if (cmd === 'sign-checkpoint') {
    const anchor = arg(args, 'anchor', (v) => /^0x[0-9a-fA-F]{40}$/.test(v), 'the RegistryAnchor address on chain 6290369');
    const td = checkpointTypedData({
      anchor, head: arg(args, 'head', HEX32, '32-byte hex'), count: arg(args, 'count', UINT64, 'a whole number'),
      baseHead: arg(args, 'base-head', HEX32, '32-byte hex'), baseCount: arg(args, 'base-count', UINT64, 'a whole number'),
      proofHash: arg(args, 'proof-hash', HEX32, '32-byte hex'),
    });
    if (td.message.count <= td.message.baseCount) throw new Error('--count must be above --base-count');
    // the circuit folds each entry signature only at its own position (REG-4/5), but the committee could still sign
    // one entry for two positions: an evaluator signs a checkpoint only when the public manifest (no entry twice)
    // folds to exactly this head, never on the batch's word
    const manifestPath = arg(args, 'manifest', (v) => v.length > 0 && !v.startsWith('--'), 'the public manifest (config/registry/manifest.json from the repository)');
    let manifest;
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { throw new Error(`--manifest: ${manifestPath} is not a JSON file`); }
    const o1 = await import('o1js');
    const bad = manifestProblems(o1, manifest);
    if (bad.length) throw new Error(`the manifest does not hold: ${bad.join('; ')}. Not signing.`);
    const [count, baseCount] = [Number(td.message.count), Number(td.message.baseCount)];
    if (count > manifest.entries.length) throw new Error(`the checkpoint covers ${count} entries; the manifest holds only ${manifest.entries.length}. Not signing.`);
    if (foldHead(o1, manifest, baseCount) !== td.message.baseHead.toLowerCase()) throw new Error(`the manifest's first ${baseCount} entries do not fold to --base-head. Not signing.`);
    if (foldHead(o1, manifest, count) !== td.message.head.toLowerCase()) throw new Error(`the manifest's first ${count} entries do not fold to --head. Not signing.`);
    const added = manifest.entries.slice(baseCount, count).map((e) => e.proposal);
    console.error(`Checkpoint for RegistryAnchorV3 ${anchor} on chain ${CHAIN_ID}\n  entries ${baseCount + 1}–${count} of the manifest: proposal${added.length === 1 ? '' : 's'} ${added.join(', ')}\n  head ${td.message.head} (the manifest folds to it)\n  base ${td.message.baseHead} at ${baseCount}\n  proof sha256 ${td.message.proofHash}`);
    if (!args.includes('--yes')) { console.error('Nothing signed. Check the proposals above are the ones you scored; to sign this checkpoint, run the same command with --yes.'); return; }
    const account = privateKeyToAccount(readKey('evm'));
    const signature = await account.signTypedData(td);
    console.log(JSON.stringify({ evm: account.address.toLowerCase(), ...td.message, count: String(td.message.count), baseCount: String(td.message.baseCount), anchor, signature }, null, 2));
    return;
  }
  throw new Error('usage: node evaluator.mjs init | card --name "…" | sign-entry … | sign-checkpoint … (see the top of this file)');
}

// run as a program, not when imported by the tests
// argv[1] resolved like import.meta.url, so a path through a symlink (/tmp on macOS) still runs the kit
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), (e) => { console.error(`evaluator: ${e instanceof Error ? e.message : e}`); process.exit(1); });
}
