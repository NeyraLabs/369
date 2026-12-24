#!/usr/bin/env -S npx tsx
/**
 * Compiles the registry circuits and writes their verification keys:
 *   v1 → src/components/zk/registry-vk.json     (drive-golden-registry)
 *   v2 → src/components/zk/registry-v2-vk.json  (drive-golden-registry-v2)
 *   reward → src/components/zk/reward-batch-vk.json (drive-reward-batch-v1)
 * Clients trust ONLY these keys. Re-run after any circuit change or o1js upgrade:
 *   npx tsx scripts/registry-vk.ts            all
 *   npx tsx scripts/registry-vk.ts reward     only the named one (v1 | v2 | reward)
 */
import { writeFileSync, readFileSync } from 'node:fs';

interface Compilable { compile(): Promise<{ verificationKey: { hash: { toString(): string }; data: string } }> }

const o1jsVersion = (JSON.parse(readFileSync(new URL('../node_modules/o1js/package.json', import.meta.url), 'utf8')) as { version: string }).version;

async function pin(modulePath: string, exportName: string, circuit: string, outFile: string): Promise<void> {
  const mod = (await import(modulePath)) as Record<string, Compilable>;
  const program = mod[exportName];
  if (!program) throw new Error(`${modulePath} has no export ${exportName}`);
  const t0 = Date.now();
  const { verificationKey } = await program.compile();
  const out = { circuit, o1js: o1jsVersion, hash: verificationKey.hash.toString(), data: verificationKey.data };
  writeFileSync(new URL(`../src/components/zk/${outFile}`, import.meta.url), JSON.stringify(out, null, 2) + '\n');
  console.log(`${circuit}: compiled in ${Math.round((Date.now() - t0) / 1000)} s; vk hash ${out.hash}`);
}

const only = process.argv[2];
if (!only || only === 'v1') await pin('../src/components/zk/RegistryZkProgram.ts', 'RegistryProgram', 'drive-golden-registry', 'registry-vk.json');
if (!only || only === 'v2') await pin('../src/components/zk/RegistryV2Program.ts', 'RegistryV2Program', 'drive-golden-registry-v2', 'registry-v2-vk.json');
if (!only || only === 'reward') await pin('../src/components/zk/RewardBatchProgram.ts', 'RewardBatchProgram', 'drive-reward-batch-v1', 'reward-batch-vk.json');
process.exit(0);
