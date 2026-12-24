import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, type HardhatUserConfig } from 'hardhat/config';

/**
 * Networks for deployment. Secrets never live in this file: `configVariable` reads them from the Hardhat keystore
 * (`npx hardhat keystore set BASE_DEPLOYER_KEY`, encrypted on disk) or from the environment, only when a task
 * actually uses that network. Tests run on the simulated chain and need none of them.
 */
const config: HardhatUserConfig = {
  plugins: [hardhatToolboxViemPlugin],
  solidity: {
    compilers: [{
      version: '0.8.28',
      // evmVersion pinned so bytecode does not change with a compiler default (Base supports cancun and prague;
      // the drand verifier calls the EIP-2537 precompiles, which need prague on the target chain, not in the compiler).
      settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'cancun' },
    }],
    overrides: {
      // DRIVE 369 Network's genesis is Shanghai (no MCOPY, TSTORE): contracts that live there are built for it
      'contracts/credits/AgencyCredits.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/anchors/EpochLeaves.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/credits/AgencyCreditsV2.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/credits/AgencyCreditsV3.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/credits/RetiredRole.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/economy/KernelBoardV4.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/economy/KernelBoardV5.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/economy/KernelBoardV6.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/governance/VoiceMinterV3.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/test/SafeMock.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/governance/Voice369.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/governance/VoiceMinter.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/governance/VoiceMinterV2.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/governance/FoundingKernel.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/testnet/drive369/TestDRIVE369.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/testnet/drive369/TestDriveFaucet369.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      // RegistryAnchorV3 and its timelock admin replace RegistryAnchor.sol, which was built for cancun (audit CN2) and
      // stays on the repo default so its artifact still matches the code deployed from it
      'contracts/RegistryAnchorV3.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
      'contracts/governance/RegistryTimelock.sol': { version: '0.8.28', settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' } },
    },
  },
  networks: {
    // Two local stand-ins for DRIVE 369 Network (both Shanghai), kept apart on purpose:
    // - drive369Rehearsal has the network's own chain id (6290369), because the registry rehearsal
    //   (scripts/rehearse-registry-v3.ts) signs RegistryAnchorV3's EIP-712 checkpoints for that chain's domain;
    // - drive369Local has Hardhat's 31337, because the signed-step packs (scripts/lib/signedSteps.ts, REHEARSE=1) tell a
    //   rehearsal from the real network by its chain id: a transaction signed in a rehearsal can never land on 6290369.
    // `npx hardhat node --network drive369Rehearsal`, then e.g. scripts/rehearse-registry-v3.ts
    drive369Rehearsal: { type: 'edr-simulated', chainId: 6290369, hardfork: 'shanghai' },
    // `npx hardhat node --network drive369Local`, then the pack with REHEARSE=1 against http://127.0.0.1:8545
    drive369Local: {
      type: 'edr-simulated',
      chainId: 31337,
      hardfork: 'shanghai',
      initialBaseFeePerGas: 0,
      blockGasLimit: 30_000_000, // the network's limit since 16.11.2026 (docs/ops/GAS-LIMIT.md)
    },
    base: {
      type: 'http',
      chainType: 'op',
      chainId: 8453,
      url: configVariable('BASE_RPC_URL'),
      accounts: [configVariable('BASE_DEPLOYER_KEY')],
    },
    baseSepolia: {
      type: 'http',
      chainType: 'op',
      chainId: 84532,
      url: configVariable('BASE_SEPOLIA_RPC_URL'),
      accounts: [configVariable('BASE_DEPLOYER_KEY')],
    },
  },
  verify: {
    etherscan: { apiKey: configVariable('ETHERSCAN_API_KEY') },
    blockscout: { enabled: true },
  },
};

export default config;
