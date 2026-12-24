/**
 * The opcode guard for contracts that live on DRIVE 369 Network (chain 6290369). Its genesis is Shanghai: code built
 * for a later EVM deploys without complaint and then fails on its first TLOAD, TSTORE, MCOPY, BLOBHASH or BLOBBASEFEE.
 * Every deploy or switch script that sends code to the chain loads its artifacts through `loadShanghaiArtifact`, which
 * refuses before anything is sent.
 *
 * Two independent checks:
 *  1. the compiler setting: the artifact's build-info must say a Shanghai-or-earlier evmVersion (the hardhat config
 *     overrides it per file), so solc could not have emitted a later opcode;
 *  2. the bytes: creation and runtime code are disassembled and every executed instruction is checked, in case the
 *     artifact and the build-info disagree (a stale build, a hand-edited artifact, inline assembly).
 *
 * Why the disassembly is careful: solc appends constant data (typehashes, revert strings, sub-programs) and the CBOR
 * metadata after the code. Those bytes are never executed, and a naive search for 0x5e finds MCOPY in them
 * (VoiceMinter's constant data has one). The scan follows the EVM's own rules instead: one sweep from byte 0 that
 * skips PUSH arguments everywhere (the sweep the EVM uses to decide which 0x5b bytes are jump targets), and after a
 * terminating instruction the bytes are unreachable until the next JUMPDEST on that sweep. Execution can only fall
 * through or jump to such a JUMPDEST, so every instruction that can run is checked (no false negatives); data is
 * skipped unless it happens to contain a JUMPDEST on the sweep (a possible false positive, never a miss). Nothing is
 * cut off: creation code (embedded runtime and all) and runtime code are each scanned whole, from their own byte 0.
 */
import { readFileSync } from 'node:fs';
import type { Abi, Hex } from 'viem';

/** Opcodes introduced after Shanghai (Cancun: EIP-4844, EIP-7516, EIP-1153, EIP-5656; Osaka: EIP-7939). */
export const POST_SHANGHAI_OPCODES: Readonly<Record<number, string>> = {
  0x1e: 'CLZ',
  0x49: 'BLOBHASH',
  0x4a: 'BLOBBASEFEE',
  0x5c: 'TLOAD',
  0x5d: 'TSTORE',
  0x5e: 'MCOPY',
};

/** EVM versions solc accepts that are Shanghai or earlier (solc 0.8.28 names). */
export const SHANGHAI_OR_EARLIER: ReadonlySet<string> = new Set(['homestead', 'tangerineWhistle', 'spuriousDragon', 'byzantium', 'constantinople', 'petersburg', 'istanbul', 'berlin', 'london', 'paris', 'shanghai']);

const JUMPDEST = 0x5b;
// after these the next byte is not reached by falling through: STOP, JUMP, RETURN, REVERT, INVALID, SELFDESTRUCT
const TERMINATORS = new Set([0x00, 0x56, 0xf3, 0xfd, 0xfe, 0xff]);
const isPush = (op: number): boolean => op >= 0x60 && op <= 0x7f; // PUSH1..PUSH32 (PUSH0 0x5f has no argument)

export interface OpcodeHit { offset: number; opcode: number; name: string }

/** Post-Shanghai instructions that can execute in `code` when it runs from byte 0. Offsets are byte offsets. */
export function postShanghaiOpcodes(code: Uint8Array): OpcodeHit[] {
  const hits: OpcodeHit[] = [];
  let reachable = true; // execution starts at byte 0
  for (let i = 0; i < code.length; i++) {
    const op = code[i]!;
    // the walk is the EVM's own JUMPDEST analysis: one sweep from byte 0 that skips PUSH arguments everywhere, data
    // included. Only a 0x5b on that sweep is a jump target, so instruction boundaries here are exactly the EVM's
    if (op === JUMPDEST) reachable = true;
    else if (reachable) {
      const name = POST_SHANGHAI_OPCODES[op];
      if (name) hits.push({ offset: i, opcode: op, name });
      if (TERMINATORS.has(op)) reachable = false;
    }
    if (isPush(op)) i += op - 0x5f;
  }
  return hits;
}

const hexBytes = (hex: Hex, what: string): Buffer => {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(hex)) throw new Error(`${what} is not plain hex (unlinked library placeholders?)`);
  return Buffer.from(hex.slice(2), 'hex');
};

/**
 * Throws when creation or runtime code of an artifact can run a post-Shanghai opcode, or breaks the Shanghai size
 * limits (EIP-170 runtime 24,576 bytes, EIP-3860 initcode 49,152 bytes). `name` only labels the error.
 */
export function assertShanghaiBytecode(name: string, bytecode: Hex, deployedBytecode: Hex): void {
  const all = hexBytes(bytecode, `${name} bytecode`);
  const runtime = hexBytes(deployedBytecode, `${name} deployedBytecode`);
  if (all.length === 0 || runtime.length === 0) throw new Error(`no bytecode for ${name}: run \`npx hardhat build\` first`);
  // constructor arguments are appended to the creation code at deploy time: they are data after its last instruction
  const report = (hits: OpcodeHit[], part: string): void => {
    if (hits.length) {
      const list = hits.slice(0, 5).map((h) => `${h.name} (0x${h.opcode.toString(16)}) at ${h.offset}`).join(', ');
      throw new Error(`${name} ${part} uses post-Shanghai opcodes: ${list}${hits.length > 5 ? ', …' : ''}. Build it with evmVersion 'shanghai' (hardhat.config.ts overrides)`);
    }
  };
  report(postShanghaiOpcodes(all), 'creation code');
  report(postShanghaiOpcodes(runtime), 'runtime code');
  if (runtime.length > 24_576) throw new Error(`${name} runtime is ${runtime.length} bytes, over the 24,576-byte limit (EIP-170)`);
  if (all.length > 49_152) throw new Error(`${name} creation code is ${all.length} bytes, over the 49,152-byte limit (EIP-3860)`);
}

export interface Artifact { abi: Abi; bytecode: Hex; deployedBytecode: Hex; sourceName?: string; buildInfoId?: string }

/** Throws unless the build-info that produced the artifact compiled its source for Shanghai or earlier. */
export function assertShanghaiBuild(name: string, artifact: Artifact, artifactsDir: URL): void {
  if (!artifact.buildInfoId || !artifact.sourceName) throw new Error(`${name}: artifact has no buildInfoId/sourceName; rebuild with this repo's Hardhat`);
  const info = JSON.parse(readFileSync(new URL(`build-info/${artifact.buildInfoId}.json`, artifactsDir), 'utf8')) as {
    input?: { settings?: { evmVersion?: string } };
  };
  const evm = info.input?.settings?.evmVersion;
  if (!evm || !SHANGHAI_OR_EARLIER.has(evm)) {
    throw new Error(`${name} (${artifact.sourceName}) was compiled for evmVersion '${evm ?? 'default'}': DRIVE 369 Network is Shanghai; add a 'shanghai' override in hardhat.config.ts`);
  }
}

/** The artifacts directory of this package (`packages/contracts/artifacts/`). */
export const ARTIFACTS_DIR = new URL('../../artifacts/', import.meta.url);

/**
 * Loads `artifacts/contracts/<path>` and runs both checks. `path` is relative to `artifacts/contracts/`, for example
 * `governance/Voice369.sol/Voice369.json`.
 */
export function loadShanghaiArtifact(path: string, artifactsDir: URL = ARTIFACTS_DIR): Artifact {
  const artifact = JSON.parse(readFileSync(new URL(`contracts/${path}`, artifactsDir), 'utf8')) as Artifact;
  assertShanghaiBuild(path, artifact, artifactsDir);
  assertShanghaiBytecode(path, artifact.bytecode, artifact.deployedBytecode);
  return artifact;
}
