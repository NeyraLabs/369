// Types for the kit's exported helpers (evaluator.mjs stays plain JavaScript so an evaluator runs it with Node alone).
import type { Address, Hex } from 'viem';

export declare const CHAIN_ID: 6290369;
export declare const ATTESTATION_DOMAIN: bigint;
export declare const GOLDEN_THRESHOLD: 85;
export declare const MAX_SCORE: 100;
export declare const MIN_LEVEL: 2;
export declare const MAX_LEVEL: 6;
export declare const CARD_HEAD: string;
export declare function cardText(c: { name: string; pasta: string; evm: string; made: string }): string;
export declare function checkpointTypedData(a: { anchor: string; head: string; count: string | bigint; baseHead: string; baseCount: string | bigint; proofHash: string }): {
  domain: { name: 'Ghostdrive RegistryAnchor'; version: '3'; chainId: 6290369; verifyingContract: Address };
  types: { Checkpoint: readonly [
    { name: 'head'; type: 'bytes32' }, { name: 'count'; type: 'uint64' }, { name: 'baseHead'; type: 'bytes32' },
    { name: 'baseCount'; type: 'uint64' }, { name: 'proofHash'; type: 'bytes32' },
  ] };
  primaryType: 'Checkpoint';
  message: { head: Hex; count: bigint; baseHead: Hex; baseCount: bigint; proofHash: Hex };
};
export declare const KERNELBOARD_V5: string;
export declare const DEFAULT_RPC: string;
export declare const DEFAULT_RPCS: readonly string[];
export declare const BOARD_ABI: readonly unknown[];
export declare function proposalContentHash(p: { title: string; body: string; link: string }): string;
export declare function proposalEntryText(e: { board: string; proposal: number; contentHash: string }): string;
export interface KitManifest { version: number; chainId: number; board: string; entries: { proposal: number; contentHash: string; entryHash: string; level: number }[] }
type O1 = Pick<typeof import('o1js'), 'Field' | 'Poseidon'>;
export declare function manifestProblems(o1: O1, m: unknown): string[];
export declare function foldHead(o1: O1, m: KitManifest, n: number): Hex;
type O1Full = Pick<typeof import('o1js'), 'Field' | 'Poseidon' | 'PublicKey' | 'Signature'>;
export declare function committeeHashOf(o1: Pick<typeof import('o1js'), 'Poseidon' | 'PublicKey'>, pastaKeys: readonly string[]): string;
export declare function entryMessage(o1: Pick<typeof import('o1js'), 'Field'>, e: { committee: string | bigint; index: number | bigint; entry: string | bigint; score: number; level: number }): import('o1js').Field[];
export declare function readCommittee(o1: O1Full, file: unknown): Promise<{ pastaKeys: string[]; committee: string }>;
