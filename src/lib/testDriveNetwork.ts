/**
 * Where Test DRIVE lives (config/faucet.json): Base Sepolia (suite v6) or DRIVE 369 Network, our own chain (owner
 * 2026-11-16: City and Office run on our chain). One place, so City, Office, the Wallet's faucet, x402 and the
 * facilitator name the same chain, token and faucet. Pure (no app imports): the facilitator and the contract tests
 * read it too.
 *
 * On DRIVE 369 Network there is no gas and people's wallets are not on the account allowlist: a wallet only signs
 * (a faucet claim, an x402 permit) and an allowlisted relay submits. Reads go through `reader`, the DAO gateway's
 * read-only RPC, because the network's RPC refuses eth_call from browsers. Test DRIVE has no value and no bridge.
 */
import cfg from '../../config/faucet.json';

export const DRIVE369_CHAIN_ID = 6290369;
export const BASE_SEPOLIA_CHAIN_ID = 84532;

export interface TestDriveNetwork {
  readonly chainId: number;
  /** For people: "DRIVE 369 Network" or "Base Sepolia". */
  readonly name: string;
  /** The x402 network name in payment requirements. */
  readonly x402: 'drive369' | 'base-sepolia';
  readonly token: `0x${string}`;
  readonly faucet: `0x${string}`;
  /** A browser-reachable read RPC; empty on Base Sepolia (the app's public Base Sepolia readers are used). */
  readonly reader: string;
  /** No gas on the chain: nobody tops a wallet up, and copy never mentions fees. */
  readonly gasless: boolean;
  /** When Test DRIVE moved here (ms), for ledger rows that name no chain (protocol ledgerRowChain); null on Base Sepolia. */
  readonly move: { readonly chain: number; readonly since: number } | null;
  readonly explorer: string;
  /** The explorer's page for a transaction (ours routes by hash: /#/tx/…). */
  readonly txUrl: (hash: string) => string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The network a config names; throws on anything but the two test chains with real addresses. */
export function testDriveNetwork(c: { chainId: number; token: string; address: string; reader?: string; since?: string }): TestDriveNetwork {
  if (!ADDRESS.test(c.token) || !ADDRESS.test(c.address)) throw new Error('config/faucet.json: token and address must be addresses');
  if (c.chainId === DRIVE369_CHAIN_ID) {
    if (!/^https:\/\//.test(c.reader ?? '')) throw new Error('config/faucet.json: DRIVE 369 Network needs an https reader');
    const since = Date.parse(c.since ?? '');
    if (!Number.isFinite(since)) throw new Error('config/faucet.json: DRIVE 369 Network needs `since`, when Test DRIVE moved');
    return { move: { chain: c.chainId, since }, chainId: c.chainId, name: 'DRIVE 369 Network', x402: 'drive369', token: c.token as `0x${string}`, faucet: c.address as `0x${string}`, reader: c.reader!, gasless: true, explorer: 'https://explorer.ghostdrive.com', txUrl: (h) => `https://explorer.ghostdrive.com/#/tx/${h}` };
  }
  if (c.chainId === BASE_SEPOLIA_CHAIN_ID) {
    return { move: null, chainId: c.chainId, name: 'Base Sepolia', x402: 'base-sepolia', token: c.token as `0x${string}`, faucet: c.address as `0x${string}`, reader: '', gasless: false, explorer: 'https://sepolia.basescan.org', txUrl: (h) => `https://sepolia.basescan.org/tx/${h}` };
  }
  throw new Error(`config/faucet.json: Test DRIVE lives on a test chain (${BASE_SEPOLIA_CHAIN_ID} or ${DRIVE369_CHAIN_ID}), not ${c.chainId}`);
}

export const TEST_DRIVE_NETWORK: TestDriveNetwork = testDriveNetwork(cfg);
