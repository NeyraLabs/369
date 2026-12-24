#!/bin/sh
# OpenTimestamps witness, two modes, one round each (a user timer runs each hourly):
#
#   sh fleet/origin-ots.sh          origin mode (plan 042 step 4b, decision 1): the Proof of Origin log's newest
#                                   checkpoint (count, head). Runs as origin-ots.timer; the relay serves the files
#                                   read-only at GET /origin/ots/<count>.
#   sh fleet/origin-ots.sh block    block mode (plan 043 step 1): DRIVE 369 Network's newest block (number, hash), read
#                                   through the explorer's public read-only RPC. Runs as chain-ots.timer; the explorer
#                                   reads the files back, checks them against the chain and serves them at
#                                   GET /api/bitcoin/<n>. A block hash commits to every block before it, so one
#                                   stamp whose Bitcoin attestation holds dates the history up to that block.
#                                   The public explorer may run on another host: fleet/ots-mirror.mjs copies the
#                                   stamps there, adding only.
#
# Each round writes a short statement and stamps it with the reference OpenTimestamps client (`ots`,
# opentimestamps-client), which hands the public calendars only a salted digest; they commit many digests at once into
# Bitcoin. Stamps start pending and are upgraded to a Bitcoin attestation a few hours later, by the same job (`ots
# upgrade` exits non-zero while a stamp is pending; `<file>.ots.done` only spares later rounds an upgrade). Nothing reads
# the marker as evidence: the explorer and the relay read the attestation from the proof itself, and the explorer
# evaluates the proof and checks it against the Bitcoin block header (pre-audit fix #19); `ots verify` with your own
# Bitcoin node is the full check.
# Bitcoin's history is secured by proof-of-work hashing, not by signatures, so the time it gives outlives Ed25519 and
# secp256k1. Nothing here sends a transaction anywhere.
#
# Runs on the stamping host.
#   install once:  pip3 install --user opentimestamps-client   (the `ots` command)
# A statement file (its bytes are what the stamp commits to) reads, exactly:
#   origin:  ghostdrive origin checkpoint\ncount <n>\nhead <64 hex>\n
#   block:   drive369 block\nchain 6290369\nnumber <n>\nhash 0x<64 hex>\n
# so anyone can rebuild it and check the stamp:  ots verify <name>.txt.ots  (needs the .txt beside it)
set -eu
MODE="${1:-origin}"
case "$MODE" in
  origin) DIR="${ORIGIN_OTS_DIR:-$HOME/ghostdrive-relay/repo/origin/ots}" ;;
  block) DIR="${CHAIN_OTS_DIR:-$HOME/explorer369/ots}" ;;
  *) echo "usage: origin-ots.sh [origin|block]" >&2; exit 2 ;;
esac
ORIGIN="${ORIGIN_URL:-http://127.0.0.1:4373/origin}"
CHAIN_RPC="${CHAIN_RPC:-http://127.0.0.1:4396/rpc}"
# CHAIN_JWT_FILE: a read token for CHAIN_RPC when that node asks for one. It reaches curl
# through a config on stdin, never in argv, so `ps` does not show it.
CHAIN_JWT_FILE="${CHAIN_JWT_FILE:-}"
CHAIN_ID=6290369
OTS="${OTS_BIN:-$HOME/.local/bin/ots}"
[ -x "$OTS" ] || OTS="$(command -v ots || true)"
[ -n "$OTS" ] || { echo "origin-ots: the ots client is not installed (pip3 install --user opentimestamps-client)" >&2; exit 2; }
mkdir -p "$DIR"; chmod 700 "$DIR"
cd "$DIR"

# stamp <name> <what>: stamps <name>.txt (already written); a failed stamp leaves no .ots, so the next round tries again.
# Tries STAMP_TRIES times (default 3), STAMP_PAUSE seconds apart (default 30): `ots stamp` needs two calendars to answer,
# and one refused connection would otherwise lose the round.
stamp() {
  tries="${STAMP_TRIES:-3}"; try=1
  while :; do
    if "$OTS" stamp "$1.txt" >/dev/null 2>&1; then [ "$try" -eq 1 ] && echo "origin-ots: stamped $2" || echo "origin-ots: stamped $2 (try $try)"; return 0; fi
    rm -f "$1.txt.ots"
    [ "$try" -lt "$tries" ] || break
    try=$((try + 1)); sleep "${STAMP_PAUSE:-30}"
  done
  echo "origin-ots: stamping $2 failed $tries times (calendars unreachable?); next round tries again" >&2; return 1
}

if [ "$MODE" = origin ]; then
  # 1. stamp the newest checkpoint, once per count
  cp_json="$(curl -sf -m 15 "$ORIGIN/checkpoint")" || { echo "origin-ots: the log did not answer" >&2; exit 1; }
  count="$(printf '%s' "$cp_json" | python3 -c 'import sys,json; b=json.load(sys.stdin)["body"]; c=b["count"]; h=b["head"]; assert isinstance(c,int) and c>0 and len(h)==64 and all(x in "0123456789abcdef" for x in h); print(c)')" || { echo "origin-ots: no usable checkpoint yet" >&2; exit 0; }
  head="$(printf '%s' "$cp_json" | python3 -c 'import sys,json; print(json.load(sys.stdin)["body"]["head"])')"
  if [ ! -f "$count.txt.ots" ]; then
    printf 'ghostdrive origin checkpoint\ncount %s\nhead %s\n' "$count" "$head" > "$count.txt.tmp" && mv "$count.txt.tmp" "$count.txt"
    stamp "$count" "checkpoint $count" || true
  fi
else
  # 1. stamp the newest block, once per number; only this chain's id is accepted
  if [ -n "$CHAIN_JWT_FILE" ]; then
    [ -r "$CHAIN_JWT_FILE" ] || { echo "origin-ots: CHAIN_JWT_FILE $CHAIN_JWT_FILE is not readable" >&2; exit 1; }
    auth="header = \"authorization: Bearer $(tr -d ' \r\n' < "$CHAIN_JWT_FILE")\""
  else
    auth=""
  fi
  answer="$(printf '%s\n' "$auth" | curl -K - -sf -m 15 -H 'content-type: application/json' --data '[{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]},{"jsonrpc":"2.0","id":2,"method":"eth_getBlockByNumber","params":["latest",false]}]' "$CHAIN_RPC")" || { echo "origin-ots: the chain RPC did not answer" >&2; exit 1; }
  line="$(printf '%s' "$answer" | python3 -c '
import sys, json, re
a = {x.get("id"): x.get("result") for x in json.load(sys.stdin)}
chain, b = int(a[1], 16), a[2]
n, h = int(b["number"], 16), b["hash"].lower()
assert chain == int(sys.argv[1]) and n > 0 and re.fullmatch("0x[0-9a-f]{64}", h)
print(n, h)' "$CHAIN_ID" 2>/dev/null)" || { echo "origin-ots: no usable block from $CHAIN_RPC (another chain, or no answer)" >&2; exit 1; }
  n="${line% *}"; hash="${line#* }"
  if [ ! -f "$n.txt.ots" ]; then
    printf 'drive369 block\nchain %s\nnumber %s\nhash %s\n' "$CHAIN_ID" "$n" "$hash" > "$n.txt.tmp" && mv "$n.txt.tmp" "$n.txt"
    # the next round stamps a newer block, so a statement whose stamp failed is not kept
    stamp "$n" "block $n" || rm -f "$n.txt"
  fi
fi

# 2. upgrade pending stamps to Bitcoin attestations (a stamp is complete once a block confirms it)
for f in *.txt.ots; do
  [ -f "$f" ] || continue
  [ -f "$f.done" ] && continue
  if "$OTS" upgrade "$f" >/dev/null 2>&1; then touch "$f.done"; echo "origin-ots: $f upgraded (the explorer checks its Bitcoin attestation; ots verify with your own node does too)"; fi
done
