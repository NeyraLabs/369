/**
 * The write gateway's judgement and its send journal, without a network (fleet/leaf-gateway.ts wires it to the chain
 * and to HTTP; docs/ledger/WRITE-GATEWAY.md). Pure apart from the injected chain and store, so
 * fleet/__tests__/leafGateway.test.ts can crash it between any two steps.
 *
 * A request is judged in this order: shape, writer registry (role, kinds, not revoked), Ed25519 signature, clock skew,
 * already known (a replay is answered with the leaf's status and costs no quota), quota. An accepted leaf is in the
 * durable queue before the answer goes out. The batcher sends one EpochLeaves.submit at a time, of one kind, at most
 * 256 leaves, with a fixed gas far under the 5M cap. The signed transaction is journalled before it is broadcast; after
 * a crash the same bytes are sent again (a zero-gas transaction can never be replaced), and a nonce taken by anything
 * else halts the batcher instead of putting other leaves under it.
 */
import { createHash } from 'node:crypto';
import { ghostIdOf } from '../packages/protocol/src/identity.ts';
import { parseLeafRequest, verifyLeafRequest, type LeafDomain, type LeafKind, type LeafReceipt } from '../packages/protocol/src/leafRequest.ts';
import type { Hex32 } from '../packages/protocol/src/miningClaims.ts';

/** EpochLeaves.MAX_PER_CALL. */
export const MAX_BATCH = 256;
/** The cap on one transaction's gas (task G3): Besu has no per-transaction cap of its own. */
export const MAX_TX_GAS = 5_000_000;
/** Requests one POST may carry. */
export const MAX_REQUESTS = 64;
/** How far a request's `at` may be from the gateway's clock. */
export const SKEW_MS = 5 * 60_000;
/** The epoch tree's leaf encoding (EpochAnchor.TREE_VERSION). */
export const TREE_VERSION = 1;
/** Health raises an alert past these. */
export const ALERT_QUEUE = 1000;
export const ALERT_STUCK_MS = 2 * 60_000;
/** A journalled transaction with no receipt is broadcast again this often. */
const RESEND_MS = 30_000;

/**
 * Who may write, which kinds and how much. Never 0x04 (a storage proof outcome is public and has one named writer of
 * its own, admitted on EpochLeaves directly). Agencies and services come later, with a caller.
 */
export const ROLES = {
  node: { kinds: [1, 2, 3] as readonly LeafKind[], perHour: 2000, perDay: 20_000 },
  agent: { kinds: [2, 3] as readonly LeafKind[], perHour: 500, perDay: 5000 },
} as const;
export type Role = keyof typeof ROLES;
const PER_IP_HOUR = 5000;

export interface Writer {
  readonly role: Role;
  readonly kinds: readonly LeafKind[];
  readonly revoked: boolean;
  readonly note?: string;
}

/** leaf-writers.json: { v: 1, writers: { <ghostId>: { role, kinds?, revoked?, note? } } }. */
export function parseWriters(raw: unknown): Map<string, Writer> {
  const o = raw as { v?: unknown; writers?: unknown } | null;
  if (!o || o.v !== 1 || !o.writers || typeof o.writers !== 'object' || Array.isArray(o.writers)) throw new Error('leaf-writers.json: expected { v: 1, writers: { … } }');
  const out = new Map<string, Writer>();
  for (const [id, w] of Object.entries(o.writers as Record<string, unknown>)) {
    if (!/^[a-z2-7]{52}$/.test(id)) throw new Error(`leaf-writers.json: ${id.slice(0, 12)}… is not a Ghost ID`);
    const e = w as { role?: unknown; kinds?: unknown; revoked?: unknown; note?: unknown } | null;
    if (!e || typeof e.role !== 'string' || !(e.role in ROLES)) throw new Error(`leaf-writers.json: ${id.slice(0, 8)} has no known role`);
    const role = e.role as Role;
    const kinds = e.kinds === undefined ? ROLES[role].kinds : e.kinds;
    if (!Array.isArray(kinds) || kinds.length === 0 || !kinds.every((k) => (ROLES[role].kinds as readonly unknown[]).includes(k))) {
      throw new Error(`leaf-writers.json: ${id.slice(0, 8)} asks for kinds its role (${role}) does not have`);
    }
    if (e.revoked !== undefined && typeof e.revoked !== 'boolean') throw new Error(`leaf-writers.json: ${id.slice(0, 8)} revoked is not true or false`);
    out.set(id, { role, kinds: kinds as LeafKind[], revoked: e.revoked === true, ...(typeof e.note === 'string' ? { note: e.note } : {}) });
  }
  return out;
}

/** A Ghost ID as the gateway keeps it in its files and logs: a short hash, never the id itself. */
export const whoOf = (ghostId: string): string => createHash('sha256').update(`leaf-gateway/${ghostId}`).digest('hex').slice(0, 32);

/** The gas one submit of `n` leaves gets: a fixed upper bound (the call is deterministic), never above the cap. */
export function gasFor(n: number): number {
  if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH) throw new Error(`a batch holds 1 to ${MAX_BATCH} leaves`);
  const gas = 200_000 + 2_500 * n;
  if (gas > MAX_TX_GAS) throw new Error(`gas ${gas} is over the ${MAX_TX_GAS} cap`);
  return gas;
}

export interface Queued { readonly leaf: Hex32; readonly kind: LeafKind; readonly who: string; readonly at: number }
export interface Inflight { readonly nonce: number; readonly raw: Hex32; readonly hash: Hex32; readonly kind: LeafKind; readonly leaves: readonly Queued[]; sentAt: number }
export interface GatewayState { v: 1; nextNonce: number; queue: Queued[]; inflight: Inflight | null; halted: string | null }
export const freshGatewayState = (): GatewayState => ({ v: 1, nextNonce: 0, queue: [], inflight: null, halted: null });

export interface MinedLog { readonly logIndex: number; readonly commitment: Hex32 }
export interface ChainReceipt { readonly status: 'success' | 'reverted'; readonly block: number; readonly blockTimestamp: number; readonly logs: readonly MinedLog[] }

/** What the gateway needs of the chain: the service implements it with viem, the tests with a fake. */
export interface LeafChain {
  /** Transactions of the gateway's key in mined blocks (eth_getTransactionCount at latest). */
  minedNonce(): Promise<number>;
  /** A dry run of submit(kind, leaves): null when it would succeed, else the revert reason. */
  simulate(kind: LeafKind, leaves: readonly Hex32[]): Promise<string | null>;
  sign(kind: LeafKind, leaves: readonly Hex32[], nonce: number, gas: number): Promise<{ raw: Hex32; hash: Hex32 }>;
  /** Broadcasts; a transaction the pool already holds is not an error. */
  send(raw: Hex32): Promise<void>;
  /** The receipt, or null when the chain has none; any read error throws (it must never pass for "not mined"). */
  receipt(hash: Hex32): Promise<ChainReceipt | null>;
}

/** Where the gateway keeps what must survive a crash. Both writes are durable when they return. */
export interface GatewayStore {
  saveState(s: GatewayState): void;
  appendReceipts(rs: readonly LeafReceipt[]): void;
}

export type Judged =
  | { readonly ok: true; readonly leaf: Hex32; readonly status: LeafReceipt['status'] | 'dropped'; readonly known: boolean }
  | { readonly ok: false; readonly status: number; readonly error: string };

export type LeafStatus = (Omit<LeafReceipt, 'status'> & { status: LeafReceipt['status'] | 'dropped' });

/** Hits per key in a sliding window; counting and spending are apart, so a refusal by one limit spends no other. */
export class Window {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly windowMs: number) {}
  count(key: string, now: number): number {
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.set(key, list);
    return list.length;
  }
  add(key: string, now: number): void { this.hits.set(key, [...(this.hits.get(key) ?? []), now]); }
}

/**
 * The receipts file as written by appendReceipts, one JSON object a line. A crash can tear only the last line (each
 * append is one write and fsync); it is cut off, and `keep` is how many bytes to keep so the next append starts on a
 * fresh line instead of gluing a good record to the fragment.
 */
export function parseReceipts(text: string): { receipts: LeafStatus[]; keep: number } {
  const end = text.lastIndexOf('\n') + 1;
  const receipts: LeafStatus[] = [];
  for (const line of text.slice(0, end).split('\n')) {
    if (!line.trim()) continue;
    receipts.push(JSON.parse(line) as LeafStatus);
  }
  return { receipts, keep: end };
}

export class LeafGateway {
  private readonly perHour = new Window(3_600_000);
  private readonly perDay = new Window(86_400_000);
  private readonly perIp = new Window(3_600_000);
  private readonly done = new Map<string, LeafStatus>();
  private writers = new Map<string, Writer>();
  private lastOkAt: number;
  lastError: string | null = null;
  /** Why the registry file in force is not the one on disk (missing, or it did not parse); an alert until fixed. */
  registryError: string | null = null;
  /** Until a registry has loaded, nothing is dropped for want of a writer: an empty registry would drop everyone. */
  private registryLoaded = false;

  constructor(
    private readonly domain: LeafDomain & { readonly chainId: number },
    private readonly writer: string,
    private readonly chain: LeafChain,
    private readonly store: GatewayStore,
    readonly state: GatewayState,
    receipts: readonly LeafStatus[],
    private readonly now: () => number = Date.now,
  ) {
    for (const r of receipts) this.done.set(r.leaf, r);
    this.lastOkAt = now();
  }

  private allowedWho(): Set<string> {
    return new Set([...this.writers].filter(([, x]) => !x.revoked).map(([id]) => whoOf(id)));
  }

  /** Records `qs` as dropped (their writer is revoked): they are never sent. */
  private drop(qs: readonly Queued[]): void {
    if (!qs.length) return;
    const rs = qs.map((q) => this.status(q, 'dropped'));
    this.store.appendReceipts(rs as LeafReceipt[]);
    for (const r of rs) this.done.set(r.leaf, r);
  }

  /**
   * Puts leaves that are certainly not on the chain back at the front of the queue, dropping those whose writer has
   * been revoked meanwhile. The caller saves the state.
   */
  private requeue(qs: readonly Queued[]): void {
    if (!this.registryLoaded) { this.state.queue = [...qs, ...this.state.queue]; return; }
    const allowed = this.allowedWho();
    this.drop(qs.filter((q) => !allowed.has(q.who)));
    this.state.queue = [...qs.filter((q) => allowed.has(q.who)), ...this.state.queue];
  }

  /**
   * A new registry; queued leaves of a writer now revoked or gone are dropped, never sent. Leaves already signed into
   * the transaction in flight cannot be withdrawn: they land, or come back through requeue and are dropped there.
   */
  setWriters(w: Map<string, Writer>): number {
    this.writers = w;
    this.registryError = null;
    this.registryLoaded = true;
    const allowed = this.allowedWho();
    const dropped = this.state.queue.filter((q) => !allowed.has(q.who));
    if (!dropped.length) return 0;
    this.drop(dropped);
    this.state.queue = this.state.queue.filter((q) => allowed.has(q.who));
    this.store.saveState(this.state);
    return dropped.length;
  }

  private status(q: Pick<Queued, 'leaf' | 'kind'>, status: LeafStatus['status'], extra: Partial<LeafStatus> = {}): LeafStatus {
    return { leaf: q.leaf, status, kind: q.kind, chainId: this.domain.chainId, epochLeaves: this.domain.contract.toLowerCase(), writer: this.writer.toLowerCase(), treeVersion: TREE_VERSION, ...extra };
  }

  /** Where a leaf is: queued, sent, mined (with its place on the chain), dropped, or unknown (null). */
  lookup(leaf: string): LeafStatus | null {
    const l = leaf.toLowerCase();
    const q = this.state.queue.find((x) => x.leaf === l);
    if (q) return this.status(q, 'queued');
    const f = this.state.inflight?.leaves.find((x) => x.leaf === l);
    if (f) return this.status(f, 'sent', { txHash: this.state.inflight!.hash });
    return this.done.get(l) ?? null;
  }

  /** Judges one request and, when it is new and allowed, queues it durably. */
  async accept(raw: unknown, ip: string, paused: boolean): Promise<Judged> {
    const r = parseLeafRequest(raw);
    if (!r) return { ok: false, status: 400, error: 'bad request shape' };
    let ghostId: string;
    try { ghostId = ghostIdOf(Uint8Array.from((r.pub.slice(2).match(/../g) ?? []).map((x) => parseInt(x, 16)))); } catch { return { ok: false, status: 400, error: 'bad key' }; }
    const w = this.writers.get(ghostId);
    if (!w || w.revoked) return { ok: false, status: 403, error: 'this Ghost ID is not a writer' };
    if (!w.kinds.includes(r.kind)) return { ok: false, status: 403, error: `this writer may not write kind ${r.kind}` };
    const leaf = await verifyLeafRequest(r, this.domain);
    if (!leaf) return { ok: false, status: 401, error: 'signature does not match' };
    const now = this.now();
    if (Math.abs(now - r.at) > SKEW_MS) return { ok: false, status: 400, error: 'at is too far from now' };
    const seen = this.lookup(leaf);
    if (seen) return { ok: true, leaf, status: seen.status, known: true };
    if (paused || this.state.halted) return { ok: false, status: 503, error: 'the gateway is not taking leaves right now' };
    const who = whoOf(ghostId);
    if (this.perIp.count(ip, now) >= PER_IP_HOUR) return { ok: false, status: 429, error: 'slow down' };
    if (this.perHour.count(who, now) >= ROLES[w.role].perHour || this.perDay.count(who, now) >= ROLES[w.role].perDay) {
      return { ok: false, status: 429, error: 'quota for this writer is used up for now' };
    }
    this.state.queue.push({ leaf, kind: r.kind, who, at: now });
    try { this.store.saveState(this.state); } catch (e) {
      // not durable, so not accepted: the client may send it again
      this.state.queue.pop();
      throw e;
    }
    this.perIp.add(ip, now); this.perHour.add(who, now); this.perDay.add(who, now);
    return { ok: true, leaf, status: 'queued', known: false };
  }

  /** What health shows besides the address: depth, the transaction in flight, and why it would page someone. */
  health(): { queue: number; inflight: { nonce: number; hash: string; leaves: number } | null; halted: string | null; lastError: string | null; alerts: string[] } {
    const alerts: string[] = [];
    if (this.state.halted) alerts.push(`halted: ${this.state.halted}`);
    if (this.registryError) alerts.push(this.registryError);
    if (this.state.queue.length > ALERT_QUEUE) alerts.push(`queue ${this.state.queue.length} > ${ALERT_QUEUE}`);
    if ((this.state.queue.length || this.state.inflight) && this.now() - this.lastOkAt > ALERT_STUCK_MS) alerts.push(`nothing landed for ${Math.round((this.now() - this.lastOkAt) / 1000)} s`);
    const f = this.state.inflight;
    return { queue: this.state.queue.length, inflight: f ? { nonce: f.nonce, hash: f.hash, leaves: f.leaves.length } : null, halted: this.state.halted, lastError: this.lastError, alerts };
  }

  /**
   * One round of the batcher: settles the transaction in flight (or sends it again), then sends the next batch. One
   * transaction at a time, so one nonce sequence and nothing to reorder. Paused, nothing new is signed; a transaction
   * already signed still settles, since its bytes may be in a pool already.
   */
  async tick(paused: boolean): Promise<void> {
    if (this.state.halted) return;
    try {
      // a settled transaction makes room for the next batch in the same round
      if (this.state.inflight) await this.settle(this.state.inflight);
      if (this.state.inflight || this.state.halted) return;
      if (paused || !this.state.queue.length) { this.lastOkAt = this.now(); return; }
      await this.sendNext();
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
    }
  }

  private async settle(f: Inflight): Promise<void> {
    // a read error throws (LeafChain.receipt returns null only for "no such receipt"), so it never passes for "not mined"
    const rc = await this.chain.receipt(f.hash);
    if (!rc) {
      const mined = await this.chain.minedNonce();
      // the block may have landed between the two reads: look for the receipt once more before calling it lost
      if (mined > f.nonce && (await this.chain.receipt(f.hash))) return;
      if (mined > f.nonce) {
        // the nonce is used and not by these bytes, so they can never be mined: their leaves go back to the queue,
        // and the gateway halts, because something else signs with its key
        this.requeue(f.leaves);
        this.state.inflight = null;
        this.state.nextNonce = mined;
        this.state.halted = `nonce ${f.nonce} was used by another transaction of the gateway key; ${f.leaves.length} leaves of ${f.hash} were put back in the queue`;
        this.store.saveState(this.state);
        return;
      }
      if (this.now() - f.sentAt >= RESEND_MS) {
        await this.chain.send(f.raw);
        f.sentAt = this.now();
        this.store.saveState(this.state);
      }
      return;
    }
    if (rc.status !== 'success') {
      // a reverted transaction emitted nothing: the leaves go back; a person decides why a dry-run-clean submit failed
      this.requeue(f.leaves);
      this.state.inflight = null;
      this.state.nextNonce = f.nonce + 1;
      this.state.halted = `submit ${f.hash} reverted`;
      this.store.saveState(this.state);
      return;
    }
    const byLeaf = new Map(rc.logs.map((l) => [l.commitment.toLowerCase(), l.logIndex]));
    if (rc.logs.length !== f.leaves.length || f.leaves.some((q) => !byLeaf.has(q.leaf))) {
      // mined but not as built: nothing is sent again (some of it may be on the chain); a person looks at it
      this.state.halted = `submit ${f.hash} emitted ${rc.logs.length} leaves, not the ${f.leaves.length} it carried`;
      this.store.saveState(this.state);
      return;
    }
    const rs = f.leaves.map((q) => this.status(q, 'mined', { txHash: f.hash, block: rc.block, blockTimestamp: rc.blockTimestamp, logIndex: byLeaf.get(q.leaf)! }));
    this.store.appendReceipts(rs as LeafReceipt[]);
    for (const r of rs) this.done.set(r.leaf, r);
    this.state.inflight = null;
    this.state.nextNonce = f.nonce + 1;
    this.store.saveState(this.state);
    this.lastOkAt = this.now();
    this.lastError = null;
  }

  private async sendNext(): Promise<void> {
    const kind = this.state.queue[0]!.kind;
    const batch = this.state.queue.filter((q) => q.kind === kind).slice(0, MAX_BATCH);
    const leaves = batch.map((q) => q.leaf);
    const why = await this.chain.simulate(kind, leaves);
    if (why) { this.lastError = `dry run refused: ${why}`; return; }
    const nonce = Math.max(this.state.nextNonce, await this.chain.minedNonce());
    const { raw, hash } = await this.chain.sign(kind, leaves, nonce, gasFor(leaves.length));
    // a revoke may have dropped some of the batch during the awaits: then these bytes are thrown away unsent (nothing
    // was journalled) and the next round builds the batch again from what is left
    const queued = new Set(this.state.queue.map((q) => q.leaf));
    if (!leaves.every((l) => queued.has(l))) return;
    const taken = new Set(leaves);
    const before = this.state.queue;
    this.state.queue = before.filter((q) => !taken.has(q.leaf));
    // journalled before it leaves this machine: after a crash these exact bytes are what is sent again
    this.state.inflight = { nonce, raw, hash, kind, leaves: batch, sentAt: this.now() };
    try { this.store.saveState(this.state); } catch (e) {
      // not journalled, so never broadcast
      this.state.queue = before;
      this.state.inflight = null;
      throw e;
    }
    await this.chain.send(raw);
  }
}
