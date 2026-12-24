/**
 * Golden registry entries (plan 044 step 4). Content hash: SHA-256 of the UTF-8 of JavaScript's JSON.stringify of the
 * decoded [title, body, link]; a proposal whose stored bytes are not valid UTF-8 is refused by the kit, never signed.
 * an entry is a KernelBoard v5 proposal the DAO adopted on chain 6290369.
 * Its entry hash commits to the chain, the board, the proposal id and the proposal's content (title, body, link),
 * which KernelBoard v5 freezes once voting opens; an Adopted status is final once its vote has closed. The evaluator
 * kit (scripts/registry-evaluator) derives the same hash itself from the proposal it reads on the chain, so an
 * evaluator signs what they read, never a number they are handed.
 *
 * Public: config/registry/manifest.json (order, proposal, content hash, entry hash, level). Private: each entry's
 * score and the evaluators' signatures over (entry, score, level), which would reveal the score (it is one of 16
 * values), kept outside the repository and never logged.
 */
import type { Field } from 'o1js';
import { entryHashOf } from './registryV2';

export const ENTRY_CHAIN_ID = 6290369;
/** KernelBoard v5 on DRIVE 369 Network (packages/contracts/deployments/6290369-dao.json, boardV5). */
export const KERNELBOARD_V5 = '0x4ce0495cf9b6b925ee37623a14c262a46f14395f';
/** KernelBoardV5.Status.Adopted. */
export const STATUS_ADOPTED = 5;
export const MIN_LEVEL = 2;
export const MAX_LEVEL = 6;

/** SHA-256 (hex) of a proposal's content as the board stores it: JSON of [title, body, link]. */
export async function proposalContentHash(p: { title: string; body: string; link: string }): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([p.title, p.body, p.link]));
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The exact text an entry hash commits to (version 1). Never change it: folded entries are permanent. */
export function proposalEntryText(e: { board: string; proposal: number; contentHash: string }): string {
  if (!/^0x[0-9a-f]{40}$/.test(e.board)) throw new RangeError('board: a lower-case address');
  if (!Number.isSafeInteger(e.proposal) || e.proposal < 0) throw new RangeError('proposal: an id');
  if (!/^[0-9a-f]{64}$/.test(e.contentHash)) throw new RangeError('contentHash: 64 hex');
  return `drive369 registry entry v1\nchain ${ENTRY_CHAIN_ID}\nkernelboard ${e.board}\nproposal ${e.proposal}\ncontent ${e.contentHash}\n`;
}
export function proposalEntryHash(e: { board: string; proposal: number; contentHash: string }): Field {
  return entryHashOf(proposalEntryText(e));
}

export interface ManifestEntry { proposal: number; contentHash: string; entryHash: string; level: number }
export interface Manifest { version: 1; chainId: 6290369; board: string; entries: ManifestEntry[] }

/** Why a manifest does not hold (empty when it does): every entry's hash recomputed, no proposal twice, levels E2–E6. */
export function manifestProblems(m: Manifest): string[] {
  const out: string[] = [];
  if (!m || typeof m !== 'object' || !Array.isArray(m.entries)) return ['not a manifest (version, chainId, board, entries[])'];
  const extra = Object.keys(m).filter((k) => !['version', 'chainId', 'board', 'entries'].includes(k));
  if (extra.length) out.push(`unexpected field ${extra.join(', ')}: the manifest is public and holds only the listed fields`);
  if (m.version !== 1 || m.chainId !== ENTRY_CHAIN_ID) out.push('not a version 1 manifest for chain 6290369');
  if (m.board !== KERNELBOARD_V5) out.push('the board is not KernelBoard v5');
  const seen = new Set<number>();
  // the circuit folds a signature only at the position it was made for, but cannot stop the committee from signing one
  // entry for two positions (plan 044, REG-4), so no entry hash may repeat here:
  // the manifest's order is the only order a checkpoint may fold, and the publish and sign steps check against it
  const seenHash = new Set<string>();
  for (const [i, e] of m.entries.entries()) {
    if (!e || typeof e !== 'object') { out.push(`entry ${i}: not an entry`); continue; }
    const ek = Object.keys(e).filter((k) => !['proposal', 'contentHash', 'entryHash', 'level'].includes(k));
    if (ek.length) out.push(`entry ${i}: unexpected field ${ek.join(', ')} (scores and signatures are private and never go here)`);
    if (seen.has(e.proposal)) out.push(`entry ${i}: proposal ${e.proposal} twice`);
    seen.add(e.proposal);
    if (seenHash.has(String(e.entryHash))) out.push(`entry ${i}: entry hash twice`);
    seenHash.add(String(e.entryHash));
    if (!Number.isInteger(e.level) || e.level < MIN_LEVEL || e.level > MAX_LEVEL) out.push(`entry ${i}: level outside E${MIN_LEVEL}–E${MAX_LEVEL}`);
    let h: string | null = null;
    try { h = proposalEntryHash({ board: m.board, proposal: e.proposal, contentHash: e.contentHash }).toString(); } catch { h = null; }
    if (h !== e.entryHash) out.push(`entry ${i}: entryHash does not match its proposal and content`);
  }
  return out;
}
