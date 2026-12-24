/**
 * The DAO's signed actions on the DRIVE 369 Network (packages/contracts/contracts/governance/SignedActions.sol):
 * the EIP-712 types a person signs in their wallet and the DAO gateway checks before it submits. Shared by the app
 * (signing) and fleet/dao-gateway.ts (checking), so the two can never disagree with the contracts.
 *
 * The domain carries no chainId: wallets refuse typed data whose chain differs from the one they are on, and people
 * sign from Base. The chain (6290369) travels inside every message instead, and the contracts check it.
 */
export const DAO_CHAIN_ID = 6290369;
export const DAO_DOMAIN_NAME = 'DRIVE 369 DAO';
export const DAO_DOMAIN_VERSION = '1';

export const daoDomain = (verifyingContract: `0x${string}`) => ({ name: DAO_DOMAIN_NAME, version: DAO_DOMAIN_VERSION, verifyingContract }) as const;

const tail = [{ name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] as const;

/** Each action: its primary type, its fields in contract order, which contract checks it, and the signer field. */
export const DAO_ACTIONS = {
  vote: { primaryType: 'Vote', on: 'board', fn: 'voteSigned', signer: 'voter', fields: [{ name: 'voter', type: 'address' }, { name: 'id', type: 'uint256' }, { name: 'choice', type: 'uint8' }, ...tail] },
  propose: { primaryType: 'Propose', on: 'board', fn: 'proposeSigned', signer: 'author', fields: [{ name: 'author', type: 'address' }, { name: 'track', type: 'uint8' }, { name: 'tier', type: 'uint8' }, { name: 'title', type: 'string' }, { name: 'body', type: 'string' }, { name: 'link', type: 'string' }, ...tail] },
  resubmit: { primaryType: 'Resubmit', on: 'board', fn: 'resubmitSigned', signer: 'author', fields: [{ name: 'author', type: 'address' }, { name: 'id', type: 'uint256' }, { name: 'tier', type: 'uint8' }, { name: 'title', type: 'string' }, { name: 'body', type: 'string' }, { name: 'link', type: 'string' }, ...tail] },
  withdraw: { primaryType: 'Withdraw', on: 'board', fn: 'withdrawSigned', signer: 'author', fields: [{ name: 'author', type: 'address' }, { name: 'id', type: 'uint256' }, ...tail] },
  appeal: { primaryType: 'Appeal', on: 'board', fn: 'appealSigned', signer: 'author', fields: [{ name: 'author', type: 'address' }, { name: 'id', type: 'uint256' }, ...tail] },
  steward: { primaryType: 'Steward', on: 'board', fn: 'stewardSigned', signer: null, fields: [{ name: 'action', type: 'uint8' }, { name: 'id', type: 'uint256' }, { name: 'rule', type: 'uint8' }, ...tail] },
  join: { primaryType: 'Join', on: 'minter', fn: 'join', signer: 'account', fields: [{ name: 'account', type: 'address' }, ...tail] },
  /** Earned Voice (VoiceMinterV2): the next ladder step, claimed by the person. */
  step: { primaryType: 'Step', on: 'minter', fn: 'claimStep', signer: 'account', fields: [{ name: 'account', type: 'address' }, ...tail] },
  /** Earned Voice: the steward holds or releases a wallet's next ladder steps. */
  hold: { primaryType: 'Hold', on: 'minter', fn: 'hold', signer: null, fields: [{ name: 'account', type: 'address' }, { name: 'held', type: 'bool' }, ...tail] },
  /** VoiceMinterV3: the steward's brake (on: no new stake-backed Voice and no joins; off again), acting at once. */
  brake: { primaryType: 'Brake', on: 'minter', fn: 'brake', signer: null, fields: [{ name: 'on', type: 'bool' }, ...tail] },
  /** The founding kernel on our network (FoundingKernel): keep, strike or abstain on one of the 369 entries. */
  kernelVote: { primaryType: 'KernelVote', on: 'kernel', fn: 'voteSigned', signer: 'voter', fields: [{ name: 'voter', type: 'address' }, { name: 'id', type: 'uint256' }, { name: 'choice', type: 'uint8' }, ...tail] },
} as const;

export type DaoAction = keyof typeof DAO_ACTIONS;
export const isDaoAction = (a: unknown): a is DaoAction => typeof a === 'string' && Object.prototype.hasOwnProperty.call(DAO_ACTIONS, a);

/** The typed-data request a wallet signs for `action` (eth_signTypedData_v4 / viem signTypedData). */
export function daoTypedData(action: DaoAction, verifyingContract: `0x${string}`, message: Record<string, unknown>) {
  const a = DAO_ACTIONS[action];
  return { domain: daoDomain(verifyingContract), types: { [a.primaryType]: [...a.fields] }, primaryType: a.primaryType, message };
}

/** The contract call's arguments in order: the message fields, then the signature. */
export const daoCallArgs = (action: DaoAction, message: Record<string, unknown>, sig: `0x${string}`): unknown[] =>
  [...DAO_ACTIONS[action].fields.map((f) => message[f.name]), sig];
