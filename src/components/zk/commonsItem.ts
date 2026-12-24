/**
 * 369 Commons, Route B (plans/045-commons-route-b.md): the author-signed item record and the version 2 registry entry
 * that commits to it. The record is a small canonical JSON file the author seals in Proof of Origin; kind and licence
 * are asserted only by that signature, never typed by an evaluator or the manifest. The v2 entry text commits to the
 * record's hash, the Origin entry that claims it (sequence and entry hash), its signer and the published pre-filter
 * verdict. The circuit treats an entry hash as opaque, so v2 needs no new key, genesis or anchor; v1 entries
 * (registryEntries.ts) are untouched and keep folding as before.
 */
import type { Field } from 'o1js';
import { entryHashOf } from './registryV2';
import { ENTRY_CHAIN_ID, KERNELBOARD_V5, MAX_LEVEL, MIN_LEVEL, manifestProblems, type Manifest, type ManifestEntry } from './registryEntries';

export const COMMONS_KINDS = ['skill', 'prompt', 'note', 'document', 'graph'] as const;
export type CommonsKind = (typeof COMMONS_KINDS)[number];
export const COMMONS_LICENCES = ['CC0-1.0', 'CC-BY-SA-4.0', 'MIT', 'use-licensed'] as const;
export type CommonsLicence = (typeof COMMONS_LICENCES)[number];
export const COMMONS_USES = ['cite', 'read', 'retrieve', 'train'] as const;
export type CommonsUse = (typeof COMMONS_USES)[number];
export const COMMONS_ITEM_TYPE = 'drive369/commons-item';

export interface CommonsItemRecord {
  readonly v: 1;
  readonly type: typeof COMMONS_ITEM_TYPE;
  readonly kind: CommonsKind;
  /** SHA-256 of the item's bytes, lowercase hex. */
  readonly content: string;
  readonly size: number;
  readonly licence: CommonsLicence;
  /** Sorted; `train` only when the author opted in. */
  readonly uses: readonly CommonsUse[];
}

const HEX64 = /^[0-9a-f]{64}$/;
/** A canonical Ghost ID: 32 bytes as 52 lowercase base32 letters; the last letter carries 1 bit, so it is a or q. */
const GHOST_ID = /^[a-z2-7]{51}[aq]$/;
const isHex64 = (x: unknown): x is string => typeof x === 'string' && HEX64.test(x);

/** Why a record does not hold (empty when it does). The record is public and permanent: it has no title. */
export function itemRecordProblems(r: unknown): string[] {
  const out: string[] = [];
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['not an item record'];
  const o = r as Record<string, unknown>;
  const keys = Object.keys(o);
  const want = ['v', 'type', 'kind', 'content', 'size', 'licence', 'uses'];
  const extra = keys.filter((k) => !want.includes(k));
  if (extra.length) out.push(`unexpected field ${extra.join(', ')}: a record holds no title or personal data`);
  for (const k of want) if (!(k in o)) out.push(`missing ${k}`);
  if (o.v !== 1) out.push('v must be 1');
  if (o.type !== COMMONS_ITEM_TYPE) out.push(`type must be ${COMMONS_ITEM_TYPE}`);
  if (!COMMONS_KINDS.includes(o.kind as CommonsKind)) out.push(`kind must be one of ${COMMONS_KINDS.join(', ')}`);
  if (typeof o.content !== 'string' || !HEX64.test(o.content)) out.push('content: SHA-256, 64 lowercase hex');
  if (!Number.isSafeInteger(o.size) || (o.size as number) < 0) out.push('size: bytes, a whole number');
  if (!COMMONS_LICENCES.includes(o.licence as CommonsLicence)) out.push(`licence must be one of ${COMMONS_LICENCES.join(', ')}`);
  if (!Array.isArray(o.uses) || !o.uses.length) out.push('uses: a non-empty list');
  else {
    if (o.uses.some((u) => !COMMONS_USES.includes(u as CommonsUse))) out.push(`uses: only ${COMMONS_USES.join(', ')}`);
    if (new Set(o.uses).size !== o.uses.length) out.push('uses: no repeats');
    if ([...(o.uses as string[])].sort().join() !== (o.uses as string[]).join()) out.push('uses: sorted');
  }
  return out;
}

/** The exact bytes an author seals: keys in a fixed order, no spaces, UTF-8, newline-free. */
export function itemRecordBytes(r: CommonsItemRecord): Uint8Array {
  const p = itemRecordProblems(r);
  if (p.length) throw new RangeError(`item record: ${p.join('; ')}`);
  const canonical = { v: 1, type: COMMONS_ITEM_TYPE, kind: r.kind, content: r.content, size: r.size, licence: r.licence, uses: [...r.uses] };
  return new TextEncoder().encode(JSON.stringify(canonical));
}

/** Parses sealed bytes back into a record, refusing anything that is not exactly the canonical form. */
export function parseItemRecord(bytes: Uint8Array): CommonsItemRecord {
  let o: unknown;
  try { o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new RangeError('item record: not UTF-8 JSON'); }
  const p = itemRecordProblems(o);
  if (p.length) throw new RangeError(`item record: ${p.join('; ')}`);
  const r = o as CommonsItemRecord;
  const again = itemRecordBytes(r);
  if (again.length !== bytes.length || again.some((b, i) => b !== bytes[i])) throw new RangeError('item record: not in canonical form');
  return r;
}

export interface CommonsEntryFields {
  /** SHA-256 of the item record's canonical bytes. */
  readonly item: string;
  /** Sequence of the Origin log entry whose claim is the item record. */
  readonly originSeq: number;
  /** That Origin entry's hash. */
  readonly originHash: string;
  /** The claim's signer. */
  readonly author: string;
  /** SHA-256 of the published pre-filter verdict record. */
  readonly prefilter: string;
}

/** The exact text a v2 entry hash commits to. Never change it: folded entries are permanent. */
export function itemEntryText(e: CommonsEntryFields): string {
  // every field is checked for its type first: a regex or a template literal would turn ['ab…'] into 'ab…'
  if (!isHex64(e.item)) throw new RangeError('item: 64 lowercase hex');
  if (typeof e.originSeq !== 'number' || !Number.isSafeInteger(e.originSeq) || e.originSeq < 0 || Object.is(e.originSeq, -0)) throw new RangeError('originSeq: a sequence number');
  if (!isHex64(e.originHash)) throw new RangeError('originHash: 64 lowercase hex');
  if (typeof e.author !== 'string' || !GHOST_ID.test(e.author)) throw new RangeError('author: a canonical Ghost ID');
  if (!isHex64(e.prefilter)) throw new RangeError('prefilter: 64 lowercase hex');
  return `drive369 registry entry v2\nchain ${ENTRY_CHAIN_ID}\nitem ${e.item}\norigin ${e.originSeq} ${e.originHash}\nauthor ${e.author}\nprefilter ${e.prefilter}\n`;
}
export function itemEntryHash(e: CommonsEntryFields): Field {
  return entryHashOf(itemEntryText(e));
}

export interface ManifestEntryV1 extends ManifestEntry { readonly v: 1 }
export interface ManifestEntryV2 extends CommonsEntryFields { readonly v: 2; readonly entryHash: string; readonly level: number }
export interface ManifestV2 { version: 2; chainId: 6290369; board: string; entries: (ManifestEntryV1 | ManifestEntryV2)[] }

/**
 * Why a manifest of either version does not hold (empty when it does). A version 1 manifest is checked exactly as
 * before (registryEntries.manifestProblems). In a version 2 manifest each entry names its own version; entries fold in
 * manifest order whatever their version; no proposal and no item record appears twice.
 */
export function anyManifestProblems(m: Manifest | ManifestV2): string[] {
  if (m && typeof m === 'object' && (m as { version?: unknown }).version === 1) return manifestProblems(m as Manifest);
  const out: string[] = [];
  if (!m || typeof m !== 'object' || !Array.isArray(m.entries)) return ['not a manifest (version, chainId, board, entries[])'];
  const extra = Object.keys(m).filter((k) => !['version', 'chainId', 'board', 'entries'].includes(k));
  if (extra.length) out.push(`unexpected field ${extra.join(', ')}: the manifest is public and holds only the listed fields`);
  if (m.version !== 2 || m.chainId !== ENTRY_CHAIN_ID) out.push('not a version 2 manifest for chain 6290369');
  if (m.board !== KERNELBOARD_V5) out.push('the board is not KernelBoard v5');
  const proposals = new Set<number>(); const items = new Set<string>(); const hashes = new Set<string>();
  for (const [i, e] of (m.entries as unknown[]).entries()) {
    if (!e || typeof e !== 'object') { out.push(`entry ${i}: not an entry`); continue; }
    const x = e as Record<string, unknown>;
    const level = x.level as number;
    // no entry folds twice, whatever its version or how its fields are spelled
    if (typeof x.entryHash !== 'string') out.push(`entry ${i}: entryHash must be a string`);
    else { if (hashes.has(x.entryHash)) out.push(`entry ${i}: entryHash twice`); hashes.add(x.entryHash); }
    if (!Number.isInteger(level) || level < MIN_LEVEL || level > MAX_LEVEL) out.push(`entry ${i}: level outside E${MIN_LEVEL}–E${MAX_LEVEL}`);
    if (x.v === 1) {
      const ek = Object.keys(x).filter((k) => !['v', 'proposal', 'contentHash', 'entryHash', 'level'].includes(k));
      if (ek.length) out.push(`entry ${i}: unexpected field ${ek.join(', ')}`);
      const one = manifestProblems({ version: 1, chainId: ENTRY_CHAIN_ID, board: m.board, entries: [{ proposal: x.proposal as number, contentHash: x.contentHash as string, entryHash: x.entryHash as string, level }] });
      for (const p of one) out.push(`entry ${i}: ${p.replace(/^entry 0: /, '')}`);
      if (proposals.has(x.proposal as number)) out.push(`entry ${i}: proposal ${String(x.proposal)} twice`);
      proposals.add(x.proposal as number);
    } else if (x.v === 2) {
      const ek = Object.keys(x).filter((k) => !['v', 'item', 'originSeq', 'originHash', 'author', 'prefilter', 'entryHash', 'level'].includes(k));
      if (ek.length) out.push(`entry ${i}: unexpected field ${ek.join(', ')} (no titles, scores or signatures)`);
      let h: string | null = null;
      try { h = itemEntryHash(x as unknown as CommonsEntryFields).toString(); } catch (err) { out.push(`entry ${i}: ${err instanceof Error ? err.message : String(err)}`); }
      if (h !== null && h !== x.entryHash) out.push(`entry ${i}: entryHash does not match its fields`);
      if (items.has(x.item as string)) out.push(`entry ${i}: item ${String(x.item)} twice`);
      items.add(x.item as string);
    } else out.push(`entry ${i}: v must be 1 or 2`);
  }
  return out;
}
