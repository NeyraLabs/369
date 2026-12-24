/**
 * The explorer's reading of RegistryAnchor on chain 369 (plan 044 step 5): selectors equal the contract's functions,
 * a checkpoint decodes as the ABI encodes it, an anchor holds only with the pinned key and committee and one chain of
 * checkpoints, and a proof's CID is the protocol's.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { encodeAbiParameters, toFunctionSelector, type Hex } from 'viem';
import { checkpointAtData, decodeRegistryCheckpoint, proofCid, registryProblems, REGISTRY_SELECTORS } from '../chain.mjs';
import { cidFromDigest, fromHex } from '../../../packages/protocol/src/cid';

const fixture = JSON.parse(readFileSync(new URL('../../../packages/contracts/test/fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as {
  vkHash: Hex; committeeHash: Hex; checkpoints: { head: Hex; count: string; baseHead: Hex; baseCount: string; proofHash: Hex }[];
};
const cps = fixture.checkpoints.map((c) => ({ ...c, count: Number(c.count), baseCount: Number(c.baseCount) }));

describe('RegistryAnchor as the explorer reads it', () => {
  it('calls the contract’s own functions', () => {
    const sol = readFileSync(new URL('../../../packages/contracts/contracts/RegistryAnchor.sol', import.meta.url), 'utf8');
    expect(sol).toMatch(/bytes32 public immutable vkHash;/);
    expect(sol).toMatch(/bytes32 public immutable committeeHash;/);
    expect(sol).toMatch(/function checkpointCount\(\) external view returns \(uint256\)/);
    expect(sol).toMatch(/function checkpointAt\(uint256 index\) external view returns \(Checkpoint memory\)/);
    expect(REGISTRY_SELECTORS).toEqual({
      vkHash: toFunctionSelector('vkHash()'), committeeHash: toFunctionSelector('committeeHash()'),
      checkpointCount: toFunctionSelector('checkpointCount()'), checkpointAt: toFunctionSelector('checkpointAt(uint256)'),
    });
    expect(checkpointAtData(2)).toBe(`${toFunctionSelector('checkpointAt(uint256)')}${'0'.repeat(63)}2`);
  });

  it('decodes a checkpoint exactly as the ABI encodes the struct', () => {
    const c = cps[1]!;
    const publisher = '0x00000000000000000000000000000000000a4c01';
    const hex = encodeAbiParameters([{ type: 'tuple', components: [
      { name: 'head', type: 'bytes32' }, { name: 'count', type: 'uint64' }, { name: 'baseHead', type: 'bytes32' }, { name: 'baseCount', type: 'uint64' },
      { name: 'proofHash', type: 'bytes32' }, { name: 'blockNumber', type: 'uint64' }, { name: 'timestamp', type: 'uint64' }, { name: 'publisher', type: 'address' },
    ] }], [{ head: c.head, count: BigInt(c.count), baseHead: c.baseHead, baseCount: BigInt(c.baseCount), proofHash: c.proofHash, blockNumber: 1055900n, timestamp: 1796662000n, publisher }]);
    expect(decodeRegistryCheckpoint(hex)).toEqual({ head: c.head.toLowerCase(), count: c.count, baseHead: c.baseHead.toLowerCase(), baseCount: c.baseCount, proofHash: c.proofHash.toLowerCase(), blockNumber: 1055900, timestamp: 1796662000, publisher });
    expect(decodeRegistryCheckpoint('0x1234')).toBeNull();
  });

  it('holds only with the pinned key and committee and one chain from zero', () => {
    const pinned = { pinnedVk: fixture.vkHash, pinnedCommittee: fixture.committeeHash };
    const base = { vkHash: fixture.vkHash, committeeHash: fixture.committeeHash, checkpoints: cps, ...pinned };
    expect(registryProblems(base)).toEqual([]);
    expect(registryProblems({ ...base, checkpoints: [] })).toEqual([]);
    expect(registryProblems({ ...base, vkHash: `0x${'11'.repeat(32)}` })).toEqual(['the anchor’s verification key is not the pinned registry v2 key']);
    expect(registryProblems({ ...base, committeeHash: `0x${'22'.repeat(32)}` })[0]).toMatch(/committee/);
    expect(registryProblems({ ...base, checkpoints: [cps[1]!] })[0]).toMatch(/checkpoint 0 does not extend/);
    expect(registryProblems({ ...base, checkpoints: [cps[0]!, { ...cps[1]!, count: cps[0]!.count }] })[0]).toMatch(/does not extend|does not add/);
  });

  it('finds a proof under the protocol’s CID for its hash', () => {
    for (const c of cps) expect(proofCid(c.proofHash)).toBe(cidFromDigest(fromHex(c.proofHash.slice(2))));
  });
});

import { readBytes32, readCapped, registryState, REGISTRY_STALE_S } from '../chain.mjs';

describe('what the registry point may say (registryState)', () => {
  const pins = { anchorEnv: '0x5fbdb2315678afecb367f032d93f642f64180aa3', vkPin: fixture.vkHash.toLowerCase(), committeePin: fixture.committeeHash.toLowerCase() };
  const read = { vkHash: fixture.vkHash.toLowerCase(), committeeHash: fixture.committeeHash.toLowerCase(), checkpoints: cps };
  const now = 2_000_000_000;
  it('says only what was configured and read', () => {
    expect(registryState({ ...pins, anchorEnv: '' }).state).toBe('off');
    // a typo is broken, never "not deployed"
    expect(registryState({ ...pins, anchorEnv: '0x12' })).toMatchObject({ state: 'broken', problems: ['REGISTRY_ANCHOR is not an address'] });
    expect(registryState({ ...pins, vkPin: '' }).state).toBe('broken');
    // before the first read, and when nothing answers: unread, never "deployed" or "empty"
    expect(registryState({ ...pins, read: null, error: null, readAt: 0, now })).toMatchObject({ state: 'unread', reason: 'the explorer has just started' });
    expect(registryState({ ...pins, read: null, error: 'no RegistryAnchor answers at this address yet', readAt: 0, now }).state).toBe('unread');
    expect(registryState({ ...pins, read: { ...read, checkpoints: [] }, error: null, readAt: now, now }).state).toBe('empty');
    expect(registryState({ ...pins, read, error: null, readAt: now, now, proof: null }).state).toBe('unproven');
    expect(registryState({ ...pins, read, error: null, readAt: now, now, proof: false }).state).toBe('unproven');
    const roles = { problems: [] };
    expect(registryState({ ...pins, read, error: null, readAt: now, now, proof: true, roles }).state).toBe('running');
    // a node away for a while: stale, not the last verdict
    expect(registryState({ ...pins, read, error: 'the anchor could not be read', readAt: now - REGISTRY_STALE_S - 1, now, proof: true, roles }).state).toBe('stale');
    expect(registryState({ ...pins, read, error: 'the anchor could not be read', readAt: now - 5, now, proof: true, roles }).state).toBe('running');
    expect(registryState({ ...pins, read: { ...read, committeeHash: `0x${'22'.repeat(32)}` }, error: null, readAt: now, now, proof: true, roles }).state).toBe('broken');
  });
  it('takes a key or committee only as a 32-byte word (no contract answers 0x)', () => {
    expect(readBytes32('0x')).toBeNull();
    expect(readBytes32(null)).toBeNull();
    expect(readBytes32(fixture.vkHash)).toBe(fixture.vkHash.toLowerCase());
  });
  it('never holds more of a gateway’s answer than the cap', async () => {
    expect((await readCapped(new Response('abc'), 10))?.toString()).toBe('abc');
    expect(await readCapped(new Response('x'.repeat(11)), 10)).toBeNull();
    expect(await readCapped(new Response('x'.repeat(5), { headers: { 'content-length': '999' } }), 10)).toBeNull();
    // streamed with no length: stopped as soon as it passes the cap
    let sent = 0;
    const endless = new ReadableStream({ pull(c) { sent += 1000; c.enqueue(new Uint8Array(1000)); } });
    expect(await readCapped(new Response(endless), 5000)).toBeNull();
    expect(sent).toBeLessThan(20_000);
  });
});

import { proofInputProblem } from '../chain.mjs';

describe('what a fetched proof must state before the point reads Live (REG-3)', () => {
  const proofs = (JSON.parse(readFileSync(new URL('../../../packages/contracts/test/fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as { proofs: { proofJson: string; committeeHash: string }[] }).proofs;
  const committee = fixture.committeeHash.toLowerCase();
  const c0 = { ...cps[0]!, head: cps[0]!.head.toLowerCase(), baseHead: cps[0]!.baseHead.toLowerCase() };
  const body = Buffer.from(proofs[0]!.proofJson);
  it('takes a real proof that states the anchored checkpoint, the pinned committee and E2', () => {
    expect(fixture.committeeHash.toLowerCase()).toBe(`0x${BigInt(proofs[0]!.committeeHash).toString(16).padStart(64, '0')}`);
    expect(proofInputProblem(body, c0, committee)).toBeNull();
    expect(proofInputProblem(proofs[0]!.proofJson, c0, committee)).toBeNull();
  });
  it('refuses bytes that are not a proof, or a proof of another checkpoint, committee or level', () => {
    // any bytes whose hash was anchored, `{}` included, are not enough
    expect(proofInputProblem(Buffer.from('{}'), c0, committee)).toMatch(/no registry public input/);
    expect(proofInputProblem(Buffer.from([0xff, 0xfe]), c0, committee)).toMatch(/not JSON/);
    expect(proofInputProblem(body, { ...c0, count: c0.count + 1 }, committee)).toMatch(/another head or count/);
    expect(proofInputProblem(body, { ...c0, head: `0x${'11'.repeat(32)}` }, committee)).toMatch(/another head or count/);
    expect(proofInputProblem(body, { ...c0, baseCount: 1 }, committee)).toMatch(/another base/);
    expect(proofInputProblem(body, c0, `0x${'22'.repeat(32)}`)).toMatch(/another committee/);
    const j = JSON.parse(proofs[0]!.proofJson) as { publicInput: string[] };
    expect(proofInputProblem(JSON.stringify({ ...j, publicInput: [...j.publicInput.slice(0, 5), '0'] }), c0, committee)).toMatch(/level E0, not E2/);
    expect(proofInputProblem(JSON.stringify({ ...j, publicInput: [...j.publicInput.slice(0, 5), '9'.repeat(79)] }), c0, committee)).toMatch(/no registry public input/);
  });
  it('reads broken, never Live, when the anchored proof states something else', () => {
    const pins = { anchorEnv: '0x5fbdb2315678afecb367f032d93f642f64180aa3', vkPin: fixture.vkHash.toLowerCase(), committeePin: committee };
    const read = { vkHash: fixture.vkHash.toLowerCase(), committeeHash: committee, checkpoints: cps };
    const now = 2_000_000_000;
    expect(registryState({ ...pins, read, error: null, readAt: now, now, proof: 'the proof states another head or count than the anchored checkpoint' })).toEqual({ state: 'broken', problems: ['the proof states another head or count than the anchored checkpoint'] });
  });
});

import { PUBLISHER_SET_TOPIC, publishersData, readAddress, readAddressArray, readUint, registryRoleProblems, REGISTRY_ROLE_SELECTORS, REGISTRY_ROLES, replayPublisherSet } from '../chain.mjs';
import { keccak256, pad, toBytes } from 'viem';

describe('who may change the anchor, as the explorer reads it (REG-1)', () => {
  const record = JSON.parse(readFileSync(new URL('../../../packages/contracts/deployments/6290369-registry-v3.json', import.meta.url), 'utf8')) as { admin: string; signers: string[]; threshold: number; publisherThreshold: number; anchor: { address: string; block: number } };
  const config = JSON.parse(readFileSync(new URL('../../../config/registry-publishers.json', import.meta.url), 'utf8')) as { publishers: Record<string, string> };
  const zero = `0x${'0'.repeat(40)}`;
  const good = { admin: REGISTRY_ROLES.admin, pendingAdmin: zero, signers: [...REGISTRY_ROLES.signers].reverse(), threshold: 2, publisherThreshold: 2, publishers: new Set(REGISTRY_ROLES.publishers) };
  it('pins the record: the deployment file and the publishers file, exactly', () => {
    expect(REGISTRY_ROLES).toEqual({
      anchor: record.anchor.address.toLowerCase(), block: record.anchor.block, admin: record.admin.toLowerCase(),
      signers: record.signers.map((x) => x.toLowerCase()), threshold: record.threshold, publisherThreshold: record.publisherThreshold,
      publishers: Object.values(config.publishers).map((x) => x.toLowerCase()),
    });
  });
  it('calls the contract’s own functions and reads its own event', () => {
    const sol = readFileSync(new URL('../../../packages/contracts/contracts/RegistryAnchorV3.sol', import.meta.url), 'utf8');
    expect(sol).toMatch(/address public admin;/);
    expect(sol).toMatch(/address public pendingAdmin;/);
    expect(sol).toMatch(/uint256 public threshold;/);
    expect(sol).toMatch(/uint256 public publisherThreshold;/);
    expect(sol).toMatch(/function signers\(\) external view returns \(address\[\] memory\)/);
    expect(sol).toMatch(/event PublisherSet\(address indexed publisher, bool allowed\);/);
    expect(REGISTRY_ROLE_SELECTORS).toEqual({
      signers: toFunctionSelector('signers()'), threshold: toFunctionSelector('threshold()'), publisherThreshold: toFunctionSelector('publisherThreshold()'),
      admin: toFunctionSelector('admin()'), pendingAdmin: toFunctionSelector('pendingAdmin()'), publishers: toFunctionSelector('publishers(address)'),
    });
    expect(sol).toMatch(/mapping\(address => bool\) public publishers;/);
    expect(publishersData(REGISTRY_ROLES.publishers[0]!)).toBe(`${toFunctionSelector('publishers(address)')}${pad(REGISTRY_ROLES.publishers[0]! as Hex).slice(2)}`);
    expect(PUBLISHER_SET_TOPIC).toBe(keccak256(toBytes('PublisherSet(address,bool)')));
  });
  it('decodes the answers strictly', () => {
    const signers = encodeAbiParameters([{ type: 'address[]' }], [REGISTRY_ROLES.signers as Hex[]]);
    expect(readAddressArray(signers)).toEqual(REGISTRY_ROLES.signers);
    expect(readAddressArray(`${signers}${'00'.repeat(32)}`)).toBeNull();
    expect(readAddressArray('0x')).toBeNull();
    expect(readAddressArray(encodeAbiParameters([{ type: 'uint256[]' }], [[2n ** 200n]]))).toBeNull();
    expect(readAddress(pad(REGISTRY_ROLES.admin as Hex))).toBe(REGISTRY_ROLES.admin);
    expect(readAddress(`0x${'11'.repeat(32)}`)).toBeNull();
    expect(readUint(pad('0x2'))).toBe(2);
    expect(readUint('0x')).toBeNull();
  });
  it('replays PublisherSet logs in chain order, and refuses a log that is not one', () => {
    const log = (who: string, allowed: boolean, block: number, index = 0) => ({ address: REGISTRY_ROLES.anchor, topics: [PUBLISHER_SET_TOPIC, pad(who as Hex)], data: pad(allowed ? '0x1' : '0x0'), blockNumber: `0x${block.toString(16)}`, logIndex: `0x${index.toString(16)}` });
    const [p4, p5] = REGISTRY_ROLES.publishers as [string, string];
    const extra = '0x43ccba765fa9c92c0922b02a73dc231f042b1f9a';
    expect(replayPublisherSet(new Set(), [log(p5, true, 12), log(p4, true, 10)], REGISTRY_ROLES.anchor)).toEqual(new Set([p4, p5]));
    // made, then unmade in the same block: the log index decides
    expect(replayPublisherSet(new Set([p4]), [log(extra, false, 20, 1), log(extra, true, 20, 0)], REGISTRY_ROLES.anchor)).toEqual(new Set([p4]));
    expect(replayPublisherSet(new Set(), [{ ...log(p4, true, 10), address: `0x${'99'.repeat(20)}` }], REGISTRY_ROLES.anchor)).toBeNull();
    expect(replayPublisherSet(new Set(), [{ ...log(p4, true, 10), data: pad('0x2') }], REGISTRY_ROLES.anchor)).toBeNull();
  });
  it('names every difference from the record, and the point is never Live with one', () => {
    expect(registryRoleProblems(good)).toEqual([]);
    const attacker = '0x00000000000000000000000000000000000a4c01';
    // the REG-1 path: one key makes itself the committee and the only publisher
    const forged = registryRoleProblems({ ...good, signers: [REGISTRY_ROLES.admin], threshold: 1, publisherThreshold: 1, publishers: new Set([...REGISTRY_ROLES.publishers, REGISTRY_ROLES.admin]) });
    expect(forged.join('\n')).toMatch(/signers are not the recorded committee/);
    expect(forged.join('\n')).toMatch(/needs 1 committee signatures, not the recorded 2/);
    expect(forged.join('\n')).toMatch(/needs 1 publishers, not the recorded 2/);
    expect(forged.join('\n')).toMatch(/not a recorded publisher can publish/);
    expect(registryRoleProblems({ ...good, admin: attacker })[0]).toMatch(/admin is 0x0+a4c01, not the recorded/);
    expect(registryRoleProblems({ ...good, pendingAdmin: attacker })[0]).toMatch(/handover .* is pending/);
    expect(registryRoleProblems({ ...good, publishers: new Set([REGISTRY_ROLES.publishers[0]!]) })[0]).toMatch(/a recorded publisher is not set/);
    expect(registryRoleProblems({ ...good, signers: null, publishers: null })).toHaveLength(2);
    // the logs say both are set, the anchor's own answer says one is not
    const [p4, p5] = REGISTRY_ROLES.publishers as [string, string];
    expect(registryRoleProblems({ ...good, recordedSet: { [p4]: true, [p5]: true } })).toEqual([]);
    expect(registryRoleProblems({ ...good, recordedSet: { [p4]: true, [p5]: false } })[0]).toMatch(/does not answer that every recorded publisher is set/);
    const pins = { anchorEnv: REGISTRY_ROLES.anchor, vkPin: fixture.vkHash.toLowerCase(), committeePin: fixture.committeeHash.toLowerCase() };
    const read = { vkHash: fixture.vkHash.toLowerCase(), committeeHash: fixture.committeeHash.toLowerCase(), checkpoints: cps };
    const now = 2_000_000_000;
    expect(registryState({ ...pins, read, error: null, readAt: now, now, proof: true, roles: { problems: forged } })).toEqual({ state: 'broken', problems: forged });
    expect(registryState({ ...pins, read: { ...read, checkpoints: [] }, error: null, readAt: now, now, proof: null, roles: { problems: forged } }).state).toBe('broken');
    // not read yet: never Live
    expect(registryState({ ...pins, read, error: null, readAt: now, now, proof: true, roles: null })).toMatchObject({ state: 'unproven', reason: expect.stringMatching(/signers and publishers have not been read/) });
  });
});

describe('RegistryAnchorV3 as the explorer reads it (the anchor that replaces RegistryAnchor, pre-audit item 9)', () => {
  it('keeps every function, struct field and event the explorer reads, so only the address and the pins change', () => {
    const sol = readFileSync(new URL('../../../packages/contracts/contracts/RegistryAnchorV3.sol', import.meta.url), 'utf8');
    for (const re of [
      /bytes32 public immutable vkHash;/, /bytes32 public immutable committeeHash;/,
      /function checkpointCount\(\) external view returns \(uint256\)/, /function checkpointAt\(uint256 index\) external view returns \(Checkpoint memory\)/,
      /address public admin;/, /address public pendingAdmin;/, /uint256 public threshold;/, /uint256 public publisherThreshold;/,
      /function signers\(\) external view returns \(address\[\] memory\)/, /mapping\(address => bool\) public publishers;/,
      /event PublisherSet\(address indexed publisher, bool allowed\);/,
      // the struct checkpointAt returns, field for field (decodeRegistryCheckpoint reads it in this order)
      /struct Checkpoint \{\s*bytes32 head;\s*uint64 count;\s*bytes32 baseHead;\s*uint64 baseCount;\s*bytes32 proofHash;[^\n]*\n\s*uint64 blockNumber;\s*uint64 timestamp;\s*address publisher;\s*\}/,
    ]) expect(sol).toMatch(re);
    // the constructor emits PublisherSet for each first publisher, so replaying logs from the deploy block finds them
    expect(sol).toMatch(/publishers\[p\] = true;\s*emit PublisherSet\(p, true\);/);
  });
});
