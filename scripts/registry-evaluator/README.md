# Registry evaluator kit

For the three evaluators of the DRIVE 369 golden registry (plan 044). Each evaluator runs this where their key is to
stay. The keys it makes never leave that place, and nobody else ever receives them.

**The committee on DRIVE 369 Network:** all three keys are held by the core team, and public pages say so. A key signs
only on a person's decision for that specific entry or checkpoint; no automated session signs with one on its own.

You need Node.js 22 or later and these two files, `evaluator.mjs` and `package.json`, in an empty folder.

```sh
npm install                               # o1js and viem, the exact versions in package.json
node evaluator.mjs init                   # once: makes your keys in ~/.drive369-evaluator (0600)
node evaluator.mjs card --name "Your Name"
```

Send the card it prints (JSON) to the owner. Cards made before 2026-12-20 stay valid: the card format did not change
when entry signatures gained the position and committee. It holds your two public keys and proof that you hold both private keys.
It holds no secret. Then **back up `~/.drive369-evaluator` offline** (an encrypted USB stick, for example). If the key
is lost, the committee has to be replaced, which starts a new registry.

Later, for each proposal the DAO adopted that you review:

```sh
node evaluator.mjs sign-entry --proposal <id> --score <85..100> --level <2..6> \
  --manifest manifest.json --committee registry-committee.json \
  --rpc https://your-node,https://explorer.ghostdrive.com/rpc
```

`manifest.json` and `registry-committee.json` are the public `config/registry/manifest.json` and
`config/registry-committee.json`: take both from the repository yourself. The proposal must already be listed in the
manifest, at the level you give. Your signature names the entry's **position** in the manifest and the **committee**
(the hash of the three cards' Pasta keys, which must include yours), and the registry circuit folds it only at that
position and only for that committee: it cannot be folded twice, moved, or used in another registry. So sign the
position the manifest gives and nothing else.

The kit reads the proposal from KernelBoard v5 on DRIVE 369 Network (pinned in the kit; no other board is accepted).
**It trusts the RPCs it reads through.** With no `--rpc` it asks the project's two public RPCs
(`https://explorer.ghostdrive.com/rpc` and `https://rpc.ghostdrive.com/rpc`) and signs only when both return the same
proposal. Both are run by the 369 team, and the second can fail over to the first, so they
are not an independent source: give your own node too, comma-separated, and the kit signs only when every RPC agrees. It refuses a
proposal that is not Adopted, prints its title, body and link, and signs nothing until you run the same command again
with `--yes`. Score it yourself with the white paper's rubric; below 85 it is not admitted, sign nothing. The committee
signs one score and level per entry: agree on them first.

**The `sign-entry` output is private.** It holds your score, which the registry keeps secret. Send it to the owner
privately and never post it.

For each checkpoint the prover asks you to co-sign:

```sh
node evaluator.mjs sign-checkpoint --manifest manifest.json --anchor 0x… --head 0x… --count N --base-head 0x… --base-count N --proof-hash 0x…
```

`manifest.json` is the public `config/registry/manifest.json`: take it from the repository yourself, never from the
person who asks you to sign, since the order you check against is the order of the file you pass. The kit signs a checkpoint only when
the manifest's first N entries, each once and in the manifest's order, fold to exactly the head it is asked to sign (and
its first base-count entries to the base head). The circuit already folds each entry signature only at its own
position; this check also catches the committee having signed one entry for two positions. It then shows which proposals the checkpoint adds and signs nothing until you run the same command again
with `--yes`. The checkpoint signature is for RegistryAnchorV3 (EIP-712 domain version 3).

The card and `sign-checkpoint` outputs are public; `sign-entry`'s is private (above).
