/** A JSON-RPC endpoint that answers like DRIVE 369 Network's KernelBoard v5, for the kit's tests (ABI-encoded). */
import { createServer, type Server } from 'node:http';
import { decodeFunctionData, encodeFunctionResult, type Abi } from 'viem';
import { BOARD_ABI } from '../evaluator.mjs';

export interface FakeProposal { status: number; title: string; body: string; link: string; /** what get() says, when it lies */ getId?: number; getStatus?: number }
export async function fakeBoard(proposals: Record<number, FakeProposal>, chainId = 6290369): Promise<{ url: string; close: () => Promise<void> }> {
  const abi = BOARD_ABI as Abi;
  const answer = (m: { id: unknown; method: string; params?: unknown[] }) => {
    if (m.method === 'eth_chainId') return { jsonrpc: '2.0', id: m.id, result: `0x${chainId.toString(16)}` };
    if (m.method !== 'eth_call') return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } };
    const data = (m.params?.[0] as { data?: `0x${string}`; input?: `0x${string}` }).data ?? (m.params?.[0] as { input: `0x${string}` }).input;
    const call = decodeFunctionData({ abi, data });
    const id = Number(call.args?.[0]);
    const p = proposals[id];
    if (!p) return { jsonrpc: '2.0', id: m.id, error: { code: 3, message: 'execution reverted' } };
    if (call.functionName === 'status') return { jsonrpc: '2.0', id: m.id, result: encodeFunctionResult({ abi, functionName: 'status', result: p.status }) };
    const z = { forVotes: 0, against: 0, abstain: 0 };
    const v = { id: BigInt(p.getId ?? id), author: '0x00000000000000000000000000000000000000a1', posted: 1, opened: 2, closes: 3, track: 4, tier: 0, extensions: 0, rule: 0, status: p.getStatus ?? p.status,
      people: { forVotes: 5, against: 1, abstain: 0 }, nodes: z, voices: { forVotes: 0n, against: 0n, abstain: 0n }, voiceQuorum: 0n, verdictHash: `0x${'00'.repeat(32)}`, title: p.title, body: p.body, link: p.link };
    return { jsonrpc: '2.0', id: m.id, result: encodeFunctionResult({ abi, functionName: 'get', result: v }) };
  };
  const server: Server = createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      const body = JSON.parse(raw) as unknown;
      const out = Array.isArray(body) ? body.map((m) => answer(m as never)) : answer(body as never);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}
