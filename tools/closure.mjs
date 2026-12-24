#!/usr/bin/env node
// Import closure of the exported entry points, computed with esbuild (bundle + metafile, npm packages external).
//
//   node tools/closure.mjs <root> <entry> [<entry> ...]      prints every local file the entries import, one per line
//   node tools/closure.mjs --check <root> <entry> [...]      exits 1 if any local import does not resolve inside <root>
//
// <root> is a checkout (the monorepo, to derive the manifest; or this repository after export, to check it). Aliases
// '@/…' and '@ghostdrive/protocol' resolve through <root>/tsconfig.json paths. Files read at runtime (readFileSync,
// fixtures, artifacts) are not imports; they are listed by hand in tools/manifest.txt and proven by running the tests.
import { build } from 'esbuild';
import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const args = process.argv.slice(2);
const check = args[0] === '--check';
if (check) args.shift();
const [root, ...entries] = args;
if (!root || entries.length === 0) {
  console.error('usage: node tools/closure.mjs [--check] <root> <entry> [...]');
  process.exit(2);
}
const ROOT = resolve(root);
const missing = entries.filter((e) => !existsSync(resolve(ROOT, e)));
if (missing.length) {
  for (const m of missing) console.error(`missing entry: ${m}`);
  process.exit(1);
}

// npm packages stay external; anything that looks like a path or a tsconfig alias must resolve to a file in ROOT.
const externalPackages = {
  name: 'external-packages',
  setup(b) {
    // PROTOCOL_INDEX: resolve '@ghostdrive/protocol' to this file instead of the root's tsconfig path (the monorepo's
    // ~200-file barrel); the export replaces that barrel with tools/protocol-index.ts.
    if (process.env.PROTOCOL_INDEX) {
      b.onResolve({ filter: /^@ghostdrive\/protocol$/ }, () => ({ path: 'index.ts', namespace: 'protocol-index' }));
      b.onLoad({ filter: /.*/, namespace: 'protocol-index' }, () => ({
        contents: readFileSync(resolve(process.env.PROTOCOL_INDEX), 'utf8'), resolveDir: resolve(ROOT, 'packages/protocol/src'), loader: 'ts',
      }));
    }
    b.onResolve({ filter: /^[^./]/ }, (a) => (a.path.startsWith('@/') || a.path === '@ghostdrive/protocol' ? undefined : { path: a.path, external: true }));
  },
};

let result;
try {
  result = await build({
    absWorkingDir: ROOT,
    entryPoints: entries.map((e) => resolve(ROOT, e)),
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    outdir: '/tmp/closure-unused',
    logLevel: 'silent',
    tsconfig: existsSync(resolve(ROOT, 'tsconfig.json')) ? resolve(ROOT, 'tsconfig.json') : undefined,
    loader: { '.json': 'json', '.tsx': 'tsx' },
    jsx: 'automatic',
    plugins: [externalPackages],
  });
} catch (e) {
  for (const err of e.errors ?? [e]) console.error(`unresolved: ${err.location ? `${err.location.file}:${err.location.line} ` : ''}${err.text ?? err.message}`);
  process.exit(1);
}
const all = Object.keys(result.metafile.inputs);
const outside = all.filter((f) => !f.includes(':') && !f.includes('node_modules/') && relative(ROOT, resolve(ROOT, f)).startsWith('..'));
if (check && outside.length) {
  for (const f of outside) console.error(`resolves outside ${ROOT}: ${f}`);
  process.exit(1);
}
const files = all
  .map((f) => (f.includes(':') ? f : relative(ROOT, resolve(ROOT, f))))
  .filter((f) => !f.includes(':') && !f.startsWith('..') && !f.includes('node_modules/'))
  .sort();
if (check) {
  console.log(`closure ok: ${entries.length} entries, ${files.length} local files resolve`);
} else {
  for (const f of files) console.log(f);
}
