/**
 * Trust anchor for the golden-registry checkpoints.
 *
 * A checkpoint is trusted only if its proof verifies against the PINNED verification key of the
 * drive-golden-registry circuit (registry-vk.json, produced by scripts/registry-vk.mjs). The verification key
 * stored inside a checkpoint is never used: it is chosen by whoever published the checkpoint, and a proof from
 * any other circuit (for example one without the score ≥ 85 rule) verifies perfectly against its own key.
 *
 * Also checked: the proof's public input equals the (head, count) the checkpoint claims, and count never
 * goes backwards. (Detecting a rewritten history needs the previous head as a public input: registry v2.)
 */
import pinned from './registry-vk.json';

export interface PinnedVerificationKey {
  readonly circuit: string;
  readonly o1js: string;
  readonly hash: string;
  readonly data: string;
}

export const PINNED_VK: PinnedVerificationKey = pinned;
export const REGISTRY_CIRCUIT = 'drive-golden-registry';

export interface CheckpointRecord {
  head?: unknown;
  count?: unknown;
  proof_json?: unknown;
  vk_hash?: unknown;
}

export type CheckpointProblem = 'malformed' | 'foreign-circuit' | 'public-input-mismatch' | 'count-regressed';

export interface CheckpointCheck {
  readonly ok: boolean;
  readonly problems: readonly CheckpointProblem[];
  readonly proofJson: unknown;
}

/** Public input [head, count] of an o1js proof JSON, or null when absent or malformed. */
export function proofPublicInput(proofJson: unknown): { head: string; count: string } | null {
  if (proofJson === null || typeof proofJson !== 'object') return null;
  const input = (proofJson as { publicInput?: unknown }).publicInput;
  if (!Array.isArray(input) || input.length !== 2) return null;
  const [head, count] = input as unknown[];
  return typeof head === 'string' && typeof count === 'string' ? { head, count } : null;
}

/** Checks everything about a checkpoint except the SNARK itself (that needs o1js: see verifyAgainstPinnedKey). */
export function checkCheckpoint(cp: CheckpointRecord, previous?: CheckpointRecord | null): CheckpointCheck {
  const problems: CheckpointProblem[] = [];
  let proofJson: unknown = null;
  try {
    proofJson = typeof cp.proof_json === 'string' ? JSON.parse(cp.proof_json) : null;
  } catch {
    proofJson = null;
  }
  const input = proofPublicInput(proofJson);
  if (!input || cp.head === undefined || cp.count === undefined) problems.push('malformed');
  if (typeof cp.vk_hash !== 'string' || cp.vk_hash !== PINNED_VK.hash) problems.push('foreign-circuit');
  const claimed = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
  if (input && (input.head !== claimed(cp.head) || input.count !== claimed(cp.count))) problems.push('public-input-mismatch');
  if (previous && Number(cp.count) < Number(previous.count)) problems.push('count-regressed');
  return { ok: problems.length === 0, problems, proofJson };
}

export const PROBLEM_TEXT: Readonly<Record<CheckpointProblem, string>> = {
  malformed: 'checkpoint is malformed',
  'foreign-circuit': 'proof was produced by a different circuit than the registry circuit',
  'public-input-mismatch': 'proof does not prove the head and count this checkpoint claims',
  'count-regressed': 'checkpoint has fewer entries than the previous one',
};
