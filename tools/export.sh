#!/usr/bin/env bash
# Re-create this repository's code snapshot from the DRIVE369 monorepo.
#
#   tools/export.sh <path-to-DRIVE369> [commit]
#
# 1. git-archives the given commit (default: HEAD) of DRIVE369, so uncommitted edits never leak in;
# 2. empties the export-owned folders (packages/ src/ fleet/ deploy/ scripts/ docs/ config/) and copies every FILE
#    named in tools/manifest.txt (an allowlist: no directories, no globs) at its monorepo path;
# 3. writes the replacements for data files that are not published (tools/public-withheld.txt): the small protocol
#    barrel, a committee fixture made with throwaway keys, the publishers file with neutral key names; copies the
#    originals into the private audit pack ($WITHHELD) and records their sha256 in audit/withheld.sha256;
# 4. checks that the import closure of every exported test and script resolves inside this repository;
# 5. runs the disclosure gate over the whole tree, README and audit/ included, and refuses on any hit. The gate and its
#    word list are kept in the private audit pack ($GATE), so only the maintainers can run a full export.
#
# Apart from step 3 nothing is rewritten in exported files: a disclosure is fixed at its source in the monorepo
# (reviewed PR) or the file is withheld. README.md, SECURITY.md, audit/, network/ and tools/ are written by hand and are not touched (except
# audit/withheld.sha256). Needs `npm ci` in this repository first (esbuild for the closure check).
set -euo pipefail

SRC=${1:?usage: tools/export.sh <path-to-DRIVE369> [commit]}
REV=${2:-HEAD}
HERE=$(cd "$(dirname "$0")/.." && pwd)
COMMIT=$(git -C "$SRC" rev-parse "$REV^{commit}")
WITHHELD=${WITHHELD:-$HERE/../drive369-chain/withheld}
GATE=${GATE:-$HERE/../drive369-chain/tools/public-gate.py}
LABELS=${LABELS:-$HERE/../drive369-chain/tools/public-labels.json}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
die() { echo "export refused: $*" >&2; exit 1; }

[[ -x "$HERE/node_modules/.bin/esbuild" ]] || die "run npm ci in $HERE first (the closure check needs esbuild)"

[[ -f "$LABELS" ]] || die "the list of neutral labels is not at $LABELS"
[[ -f "$GATE" ]] || die "the disclosure gate is not at $GATE"

git -C "$SRC" archive "$COMMIT" | tar -x -C "$TMP"

# --- 2. allowlist copy ---------------------------------------------------------------------------------------------
for d in packages src fleet deploy scripts docs config; do rm -rf "${HERE:?}/$d"; done
n=0
sanitized=" packages/protocol/src/index.ts config/registry-committee.json config/registry-publishers.json packages/contracts/deployments/6290369-registry.json packages/contracts/deployments/6290369-registry-v3.json "
withheld=$(grep -vE '^[[:space:]]*(#|$)' "$HERE/tools/public-withheld.txt" | awk '{print $1}')
while read -r from rest || [[ -n "${from:-}" ]]; do
  [[ -z "${from:-}" || "$from" == \#* ]] && continue
  [[ -z "${rest:-}" ]] || die "manifest line has more than one field: $from $rest"
  [[ "$from" != */ && "$from" != *'*'* ]] || die "manifest names a directory or glob, not a file: $from"
  [[ "$from" != /* && "$from" != *..* ]] || die "manifest path must be relative and stay inside the repository: $from"
  if printf '%s\n' "$withheld" | grep -qxF "$from" && [[ "$sanitized" != *" $from "* ]]; then
    die "$from is withheld (tools/public-withheld.txt) but listed in the manifest with no sanitizer in export.sh"
  fi
  [[ -f "$TMP/$from" ]] || die "missing file at $COMMIT: $from"
  mkdir -p "$HERE/$(dirname "$from")"
  cp "$TMP/$from" "$HERE/$from"
  n=$((n + 1))
done < "$HERE/tools/manifest.txt"
echo "copied $n files from DRIVE369 $COMMIT"

# --- 3. replacements for withheld data -----------------------------------------------------------------------------
# The monorepo barrel '@ghostdrive/protocol' re-exports ~200 files; here it is a small barrel of the copied files.
cp "$HERE/tools/protocol-index.ts" "$HERE/packages/protocol/src/index.ts"
# Committee cards are signed text that names their holders: the tests get three cards made with throwaway keys.
cp "$HERE/tools/fixtures/registry-committee.json" "$HERE/config/registry-committee.json"
# Publishers: same addresses in the same order (on chain anyway), neutral key names, no note about where keys live.
python3 - "$TMP/config/registry-publishers.json" "$HERE/config/registry-publishers.json" <<'PY'
import json, sys
src = json.load(open(sys.argv[1]))
pubs = list(src['publishers'].values())
out = {
    'note': 'Sanitized for the public repository: the registry publishers on chain 6290369, addresses '
            'only, in the order of the monorepo file. The monorepo file is in the private audit pack with its sha256.',
    'publishers': {f'publisher-{i + 1}': a for i, a in enumerate(pubs)},
}
open(sys.argv[2], 'w').write(json.dumps(out, indent=2) + '\n')
PY
# The two registry deployment records: unchanged except the evaluators' names (the card names), which become neutral
# labels in the same order; keys, signers, hashes, addresses and the block stay byte-for-byte as recorded.
for r in 6290369-registry.json 6290369-registry-v3.json; do
python3 - "$TMP/packages/contracts/deployments/$r" "$HERE/packages/contracts/deployments/$r" <<'PY'
import json, sys
rec = json.load(open(sys.argv[1]))
rec['evaluators'] = [f'evaluator-{i + 1}' for i in range(len(rec['evaluators']))]
open(sys.argv[2], 'w').write(json.dumps(rec, indent=1) + '\n')
PY
done
# The pilot agency's brand: a neutral label in tests, scripts, comments and the credits records. The signed bytes of a
# recorded transaction that carry the brand are left out; its hash, block and addresses stay.
python3 - "$HERE" "$LABELS" <<'PY'
import json, pathlib, sys
here = pathlib.Path(sys.argv[1])
words = json.load(open(sys.argv[2]))  # [[word, neutral label], ...]
brand = [w.encode().hex() for w, _ in words]
has = lambda t: any(w in t for w, _ in words)
def strip(v):
    if isinstance(v, dict):
        return {k: ('withheld: carries the pilot agency\'s brand' if k == 'raw' and any(b in str(x) for b in brand) else strip(x)) for k, x in v.items()}
    return [strip(x) for x in v] if isinstance(v, list) else v
for top in ('packages', 'src', 'fleet', 'deploy', 'scripts', 'docs', 'config'):
    for f in sorted((here / top).rglob('*')):
        if not f.is_file() or 'node_modules' in f.parts or 'artifacts' in f.parts or 'cache' in f.parts: continue
        try: old = new = f.read_text()
        except UnicodeDecodeError: continue
        if f.suffix == '.json' and any(b in new for b in brand): new = json.dumps(strip(json.loads(new)), indent=1, ensure_ascii=False) + '\n'
        for w, n in words: new = new.replace(w, n)
        if new != old: f.write_text(new); print('neutral label:', f.relative_to(here))
        if has(new) or any(b in new for b in brand): sys.exit(f'the brand is still in {f}')
PY
mkdir -p "$WITHHELD"
{
  echo "# sha256 of monorepo files at SOURCE_COMMIT that this repository does not carry (tools/public-withheld.txt)."
  echo "# The originals are in the private audit pack. Files whose public copy differs from the original only in a few"
  echo "# short strings are not listed here (their hash would confirm guesses); their hashes are in the pack."
} > "$HERE/audit/withheld.sha256"
: > "$WITHHELD/SHA256SUMS"
while read -r f flag || [[ -n "${f:-}" ]]; do
  [[ -z "${f:-}" || "$f" == \#* ]] && continue
  [[ -f "$TMP/$f" ]] || die "withheld file missing at $COMMIT: $f"
  mkdir -p "$WITHHELD/$(dirname "$f")"; cp "$TMP/$f" "$WITHHELD/$f"
  (cd "$TMP" && shasum -a 256 "$f") >> "$WITHHELD/SHA256SUMS"
  [[ "${flag:-}" == nohash ]] || (cd "$TMP" && shasum -a 256 "$f") >> "$HERE/audit/withheld.sha256"
done < "$HERE/tools/public-withheld.txt"
echo "withheld originals copied to $WITHHELD (SHA256SUMS there); public sha256 in audit/withheld.sha256"

echo "$COMMIT" > "$HERE/SOURCE_COMMIT"

# --- 4. import closure ---------------------------------------------------------------------------------------------
# Every exported TypeScript/JS module (tests, scripts, libraries) must bundle with only npm packages external.
# AnchorLightClient.tsx (React view of the light client) is included: react stays external like every npm package.
entries=$(grep -vE '^[[:space:]]*(#|$)' "$HERE/tools/manifest.txt" | grep -E '\.(ts|tsx|mts|mjs)$' | grep -vE '\.d\.mts$')
# shellcheck disable=SC2086 # one path per word, paths have no spaces (checked by the manifest loop above)
node "$HERE/tools/closure.mjs" --check "$HERE" $entries || die "an exported module imports a file that is not exported"

# --- 5. hard gate ----------------------------------------------------------------------------------------------------
# On failure the tree stays as exported, so the hits can be inspected; it must not be committed.
python3 "$GATE" "$HERE" || die "public gate failed (hits above); fix them at the source or withhold the file. Do not commit this tree"
echo "exported DRIVE369 $COMMIT"
