/**
 * Registry v2 toolkit: evaluator committee, attestations, a prover session, checkpoint verification against the
 * pinned v2 key, and the consistency rules of the anchor on DRIVE 369 Network (RegistryAnchorV3.sol).
 */
import type { PublicKey} from 'o1js';
import { Bool, Field, Poseidon, PrivateKey, Signature, ZkProgram, verify } from 'o1js';
import pinnedV2 from './registry-v2-vk.json';
import { fieldToBytes32, checkAnchorChain, type AnchorRecord } from './registryAnchor';

export { fieldToBytes32, checkAnchorChain, type AnchorRecord };
import {
  Attestation, COMMITTEE_SIZE, Committee, RegistryV2Program, RegistryV2State, attestationMessage,
} from './RegistryV2Program';

export const PINNED_V2_VK: { circuit: string; o1js: string; hash: string; data: string } = pinnedV2;

type V2Proof = Awaited<ReturnType<typeof RegistryV2Program.genesis>>['proof'];

export interface CheckpointV2 {
  head: string;
  count: string;
  baseHead: string;
  baseCount: string;
  committeeHash: string;
  /** The declared evidence threshold every folded entry met (E0–E6). */
  minLevel: string;
  proofJson: string;
  /** hex SHA-256 of proofJson: what the Base anchor stores */
  proofHash: string;
}

export function makeCommittee(keys: readonly PublicKey[]): Committee {
  if (keys.length !== COMMITTEE_SIZE) throw new RangeError(`committee needs exactly ${COMMITTEE_SIZE} keys`);
  if (new Set(keys.map((k) => k.toBase58())).size !== keys.length) throw new RangeError('committee keys must be different: one key twice would make 2 of 3 one signature');
  return new Committee({ keys: [...keys] });
}

/**
 * An evaluator signs (committee, index, entryHash, score, level): the entry at 0-based position `index` of the registry
 * whose committee hashes to `committeeHash`. Done off-chain by each evaluator with its own key (the kit,
 * scripts/registry-evaluator, takes the index from the public manifest).
 */
export function signEntry(evaluator: PrivateKey, committeeHash: Field, index: number | bigint, entryHash: Field, score: number, level: number): Signature {
  return Signature.create(evaluator, attestationMessage(committeeHash, Field(BigInt(index)), entryHash, Field(score), Field(level)));
}

/** The paper's default threshold: an entry must be at least E2 admitted (Figure 4, "+ entry 1 (E ≥ 2)"). */
export const DEFAULT_MIN_LEVEL = 2;

/** Pack the signatures that exist (null for an evaluator that did not sign). */
export function makeAttestation(signatures: readonly (Signature | null)[]): Attestation {
  if (signatures.length !== COMMITTEE_SIZE) throw new RangeError(`need ${COMMITTEE_SIZE} slots`);
  // An absent slot still needs a well-formed signature value; its `present` flag is false so it never counts.
  const filler = Signature.create(PrivateKey.fromBigInt(1n), [Field(0)]);
  return new Attestation({
    signatures: signatures.map((s) => s ?? filler),
    present: signatures.map((s) => Bool(s !== null)),
  });
}

export function entryHashOf(text: string): Field {
  const bytes = new TextEncoder().encode(text);
  const fields: Field[] = [];
  for (let i = 0; i < bytes.length; i += 31) {
    let v = 0n;
    for (const b of bytes.subarray(i, i + 31)) v = (v << 8n) | BigInt(b);
    fields.push(Field(v));
  }
  return Poseidon.hash(fields.length ? fields : [Field(0)]);
}

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Stateful prover: genesis → addEntry… → checkpoint() (rebase) → addEntry… → checkpoint() … */
export class RegistryV2Prover {
  private proof: V2Proof | null = null;
  private constructor(readonly committee: Committee) {}

  static async compile(): Promise<{ hash: string }> {
    const { verificationKey } = await RegistryV2Program.compile();
    return { hash: verificationKey.hash.toString() };
  }

  static async genesis(committee: Committee, minLevel = DEFAULT_MIN_LEVEL): Promise<RegistryV2Prover> {
    const p = new RegistryV2Prover(committee);
    const state = new RegistryV2State({ head: Field(0), count: Field(0), baseHead: Field(0), baseCount: Field(0), committeeHash: committee.hash(), minLevel: Field(minLevel) });
    p.proof = (await RegistryV2Program.genesis(state)).proof;
    return p;
  }

  /**
   * Continue from an anchored checkpoint (plan 044 step 4): its proof must check against the pinned key, the expected
   * committee and the anchored proof hash, with the default evidence threshold; it is then rebased, like checkpoint()
   * does, so the next entries extend exactly that checkpoint. Throws with the problems otherwise.
   */
  static async resume(committee: Committee, cp: CheckpointV2, anchoredProofHash: string): Promise<RegistryV2Prover> {
    const problems: string[] = await verifyCheckpointV2(cp, committee.hash().toString(), anchoredProofHash, DEFAULT_MIN_LEVEL);
    if (problems.length) throw new Error(`the anchored checkpoint does not hold: ${problems.join(', ')}`);
    const V2ProofClass = ZkProgram.Proof(RegistryV2Program);
    const anchored = await V2ProofClass.fromJSON(JSON.parse(cp.proofJson) as Parameters<typeof V2ProofClass.fromJSON>[0]) as unknown as V2Proof;
    const p = new RegistryV2Prover(committee);
    const s: RegistryV2State = anchored.publicInput;
    const next = new RegistryV2State({ head: s.head, count: s.count, baseHead: s.head, baseCount: s.count, committeeHash: s.committeeHash, minLevel: s.minLevel });
    p.proof = (await RegistryV2Program.rebase(next, anchored)).proof;
    return p;
  }

  get state(): RegistryV2State {
    if (!this.proof) throw new Error('no proof yet');
    return this.proof.publicInput;
  }

  async addEntry(entryHash: Field, score: number, level: number, attestation: Attestation): Promise<void> {
    const prev = this.state;
    const next = new RegistryV2State({
      head: Poseidon.hash([prev.head, entryHash, Field(level)]),
      count: prev.count.add(1),
      baseHead: prev.baseHead,
      baseCount: prev.baseCount,
      committeeHash: prev.committeeHash,
      minLevel: prev.minLevel,
    });
    this.proof = (await RegistryV2Program.addEntry(next, this.proof as V2Proof, entryHash, Field(score), Field(level), this.committee, attestation)).proof;
  }

  /** Close a checkpoint: the proof published now, and the base every later checkpoint must carry. */
  async checkpoint(): Promise<CheckpointV2> {
    const cp = await toCheckpoint(this.proof as V2Proof);
    const s = this.state;
    const next = new RegistryV2State({ head: s.head, count: s.count, baseHead: s.head, baseCount: s.count, committeeHash: s.committeeHash, minLevel: s.minLevel });
    this.proof = (await RegistryV2Program.rebase(next, this.proof as V2Proof)).proof;
    return cp;
  }
}

async function toCheckpoint(proof: V2Proof): Promise<CheckpointV2> {
  const s = proof.publicInput;
  const proofJson = JSON.stringify(proof.toJSON());
  return {
    head: s.head.toString(), count: s.count.toString(), baseHead: s.baseHead.toString(), baseCount: s.baseCount.toString(),
    committeeHash: s.committeeHash.toString(), minLevel: s.minLevel.toString(), proofJson, proofHash: await sha256Hex(proofJson),
  };
}

export type CheckpointV2Problem = 'malformed' | 'proof-hash-mismatch' | 'public-input-mismatch' | 'wrong-committee' | 'wrong-min-level' | 'snark-invalid';

/**
 * Light-client check of one checkpoint: proof hash (as anchored), public input, committee, the declared evidence
 * threshold, and the SNARK against the PINNED v2 verification key — never a key supplied with the checkpoint.
 * `expectedMinLevel` is pinned by the caller like the key (audit O7-06): a proof is valid for whatever minLevel its
 * genesis declared, so a history built with minLevel 0 would verify too and admit E0 entries.
 */
export async function verifyCheckpointV2(cp: CheckpointV2, expectedCommitteeHash: string, anchoredProofHash?: string, expectedMinLevel: number = DEFAULT_MIN_LEVEL): Promise<CheckpointV2Problem[]> {
  const problems: CheckpointV2Problem[] = [];
  let json: { publicInput?: unknown };
  try { json = JSON.parse(cp.proofJson) as { publicInput?: unknown }; } catch { return ['malformed']; }
  const actualHash = await sha256Hex(cp.proofJson);
  if (actualHash !== cp.proofHash || (anchoredProofHash !== undefined && anchoredProofHash.replace(/^0x/, '') !== actualHash)) problems.push('proof-hash-mismatch');
  const input = json.publicInput;
  const expected = [cp.head, cp.count, cp.baseHead, cp.baseCount, cp.committeeHash, cp.minLevel];
  if (!Array.isArray(input) || input.length !== 6 || input.some((v, i) => v !== expected[i])) problems.push('public-input-mismatch');
  if (cp.committeeHash !== expectedCommitteeHash) problems.push('wrong-committee');
  if (cp.minLevel !== String(expectedMinLevel)) problems.push('wrong-min-level');
  if (problems.length === 0) {
    const ok = await verify(json as Parameters<typeof verify>[0], { data: PINNED_V2_VK.data, hash: Field(PINNED_V2_VK.hash) });
    if (!ok) problems.push('snark-invalid');
  }
  return problems;
}
