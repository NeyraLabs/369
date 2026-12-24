/**
 * Plan 043 step 2 on a host: make this role's ML-DSA-65 key here (never moved) and print its signed roster row.
 *
 *   node chain-pq-keys.cjs key <role> <existing-key-file>   prints one JSON row; the key stays on this host
 *   node chain-pq-keys.cjs verify <roster.json>              checks every row (both signatures, no role or key twice)
 *
 * The existing key file is read in this process only to sign the row; nothing secret is printed or written elsewhere.
 * Running it again for the same role reuses the key it made (the file is created once, mode 0600, never overwritten).
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { rosterProblem, secpKey, signRow, type SignedRow } from './chainPq.js';

const [cmd, a, b] = process.argv.slice(2);

async function main(): Promise<void> {
  if (cmd === 'key' && a && b && /^[a-z0-9-]{2,40}$/.test(a)) {
    const dir = join(homedir(), 'chain-pq');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${a}.mldsa65`);
    if (!existsSync(file)) {
      const fd = openSync(file, 'wx', 0o600); // O_EXCL: never overwrite a key that exists
      try { writeSync(fd, randomBytes(32)); } finally { closeSync(fd); }
    }
    const seed = new Uint8Array(readFileSync(file));
    if (seed.length !== 32) throw new Error(`${file} is not a 32-byte ML-DSA seed`);
    const existing = new Uint8Array(readFileSync(b.replace(/^~(?=\/)/, homedir())));
    try {
      // CHAIN_PQ_HOST names the host in the row when its own name should not be published
      const row = await signRow({ role: a, host: process.env.CHAIN_PQ_HOST || hostname(), at: new Date().toISOString() }, secpKey(existing), seed);
      console.log(JSON.stringify(row));
    } finally { seed.fill(0); existing.fill(0); }
    return;
  }
  if (cmd === 'verify' && a) {
    const rows = JSON.parse(readFileSync(a, 'utf8')) as SignedRow[];
    const p = await rosterProblem(rows);
    if (p) { console.error(`roster does not hold: ${p}`); process.exit(1); }
    console.log(`roster holds: ${rows.length} roles, every row signed by its secp256k1 address and its ML-DSA-65 key`);
    return;
  }
  console.error('usage: chain-pq-keys key <role> <existing-key-file> | verify <roster.json>');
  process.exit(2);
}
void main().catch((e: unknown) => { console.error(String(e instanceof Error ? e.message : e)); process.exit(1); });
