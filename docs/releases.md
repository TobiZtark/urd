# Releases

Urd is a security tool, so a tampered copy would be worse than none. Every release is checksummed and signed, and the npm package carries a provenance statement showing it was built by the repository's release workflow from a tagged commit.

## Checking a release before installing

From the release page, download `urd-VERSION.tgz`, `SHA256SUMS` and `SHA256SUMS.sig`, and `packaging/allowed_signers` from the repository. Then:

```sh
ssh-keygen -Y verify -f allowed_signers -I releases@urd -n urd-release -s SHA256SUMS.sig < SHA256SUMS
shasum -a 256 -c SHA256SUMS          # Linux: sha256sum -c SHA256SUMS
```

The first should say `Good "urd-release" signature for releases@urd`, and the second `urd-VERSION.tgz: OK`. If either doesn't, don't install it, and please report it (see [SECURITY.md](../SECURITY.md)).

For the npm package: `npm audit signatures` checks its registry signature and provenance.

## Installing

Any of:

```sh
npm install -g @urd/urd && sudo urd install
brew install TobiZtark/urd/urd && sudo urd install
tar xzf urd-VERSION.tgz && cd package && npm install --omit=dev && sudo bash scripts/install-macos.sh
```

## Making a release (maintainers)

Once, make a key used only for signing releases, and keep the private half offline or in the repository's secrets:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/urd-release -C releases@urd
echo "releases@urd $(cut -d' ' -f1,2 ~/.ssh/urd-release.pub)" > packaging/allowed_signers
```

Add two repository secrets: `RELEASE_SIGNING_KEY` (the contents of `~/.ssh/urd-release`) and `NPM_TOKEN` (an npm automation token for the `@urd` scope).

For each release:

1. Update `version` in `package.json` and `VERSION` in `src/server.ts`.
2. Commit, then `git tag vX.Y.Z && git push --tags`.
3. The release workflow tests on macOS and Linux, packs, checksums, signs, checks the signature against `packaging/allowed_signers`, creates the GitHub release, and publishes to npm.
4. Copy `urd.rb` from the release into the Homebrew tap (`TobiZtark/homebrew-urd`, as `Formula/urd.rb`).

To try it locally without publishing: `bash scripts/release.sh` (unsigned) or `bash scripts/release.sh --sign ~/.ssh/urd-release`.
