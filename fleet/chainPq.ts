/**
 * The DRIVE 369 Network roster of operators' post-quantum keys (plan 043 step 2). Every chain role (a validator, the
 * RPC node, the origin anchorer, the DAO's admin, gateway and reviewer, the credits meter) gets an ML-DSA-65 key made
 * on its own host, never moved; one roster row names it, signed twice: by the role's existing secp256k1 key (EIP-191,
 * so anyone can recover the address) and by the new ML-DSA-65 key (FIPS 204, with its own context). The roster is
 * meant to be registered in the origin log and stamped with OpenTimestamps (pending): a later switch to post-quantum validator keys trusts
 * the keys bound here, which is worth something only because the binding is old. No chain setting changes.
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverMessageAddress, getAddress, type Hex } from 'viem';

export const ROSTER_CHAIN = 6290369;
const DOMAIN = 'drive369/chain-pq-roster/v1';
const te = new TextEncoder();

export interface RosterRow {
  readonly v: 1;
  readonly chain: number;
  /** validator-<name>, rpc-<name>, anchorer, dao-admin, dao-gateway, dao-reviewer, credits-meter, … */
  readonly role: string;
  readonly host: string;
  /** The role's existing secp256k1 address (checksummed). */
  readonly address: string;
  /** base64url ML-DSA-65 public key (1952 bytes). */
  readonly mldsa65: string;
  /** ISO time the row was made. */
  readonly at: string;
}
export interface SignedRow extends RosterRow { readonly sigEcdsa: Hex; readonly sigMldsa: string }

const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
const unb64u = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64url'));

/** The bytes both keys sign: the domain, then the row's fields in a fixed order. */
export function rowBytes(r: RosterRow): Uint8Array {
  return te.encode(`${DOMAIN}\0${JSON.stringify([r.v, r.chain, r.role, r.host, r.address, r.mldsa65, r.at])}`);
}

/** A secp256k1 key from a key file's contents: hex text (Besu, the relay, the meter) or 32 raw bytes (fleet seeds). */
export function secpKey(file: Uint8Array): Hex {
  if (file.length === 32) return `0x${Buffer.from(file).toString('hex')}`;
  const text = Buffer.from(file).toString('utf8').trim().replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(text)) throw new Error('not a secp256k1 key file (64 hex characters or 32 bytes)');
  return `0x${text.toLowerCase()}`;
}

export async function signRow(fields: Omit<RosterRow, 'v' | 'chain' | 'address' | 'mldsa65'>, secp: Hex, mldsaSeed: Uint8Array): Promise<SignedRow> {
  const account = privateKeyToAccount(secp);
  const { publicKey, secretKey } = ml_dsa65.keygen(mldsaSeed);
  try {
    const row: RosterRow = { v: 1, chain: ROSTER_CHAIN, ...fields, address: getAddress(account.address), mldsa65: b64u(publicKey) };
    const bytes = rowBytes(row);
    const sigEcdsa = await account.signMessage({ message: { raw: bytes } });
    const sigMldsa = b64u(ml_dsa65.sign(bytes, secretKey, { context: te.encode(DOMAIN) }));
    return { ...row, sigEcdsa, sigMldsa };
  } finally { secretKey.fill(0); }
}

/** Why a row does not hold, or null: both signatures over the same bytes, by the address and key it names. */
export async function rowProblem(s: SignedRow): Promise<string | null> {
  if (s.v !== 1 || s.chain !== ROSTER_CHAIN) return 'unknown roster row';
  const { sigEcdsa, sigMldsa, ...row } = s;
  const bytes = rowBytes(row);
  let who: string;
  try { who = await recoverMessageAddress({ message: { raw: bytes }, signature: sigEcdsa }); } catch { return 'ECDSA signature unreadable'; }
  if (getAddress(who) !== getAddress(s.address)) return 'ECDSA signature is not by the address the row names';
  let ok = false;
  try { ok = ml_dsa65.verify(unb64u(sigMldsa), bytes, unb64u(s.mldsa65), { context: te.encode(DOMAIN) }); } catch { ok = false; }
  return ok ? null : 'ML-DSA-65 signature does not hold';
}

/** A roster: every row holds, and no role or ML-DSA key appears twice. */
export async function rosterProblem(rows: readonly SignedRow[]): Promise<string | null> {
  const roles = new Set<string>(); const keys = new Set<string>();
  for (const r of rows) {
    const p = await rowProblem(r);
    if (p) return `${r.role}: ${p}`;
    if (roles.has(r.role)) return `${r.role}: listed twice`;
    if (keys.has(r.mldsa65)) return `${r.role}: its ML-DSA key is another role's`;
    roles.add(r.role); keys.add(r.mldsa65);
  }
  return null;
}
