/**
 * Injected wallet providers (EIP-1193) as wallets expose them on `window`.
 * Flags are vendor-specific and optional: never assume one is present.
 */

export interface EthereumProvider {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
  on?(event: string, listener: (...args: never[]) => void): void;
  removeListener?(event: string, listener: (...args: never[]) => void): void;
  providers?: EthereumProvider[];
  isMetaMask?: boolean;
  isCoinbaseWallet?: boolean;
  isTrust?: boolean;
  isTrustWallet?: boolean;
  isPhantom?: boolean;
  isRainbow?: boolean;
  isOkxWallet?: boolean;
  isOKExWallet?: boolean;
  /** Polkadot wallet that also injects window.ethereum; never usable for Base. */
  isTalisman?: boolean;
  /** A phone wallet over WalletConnect (src/components/web3/walletConnect.ts). */
  isWalletConnect?: boolean;
}

declare global {
  interface Window {
    ethereum?: EthereumProvider;
    okxwallet?: EthereumProvider;
    coinbaseWalletExtension?: EthereumProvider;
    trustwallet?: EthereumProvider;
    phantom?: { ethereum?: EthereumProvider; solana?: unknown };
  }
  interface Navigator {
    /** Chrome-only, approximate device memory in GiB. */
    deviceMemory?: number;
  }
}
