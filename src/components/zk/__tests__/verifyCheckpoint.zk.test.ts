/** scripts/verify-checkpoint.ts as an outsider runs it: one real proof, the committee hash the contract shows, no server. `npm run test:zk`. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const fixture = JSON.parse(readFileSync('packages/contracts/test/fixtures/registry-v2-checkpoints.json', 'utf8')) as { committeeHash: string; proofs: { head: string; proofJson: string }[] };
const dir = mkdtempSync(join(tmpdir(), 'verify-checkpoint-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const run = (cp: object, hash: string) => {
  const file = join(dir, 'cp.json'); writeFileSync(file, JSON.stringify(cp));
  const r = spawnSync('npx', ['tsx', 'scripts/verify-checkpoint.ts', '--checkpoint', file, '--committee-hash', hash], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};

describe('verify-checkpoint', () => {
  const cp = fixture.proofs[0]!;
  it('accepts a real proof and prints what the contract shows', () => {
    const r = run(cp, fixture.committeeHash);
    expect(r.out).toMatch(/^VALID/m);
    expect(r.out).toContain('proofHash 0x');
    expect(r.code).toBe(0);
  }, 300_000);
  it('refuses another committee, a changed head and a changed proof', () => {
    expect(run(cp, `0x${'1'.repeat(64)}`)).toMatchObject({ code: 1, out: expect.stringContaining('wrong-committee') as string });
    expect(run({ ...cp, head: '1' }, fixture.committeeHash)).toMatchObject({ code: 1, out: expect.stringContaining('public-input-mismatch') as string });
    expect(run({ ...cp, proofJson: cp.proofJson.replace(/"proof":"(.{40})./, '"proof":"$1_') }, fixture.committeeHash)).toMatchObject({ code: 1, out: expect.stringContaining('REFUSED') as string });
  }, 300_000);
});
