#!/bin/bash
# Build a release: test, pack, checksum, sign, and fill in the Homebrew formula.
#
# Usage:
#   bash scripts/release.sh                     # unsigned, for trying it out
#   bash scripts/release.sh --sign KEYFILE      # signed with an SSH key kept only for releases
#
# Output in release/vVERSION/: urd-VERSION.tgz, SHA256SUMS, SHA256SUMS.sig, urd.rb.
# Anyone can check a release with the steps in docs/releases.md.
set -euo pipefail
cd "$(dirname "$0")/.."

KEY=""
if [[ "${1:-}" == "--sign" ]]; then KEY="${2:?the --sign option needs a key file}"; fi

VERSION=$(node -p 'require("./package.json").version')
OUT="release/v$VERSION"
rm -rf "$OUT"
mkdir -p "$OUT"

echo "Testing $VERSION"
npm ci --silent
npm test >/dev/null

echo "Packing"
FILE=$(npm pack --silent --pack-destination "$OUT")
mv "$OUT/$FILE" "$OUT/urd-$VERSION.tgz"

sum() { if command -v shasum >/dev/null; then shasum -a 256 "$@"; else sha256sum "$@"; fi; }
(cd "$OUT" && sum "urd-$VERSION.tgz" > SHA256SUMS)
SHA=$(cut -d' ' -f1 "$OUT/SHA256SUMS")

if [[ -n "$KEY" ]]; then
  echo "Signing"
  ssh-keygen -Y sign -q -f "$KEY" -n urd-release "$OUT/SHA256SUMS"
fi

sed -e "s/VERSION/$VERSION/g" -e "s/\"SHA256\"/\"$SHA\"/" packaging/homebrew/urd.rb > "$OUT/urd.rb"

echo
echo "Release $VERSION is in $OUT:"
ls -1 "$OUT"
[[ -z "$KEY" ]] && echo "(unsigned: pass --sign KEYFILE to sign it)"
exit 0
