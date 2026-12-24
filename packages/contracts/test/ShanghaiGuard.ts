import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { Hex } from 'viem';
import { assertShanghaiBytecode, loadShanghaiArtifact, postShanghaiOpcodes, type Artifact } from '../scripts/lib/shanghai.ts';

// Hand-assembled programs. 00 STOP, 50 POP, 5b JUMPDEST, 5d TSTORE, 5e MCOPY, 60/61 PUSH1/PUSH2, f3 RETURN, fe INVALID.
const b = (hex: string): Uint8Array => Buffer.from(hex.replace(/\s/g, ''), 'hex');
const names = (hex: string): string[] => postShanghaiOpcodes(b(hex)).map((h) => `${h.name}@${h.offset}`);
const hex = (s: string): Hex => `0x${s.replace(/\s/g, '')}`;

describe('the Shanghai opcode guard (scripts/lib/shanghai.ts)', () => {
  it('passes clean code', () => {
    assert.deepEqual(names('6080 6040 52 6000 6000 f3'), []);
  });

  it('finds a real MCOPY and a real TSTORE', () => {
    assert.deepEqual(names('6020 6000 6000 5e 00'), ['MCOPY@6']);
    assert.deepEqual(names('6001 6000 5d 00'), ['TSTORE@4']);
  });

  it('does not read PUSH arguments as instructions', () => {
    assert.deepEqual(names('61 5e5e 50 7f 5c5d5e4900000000000000000000000000000000000000000000000000000000 50 00'), []);
  });

  it('does not read constant data after the code as instructions (the VoiceMinter false positive)', () => {
    // solc puts typehashes and strings after the last instruction; nothing jumps or falls into them
    assert.deepEqual(names('6000 6000 fd 5e5d5c4a49'), []);
    assert.deepEqual(names('6000 56 5e'), []); // after an unconditional JUMP
  });

  it('resumes only at a JUMPDEST the EVM accepts as a jump target', () => {
    // a real JUMPDEST after data: reachable by a jump, so the MCOPY after it can run
    assert.deepEqual(names('00 aa 5b 5e 00'), ['MCOPY@3']);
    // 0x5b inside PUSH2 data is not a jump target (the EVM's sweep skips PUSH arguments, data included): never runs
    assert.deepEqual(names('00 61 5b 5e 00'), []);
    // the case a byte-by-byte walk of the data misses: it would resume at the fake 0x5b at 5, read 0x7f as PUSH32 and
    // step over the real JUMPDEST at 7. PUSH1 7, JUMP really runs the MCOPY at 14 (it reverts on a Shanghai node)
    assert.deepEqual(names('6007 56 00 61 5b7f 5b 6000 6000 6000 5e 00'), ['MCOPY@14']);
    assert.deepEqual(names('00 61 5b7f 5b 5e 00'), ['MCOPY@5']);
  });

  it('skips the CBOR metadata after the last instruction without cutting anything off', () => {
    // code, INVALID, then a "metadata" map holding 0x5e and its length: unreachable, so not reported
    assert.deepEqual(names('6001 50 fe a1 5e 00 0003'), []);
    // the same bytes reached by falling through are code, and reported
    assert.deepEqual(names('6001 50 a1 5e 00 0003'), ['MCOPY@4']);
  });

  it('checks creation and runtime code apart, and names the part that fails', () => {
    const runtime = '6000 6000 f3 a1 00 0002';
    assert.doesNotThrow(() => assertShanghaiBytecode('Clean', hex(`6000 6000 f3 fe ${runtime}`), hex(runtime)));
    assert.throws(() => assertShanghaiBytecode('BadInit', hex(`6001 6000 5d 00 ${runtime}`), hex(runtime)), /BadInit creation code uses post-Shanghai opcodes: TSTORE/);
    const badRuntime = '6020 6000 6000 5e 00';
    assert.throws(() => assertShanghaiBytecode('BadRuntime', hex(`00 ${badRuntime}`), hex(badRuntime)), /BadRuntime runtime code uses post-Shanghai opcodes: MCOPY \(0x5e\) at 6/);
    // code placed after the embedded runtime and reached by a jump from the init code is scanned too
    assert.throws(() => assertShanghaiBytecode('Tail', hex(`600c 56 ${runtime} 5b 5e 00`), hex(runtime)), /Tail creation code uses post-Shanghai opcodes: MCOPY/);
  });

  it('enforces the Shanghai size limits', () => {
    const big = '00'.repeat(24_577);
    assert.throws(() => assertShanghaiBytecode('Big', hex(big), hex(big)), /over the 24,576-byte limit/);
    const init = `${'00'.repeat(49_200)}6000`;
    assert.throws(() => assertShanghaiBytecode('BigInit', hex(init), hex('6000')), /over the 49,152-byte limit/);
  });

  // The built artifacts: every source built for Shanghai must pass, a source built for Cancun must be refused.
  const artifactsDir = new URL('../artifacts/', import.meta.url);
  const contractsDir = fileURLToPath(new URL('contracts/', artifactsDir));
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith('.json') ? [join(d, f)] : []));
  const buildTarget = (a: Artifact): string | undefined =>
    (JSON.parse(readFileSync(new URL(`build-info/${a.buildInfoId}.json`, artifactsDir), 'utf8')) as { input: { settings: { evmVersion?: string } } }).input.settings.evmVersion;

  it('accepts every artifact built for Shanghai, VoiceMinter included', () => {
    const shanghai = walk(contractsDir)
      .map((f) => f.slice(contractsDir.length))
      .filter((p) => {
        const a = JSON.parse(readFileSync(join(contractsDir, p), 'utf8')) as Artifact;
        return a.bytecode && a.bytecode !== '0x' && buildTarget(a) === 'shanghai';
      });
    assert.ok(shanghai.includes('governance/VoiceMinter.sol/VoiceMinter.json'), 'VoiceMinter is built for shanghai');
    assert.ok(shanghai.length >= 10, `only ${shanghai.length} shanghai artifacts: was the hardhat build run?`);
    for (const p of shanghai) assert.doesNotThrow(() => loadShanghaiArtifact(p, artifactsDir), p);
  });

  it('refuses an artifact built for Cancun, by its build setting and by its bytes', () => {
    // RegistryAnchor (v1, deployed on chain 6290369 before the guard existed, audit CN2) stays a Cancun build with real
    // MCOPY instructions, so its artifact still matches the deployed code: exactly what the guard must refuse
    const p = 'RegistryAnchor.sol/RegistryAnchor.json';
    assert.throws(() => loadShanghaiArtifact(p, artifactsDir), /compiled for evmVersion 'cancun'/);
    const a = JSON.parse(readFileSync(join(contractsDir, p), 'utf8')) as Artifact;
    assert.throws(() => assertShanghaiBytecode(p, a.bytecode, a.deployedBytecode), /post-Shanghai opcodes: MCOPY/);
  });
});
