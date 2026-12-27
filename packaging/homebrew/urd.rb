# Homebrew formula for Urd. Put it in a tap (the repository TobiZtark/homebrew-urd) as Formula/urd.rb,
# then: brew install TobiZtark/urd/urd && sudo urd-setup
#
# scripts/release.sh fills in the version, URL and sha256 for each release.
class Urd < Formula
  desc "Checks, records and controls what AI coding agents do"
  homepage "https://github.com/TobiZtark/urd"
  url "https://github.com/TobiZtark/urd/releases/download/vVERSION/urd-VERSION.tgz"
  sha256 "SHA256"
  license "Apache-2.0"

  depends_on "node@22"

  def install
    # The npm package, with its dependencies, kept inside Homebrew's folder.
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  def caveats
    <<~EOS
      Urd runs as its own system user, so agents running as you can't switch it off.
      Finish installing with:
        sudo urd-setup
      Then check everything with:
        urd doctor
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/urd-setup --version")
    assert_match "BLOCK", shell_output("node #{libexec}/lib/node_modules/@urd/urd/dist/src/cli.js check Bash 'rm -rf ~'", 1)
  end
end
