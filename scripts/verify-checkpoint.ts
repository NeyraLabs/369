/**
 * Verifies one registry checkpoint file by itself: no chain, no server, no key. Anyone can run it on any machine.
 *
 *   npx tsx scripts/verify-checkpoint.ts --checkpoint <file.json> [--committee <registry-committee.json> | --committee-hash <0x…>] [--min-level 2]
 *
 * It checks that the proof's bytes hash to the checkpoint's proofHash, that its public input is the checkpoint's head,
 * count, base, committee and evidence level, that the committee is the expected one (its cards, or the committeeHash that
 * RegistryAnchorV3 shows), and that the SNARK
 * verifies against the verification key pinned in this repository. It does not read the chain: compare the printed
 * proofHash and head with RegistryAnchorV3 yourself, or use the light client (src/components/zk/anchorClient.ts).
 * Exits 0 only if everything holds; 1 with the reasons otherwise.
 */
import { readFileSync } from 'node:fs';
import { fieldToBytes32 } from '../src/components/zk/registryAnchor';
import { committeeOf, type CommitteeCard } from '../src/components/zk/registryCommittee';
import { DEFAULT_MIN_LEVEL, PINNED_V2_VK, verifyCheckpointV2, type CheckpointV2 } from '../src/components/zk/registryV2';

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const file = arg('checkpoint');
if (!file) { console.error('usage: verify-checkpoint --checkpoint <file.json> [--committee <file> | --committee-hash <0x…>] [--min-level 2]'); process.exit(2); }
const committeeFile = arg('committee') ?? new URL('../config/registry-committee.json', import.meta.url);
const minLevel = Number(arg('min-level') ?? DEFAULT_MIN_LEVEL);
if (!Number.isInteger(minLevel) || minLevel < 0 || minLevel > 6) { console.error('--min-level: 0 to 6'); process.exit(2); }

const cp = JSON.parse(readFileSync(file, 'utf8')) as CheckpointV2;
const given = arg('committee-hash');
if (given && !/^(0x[0-9a-fA-F]{64}|\d+)$/.test(given)) { console.error('--committee-hash: 0x and 64 hex digits, as the contract shows it'); process.exit(2); }
const committeeHash = given ? BigInt(given).toString() : (await committeeOf((JSON.parse(readFileSync(committeeFile, 'utf8')) as { cards: CommitteeCard[] }).cards)).committeeHashField;
const started = Date.now();
// a proof whose bytes were changed can also fail to decode: that is a refusal too, not a crash
const problems = await verifyCheckpointV2(cp, committeeHash, undefined, minLevel).catch((e: Error) => [`the proof cannot be read (${e.message.split('\n')[0]})`]);
if (problems.length) { console.error(`REFUSED: ${problems.join(', ')}`); process.exit(1); }
console.log(`VALID  the proof holds: ${cp.count} entries, pinned key ${PINNED_V2_VK.hash.slice(0, 12)}…, ${((Date.now() - started) / 1000).toFixed(1)} s`);
// as RegistryAnchorV3 shows them (latestHead, latestCount, checkpointAt), to compare by eye
console.log(`  head      ${fieldToBytes32(cp.head)}\n  count     ${cp.count}\n  baseHead  ${fieldToBytes32(cp.baseHead)}\n  baseCount ${cp.baseCount}\n  proofHash 0x${cp.proofHash}`);
process.exit(0);
