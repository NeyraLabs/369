/**
 * One registry batch (plan 044 step 4): from the anchor's last checkpoint, fold the manifest's next entries and close
 * a new checkpoint for the evaluators to sign and the publishers to anchor. Pure of I/O: the caller hands in what it
 * read (the anchor, the anchored proof, each entry's private signatures), so the same code runs in tests and on an operator host.
 *
 * The anchored proof counts only when it hashes to the anchor's proofHash, verifies against the pinned key and the
 * committee, and the manifest's first `count` entries fold to the anchored head. An entry is folded only with at least
 * two committee signatures over (committee, index, entry, score, level), at the manifest's level and position, each by
 * the key of its slot.
 */
import { Field, Poseidon, PublicKey, Signature } from 'o1js';
import { attestationMessage, type Committee } from './RegistryV2Program';
import { makeAttestation, PINNED_V2_VK, RegistryV2Prover, type CheckpointV2 } from './registryV2';
import { fieldToBytes32 } from './registryAnchor';
import type { Manifest } from './registryEntries';
import { manifestProblems } from './registryEntries';

export interface AnchoredLatest { head: string; count: number; proofHash: string }
/**
 * One entry's private record (kept outside git): its 0-based position in the manifest, the agreed score and level, and
 * each evaluator's signature over them.
 */
export interface EntrySignatures { entryHash: string; index: number; score: number; level: number; signatures: { pasta: string; signature: string }[] }

/** The head the manifest's first n entries fold to from genesis (head_i = Poseidon(head_{i-1}, entry_i, level_i)). */
export function foldHead(m: Manifest, n: number): Field {
  let h = Field(0);
  for (const e of m.entries.slice(0, n)) h = Poseidon.hash([h, Field(BigInt(e.entryHash)), Field(e.level)]);
  return h;
}

const FIELD_TEXT = /^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/;
/**
 * Why a checkpoint is not the manifest's (empty when it is). The circuit folds each signed entry only at the position
 * it was signed for (REG-4/5), but the committee could still sign one entry for two positions; so whoever signs or
 * publishes a checkpoint also checks it here: the manifest holds (no
 * entry twice), has at least `count` entries, and its first `baseCount` and `count` entries fold, in the manifest's
 * order, to the checkpoint's base and head. Heads may be decimal field elements (a checkpoint file) or 0x hex (the
 * anchor's bytes32).
 */
export function checkpointManifestProblems(m: Manifest, cp: { head: string; count: string | number; baseHead: string; baseCount: string | number }): string[] {
  const problems = manifestProblems(m);
  if (problems.length) return problems.map((p) => `the manifest does not hold: ${p}`);
  const count = Number(cp.count); const baseCount = Number(cp.baseCount);
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(baseCount) || baseCount < 0 || count <= baseCount) return ['the checkpoint\'s count must be a whole number above its base count'];
  if (!FIELD_TEXT.test(String(cp.head)) || !FIELD_TEXT.test(String(cp.baseHead))) return ['the checkpoint\'s head and base head must be field elements'];
  // foldHead takes a slice, so a count past the manifest's end would quietly fold fewer entries: refused here
  if (count > m.entries.length) return [`the checkpoint covers ${count} entries; the manifest holds only ${m.entries.length}`];
  const out: string[] = [];
  if (BigInt(cp.baseHead) !== foldHead(m, baseCount).toBigInt()) out.push(`the manifest's first ${baseCount} entries do not fold to the checkpoint's base head`);
  if (BigInt(cp.head) !== foldHead(m, count).toBigInt()) out.push(`the manifest's first ${count} entries do not fold to the checkpoint's head`);
  return out;
}

/**
 * The attestation for one entry at manifest position `index`: each committee slot's signature when it verifies over
 * this committee and position, else empty; needs two.
 */
export function attestationFor(committeeKeys: readonly string[], committeeHash: Field, rec: EntrySignatures, index: number, level: number) {
  if (rec.level !== level) throw new Error(`entry ${rec.entryHash}: the signed level ${rec.level} is not the manifest's ${level}`);
  if (rec.index !== index) throw new Error(`entry ${rec.entryHash}: signed for position ${rec.index}, but the manifest puts it at ${index}`);
  const msg = attestationMessage(committeeHash, Field(index), Field(BigInt(rec.entryHash)), Field(rec.score), Field(rec.level));
  const slots = committeeKeys.map((k) => {
    const s = rec.signatures.find((x) => x.pasta === k);
    if (!s) return null;
    try { const sig = Signature.fromBase58(s.signature); return sig.verify(PublicKey.fromBase58(k), msg).toBoolean() ? sig : null; } catch { return null; }
  });
  if (slots.filter(Boolean).length < 2) throw new Error(`entry ${rec.entryHash}: fewer than two committee signatures verify`);
  return makeAttestation(slots);
}

export interface BatchResult { checkpoint: CheckpointV2; folded: number; publishArgs: { head: `0x${string}`; count: string; baseHead: `0x${string}`; baseCount: string; proofHash: `0x${string}` } }

/**
 * Runs a batch. `anchored` is the anchor's latest checkpoint (null before the first) and `anchoredProof` the proof
 * JSON found for it; `privateOf` gives an entry's signatures. Throws, with the reason, on anything that does not hold.
 */
export async function runBatch(opts: {
  committee: Committee; committeeKeys: readonly string[]; manifest: Manifest;
  anchored: AnchoredLatest | null; anchoredProof: CheckpointV2 | null;
  privateOf: (entryHash: string) => EntrySignatures | null;
  /** The proposal as the chain holds it now: Adopted or not, and its content hash; read by the caller from KernelBoard v5. */
  chainOf: (proposal: number) => Promise<{ adopted: boolean; contentHash: string } | null>;
}): Promise<BatchResult> {
  const problems = manifestProblems(opts.manifest);
  if (problems.length) throw new Error(`the manifest does not hold: ${problems.join('; ')}`);
  // every entry, folded before or new, is an adopted proposal whose content on the chain is the manifest's
  for (const e of opts.manifest.entries) {
    const c = await opts.chainOf(e.proposal);
    if (!c?.adopted) throw new Error(`proposal ${e.proposal} is not adopted on KernelBoard v5`);
    if (c.contentHash !== e.contentHash) throw new Error(`proposal ${e.proposal}: its content on the chain is not the manifest's`);
  }
  const done = opts.anchored?.count ?? 0;
  if (done > opts.manifest.entries.length) throw new Error(`the anchor holds ${done} entries, the manifest only ${opts.manifest.entries.length}`);
  if (done === opts.manifest.entries.length) throw new Error('no new entry to fold');
  // the circuit is compiled here (cached by o1js after the first time) and must be the pinned one before anything is proved
  const { hash } = await RegistryV2Prover.compile();
  if (hash !== PINNED_V2_VK.hash) throw new Error('this circuit compiles to another verification key than the pinned one: not proving');
  let prover: RegistryV2Prover;
  if (opts.anchored) {
    if (!opts.anchoredProof) throw new Error('the anchored checkpoint\'s proof was not found');
    // the proof file must state the very head and count the anchor holds, not only hash to its proofHash
    if (fieldToBytes32(opts.anchoredProof.head).toLowerCase() !== opts.anchored.head.toLowerCase() || Number(opts.anchoredProof.count) !== done) throw new Error('the anchored proof states another head or count than the anchor holds');
    if (fieldToBytes32(foldHead(opts.manifest, done)).toLowerCase() !== opts.anchored.head.toLowerCase()) throw new Error(`the manifest's first ${done} entries do not fold to the anchored head`);
    prover = await RegistryV2Prover.resume(opts.committee, opts.anchoredProof, opts.anchored.proofHash);
  } else {
    prover = await RegistryV2Prover.genesis(opts.committee);
  }
  const todo = opts.manifest.entries.slice(done);
  const committeeHash = opts.committee.hash();
  for (const [j, e] of todo.entries()) {
    const rec = opts.privateOf(e.entryHash);
    if (!rec) throw new Error(`entry ${e.entryHash} (proposal ${e.proposal}): not two evaluators on one score and level yet`);
    if (rec.entryHash !== e.entryHash) throw new Error(`entry ${e.entryHash}: its signature file names another entry`);
    await prover.addEntry(Field(BigInt(e.entryHash)), rec.score, e.level, attestationFor(opts.committeeKeys, committeeHash, rec, done + j, e.level));
  }
  const cp = await prover.checkpoint();
  // the proof folds what it was handed: the checkpoint goes out only when it is exactly the manifest's, in its order
  const off = checkpointManifestProblems(opts.manifest, cp);
  if (off.length) throw new Error(`the checkpoint is not the manifest's: ${off.join('; ')}`);
  return {
    checkpoint: cp, folded: todo.length,
    publishArgs: { head: fieldToBytes32(cp.head), count: cp.count, baseHead: fieldToBytes32(cp.baseHead), baseCount: cp.baseCount, proofHash: `0x${cp.proofHash}` },
  };
}

/** An evaluator's `sign-entry` output, as sent. `committee` is the decimal committee hash the kit signed for. */
export interface SignEntryOutput { entry: string; index: number; committee: string; score: number; level: number; pasta: string; signature: string }
/**
 * Groups evaluators' outputs by entry. Only a signature that verifies, by a committee key over this committee and its
 * own (index, entry, score, level), counts: a file claiming someone else's key, another committee, or a corrupt one,
 * counts for nothing. Evaluators score each entry on their own, so they may disagree: an entry folds with the (index,
 * score, level) that at least two distinct committee members signed together (a tie is not decided here); otherwise
 * it is reported, by entry hash, as not ready. Each file is checked for shape first and named on error; no score is
 * ever printed.
 */
export function groupSignatures(files: readonly { name: string; body: unknown }[], committeeKeys: readonly string[], committeeHash: Field): { records: Map<string, EntrySignatures>; notReady: string[] } {
  const members = new Set(committeeKeys);
  const by = new Map<string, Map<string, EntrySignatures>>();
  const seenEntries = new Set<string>();
  for (const f of files) {
    const o = f.body as Partial<SignEntryOutput> | null;
    const ok = !!o && typeof o.entry === 'string' && /^\d{1,80}$/.test(o.entry) && Number.isInteger(o.score) && Number.isInteger(o.level)
      && Number.isSafeInteger(o.index) && o.index! >= 0 && typeof o.pasta === 'string' && typeof o.signature === 'string';
    if (!ok) throw new Error(`${f.name}: not a sign-entry output (entry, index, whole score and level, pasta, signature)`);
    seenEntries.add(o.entry!);
    if (!members.has(o.pasta!)) continue;
    let valid = false;
    try {
      valid = Signature.fromBase58(o.signature!).verify(PublicKey.fromBase58(o.pasta!), attestationMessage(committeeHash, Field(o.index!), Field(BigInt(o.entry!)), Field(o.score!), Field(o.level!))).toBoolean();
    } catch { valid = false; }
    if (!valid) continue;
    const key = `${o.index}/${o.score}/${o.level}`;
    const groups = by.get(o.entry!) ?? new Map<string, EntrySignatures>();
    const g = groups.get(key) ?? { entryHash: o.entry!, index: o.index!, score: o.score!, level: o.level!, signatures: [] };
    if (!g.signatures.some((x) => x.pasta === o.pasta)) g.signatures.push({ pasta: o.pasta!, signature: o.signature! });
    groups.set(key, g); by.set(o.entry!, groups);
  }
  const records = new Map<string, EntrySignatures>(); const notReady: string[] = [];
  for (const entry of seenEntries) {
    const best = [...(by.get(entry)?.values() ?? [])].sort((a, b) => b.signatures.length - a.signatures.length);
    if (best[0] && best[0].signatures.length >= 2 && !(best[1] && best[1].signatures.length === best[0].signatures.length)) records.set(entry, best[0]);
    else notReady.push(entry);
  }
  return { records, notReady };
}
