# DRIVE 369 Network: the write gateway (G3)

Status: built and rehearsed on an internal test network (16.11.2026). Not on the production network yet: `EpochLeaves` is a new
production contract, and none go live before the 20.11 fork window. Production then needs the owner's Go.

## What it is for

Before G3, every writer on 369 had its own key on the account allowlist, and adding one meant editing a file on all
the validators. That does not scale to thousands of nodes and agents. Besu also has no cap on one transaction's gas.

The gateway takes a leaf signed by a Ghost ID. It checks the signer's role, kinds and quota, and submits the leaf to
`EpochLeaves` (EPOCH-ANCHORS.md) with its own key. The allowlist holds one gateway key, not thousands. The DAO gateway
(fleet/dao-gateway.ts) already works the same way for votes.

| Piece | Where |
|---|---|
| Leaf, signature, salted commitment | packages/protocol/src/leafRequest.ts |
| Judgement, queue, send journal (pure, tested) | fleet/leaf-gateway-core.ts, fleet/__tests__/leafGateway.test.ts |
| Service and commands | fleet/leaf-gateway.ts → dist-node/ghostdrive-leaf-gateway.cjs (fleet/bundle.ts) |
| Contract | packages/contracts/contracts/anchors/EpochLeaves.sol |

## The leaf: whose it is, and why the gateway cannot fake one

```
inner = keccak256(salt ‖ payloadHash)            the private commitment; the salt never leaves the person
leaf  = keccak256(abi.encode(keccak256("drive369/leaf"), 1, chainId, epochLeaves, kind, ghostIdKey, inner, at, nonce))
sig   = Ed25519(taggedBytes("leaf", leaf))       by the Ghost ID
```

Only `leaf` goes on the chain. The chain shows neither the Ghost ID nor the content. The random `nonce` keeps a leaf
unguessable even when the Ghost ID and the inner value are known.

The person keeps the request (key, inner, at, nonce, sig) and the salt. That is their proof bundle, together with the
receipt the gateway returns:
- `txHash`, `block`, `blockTimestamp`, `logIndex`;
- `writer`, `epochLeaves`, `chainId`, `treeVersion`.

A verifier does three checks:
1. recompute the leaf;
2. check the Ed25519 signature over it;
3. find the leaf in that `Leaf` event.

The gateway cannot make a leaf for anyone, because it cannot sign for them. It never sees the salt or the payload.

The chain's `writer` for these leaves is the gateway. Who asked is the key inside the leaf.

## Who may write

`EpochLeaves` admits writers itself. Governance proposes an address and the kinds it may write. The address accepts,
which proves it holds the key. Governance removes a writer in one transaction. No other allowlisted key, such as a
relay, the meter or governance itself, can emit a `Leaf`. The gateway is admitted for `0x01` to `0x03`. `0x04`
(storage proof outcomes, public) is held to its own named writer and never goes through the gateway.

Inside the gateway, the registry file `leaf-writers.json` maps Ghost IDs to roles:

| Role | Kinds | Per hour | Per day |
|---|---|---|---|
| `node` | 0x01 Drive notary, 0x02 agent action, 0x03 resource receipt | 2000 | 20,000 |
| `agent` | 0x02, 0x03 | 500 | 5000 |

Agencies and services get roles when they have a caller. Admitting nodes automatically from the relay's node list is
a later step. Files and logs keep a short hash of each Ghost ID, not the id itself. Quotas are counted in memory, so
a restart starts them afresh; they are spam control, not accounting. A request refused by one limit spends no other.

## The API (127.0.0.1:4398)

| | |
|---|---|
| `POST /api/leaves/submit` | `{requests: [LeafRequest, … ≤ 64]}` → `{results: [{leaf, status, known} or {error, code}]}` |
| `GET /api/leaves/<leaf>` | queued, sent, mined (with the receipt fields above), dropped; 404 when unknown |
| `GET /api/leaves/health` | address, contract, queue depth, transaction in flight, halt, alerts |

Each request is judged in this order:
1. shape (400);
2. writer, role and kind (403);
3. signature (401);
4. `at` within 5 minutes (400);
5. already known: answered with its status, no quota spent;
6. paused or halted (503);
7. quota per Ghost ID and per address (429).

An accepted leaf is in the durable queue before the answer goes out. One that could not be written is answered
`{error, code: 503}`, and the client sends it again.

## Sending

- One transaction at a time, holding one kind and at most 256 leaves.
- Gas is a fixed `200,000 + 2,500 × n`: 840,000 for a full batch, so always under the 5M cap. The cap is enforced in
  code and checked in tests.
- Each batch goes through a dry run first. A refusal (for example the gateway was removed as a writer) spends no nonce.
- The signed transaction is journalled with fsync before it is broadcast. After a crash the same bytes are sent again.
  A zero-gas transaction can never be replaced at its nonce, so a batch is never rebuilt under it.
- A receipt read that fails (a timeout, a 401) is an error for the next round, never a verdict. Only "no such
  receipt" counts as not mined.
- When the nonce turns out to be used by another transaction of the gateway key, the journalled bytes can never be
  mined. Their leaves go back to the front of the queue, and the gateway halts. A person finds what signed with the
  key, then runs `unhalt`; the leaves go out under the next free nonce.
- A reverted submit puts its leaves back at the front of the queue and halts the same way.
- A submit that mined but emitted other leaves than it carried stays in flight and halts. Nothing is sent again,
  because some of it is on the chain. `unhalt` alone halts again: a person stops the service, compares the
  transaction's `Leaf` events with `inflight.leaves` in leaf-gateway-state.json, moves the missing ones back into
  `queue`, clears `inflight` and sets `nextNonce` to the nonce after it, then starts the service.
- Leaves put back are checked against the registry again, so a writer revoked meanwhile has them dropped.
- Health raises an alert:
  - at a queue over 1000;
  - when nothing has landed for 2 minutes while work is waiting;
  - on a halt.
  Telegram delivery comes with G6.

## Operating it (G5: revocation in one command)

```
ghostdrive-leaf-gateway writers add <ghostId> node|agent [note]
ghostdrive-leaf-gateway writers revoke <ghostId>      at once; that writer's queued leaves are dropped, never sent
ghostdrive-leaf-gateway writers list
ghostdrive-leaf-gateway pause | resume                stop or restart taking and batching leaves
ghostdrive-leaf-gateway unhalt                        after a person has looked at a halt
ghostdrive-leaf-gateway address | accept              the key's address; take up the kinds governance proposed
```

A revoked entry is kept, marked, so the record of who could write stays. Each command checks that the file parses
before it replaces it. A hand-edited file that does not parse, or a missing file, leaves the previous registry in
force (none, after a restart: nobody is let in) and raises an alert until it is fixed. Until a registry has loaded,
nothing is dropped for want of a writer.

Leaves already signed into the transaction in flight cannot be withdrawn: they land, or come back to the queue and
are dropped there. A batch being signed when the revoke arrives is thrown away unsent and built again without them.
Paused, the gateway signs nothing new; a transaction already signed still settles, since its bytes may be in a pool.

`accept` signs with the gateway key, so it runs only while the service is stopped, or paused with an empty queue and
nothing in flight. The service owns the key's nonces.

There are three levels of stopping:
1. revoke one Ghost ID;
2. pause the whole gateway;
3. `removeWriter(gateway)` on `EpochLeaves` from governance. This works when the gateway host is unreachable.

Taking the gateway key off the network allowlist still means editing the allowlist on every validator.

## Rehearsal and going to production

Rehearsed on an internal test network on 16.11.2026: 1000 leaves from one node, all mined; offline proofs, refusals,
quotas, replay, revoke, pause and a `kill -9` with a transaction in flight, 27 checks, all passed. Not on the production
network yet.
