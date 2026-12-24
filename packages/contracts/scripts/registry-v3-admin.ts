/**
 * Admin calls on RegistryAnchorV3 through its Safe and 72 h timelock, and owner changes on the Safe itself
 * (docs/ops/REGISTRY-ADMIN.md). Reads the addresses from deployments/6290369-registry-v3.json.
 *
 * Timelocked calls (on the anchor, or on the timelock itself with --target timelock):
 *   … registry-v3-admin.ts schedule|execute|cancel|status --fn <function> --args '<JSON array>' --salt "<why>" [--target anchor|timelock]
 *   schedule   the Safe schedules the call on the timelock (it can run 72 h later)
 *   execute    the Safe runs it once the 72 h have passed
 *   cancel     a canceller (the Safe, or any owner's own address) stops a scheduled call while it waits
 *   status     shows whether the call is unscheduled, waiting (and until when), ready or done; sends nothing
 *   Anchor functions: setPublisher, setPublisherThreshold, setSigners, transferAdmin, acceptAdmin. Timelock functions:
 *   grantRole, revokeRole, with the role by name, e.g. --target timelock --fn grantRole --args '["CANCELLER_ROLE","0x…"]'.
 *
 * Safe owners (not timelocked: the Safe changes itself, with its current threshold of owners):
 *   … registry-v3-admin.ts add-owner --owner 0x… --threshold <n>     e.g. 1-of-1 → 2-of-2 → 2-of-3
 *   … registry-v3-admin.ts change-threshold --threshold <n>
 *
 * When the Safe needs more than one owner, each further owner first runs the same command as `approve --step <command>`
 * (schedule, execute, add-owner or change-threshold, with the same other flags); the last owner then sends the command.
 * Safe signatures are "pre-validated": the sending owner's own, plus every owner that approved, so no off-chain signing
 * tool is involved.
 *
 * Owner on a phone (MetaMask Mobile cannot send on this chain): add --inner to schedule, execute, cancel, add-owner or
 * change-threshold; it prints only the call the Safe makes, for scripts/safe-phone.ts (propose, sign on the phone, exec
 * from an allowlisted key on the operator's machine).
 *
 * Who sends: with KEY_FILE (a Safe owner's key, or a canceller's for `cancel`) the transaction is sent from it. Without
 * it, the transaction is printed (to, data) for the owner's own wallet, the normal case, since owner keys stay off the
 * machine that runs this; then --from <owner address> names the owner whose wallet will send it (the Safe needs to know whose signature the
 * sender is). The wallet sends it on chain 6290369, value 0, from an allowlisted address. DRIVE369_RPC (+
 * DRIVE369_JWT_FILE) is the chain this script reads.
 *
 * Example, lowering the publisher threshold to 1:
 *   … schedule --fn setPublisherThreshold --args '[1]' --salt "one publisher while a publisher host is rebuilt" --from 0xOwner
 *   (72 h later) … execute --fn setPublisherThreshold --args '[1]' --salt "one publisher while a publisher host is rebuilt" --from 0xOwner
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, getAddress, http, isAddress, keccak256, toHex, zeroAddress, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAIN_ID, DAO_ADMIN, SAFE_ABI, TIMELOCK_ABI, safeExecData, timelockData } from './lib/registryV3.ts';

const TIMELOCKED = ['schedule', 'execute', 'cancel', 'status'];
const OWNER_CHANGES = ['add-owner', 'change-threshold'];
const [cmd] = process.argv.slice(2);
const opt = (name: string): string | undefined => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const file = (p: string): string => readFileSync(p.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
if (![...TIMELOCKED, ...OWNER_CHANGES, 'approve'].includes(cmd ?? '')) { console.error('usage: registry-v3-admin.ts schedule|execute|cancel|status|add-owner|change-threshold|approve … (see the top of this file)'); process.exit(2); }
/** The action this run is about: the command itself, or for `approve` the command it approves. */
const action = cmd === 'approve' ? opt('step') ?? '' : cmd!;
if (cmd === 'approve' && !['schedule', 'execute', ...OWNER_CHANGES].includes(action)) throw new Error('approve needs --step schedule|execute|add-owner|change-threshold');

const recordPath = process.env.REGISTRY_V3_RECORD ?? new URL('../deployments/6290369-registry-v3.json', import.meta.url).pathname;
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { anchor?: { address: Address }; timelock?: { address: Address }; safe?: { address: Address }; oversightSafe?: { address: Address } };
if (!record.anchor || !record.timelock || !record.safe) throw new Error('the record names no anchor, timelock and Safe yet: deploy first');
const tl = record.timelock.address; const safe = record.safe.address;
console.log(`record ${recordPath}: anchor ${record.anchor.address}, timelock ${tl}, Safe ${safe}`);

const rpc = need('DRIVE369_RPC');
const jwt = process.env.DRIVE369_JWT_FILE ? file(process.env.DRIVE369_JWT_FILE) : '';
const chain = defineChain({ id: CHAIN_ID, name: 'DRIVE 369 Network', nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc, { fetchOptions: { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} } });
const pub = createPublicClient({ chain, transport });
if (Number(await pub.getChainId()) !== CHAIN_ID) throw new Error('not DRIVE 369 Network');
const key = process.env.KEY_FILE ? privateKeyToAccount(file(process.env.KEY_FILE) as Hex) : null;

/** The call the Safe makes for `action` (to, data), and for timelocked calls the operation id and its state. */
let inner: { to: Address; data: Hex };
let op: { id: Hex; ts: bigint; state: string } | null = null;
if (OWNER_CHANGES.includes(action)) {
  const t = opt('threshold');
  if (!t || !/^[1-9]\d*$/.test(t)) throw new Error('--threshold: the Safe threshold after the change');
  if (action === 'add-owner') {
    const owner = opt('owner');
    if (!owner || !isAddress(owner, { strict: false })) throw new Error('--owner: the new owner\'s address (its key stays on its own device)');
    // the same rule as at deploy (safeParams): the DAO admin key is never a Safe owner
    if (getAddress(owner) === getAddress(DAO_ADMIN)) throw new Error(`--owner is the DAO admin ${DAO_ADMIN}: it must not be a Safe owner`);
    inner = { to: safe, data: encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold', args: [getAddress(owner), BigInt(t)] }) };
    console.log(`Safe: add owner ${getAddress(owner)}, threshold ${t}. Also allowlist it on the chain if its own wallet sends there.${record.oversightSafe
      ? ` It gets no cancel role: cancelling alone is the oversight Safe's (${record.oversightSafe.address}).`
      : ` To let it cancel alone as well (then one stolen owner key can block every change; an oversight Safe avoids that):\n  … schedule --target timelock --fn grantRole --args '["CANCELLER_ROLE","${getAddress(owner)}"]' --salt "canceller ${getAddress(owner)}"`}`);
  } else {
    inner = { to: safe, data: encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold', args: [BigInt(t)] }) };
    console.log(`Safe: threshold ${t}`);
  }
} else {
  const fn = opt('fn'); const argsText = opt('args'); const saltText = opt('salt');
  if (!fn || !argsText || !saltText) throw new Error('--fn, --args and --salt are required: together they name one admin call');
  const target = opt('target') ?? 'anchor';
  let to: Address; let data: Hex;
  if (target === 'anchor') {
    const allowed = ['setPublisher', 'setPublisherThreshold', 'setSigners', 'transferAdmin', 'acceptAdmin'];
    if (!allowed.includes(fn)) throw new Error(`--fn on the anchor: one of ${allowed.join(', ')}`);
    const abi = (JSON.parse(readFileSync(new URL('../artifacts/contracts/RegistryAnchorV3.sol/RegistryAnchorV3.json', import.meta.url), 'utf8')) as { abi: Abi }).abi;
    to = record.anchor.address;
    data = encodeFunctionData({ abi, functionName: fn, args: JSON.parse(argsText, (_k, v: unknown) => (typeof v === 'number' ? BigInt(v) : v)) as never });
  } else if (target === 'timelock') {
    if (fn !== 'grantRole' && fn !== 'revokeRole') throw new Error('--fn on the timelock: grantRole or revokeRole');
    const [role, who] = JSON.parse(argsText) as [string, string];
    if (!['PROPOSER_ROLE', 'EXECUTOR_ROLE', 'CANCELLER_ROLE'].includes(role) || !isAddress(who, { strict: false })) throw new Error('--args: ["PROPOSER_ROLE"|"EXECUTOR_ROLE"|"CANCELLER_ROLE", "0x…"]');
    to = tl;
    // OpenZeppelin's role ids are keccak256 of their names
    data = encodeFunctionData({ abi: [{ type: 'function', name: fn, stateMutability: 'nonpayable', inputs: [{ type: 'bytes32' }, { type: 'address' }], outputs: [] }] as const, functionName: fn, args: [keccak256(toHex(role)), getAddress(who)] });
  } else throw new Error('--target: anchor or timelock');
  const salt = keccak256(toHex(saltText));
  const id = await pub.readContract({ address: tl, abi: TIMELOCK_ABI, functionName: 'hashOperation', args: [to, 0n, data, zeroHash, salt] });
  const ts = await pub.readContract({ address: tl, abi: TIMELOCK_ABI, functionName: 'getTimestamp', args: [id] });
  const state = ts === 0n ? 'not scheduled' : ts === 1n ? 'done' : (await pub.readContract({ address: tl, abi: TIMELOCK_ABI, functionName: 'isOperationReady', args: [id] })) ? 'ready to execute' : `waiting until ${new Date(Number(ts) * 1000).toISOString()}`;
  console.log(`${fn}(${argsText}) on the ${target} ${to}\n  operation ${id}: ${state}`);
  op = { id, ts, state };
  if (cmd === 'status') process.exit(0);
  if (action === 'schedule' && ts !== 0n) throw new Error(`already scheduled: ${state}`);
  // co-owners may approve the execute step while the call waits; only sending it needs the 72 h to have passed
  if (action === 'execute' && (cmd === 'approve' ? ts < 2n : state !== 'ready to execute')) throw new Error(`not ready: ${state}`);
  inner = { to: tl, data: action === 'cancel' ? '0x' : timelockData(action as 'schedule' | 'execute', to, data, salt) };
}

// --inner: only the call the Safe makes, for an owner who signs on a phone (scripts/safe-phone.ts propose --to --data)
if (process.argv.includes('--inner')) {
  if (cmd === 'approve') throw new Error('--inner replaces approve: every owner signs the same SafeTx on the phone page');
  // the Safe is the timelock's proposer, so also a canceller (OpenZeppelin): a phone owner cancels through the Safe
  const call = cmd === 'cancel'
    ? (!op || op.ts === 0n || op.ts === 1n ? (() => { throw new Error(`nothing to cancel: the operation is ${op?.state}`); })() : { to: tl, data: encodeFunctionData({ abi: TIMELOCK_ABI, functionName: 'cancel', args: [op.id] }) })
    : inner;
  console.log(`the Safe's call (safe-phone.ts propose --to <to> --data <data> --what "…"):\n  to   ${call.to}\n  data ${call.data}`);
  process.exit(0);
}

let tx: { to: Address; data: Hex };
if (cmd === 'cancel') {
  if (!op || op.ts === 0n || op.ts === 1n) throw new Error(`nothing to cancel: the operation is ${op?.state}`);
  tx = { to: tl, data: encodeFunctionData({ abi: TIMELOCK_ABI, functionName: 'cancel', args: [op.id] }) };
} else {
  const owners = (await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: 'getOwners' })).map((o) => getAddress(o));
  const threshold = await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: 'getThreshold' });
  const nonce = await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: 'nonce' });
  const safeTxHash = await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: 'getTransactionHash', args: [inner.to, 0n, inner.data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, nonce] });
  if (cmd === 'approve') {
    tx = { to: safe, data: encodeFunctionData({ abi: SAFE_ABI, functionName: 'approveHash', args: [safeTxHash] }) };
    console.log(`approves Safe transaction ${safeTxHash} (nonce ${nonce}); send it from an owner's wallet`);
  } else {
    const from = key ? key.address : opt('from');
    if (!from || !isAddress(from, { strict: false })) throw new Error('without KEY_FILE, --from <owner address> names the owner whose wallet sends the transaction');
    const sender = getAddress(from);
    if (!owners.includes(sender)) throw new Error(`${sender} is not a Safe owner (${owners.join(', ')}): an owner sends the Safe transaction`);
    // the sender's own signature, plus every owner that approved this Safe transaction hash
    const approved: Address[] = [];
    for (const o of owners) {
      if (o === sender) continue;
      const n = await pub.readContract({ address: safe, abi: [{ type: 'function', name: 'approvedHashes', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'bytes32' }], outputs: [{ type: 'uint256' }] }] as const, functionName: 'approvedHashes', args: [o, safeTxHash] });
      if (n === 1n) approved.push(o);
    }
    if (BigInt(approved.length + 1) < threshold) throw new Error(`the Safe needs ${threshold} owners; ${approved.length + 1} have signed (the others run: approve --step ${action} …)`);
    tx = { to: safe, data: safeExecData(inner.to, inner.data, [sender, ...approved].slice(0, Number(threshold))) };
  }
}
// simulate from whoever will send it, printed or not: a call bound to revert is stopped here with its reason
const sendFrom = key ? key.address : opt('from');
if (!sendFrom || !isAddress(sendFrom, { strict: false })) throw new Error('without KEY_FILE, --from <address> names who sends the transaction');
await pub.call({ account: getAddress(sendFrom), to: tx.to, data: tx.data });
if (!key) { console.log(`send from ${cmd === 'approve' ? 'the approving owner\'s' : opt('from') ?? 'your'} wallet (chain ${CHAIN_ID}, value 0):\n  to   ${tx.to}\n  data ${tx.data}`); process.exit(0); }
const wallet = createWalletClient({ account: key, chain, transport });
const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, chain });
const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
if (r.status !== 'success') throw new Error(`${cmd} failed (${hash})`);
console.log(`${cmd}: sent (${hash})`);
process.exit(0);
