#!/usr/bin/env node
/**
 * Builds deploy/explorer/pq.mjs, the explorer's crypto bundle (pq.src.mjs), reproducibly (audit 2026-12-10, EXP-11):
 * esbuild as the repository's lockfile pins it, run from the repository root with fixed options, so the same commit
 * gives the same bytes on any machine. The bundle's SHA-256 is recorded in pq.mjs.sha256 (committed); a build that
 * differs from it stops, so what is deployed is what the repository says.
 *
 *   node deploy/explorer/build-pq.mjs            build pq.mjs and check it against pq.mjs.sha256
 *   node deploy/explorer/build-pq.mjs --record   build and write the new hash (after a change to pq.src.mjs or what it imports)
 *   node deploy/explorer/build-pq.mjs --out <f>  build to another file (tests), with the same check
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const HASH_FILE = join(HERE, 'pq.mjs.sha256');

/**
 * Every package comes from the root's node_modules (the root lockfile), never from packages/node_modules: the protocol
 * sources live under packages/, so without this esbuild picks @noble/* from packages/node_modules whenever that tree is
 * installed, and the same commit gives different bytes depending on which trees a machine happens to have.
 */
const rootPackagesOnly = {
  name: 'root-packages-only',
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, async (args) => {
      // only imports made by the repository's own sources; a package's own dependencies resolve as npm laid them out
      if (args.pluginData?.rootOnly || args.kind === 'entry-point' || args.importer.includes(`${sep}node_modules${sep}`)) return undefined;
      const r = await build.resolve(args.path, { kind: args.kind, resolveDir: ROOT, pluginData: { rootOnly: true } });
      return r.errors.length ? { errors: r.errors } : r;
    });
  },
};

export async function buildPq(outfile) {
  const esbuild = await import('esbuild');
  const r = await esbuild.build({
    absWorkingDir: ROOT, entryPoints: ['deploy/explorer/pq.src.mjs'], bundle: true, platform: 'node', format: 'esm', target: 'node22',
    write: false, legalComments: 'none', minify: false, sourcemap: false, logLevel: 'silent',
    plugins: [rootPackagesOnly],
  });
  const bytes = r.outputFiles[0].contents;
  if (outfile) writeFileSync(outfile, bytes);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), esbuild: esbuild.version };
}

export const recordedPqHash = () => readFileSync(HASH_FILE, 'utf8').split(/\s+/)[0];

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--out');
  const out = at >= 0 ? resolve(args[at + 1]) : join(HERE, 'pq.mjs');
  const { sha256, esbuild } = await buildPq(out);
  if (args.includes('--record')) {
    writeFileSync(HASH_FILE, `${sha256}  pq.mjs (esbuild ${esbuild})\n`);
    console.log(`pq.mjs ${sha256} recorded (esbuild ${esbuild})`);
  } else if (sha256 !== recordedPqHash()) {
    console.error(`pq.mjs ${sha256} (esbuild ${esbuild}) is not the recorded ${recordedPqHash()}: run npm ci, or --record after a reviewed change`);
    process.exit(1);
  } else console.log(`pq.mjs ${sha256} matches pq.mjs.sha256 (esbuild ${esbuild})`);
}
