/**
 * 369 Commons item record (plans/045-commons-route-b.md), the pure part only: the record's shape, its canonical bytes
 * and the strict parser. A copy of src/components/zk/commonsItem.ts without the registry entry hash (which needs
 * o1js), so the node can read records; src/components/zk/__tests__/commonsItemProtocol.test.ts proves both give the
 * same answers on the same vectors. Change both or neither.
 */

export const COMMONS_KINDS = ['skill', 'prompt', 'note', 'document', 'graph'] as const;
export type CommonsKind = (typeof COMMONS_KINDS)[number];
export const COMMONS_LICENCES = ['CC0-1.0', 'CC-BY-SA-4.0', 'MIT', 'use-licensed'] as const;
export type CommonsLicence = (typeof COMMONS_LICENCES)[number];
/** The licences a Commons index may serve; `use-licensed` is never served. */
export const COMMONS_OPEN_LICENCES: readonly CommonsLicence[] = ['CC0-1.0', 'CC-BY-SA-4.0', 'MIT'];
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
