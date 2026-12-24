#!/usr/bin/env -S npx tsx
/**
 * Checks a mining proposal's reward-batch proof the way anyone outside the operator can:
 *
 *   npx tsx scripts/verify-reward-proof.ts proposal.json proposal.proof.json previous.json previous.proof.json
 *   npx tsx scripts/verify-reward-proof.ts proposal.json proposal.proof.json --first-epoch
 *
 * 1. the proof's SHA-256 is the proofHash the evaluators signed (and MiningVault stores);
 * 2. the batch is closed and its allocated total is the proposal's;
 * 3. the SNARK verifies against the PINNED key (src/components/zk/reward-batch-vk.json), never a key supplied with it;
 * 4. the batch opened from exactly the nullifier root the previous epoch's proof closed with, or, with --first-epoch,
 *    from the empty map's root (audit O7-07): so no contribution paid in an earlier epoch is paid again now. One of the
 *    two is required: without it a batch opened from an empty map would pass and could pay everyone again.
 *    The previous epoch is given as its proposal and its proof: the proposal must be the one this proposal names as
 *    its predecessor (same vault and chain, epoch = this prevEpoch), its proofHash the SHA-256 of that proof, and the
 *    proof valid against the pinned key and closed. So a fresh proof made for the purpose cannot stand in for the
 *    previous epoch. Which proposal MiningVault accepted for that epoch (its stored proofHash) the caller checks on
 *    chain; this script then ties everything else to it. --first-epoch is accepted only when prevEpoch is 0.
 * Exits 1 on any failure.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Field, MerkleMap, verify } from 'o1js';

const [proposalPath, proofPath, prevPath, prevProofPath] = process.argv.slice(2);
if (!proposalPath || !proofPath || !prevPath || (prevPath !== '--first-epoch' && !prevProofPath)) { console.error('usage: verify-reward-proof.ts <proposal.json> <proof.json> <previous.json previous.proof.json | --first-epoch>'); process.exit(2); }
interface Proposal { proofHash: string; allocated: string; epoch?: number | string; prevEpoch?: number | string; vault?: string; vaultAddress?: string; chainId?: string }
const proposal = JSON.parse(readFileSync(proposalPath, 'utf8')) as Proposal;
const json = readFileSync(proofPath, 'utf8');
const pinned = JSON.parse(readFileSync(new URL('../src/components/zk/reward-batch-vk.json', import.meta.url), 'utf8')) as { data: string; hash: string };

// Public input order: eligibleRoot, budget, totalWeight, nullifierRoot, allocated, weightSum, count, allocHead, closed,
// startNullifierRoot.
const proof = JSON.parse(json) as { publicInput: string[] };
const checks: [string, boolean][] = [
  ['proof hash matches the signed proposal', `0x${createHash('sha256').update(json).digest('hex')}` === proposal.proofHash],
  ['batch is closed', proof.publicInput[8] === '1'],
  ['allocated total matches', proof.publicInput[4] === proposal.allocated],
  ['budget fully allocated', proof.publicInput[1] === proof.publicInput[4]],
];
const same = (a: string | number | undefined, b: string | number | undefined): boolean => a !== undefined && b !== undefined && String(a).toLowerCase() === String(b).toLowerCase();
if (prevPath === '--first-epoch') {
  checks.push(['first epoch: the proposal names no previous epoch (prevEpoch 0)', same(proposal.prevEpoch, '0')]);
  checks.push(['first epoch: opened from the empty nullifier map', proof.publicInput[9] === new MerkleMap().getRoot().toString()]);
} else {
  const prevProposal = JSON.parse(readFileSync(prevPath, 'utf8')) as Proposal;
  const prevJson = readFileSync(prevProofPath!, 'utf8');
  checks.push(['previous proposal is this one\'s predecessor (vault, chain, epoch = prevEpoch)', same(prevProposal.epoch, proposal.prevEpoch) && same(prevProposal.vault, proposal.vault) && same(prevProposal.vaultAddress, proposal.vaultAddress) && same(prevProposal.chainId, proposal.chainId)]);
  checks.push(['previous proof is the one its proposal signed', `0x${createHash('sha256').update(prevJson).digest('hex')}` === prevProposal.proofHash]);
  const prev = JSON.parse(prevJson) as { publicInput?: string[] };
  // the previous proof counts only as a real proof against the pinned key: a hand-written file could state any root
  checks.push(['previous epoch\'s proof is valid against the pinned key', await verify(prev as Parameters<typeof verify>[0], { data: pinned.data, hash: Field(pinned.hash) }).catch(() => false)]);
  checks.push(['previous epoch\'s proof is a closed batch', prev.publicInput?.[8] === '1']);
  checks.push(['opened from the nullifier root the previous epoch closed with', proof.publicInput[9] !== undefined && proof.publicInput[9] === prev.publicInput?.[3]]);
}
checks.push(['SNARK valid against the pinned key', await verify(proof as Parameters<typeof verify>[0], { data: pinned.data, hash: Field(pinned.hash) })]);
for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
