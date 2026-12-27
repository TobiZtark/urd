# Releases

Urd is a security tool, so a tampered copy would be worse than none. Every release, from 0.28.2 on, is built and tested by the repository's release workflow from a tagged commit, checksummed and signed.

**On npm, Urd is [`@urd/urd`](https://www.npmjs.com/package/@urd/urd)**, from 0.38.1 on. It's the same file as the signed release. Any other name there isn't ours. **Urd isn't on Homebrew yet:** until this page says otherwise, a package there under its name isn't ours.

## Checking a release before installing

From the [release page](https://github.com/TobiZtark/urd/releases/latest), download `urd-VERSION.tgz`, `SHA256SUMS` and `SHA256SUMS.sig`, and `packaging/allowed_signers` from the repository. Then:

```sh
ssh-keygen -Y verify -f allowed_signers -I releases@urd -n urd-release -s SHA256SUMS.sig < SHA256SUMS
shasum -a 256 -c SHA256SUMS          # Linux: sha256sum -c SHA256SUMS
```

Or in one step, with the key built in: `bash scripts/verify-release.sh urd-VERSION.tgz` (from the repository, with `SHA256SUMS` and `SHA256SUMS.sig` beside the file).

The first should say `Good "urd-release" signature for releases@urd`, and the second `urd-VERSION.tgz: OK`. If either doesn't, don't install it, and please report it (see [SECURITY.md](../SECURITY.md)).

## Installing

From npm, on macOS or Linux (with Node.js 22.13 or later). It adds one command, `urd-setup`, which installs Urd and is also how you update:

```sh
npm install -g @urd/urd         # "EACCES"? Put sudo in front
sudo urd-setup                  # can't find it? sudo env "PATH=$PATH" urd-setup
urd doctor
```

npm checks that the file arrived whole, but not our signature. To check that yourself, use the release instead. Once it's checked, on macOS or Linux (with Node.js 22.13 or later):

```sh
tar xzf urd-VERSION.tgz && cd package
npm install --omit=dev
sudo bash scripts/install-macos.sh     # Linux: sudo bash scripts/install-linux.sh
urd doctor
```

The same steps update an existing install; your policy and record are kept. To build it yourself instead, follow the [quick start](quick-start.md).

## Making a release (maintainers)

### Once

1. **A signing key**, used only for releases. On your Mac:

   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/urd-release -C releases@urd -N ""
   echo "releases@urd $(cut -d' ' -f1,2 ~/.ssh/urd-release.pub)" > packaging/allowed_signers
   ```

   Commit `packaging/allowed_signers` (it's the public half). Copy the private half with `pbcopy < ~/.ssh/urd-release`, and on GitHub add it under **Settings → Secrets and variables → Actions → New repository secret**, named `RELEASE_SIGNING_KEY`. Keep a backup of `~/.ssh/urd-release` somewhere safe, such as your password manager, and never paste it anywhere else.

2. **The npm package.** Create a free npm account with two-factor authentication, then an organization named `urd` (that's the `@urd` scope). Publish the first version by hand, using the signed file from its GitHub release, since npm can only trust a workflow for a package that exists:

   ```sh
   npm login
   npm publish urd-VERSION.tgz --access public
   ```

   Then on npmjs.com, open the package's **Settings → Trusted Publisher**, choose GitHub Actions, and enter the repository (`TobiZtark/urd`) and the workflow file (`release.yml`). From then on the release workflow publishes without any npm token.

3. **The Homebrew tap**: an empty public repository named `homebrew-urd`.

### Each release

1. Update `version` in `package.json` and `VERSION` in `src/version.ts`, then run `npm run benchmark` so the published [benchmark](benchmark.md) names the new version (CI checks it).
2. Commit, then on GitHub: **Releases → Draft a new release**, type the new tag (`vX.Y.Z`), and **Publish release**. The workflow runs once, and stops if the release already has signed files, so running it again can't replace them.
3. The release workflow tests on macOS and Linux, packs, checksums, signs, checks the signature against `packaging/allowed_signers`, attaches the files to the GitHub release, and publishes to npm (skipped, with a notice, until the first version is on npm: see step 2 above).
4. Copy `urd.rb` from the release into the tap as `Formula/urd.rb`.

To try it locally without publishing: `bash scripts/release.sh` (unsigned) or `bash scripts/release.sh --sign ~/.ssh/urd-release`.
