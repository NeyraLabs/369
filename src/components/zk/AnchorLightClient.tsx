/**
 * Light client panel for the Base-anchored golden registry. Shown only when VITE_REGISTRY_ANCHOR_ADDRESS is set.
 * Reads the anchor over JSON-RPC, fetches the latest proof by its IPFS CID (gateways, verified), and verifies
 * it against the pinned key. o1js loads only when the user asks for verification.
 */
import { useState } from 'react';
import { createPublicClient, http } from 'viem';
import { GatewayBlockstore, VerifyingBlockstore } from '@ghostdrive/protocol';
import { anchorConfigFromEnv, syncFromAnchor, type LightClientReport } from './anchorClient';

type State = { status: 'idle' | 'running' } | { status: 'done'; report: LightClientReport } | { status: 'error'; error: string };

export default function AnchorLightClient(): JSX.Element | null {
  const config = anchorConfigFromEnv();
  const [state, setState] = useState<State>({ status: 'idle' });
  if (!config) return null;

  const run = async (): Promise<void> => {
    setState({ status: 'running' });
    try {
      const { verifyCheckpointV2, PINNED_V2_VK } = await import('./registryV2');
      const report = await syncFromAnchor({
        // every RPC asked on its own; they must agree (one that answers differently rejects the sync)
        client: config.rpcUrls.map((url) => createPublicClient({ transport: http(url) })),
        address: config.address,
        proofSource: new VerifyingBlockstore(new GatewayBlockstore()),
        pinnedVkHash: PINNED_V2_VK.hash,
        verify: verifyCheckpointV2,
      });
      setState({ status: 'done', report });
    } catch (err) {
      setState({ status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div className="rounded-xl border border-[#0a84ff]/20 bg-[#0a84ff]/[0.04] p-4 space-y-2 text-xs font-mono">
      <div className="text-[var(--k-ink)] font-semibold">Registry v2 · anchored on DRIVE 369 Network</div>
      <div className="text-[var(--k-ink-mid)] break-all">anchor {config.address}</div>
      {state.status === 'done' ? (
        <div className="space-y-1">
          <p className={state.report.status === 'verified' ? 'text-emerald-600 dark:text-emerald-400' : state.report.status === 'empty' ? 'text-[var(--k-ink-2)]' : 'text-red-600 dark:text-red-400'}>
            {state.report.status === 'verified' ? 'Verified: whole registry history, quality quorum, append-only on the anchor'
              : state.report.status === 'empty' ? 'No checkpoints anchored yet' : 'Rejected'}
          </p>
          {state.report.latest && (
            <>
              <p className="text-[var(--k-ink-2)]">Entries: {state.report.latest.count.toString()} · checkpoints: {state.report.checkpoints}</p>
              <p className="text-[var(--k-ink-2)]">Anchored at block {state.report.latest.blockNumber.toString()} · {new Date(Number(state.report.latest.timestamp) * 1000).toISOString()}</p>
              <p className="text-[var(--k-ink-mid)] truncate">Head: {state.report.latest.head}</p>
            </>
          )}
          {state.report.verifyMs !== undefined && <p className="text-[var(--k-ink-mid)]">SNARK verify {state.report.verifyMs} ms</p>}
          {state.report.problems.map((p) => <p key={p} className="text-red-300/80">· {p}</p>)}
        </div>
      ) : state.status === 'error' ? (
        <p className="text-red-600 dark:text-red-400">{state.error}</p>
      ) : (
        <button
          type="button"
          onClick={() => { void run(); }}
          disabled={state.status === 'running'}
          className="px-3 py-1.5 rounded-lg bg-[#0a84ff]/10 border border-[#0a84ff]/30 text-[#0a6cff] dark:text-[#9ccaff] hover:bg-[#0a84ff]/20 disabled:opacity-50"
        >
          {state.status === 'running' ? 'Verifying…' : 'Verify from the anchor'}
        </button>
      )}
    </div>
  );
}
