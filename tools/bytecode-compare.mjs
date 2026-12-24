import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
// Compares each contract on chain 6290369 with the runtime code built from this repository.
// First: cd packages/contracts && npm ci && npx hardhat build. Then, from the repository root: node tools/bytecode-compare.mjs
// Read only. RPC=<url> uses another node.
const RPC = process.env.RPC ?? 'https://explorer.ghostdrive.com/rpc';
const A = (p) => JSON.parse(readFileSync(new URL(`../packages/contracts/artifacts/contracts/${p}`, import.meta.url), 'utf8'));
let differs = 0;
const targets = [
  ['credits v1', '0x813ca7ac5eb806feed2facb0bf9bdf53f83bd166', ['credits/AgencyCredits.sol/AgencyCredits.json']],
  ['credits v2', '0x5c94f630fb2e34607baca8ed3664da111a326b38', ['credits/AgencyCreditsV2.sol/AgencyCreditsV2.json']],
  ['Voice369', '0xC4f90892648e5754AA0970388361Bfd117933F3E', ['governance/Voice369.sol/Voice369.json']],
  ['VoiceMinter', '0xDEaaf913099c682c1A6758AEE881B2044dD20d00', ['governance/VoiceMinter.sol/VoiceMinter.json']],
  ['KernelBoardV4', '0x843e81472Db588C5e2E80cbfbD3FD896f7B25a76', ['economy/KernelBoardV4.sol/KernelBoardV4.json']],
  ['VoiceMinterV2', '0x1C9D3C243fE083Bde2407F658cd98Eb892625dcf', ['governance/VoiceMinterV2.sol/VoiceMinterV2.json']],
  ['FoundingKernel', '0x2f69aD61cE359eb8C6031739CEE173d6Cb2B6E4F', ['governance/FoundingKernel.sol/FoundingKernel.json']],
  ['KernelBoardV5', '0x4ce0495CF9b6B925ee37623A14c262A46F14395F', ['economy/KernelBoardV5.sol/KernelBoardV5.json']],
  ['RegistryAnchor', '0x2a197f75f4E0a7d8E10A93176b36d62ff7A67888', ['RegistryAnchor.sol/RegistryAnchor.json']],
  ['RegistryTimelock', '0xb1d789896De4f5f296a253Fb6E3895f900bb951A', ['governance/RegistryTimelock.sol/RegistryTimelock.json']],
  ['RegistryAnchorV3', '0xf0DfB18A77c2A195a03760282b13225D0717E3C3', ['RegistryAnchorV3.sol/RegistryAnchorV3.json']],
  ['TestDRIVE369', '0xEC7Cba01717B0E3dE4801894D75D81F5e4fae914', ['testnet/drive369/TestDRIVE369.sol/TestDRIVE369.json']],
  ['Faucet', '0xB8019A743071225cFeC6856B33c7C775F949457A', ['testnet/drive369/TestDriveFaucet369.sol/TestDriveFaucet369.json']],
];
const code = async (a) => JSON.parse(execFileSync('curl', ['-s', '-m', '20', '-H', 'content-type: application/json', '-d', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [a, 'latest'] }), RPC], { encoding: 'utf8' })).result;
const metaLen = (b) => b.length >= 2 ? ((b[b.length - 2] << 8) | b[b.length - 1]) + 2 : 0;
for (const [name, addr, cands] of targets) {
  const live = Buffer.from((await code(addr)).slice(2), 'hex');
  let out = `${name.padEnd(15)} ${addr} live ${live.length} B: `;
  const res = [];
  for (const c of cands) {
    const art = A(c); const ref = Buffer.from(art.deployedBytecode.slice(2), 'hex');
    if (ref.length !== live.length) { res.push(`${art.contractName} length ${ref.length} ≠`); continue; }
    const l = Buffer.from(live), r = Buffer.from(ref);
    let imm = 0;
    for (const spans of Object.values(art.immutableReferences || {})) for (const { start, length } of spans) { l.fill(0, start, start + length); r.fill(0, start, start + length); imm++; }
    if (l.equals(r)) { res.push(`${art.contractName} EXACT (${imm} immutable spans masked, metadata identical)`); continue; }
    const m = metaLen(r);
    const lm = l.subarray(0, l.length - m), rm = r.subarray(0, r.length - m);
    res.push(lm.equals(rm) ? `${art.contractName} MATCH outside the trailing metadata (${imm} immutable spans masked)` : `${art.contractName} DIFFERS`);
  }
  if (!res.some((r) => r.includes('EXACT'))) differs++;
  console.log(out + res.join(' | '));
}
process.exit(differs ? 1 : 0);
