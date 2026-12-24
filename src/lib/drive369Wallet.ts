/**
 * Adding DRIVE 369 Network and its two tokens to a person's own browser wallet (MetaMask and others that speak
 * EIP-3085 wallet_addEthereumChain and EIP-747 wallet_watchAsset), so the wallet shows their test DRIVE and Voice.
 *
 * The wallet only shows balances and signs here: the network has no gas, people's accounts are not on its allowlist,
 * and the public RPC (the explorer's /rpc, deploy/explorer chain.mjs PUBLIC_RPC_METHODS) only reads, so the wallet's
 * own Send cannot work on this network. Every action is a signature that an allowlisted relay submits.
 *
 * The chain has no native coin. Wallets still ask for a currency symbol; `D369` is a label only, never shown as an
 * amount anyone holds or pays.
 */
import type { EthereumProvider } from '@/types/ethereum';
import { DRIVE369_CHAIN_ID, TEST_DRIVE_NETWORK } from '@/lib/testDriveNetwork';

/** The explorer's public read-only RPC (300 calls a minute per visitor). */
export const DRIVE369_PUBLIC_RPC = 'https://explorer.ghostdrive.com/rpc';
/** The same reads and limits from a second public RPC endpoint (plan 047): the wallet's fallback if the first is away. */
export const DRIVE369_PUBLIC_RPC_2 = 'https://rpc.ghostdrive.com/rpc';
export const DRIVE369_CHAIN_HEX = `0x${DRIVE369_CHAIN_ID.toString(16)}`;

/** EIP-3085 parameters, as the wallet stores them. */
export const DRIVE369_CHAIN_PARAMS = {
  chainId: DRIVE369_CHAIN_HEX,
  chainName: 'DRIVE 369 Network',
  nativeCurrency: { name: 'DRIVE 369 Network (no gas)', symbol: 'D369', decimals: 18 },
  rpcUrls: [DRIVE369_PUBLIC_RPC, DRIVE369_PUBLIC_RPC_2],
  blockExplorerUrls: ['https://explorer.ghostdrive.com'],
} as const;

export interface WalletToken { readonly address: `0x${string}`; readonly symbol: string; readonly decimals: 18; readonly label: string }

/** The two tokens a testnet person holds there, with the symbols their contracts return. */
export const DRIVE369_TOKENS: readonly WalletToken[] = [
  { address: TEST_DRIVE_NETWORK.token, symbol: 'tDRIVE', decimals: 18, label: 'Test DRIVE' },
  // 369 Voice: the DAO's votes, which cannot be sent (components/dao/boardV4 DAO_V4.voice; a test keeps them equal)
  { address: '0xC4f90892648e5754AA0970388361Bfd117933F3E', symbol: 'V369', decimals: 18, label: '369 Voice' },
];

/** 'other-network': the wallet added the network but stayed on another one, so no token was registered. */
export type AddResult = 'added' | 'cancelled' | 'unsupported' | 'other-network' | 'failed';

/** The wallet's error code; wrappers (MetaMask Mobile, WalletConnect) put the real one under data.originalError. */
const code = (e: unknown): number | undefined => {
  const x = e as { code?: unknown; data?: { originalError?: { code?: unknown } } } | null;
  const inner = x?.data?.originalError?.code;
  if (typeof inner === 'number') return inner;
  return typeof x?.code === 'number' ? x.code : undefined;
};
/** 4001: the person said no. 4200 / -32601: the wallet does not know the method. */
function outcome(e: unknown): AddResult {
  const c = code(e);
  if (c === 4001) return 'cancelled';
  if (c === 4200 || c === -32601) return 'unsupported';
  return 'failed';
}

/** Moves the wallet to DRIVE 369 Network, adding the network first when the wallet does not know it (4902). */
export async function addDrive369Network(p: EthereumProvider): Promise<AddResult> {
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: DRIVE369_CHAIN_HEX }] });
    return 'added';
  } catch (e) {
    if (code(e) === 4001) return 'cancelled';
    // anything but "unknown chain" from a switch still gets one add: some wallets answer -32603 for an unknown chain
  }
  try {
    await p.request({ method: 'wallet_addEthereumChain', params: [DRIVE369_CHAIN_PARAMS] });
    return 'added';
  } catch (e) { return outcome(e); }
}

/**
 * Registers one token in the wallet. Wallets file a watched token under the network they are on, so the wallet is
 * moved to DRIVE 369 Network first; a token is never registered on another chain.
 */
export async function watchDrive369Token(p: EthereumProvider, t: WalletToken): Promise<AddResult> {
  let chain: unknown;
  try { chain = await p.request({ method: 'eth_chainId' }); } catch { chain = null; }
  if (typeof chain !== 'string' || chain.toLowerCase() !== DRIVE369_CHAIN_HEX) {
    const moved = await addDrive369Network(p);
    if (moved !== 'added') return moved;
    try { chain = await p.request({ method: 'eth_chainId' }); } catch { chain = null; }
    if (typeof chain !== 'string' || chain.toLowerCase() !== DRIVE369_CHAIN_HEX) return 'other-network';
  }
  try {
    const ok = await p.request({ method: 'wallet_watchAsset', params: { type: 'ERC20', options: { address: t.address, symbol: t.symbol, decimals: t.decimals } } });
    return ok === false ? 'cancelled' : 'added';
  } catch (e) { return outcome(e); }
}
