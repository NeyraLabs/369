/**
 * Signed objects and receipts (white paper v2, §5, §6 and Appendix B).
 *
 * A claim about what happened to a contribution is only as strong as the receipt behind it. Every object here is
 * canonical JSON, signed by an Ed25519 identity under a domain tag that names its kind, so a signature on a consent
 * grant can never be replayed as a model manifest. Receipts form a hash-chained log with monotonic sequence numbers
 * and unique nonces, so an omitted, reordered or duplicated entry is detectable.
 *
 * Evidence levels (white paper v2.2, §9.1, Table 8), what a receipt may claim:
 *   E0 submitted · E1 valid · E2 admitted · E3 fetched · E4 consumed · E5 evaluated · E6 settled
 * The event ids below are the protocol's own names and stay stable; EVIDENCE_NAME gives the paper's word for each
 * level. In `external` mode (a hosted provider) GhostDrive only sees its own request and response, so nothing above
 * E1 can be claimed. Storage alone is never evidence of training. E6 is written by the ledger when a reward batch
 * leaves its challenge window (ledger.ts finalize): the entitlement is committed, nothing about the content changes.
 */

import { toHex } from './cid.js';
import type { Identity } from './identity.js';
import {
  RECEIPT_DOMAIN, ReceiptError, canonicalJson, hashOf, setSignedCheck, signObject, verifyObject, verifyObjectHere,
  type Json, type Signed, type SignedKind,
} from './signed.js';

export {
  RECEIPT_DOMAIN, ReceiptError, canonicalJson, hashOf, setSignedCheck, signObject, verifyObject, verifyObjectHere,
  type Json, type Signed, type SignedKind,
};

import {
  PROCESSING_MODES, EVIDENCE_LABEL, EVIDENCE_NAME, evidenceLevelOf, maxEvidenceLevel, checkReceiptClaim, receiptHash, verifyReceiptChain,
  type ProcessingMode, type EvidenceLevel, type ReceiptEvent, type ReceiptBody, type EvidenceReceipt, type ChainReport,
} from './receiptChain.js';

export {
  PROCESSING_MODES, EVIDENCE_LABEL, EVIDENCE_NAME, evidenceLevelOf, maxEvidenceLevel, checkReceiptClaim, receiptHash, verifyReceiptChain,
  type ProcessingMode, type EvidenceLevel, type ReceiptEvent, type ReceiptBody, type EvidenceReceipt, type ChainReport,
};

// ── bodies (Appendix B, fields trimmed to what the code checks) ─────────────────────────────────────────────────

export interface ConsentGrantBody {
  readonly [k: string]: Json;
  readonly grant_id: string;
  /** Merkle root (hex) of the object commitments the grant covers. */
  readonly object_set_root: string;
  readonly purpose: string;
  readonly permitted_mode: ProcessingMode;
  /** Model class the grant allows, e.g. "adapter:qwen3-8b". "*" is refused for training purposes. */
  readonly model_class: string;
  readonly issued_at: number;
  readonly expiry: number;
  readonly revocation_policy: 'future-use';
  readonly nonce: string;
}

export interface ModelManifestBody {
  readonly [k: string]: Json;
  readonly upstream_source: string;
  readonly revision: string;
  readonly weight_hash: string;
  readonly tokenizer_hash: string;
  readonly adapter_hash: string | null;
  readonly license: string;
  readonly runtime_image: string;
  readonly recipe_hash: string;
  readonly eval_suite: string;
}

export type ConsentGrantObject = Signed<'consent_grant', ConsentGrantBody>;
export type ModelManifestObject = Signed<'model_manifest', ModelManifestBody>;

// ── consent grants ──────────────────────────────────────────────────────────────────────────────────────────────

const TRAINING = /^train:/;

export function checkConsentGrant(g: ConsentGrantBody, now = Date.now()): void {
  if (!g.grant_id || !g.nonce) throw new ReceiptError('a grant needs an id and a nonce');
  if (!/^[0-9a-f]{64}$/.test(g.object_set_root)) throw new ReceiptError('object_set_root must be a 32-byte hex hash');
  if (!PROCESSING_MODES.includes(g.permitted_mode)) throw new ReceiptError('unknown processing mode');
  if (g.expiry <= g.issued_at) throw new ReceiptError('a grant must expire after it is issued');
  if (g.expiry <= now) throw new ReceiptError('a grant cannot be already expired');
  if (TRAINING.test(g.purpose) && (g.model_class === '*' || g.model_class === '')) {
    throw new ReceiptError('a training grant must name a model class');
  }
  if (TRAINING.test(g.purpose) && g.permitted_mode === 'external') {
    throw new ReceiptError('training cannot be granted to an external provider: GhostDrive cannot verify it');
  }
}

export async function signConsentGrant(id: Identity, body: ConsentGrantBody, now = Date.now()): Promise<ConsentGrantObject> {
  checkConsentGrant(body, now);
  return signObject(id, 'consent_grant', body);
}

/** Whether a signed grant is valid, unexpired and covers `purpose` in `mode` for `modelClass`. */
export async function grantAllows(
  g: ConsentGrantObject, req: { purpose: string; mode: ProcessingMode; modelClass: string; owner: string; now?: number },
): Promise<boolean> {
  const now = req.now ?? Date.now();
  if (g.signer !== req.owner || !(await verifyObject(g))) return false;
  const b = g.body;
  return b.purpose === req.purpose && b.permitted_mode === req.mode && b.expiry > now && b.issued_at <= now
    && (b.model_class === req.modelClass || (b.model_class === '*' && !TRAINING.test(b.purpose)));
}

// ── receipt log ─────────────────────────────────────────────────────────────────────────────────────────────────


export interface ReceiptInput {
  readonly contribution_commitment: string;
  readonly consent_policy_hash: string;
  readonly processing_mode: ProcessingMode;
  readonly model_manifest_hash?: string;
  readonly job_id?: string;
  readonly dataset_root?: string;
  readonly event_type: ReceiptEvent;
  readonly sample_count_commitment?: string;
  readonly checkpoint_before?: string;
  readonly checkpoint_after?: string;
  readonly timestamp_start: number;
  readonly timestamp_end?: number;
  readonly nonce?: string;
}

/** The append-only log one signer keeps. The next receipt is built from the previous one, so order is fixed. */
export class ReceiptLog {
  private readonly entries: EvidenceReceipt[] = [];
  private lastHash: string | null = null;

  constructor(private readonly signer: Identity) {}

  /** Continues a log kept elsewhere (for example in the vault). Verify it first: a broken chain stays broken. */
  static async resume(signer: Identity, existing: readonly EvidenceReceipt[]): Promise<ReceiptLog> {
    const log = new ReceiptLog(signer);
    log.entries.push(...existing);
    const last = existing[existing.length - 1];
    log.lastHash = last ? await receiptHash(last) : null;
    return log;
  }

  get length(): number { return this.entries.length; }
  all(): readonly EvidenceReceipt[] { return [...this.entries]; }

  async append(input: ReceiptInput): Promise<EvidenceReceipt> {
    const body: ReceiptBody = {
      schema: 'receipt_v1',
      seq: this.entries.length,
      prev: this.lastHash,
      contribution_commitment: input.contribution_commitment,
      consent_policy_hash: input.consent_policy_hash,
      processing_mode: input.processing_mode,
      model_manifest_hash: input.model_manifest_hash ?? null,
      job_id: input.job_id ?? null,
      dataset_root: input.dataset_root ?? null,
      event_type: input.event_type,
      sample_count_commitment: input.sample_count_commitment ?? null,
      checkpoint_before: input.checkpoint_before ?? null,
      checkpoint_after: input.checkpoint_after ?? null,
      timestamp_start: input.timestamp_start,
      timestamp_end: input.timestamp_end ?? input.timestamp_start,
      nonce: input.nonce ?? toHex(crypto.getRandomValues(new Uint8Array(16))),
    };
    checkReceiptClaim(body);
    if (this.entries.some((e) => e.body.nonce === body.nonce)) throw new ReceiptError('replayed nonce');
    const receipt = await signObject(this.signer, 'receipt_v1', body);
    this.entries.push(receipt);
    this.lastHash = await receiptHash(receipt);
    return receipt;
  }
}

