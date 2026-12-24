/**
 * The node reads Commons item records with the copy in @ghostdrive/protocol (no o1js there). It must answer exactly as
 * src/components/zk/commonsItem.ts does: same canonical bytes, same parse result, same refusals, same problem list.
 */
import { describe, expect, it } from 'vitest';
import * as copy from '@ghostdrive/protocol';
import * as app from '../commonsItem';

const record: app.CommonsItemRecord = { v: 1, type: 'drive369/commons-item', kind: 'skill', content: 'd83ac5bd5df224a5e2485692085dcf0a61456759e24bd3dcb53f434fa81264ec', size: 1771, licence: 'MIT', uses: ['cite', 'read', 'retrieve'] };
const good = new TextDecoder().decode(app.itemRecordBytes(record));
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

const outcome = (parse: (b: Uint8Array) => unknown, b: Uint8Array): unknown => {
  try { return { ok: parse(b) }; } catch (err) { return { err: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }; }
};

describe('Commons item record: protocol copy = app original', () => {
  it('has the same constants', () => {
    expect(copy.COMMONS_KINDS).toEqual(app.COMMONS_KINDS);
    expect(copy.COMMONS_LICENCES).toEqual(app.COMMONS_LICENCES);
    expect(copy.COMMONS_USES).toEqual(app.COMMONS_USES);
    expect(copy.COMMONS_ITEM_TYPE).toBe(app.COMMONS_ITEM_TYPE);
  });

  it('makes byte-identical canonical bytes (the pinned vector)', () => {
    expect(copy.itemRecordBytes(record)).toEqual(app.itemRecordBytes(record));
    for (const licence of app.COMMONS_LICENCES) for (const kind of app.COMMONS_KINDS) {
      const r = { ...record, kind, licence, uses: ['cite', 'read', 'retrieve', 'train'] as const };
      expect(copy.itemRecordBytes(r)).toEqual(app.itemRecordBytes(r));
    }
  });

  it('parses and refuses the same inputs with the same errors', () => {
    const inputs = [
      good,
      good.replace('"size":1771', '"size":1.771e3'),
      good.replace('"v":1', '"v":1,"v":1'),
      good.replace('"skill"', '"\\u0073kill"'),
      '﻿' + good,
      good + '\n',
      JSON.stringify(record, null, 1),
      good.replace('"MIT"', '"GPL"'),
      good.replace('["cite","read","retrieve"]', '["read","cite"]'),
      good.replace('"v":1,', '"v":1,"title":"mine",'),
      '[]', 'null', '{}', 'not json',
    ];
    for (const s of inputs) expect(outcome(copy.parseItemRecord, enc(s))).toEqual(outcome(app.parseItemRecord, enc(s)));
    const badUtf8 = new Uint8Array([0x7b, 0xff, 0x7d]);
    expect(outcome(copy.parseItemRecord, badUtf8)).toEqual(outcome(app.parseItemRecord, badUtf8));
  });

  it('lists the same problems', () => {
    const cases: unknown[] = [record, { ...record, title: 'x' }, { ...record, kind: 'meme' }, { ...record, uses: [] }, { ...record, uses: ['cite', 'cite'] }, { ...record, size: -1 }, { ...record, content: 'XYZ' }, null, [], 'x'];
    for (const c of cases) expect(copy.itemRecordProblems(c)).toEqual(app.itemRecordProblems(c));
  });
});
