# homebrew tap formula — published at htmlfarmer/homebrew-tap/Formula/hivv.rb
#   brew tap htmlfarmer/tap && brew install hivv
# (the `hivv` GitHub name belongs to an unrelated user account, so the tap
# lives under htmlfarmer — created 2026-12-03, formula pushed the same day)
# Update version + the FOUR sha256 values per release (from the
# build-cli-binaries.yml artifacts: sha256sum hivv-macos-* hivv-linux-*).
#
# The download host is htmlfarmer/hivv — the canonical repo (MOVES.md).
# It used to read hivv-org/hivv, which does not exist: every URL in this
# file returned 404 (verified 2026-12-03 with curl -I, alongside a 200
# for the corrected one).
class Hivv < Formula
  desc "The people's distributed AI network - join the hive"
  homepage "https://hivv.org"
  version "0.3.0"
  license "ISC"

  on_macos do
    on_arm do
      url "https://github.com/htmlfarmer/hivv/releases/download/v#{version}/hivv-macos-arm64"
      sha256 "82ef3f3fb4d6e4d30814b37df411ebe661c9920efecb70a919f6b8b99ae75ce5"
    end
    on_intel do
      url "https://github.com/htmlfarmer/hivv/releases/download/v#{version}/hivv-macos-x86_64"
      sha256 "eda91cd58e52ab6aa14dd1ceade31a5382ec2491c62b9058312b7d666f7a8a82"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/htmlfarmer/hivv/releases/download/v#{version}/hivv-linux-arm64"
      sha256 "8d7bf26d468a943462b44e883e6fcbc03a3096960426a4a672b5593a8789e668"
    end
    on_intel do
      url "https://github.com/htmlfarmer/hivv/releases/download/v#{version}/hivv-linux-x86_64"
      sha256 "2c90ba87276aaac2612f6c76a3b6b45a15d65c15cf5ba5b0cc5f1aa40dfb1397"
    end
  end

  def install
    name = if OS.mac? && Hardware::CPU.arm? then "hivv-macos-arm64"
           elsif OS.mac? then "hivv-macos-x86_64"
           elsif Hardware::CPU.arm? then "hivv-linux-arm64"
           else "hivv-linux-x86_64"
           end
    bin.install name => "hivv"
  end

  test do
    assert_match "hivv", shell_output("#{bin}/hivv --healthcheck")
  end
end
