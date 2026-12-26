/**
 * Block stores. A block store maps CID → bytes and nothing else; it never sees keys or manifests.
 * `VerifyingBlockstore` wraps any store so that every byte read or written is checked against its CID.
 */

import { cidOf, verifyBlock, parseCID } from './cid.js';

export interface Blockstore {
  put(cid: string, bytes: Uint8Array): Promise<void>;
  get(cid: string): Promise<Uint8Array | undefined>;
  has(cid: string): Promise<boolean>;
  delete(cid: string): Promise<void>;
  keys(): AsyncIterable<string>;
  /** The size of a block in bytes without reading it, or undefined when it is not here. Optional: not every store can. */
  sizeOf?(cid: string): Promise<number | undefined>;
  /** Moves a block whose bytes no longer match its CID out of the way (kept for inspection); stores without it delete. */
  quarantine?(cid: string): Promise<void>;
  /**
   * A file is being read whose root (its manifest block) is `root`. A store that fetches from a network uses it to
   * find the file's other blocks: holders announce a file by its root, not by each of its blocks. Optional.
   */
  reading?(root: string): void;
  /** True for a store that only fetches, and checks what it fetches: it holds no copy that could be set aside. */
  readonly fetchOnly?: boolean;
}

export class BlockVerificationError extends Error {
  override readonly name = 'BlockVerificationError';
  constructor(readonly cid: string, detail: string) {
    super(`block ${cid}: ${detail}`);
  }
}

export class MemoryBlockstore implements Blockstore {
  private readonly map = new Map<string, Uint8Array>();

  async put(cid: string, bytes: Uint8Array): Promise<void> { this.map.set(cid, bytes.slice()); }
  async get(cid: string): Promise<Uint8Array | undefined> { return this.map.get(cid)?.slice(); }
  async has(cid: string): Promise<boolean> { return this.map.has(cid); }
  async delete(cid: string): Promise<void> { this.map.delete(cid); }
  async sizeOf(cid: string): Promise<number | undefined> { return this.map.get(cid)?.length; }
  async *keys(): AsyncIterable<string> { yield* this.map.keys(); }
  get size(): number { return this.map.size; }
}

/** Verifies on both directions. Use it around every untrusted store (IndexedDB can be edited, peers lie). */
export class VerifyingBlockstore implements Blockstore {
  constructor(private readonly inner: Blockstore) {}

  async put(cid: string, bytes: Uint8Array): Promise<void> {
    parseCID(cid);
    const actual = await cidOf(bytes);
    if (actual !== cid) throw new BlockVerificationError(cid, `bytes hash to ${actual}`);
    await this.inner.put(cid, bytes);
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    const bytes = await this.inner.get(cid);
    if (bytes === undefined) return undefined;
    if (!(await verifyBlock(bytes, cid))) {
      // A corrupt copy is worse than none: set it aside so the block reads as missing and is fetched again.
      await this.quarantine(cid).catch(() => undefined);
      throw new BlockVerificationError(cid, 'stored bytes do not match CID');
    }
    return bytes;
  }

  has(cid: string): Promise<boolean> { return this.inner.has(cid); }
  delete(cid: string): Promise<void> { return this.inner.delete(cid); }
  keys(): AsyncIterable<string> { return this.inner.keys(); }
  reading(root: string): void { this.inner.reading?.(root); }
  /** A size is only a number about the store: nothing to verify, so the inner store's answer as it is. */
  async sizeOf(cid: string): Promise<number | undefined> { return this.inner.sizeOf?.(cid); }
  quarantine(cid: string): Promise<void> { return this.inner.quarantine ? this.inner.quarantine(cid) : this.inner.delete(cid); }
}

/** Reads from the first store that has the block, writes through to the first store; keys are the union of the tiers. */
export class TieredBlockstore implements Blockstore {
  constructor(private readonly tiers: readonly Blockstore[]) {
    if (tiers.length === 0) throw new RangeError('at least one tier is required');
  }

  async put(cid: string, bytes: Uint8Array): Promise<void> {
    await (this.tiers[0] as Blockstore).put(cid, bytes);
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    for (const [i, tier] of this.tiers.entries()) {
      const bytes = await tier.get(cid).catch(() => undefined);
      if (bytes !== undefined) {
        if (i > 0) await (this.tiers[0] as Blockstore).put(cid, bytes).catch(() => undefined);
        return bytes;
      }
    }
    return undefined;
  }

  reading(root: string): void { for (const tier of this.tiers) tier.reading?.(root); }

  async has(cid: string): Promise<boolean> {
    for (const tier of this.tiers) if (await tier.has(cid).catch(() => false)) return true;
    return false;
  }

  /**
   * Sets aside the copies that do not match the CID and no others: deleting from every tier would take a good copy
   * behind a corrupt one with it. Every corrupt one, because `get` copies a lower tier's bytes into the first.
   */
  async quarantine(cid: string): Promise<void> {
    const results = await Promise.allSettled(this.tiers.map(async (tier) => {
      // a fetch-only tier is not asked at all: its has and get would download the block; the others are asked has
      // first, so that one which also fetches (the swarm) is not sent after a block it does not hold
      if (tier.fetchOnly || !(await tier.has(cid))) return;
      const bytes = await tier.get(cid);
      if (bytes === undefined || await verifyBlock(bytes, cid)) return;
      await (tier.quarantine ? tier.quarantine(cid) : tier.delete(cid));
    }));
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map((r): unknown => r.reason), `quarantine failed on ${failures.length} tier(s)`);
  }

  /** Deletes from every tier; rejects with an AggregateError when any tier failed, so a block a tier still holds is not reported gone. */
  async delete(cid: string): Promise<void> {
    const results = await Promise.allSettled(this.tiers.map((t) => t.delete(cid)));
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map((r): unknown => r.reason), `delete failed on ${failures.length} tier(s)`);
  }

  async *keys(): AsyncIterable<string> {
    const seen = new Set<string>();
    for (const tier of this.tiers) {
      try {
        for await (const cid of tier.keys()) {
          if (seen.has(cid)) continue;
          seen.add(cid);
          yield cid;
        }
      } catch { /* a tier that cannot be listed is skipped, as in get/has */ }
    }
  }

  /** Of the first tier that can size the block: `keys` lists every tier, so a measure of this store counts them all. */
  async sizeOf(cid: string): Promise<number | undefined> {
    for (const tier of this.tiers) {
      const n = await tier.sizeOf?.(cid).catch(() => undefined);
      if (n !== undefined) return n;
    }
    return undefined;
  }
}

// ───────────────────────────── IndexedDB (browser) ─────────────────────────────

export const IDB_NAME = 'drive369_v3';
export const IDB_VERSION = 1;
export const IDB_STORE_BLOCKS = 'blocks';
export const IDB_STORE_INDEX = 'index';

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

/**
 * The connection behind each promise {@link openDatabase} gave out. A page keeps one for its whole life, and a browser
 * may close it under the page (storage pressure, a long sleep, its own storage process restarting): every call on it
 * then threw "The database connection is closing" until a reload. The tables that share it share the new one too.
 */
const links = new WeakMap<Promise<IDBDatabase>, { now: Promise<IDBDatabase>; readonly again: () => Promise<IDBDatabase> }>();

export function openDatabase(name = IDB_NAME, version = IDB_VERSION): Promise<IDBDatabase> {
  const db = connect(name, version);
  links.set(db, { now: db, again: () => connect(name, version) });
  return db;
}

function connect(name: string, version: number): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB is not available'));
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE_BLOCKS)) db.createObjectStore(IDB_STORE_BLOCKS);
      if (!db.objectStoreNames.contains(IDB_STORE_INDEX)) db.createObjectStore(IDB_STORE_INDEX);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
  });
}

/** Minimal key/value table over one IndexedDB object store. */
export class IDBTable<T> {
  constructor(private readonly db: Promise<IDBDatabase>, private readonly store: string) {}

  private async tx(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    const link = links.get(this.db);
    const held = link?.now ?? this.db;
    try {
      return (await held).transaction(this.store, mode).objectStore(this.store);
    } catch (err) {
      // InvalidStateError here is a closed connection: nothing was asked of it yet, so asking once on a new one is safe
      if (!link || (err as { name?: string } | null)?.name !== 'InvalidStateError') throw err;
      if (link.now === held) link.now = link.again();
      const fresh = link.now;
      try { return (await fresh).transaction(this.store, mode).objectStore(this.store); } catch (e) {
        if (link.now === fresh) link.now = held; // could not be opened now: the next call tries again
        throw e;
      }
    }
  }

  async get(key: string): Promise<T | undefined> {
    return requestToPromise((await this.tx('readonly')).get(key)) as Promise<T | undefined>;
  }
  /** A write is done when its transaction commits: one can still abort after the request succeeded. */
  private async write(run: (store: IDBObjectStore) => IDBRequest): Promise<void> {
    const store = await this.tx('readwrite');
    const tx = store.transaction;
    const req = run(store);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? req.error ?? new Error('IndexedDB transaction aborted'));
    });
  }
  put(key: string, value: T): Promise<void> { return this.write((store) => store.put(value, key)); }
  delete(key: string): Promise<void> { return this.write((store) => store.delete(key)); }
  async has(key: string): Promise<boolean> {
    return (await requestToPromise((await this.tx('readonly')).count(key))) > 0;
  }
  async keys(): Promise<string[]> {
    return (await requestToPromise((await this.tx('readonly')).getAllKeys())).map(String);
  }
  /** Number of keys that start with `prefix` (a key range scan; values are not read). */
  async countPrefix(prefix: string): Promise<number> {
    // The successor of the prefix (its last non-\uffff unit, bumped) bounds every key that starts with it;
    // `${prefix}\uffff` would miss a key that continues past that unit, e.g. `${prefix}\uffffx`.
    let end = prefix.length;
    while (end > 0 && prefix.charCodeAt(end - 1) === 0xffff) end -= 1;
    const range = end === 0
      ? IDBKeyRange.lowerBound(prefix)
      : IDBKeyRange.bound(prefix, prefix.slice(0, end - 1) + String.fromCharCode(prefix.charCodeAt(end - 1) + 1), false, true);
    return requestToPromise((await this.tx('readonly')).count(range));
  }
  async values(): Promise<T[]> {
    return requestToPromise((await this.tx('readonly')).getAll()) as Promise<T[]>;
  }
}

export class IndexedDBBlockstore implements Blockstore {
  private readonly table: IDBTable<Uint8Array>;

  constructor(db: Promise<IDBDatabase> = openDatabase()) {
    this.table = new IDBTable<Uint8Array>(db, IDB_STORE_BLOCKS);
  }

  put(cid: string, bytes: Uint8Array): Promise<void> { return this.table.put(cid, bytes); }
  async get(cid: string): Promise<Uint8Array | undefined> {
    const v = await this.table.get(cid);
    return v === undefined ? undefined : new Uint8Array(v);
  }
  has(cid: string): Promise<boolean> { return this.table.has(cid); }
  delete(cid: string): Promise<void> { return this.table.delete(cid); }
  async *keys(): AsyncIterable<string> { yield* await this.table.keys(); }
}
