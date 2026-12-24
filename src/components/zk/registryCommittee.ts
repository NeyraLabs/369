/**
 * The golden registry's evaluator committee (plan 044 step 2a): three cards made with the evaluator kit
 * (scripts/registry-evaluator/evaluator.mjs), each where its key stays (all three are held by the core team),
 * kept in config/registry-committee.json.
 * A card names its evaluator and both public keys (Pasta: entry signatures in the circuit; EVM: checkpoint signatures
 * for RegistryAnchor), bound to chain 6290369 and signed by both keys, so neither key can be claimed by someone who
 * does not hold it. committeeOf() turns the three cards into what RegistryAnchor's constructor and the prover take.
 */
import { Field, PublicKey, Signature } from 'o1js';
import { getAddress, verifyMessage, type Address } from 'viem';
import { COMMITTEE_SIZE } from './RegistryV2Program';
import { makeCommittee } from './registryV2';
import { fieldToBytes32 } from './registryAnchor';

export const COMMITTEE_CHAIN_ID = 6290369;
export interface CommitteeCard { card: string; pastaSig: string; evmSig: string }
export interface CardFields { name: string; pasta: string; evm: Address; made: string }

const CARD = /^drive369 registry evaluator card v1\nchain 6290369\nname ([^\n]{1,64})\npasta (B62[1-9A-HJ-NP-Za-km-z]{52})\nevm (0x[0-9a-f]{40})\nmade (\d{4}-\d{2}-\d{2})\n$/u;
const NAME = /^[\p{L}\p{M}0-9 .'-]{1,64}$/u;

/** The card's fields when its text is exactly what the kit writes, else null. */
export function parseCard(text: string): CardFields | null {
  const m = CARD.exec(String(text ?? ''));
  const [, name, pasta, evm, made] = m ?? [];
  if (!name || !pasta || !evm || !made || !NAME.test(name) || name.trim() !== name) return null;
  return { name, pasta, evm: getAddress(evm), made };
}

/** The card text as Pasta field elements (31 bytes each, big-endian): what the Pasta key signed. */
function textFields(text: string): Field[] {
  const bytes = new TextEncoder().encode(text);
  const out: Field[] = [];
  for (let i = 0; i < bytes.length; i += 31) {
    let v = 0n;
    for (const b of bytes.subarray(i, i + 31)) v = (v << 8n) | BigInt(b);
    out.push(Field(v));
  }
  return out;
}

/** Why a card does not hold, or null when its text is well formed and both keys signed it. */
export async function cardProblem(c: unknown): Promise<string | null> {
  const o = c as Partial<CommitteeCard> | null;
  if (!o || typeof o.card !== 'string' || typeof o.pastaSig !== 'string' || typeof o.evmSig !== 'string') return 'not a card (card, pastaSig, evmSig)';
  const f = parseCard(o.card);
  if (!f) return 'the card text is not in the kit\'s format for chain 6290369';
  let pastaOk = false;
  try { pastaOk = Signature.fromBase58(o.pastaSig).verify(PublicKey.fromBase58(f.pasta), textFields(o.card)).toBoolean(); } catch { pastaOk = false; }
  if (!pastaOk) return 'the Pasta key did not sign this card';
  let evmOk = false;
  try { evmOk = /^0x[0-9a-fA-F]{130}$/.test(o.evmSig) && await verifyMessage({ address: f.evm, message: o.card, signature: o.evmSig as `0x${string}` }); } catch { evmOk = false; }
  if (!evmOk) return 'the EVM key did not sign this card';
  return null;
}

export interface CommitteeParams {
  /** In card order: the slot each evaluator signs in an Attestation. */
  names: string[];
  pastaKeys: string[];
  committeeHashField: string;
  /** RegistryAnchor's committeeHash constructor argument. */
  committeeHash: `0x${string}`;
  /** RegistryAnchor's signers constructor argument (threshold 2). */
  signers: Address[];
}

/** The committee of exactly three checked cards, with distinct people and keys; throws with the reason otherwise. */
export async function committeeOf(cards: readonly unknown[]): Promise<CommitteeParams> {
  if (!Array.isArray(cards) || cards.length !== COMMITTEE_SIZE) throw new Error(`the committee needs exactly ${COMMITTEE_SIZE} cards, it has ${Array.isArray(cards) ? cards.length : 0}`);
  const fields: CardFields[] = [];
  for (const [i, c] of cards.entries()) {
    const problem = await cardProblem(c);
    if (problem) throw new Error(`card ${i + 1}: ${problem}`);
    fields.push(parseCard((c as CommitteeCard).card)!);
  }
  for (const k of ['name', 'pasta', 'evm'] as const) {
    if (new Set(fields.map((f) => f[k].toLowerCase())).size !== COMMITTEE_SIZE) throw new Error(`two cards share a ${k}: each evaluator holds its own keys`);
  }
  const committee = makeCommittee(fields.map((f) => PublicKey.fromBase58(f.pasta)));
  const h = committee.hash().toString();
  return { names: fields.map((f) => f.name), pastaKeys: fields.map((f) => f.pasta), committeeHashField: h, committeeHash: fieldToBytes32(h), signers: fields.map((f) => f.evm) };
}
