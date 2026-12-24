/**
 * The batch refuses a private folder (the evaluators' sign-entry outputs, which carry the scores) that is not the
 * user's own with mode 0700 (REG-11). Run as a program, against a loopback RPC with nothing behind it.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('the batch\'s private folder (REG-11)', () => {
  const BATCH = new URL('../../registry-batch.ts', import.meta.url).pathname;
  const TSX = new URL('../../../node_modules/.bin/tsx', import.meta.url).pathname;
  const runBatch = (dir: string) => {
    const proofs = mkdtempSync(join(tmpdir(), 'proofs-'));
    // a loopback RPC with nothing behind it: nothing leaves this machine even if the batch went on
    try { execFileSync(TSX, [BATCH, '--private', dir, '--proofs', proofs, '--rpc', 'http://127.0.0.1:9/'], { encoding: 'utf8', stdio: 'pipe', timeout: 120_000 }); return ''; } catch (e) { return String((e as { stderr?: string }).stderr ?? e); }
  };
  it('refuses a folder that the group or others can open, before it reads anything', () => {
    const open = mkdtempSync(join(tmpdir(), 'private-'));
    chmodSync(open, 0o755);
    expect(runBatch(open)).toMatch(/only you can open \(chmod 700\)/);
    chmodSync(open, 0o710);
    expect(runBatch(open)).toMatch(/only you can open/);
    // a 0700 folder passes this check (the run then stops at the loopback RPC, which is not there)
    chmodSync(open, 0o700);
    expect(runBatch(open)).not.toMatch(/only you can open/);
  }, 240_000);
});
