/**
 * The one-time import of VoiceMinterV2's member state into VoiceMinterV3 (scripts/switch-dao-v3.ts), as pure steps a
 * test can drive: which rows are not on v3 yet, read from the chain each time, and how they are cut into batches. A run
 * that stops anywhere goes on from what v3 holds, never from where an earlier run thought it was.
 */
import type { Address } from 'viem';

/** One account as v2 holds it: its `members` row (the tuple v2 returns), mirrored stake and debt. */
export type ImportRow = { a: Address; m: readonly unknown[]; mirrored: bigint; debt: bigint };

/** v3's view of one account, as its getters return it. */
export type V3Reader = {
  member: (a: Address) => Promise<readonly unknown[]>;
  mirrored: (a: Address) => Promise<bigint>;
  debt: (a: Address) => Promise<bigint>;
};

// every field of the member row but lastActive (index 6), which the import sets to the import's own time
const COMPARED = [0, 1, 2, 3, 4, 5, 7, 8, 9, 10];

/** Whether v3 holds this row as v2 does. A row never imported has lastActive 0 on v3 (the import always sets it). */
export async function importedAlready(r: ImportRow, v3: V3Reader): Promise<boolean> {
  const got = await v3.member(r.a);
  const same = (x: unknown, y: unknown) => (typeof x === 'bigint' || typeof y === 'bigint' ? BigInt(x as never) === BigInt(y as never) : x === y);
  return Number(got[6]) !== 0 && COMPARED.every((i) => same(got[i], r.m[i])) && await v3.mirrored(r.a) === r.mirrored && await v3.debt(r.a) === r.debt;
}

/** The rows v3 does not hold yet, in their order. */
export async function rowsToImport(rows: readonly ImportRow[], v3: V3Reader): Promise<ImportRow[]> {
  const out: ImportRow[] = [];
  for (const r of rows) if (!(await importedAlready(r, v3))) out.push(r);
  return out;
}

/** Cuts rows into batches of `size`. */
export function importBatches<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
