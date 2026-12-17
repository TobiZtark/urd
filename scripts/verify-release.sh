#!/bin/bash
# Check a downloaded Urd release before installing it: the signature on SHA256SUMS, then the file.
#
# Usage: bash verify-release.sh urd-VERSION.tgz
# Needs SHA256SUMS and SHA256SUMS.sig from the same release page, in the same folder as the .tgz.
# The signing key is built in below (the same as packaging/allowed_signers in the repository).
set -euo pipefail
TGZ="${1:?Usage: bash verify-release.sh urd-VERSION.tgz}"
DIR=$(cd "$(dirname "$TGZ")" && pwd)
NAME=$(basename "$TGZ")
for f in SHA256SUMS SHA256SUMS.sig; do
  [[ -f "$DIR/$f" ]] || { echo "Missing $f: download it from the same release page as $NAME." >&2; exit 1; }
done
SIGNERS=$(mktemp)
trap 'rm -f "$SIGNERS"' EXIT
echo 'releases@urd ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGRtFmvr+I0/SoiIWvEQECMjGVl7ItjQzR/lFyYaj064' > "$SIGNERS"
if ! ssh-keygen -Y verify -f "$SIGNERS" -I releases@urd -n urd-release -s "$DIR/SHA256SUMS.sig" < "$DIR/SHA256SUMS" >/dev/null 2>&1; then
  echo "The signature doesn't match Urd's release key. Don't install this; please report it (SECURITY.md)." >&2
  exit 1
fi
grep -q " $NAME\$" "$DIR/SHA256SUMS" || { echo "$NAME isn't listed in SHA256SUMS." >&2; exit 1; }
if command -v shasum >/dev/null; then SUM="shasum -a 256"; else SUM="sha256sum"; fi
if ! (cd "$DIR" && grep " $NAME\$" SHA256SUMS | $SUM -c - >/dev/null 2>&1); then
  echo "$NAME doesn't match its checksum: it was changed or damaged after it was signed. Don't install it." >&2
  exit 1
fi
echo "$NAME is a signed Urd release, unchanged. OK to install."
