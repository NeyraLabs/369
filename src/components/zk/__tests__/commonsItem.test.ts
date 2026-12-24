/**
 * Plan 045 step 1: the 369 Commons item record and the v2 registry entry. The pinned vector below must equal the one in
 * the standalone evaluator kit's tests (step 2), byte for byte.
 */
import { describe, expect, it } from 'vitest';
import { anyManifestProblems, itemEntryHash, itemEntryText, itemRecordBytes, itemRecordProblems, parseItemRecord, type CommonsItemRecord } from '../commonsItem';
import { KERNELBOARD_V5, manifestProblems, proposalEntryHash } from '../registryEntries';

const record: CommonsItemRecord = { v: 1, type: 'drive369/commons-item', kind: 'skill', content: 'd83ac5bd5df224a5e2485692085dcf0a61456759e24bd3dcb53f434fa81264ec', size: 1771, licence: 'MIT', uses: ['cite', 'read', 'retrieve'] };
const fields = { item: 'a'.repeat(64), originSeq: 700, originHash: 'b'.repeat(64), author: 'a'.repeat(52), prefilter: 'c'.repeat(64) };

describe('369 Commons item record', () => {
  it('has one canonical form, and parsing refuses anything else', () => {
    const bytes = itemRecordBytes(record);
    expect(new TextDecoder().decode(bytes)).toBe('{"v":1,"type":"drive369/commons-item","kind":"skill","content":"d83ac5bd5df224a5e2485692085dcf0a61456759e24bd3dcb53f434fa81264ec","size":1771,"licence":"MIT","uses":["cite","read","retrieve"]}');
    expect(parseItemRecord(bytes)).toEqual(record);
    const spaced = new TextEncoder().encode(JSON.stringify(record, null, 1));
    expect(() => parseItemRecord(spaced)).toThrow(/canonical/);
  });

  it('holds no title or personal data, and checks every field', () => {
    expect(itemRecordProblems({ ...record, title: 'mine' })).toContain('unexpected field title: a record holds no title or personal data');
    expect(itemRecordProblems({ ...record, kind: 'meme' }).join()).toMatch(/kind/);
    expect(itemRecordProblems({ ...record, licence: 'GPL' }).join()).toMatch(/licence/);
    expect(itemRecordProblems({ ...record, uses: ['read', 'cite'] }).join()).toMatch(/sorted/);
    expect(itemRecordProblems({ ...record, uses: ['cite', 'sell'] }).join()).toMatch(/only/);
    expect(itemRecordProblems({ ...record, content: 'XYZ' }).join()).toMatch(/content/);
    expect(itemRecordProblems(record)).toEqual([]);
  });
});

describe('the v2 registry entry', () => {
  it('commits to the item record, the Origin entry, the author and the pre-filter verdict (pinned vector)', () => {
    expect(itemEntryText(fields)).toBe(`drive369 registry entry v2\nchain 6290369\nitem ${'a'.repeat(64)}\norigin 700 ${'b'.repeat(64)}\nauthor ${'a'.repeat(52)}\nprefilter ${'c'.repeat(64)}\n`);
    expect(itemEntryHash(fields).toString()).toBe(PINNED_V2_HASH);
  });

  it('refuses malformed fields', () => {
    expect(() => itemEntryText({ ...fields, author: 'Not-A-Ghost-Id' })).toThrow(/author/);
    expect(() => itemEntryText({ ...fields, originSeq: -1 })).toThrow(/originSeq/);
    expect(() => itemEntryText({ ...fields, prefilter: 'x' })).toThrow(/prefilter/);
  });

  it('a version 1 manifest is checked exactly as before', () => {
    const v1 = { version: 1 as const, chainId: 6290369 as const, board: KERNELBOARD_V5, entries: [{ proposal: 7, contentHash: 'e'.repeat(64), entryHash: proposalEntryHash({ board: KERNELBOARD_V5, proposal: 7, contentHash: 'e'.repeat(64) }).toString(), level: 2 }] };
    expect(anyManifestProblems(v1)).toEqual(manifestProblems(v1));
    expect(anyManifestProblems(v1)).toEqual([]);
  });

  it('a version 2 manifest mixes v1 and v2 entries in order and refuses repeats and extra fields', () => {
    const v1e = { v: 1 as const, proposal: 7, contentHash: 'e'.repeat(64), entryHash: proposalEntryHash({ board: KERNELBOARD_V5, proposal: 7, contentHash: 'e'.repeat(64) }).toString(), level: 2 };
    const v2e = { v: 2 as const, ...fields, entryHash: itemEntryHash(fields).toString(), level: 3 };
    const m = { version: 2 as const, chainId: 6290369 as const, board: KERNELBOARD_V5, entries: [v1e, v2e] };
    expect(anyManifestProblems(m)).toEqual([]);
    expect(anyManifestProblems({ ...m, entries: [v1e, v2e, v2e] }).join()).toMatch(/twice/);
    expect(anyManifestProblems({ ...m, entries: [{ ...v2e, title: 'x' } as never] }).join()).toMatch(/unexpected field title/);
    expect(anyManifestProblems({ ...m, entries: [{ ...v2e, entryHash: '1' }] }).join()).toMatch(/does not match/);
    expect(anyManifestProblems({ ...m, entries: [{ ...v2e, level: 7 }] }).join()).toMatch(/level/);
  });
});

describe('review findings (plan 045 step 1)', () => {
  it('refuses a field of the wrong type that would spell the same text, and any entry hash twice', () => {
    expect(() => itemEntryText({ ...fields, item: ['a'.repeat(64)] as unknown as string })).toThrow(/item/);
    expect(() => itemEntryText({ ...fields, author: ['a'.repeat(52)] as unknown as string })).toThrow(/author/);
    expect(() => itemEntryText({ ...fields, originSeq: -0 })).toThrow(/originSeq/);
    expect(() => itemEntryText({ ...fields, author: 'a'.repeat(51) + 'b' })).toThrow(/canonical Ghost ID/);
    const v2e = { v: 2 as const, ...fields, entryHash: itemEntryHash(fields).toString(), level: 3 };
    const twisted = JSON.parse(JSON.stringify({ ...v2e, item: [fields.item] })) as typeof v2e;
    const m = { version: 2 as const, chainId: 6290369 as const, board: KERNELBOARD_V5, entries: [v2e, twisted] };
    const p = anyManifestProblems(m).join();
    expect(p).toMatch(/item: 64 lowercase hex/);
    expect(p).toMatch(/entryHash twice/);
  });

  it('pins the canonical-form refusals of a record', () => {
    const good = new TextDecoder().decode(itemRecordBytes(record));
    const bad = [good.replace('"size":1771', '"size":1.771e3'), good.replace('"v":1', '"v":1,"v":1'), good.replace('"skill"', '"\\u0073kill"'), '\ufeff' + good, good + '\n'];
    for (const b of bad) expect(() => parseItemRecord(new TextEncoder().encode(b))).toThrow();
  });

  it('today\'s batch path still refuses a version 2 manifest', () => {
    expect(manifestProblems({ version: 2, chainId: 6290369, board: KERNELBOARD_V5, entries: [] } as never).join()).toMatch(/version 1/);
  });
});

const PINNED_V2_HASH = '21771521827840172597318475441269616207429338383093957770746151333788629898295';
