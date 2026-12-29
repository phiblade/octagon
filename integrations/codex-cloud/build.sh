#!/usr/bin/env bash
# Build both helpers against Codex's own locked workspace. This never
# replaces the installed Codex CLI or edits a user's Cargo configuration.
set -euo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
dest="${1:-$HOME/opt/octagon-codex-cloud}"
work="$(mktemp -d "${TMPDIR:-/tmp}/octagon-cloud-build.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
export GITHUB_WORKSPACE="$work/codex" RUNNER_TEMP="$work"
export CARGO_TARGET_DIR="$work/target" CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
git clone --quiet --depth=1 --single-branch --branch rust-v0.179.0 \
  https://github.com/openai/codex.git "$GITHUB_WORKSPACE"
test "$(git -C "$GITHUB_WORKSPACE" rev-parse HEAD)" = def35dcf1e9d26e96d542cbe87d9db15d088cb6b

# Use the same checksum chain as upstream release builds. Avoid fetching
# Chromium submodules or building V8 to link the Cloud client.
target="$(rustc -vV | awk '/^host:/ {print $2}')"
profile="ptrcomp_sandbox_release_$target"
manifest="rusty_v8_$profile.sha256"
export RUSTY_V8_ARCHIVE="$work/librusty_v8_$profile.a.gz"
export RUSTY_V8_SRC_BINDING_PATH="$work/src_binding_$profile.rs"
checksums="$GITHUB_WORKSPACE/third_party/v8/rusty_v8_152_2_0_release_manifests.sha256"
(
  cd "$work"
  for file in "$manifest" "${RUSTY_V8_ARCHIVE##*/}" "${RUSTY_V8_SRC_BINDING_PATH##*/}"; do
    curl -qfsSL --retry 3 "https://github.com/openai/codex/releases/download/rusty-v8-v152.2.0/$file" -o "$file"
  done
  grep -F "  $manifest" "$checksums" | shasum -a 256 -c -
  shasum -a 256 -c "$manifest"
  python3 "$GITHUB_WORKSPACE/.github/scripts/prebuilt_v8_source.py"
  cd "$GITHUB_WORKSPACE/codex-rs"
  # The release tag bumps the workspace version but leaves the local packages
  # in Cargo.lock at 0.0.0. No dependency resolution or upgrades.
  sed 's/^version = "0\.0\.0"$/version = "0.179.0"/' Cargo.lock > Cargo.lock.release
  mv Cargo.lock.release Cargo.lock
  # Expose the workspace's already locked analytics client to the audit binary.
  # No packages are added or updated.
  python3 - <<'PY'
from pathlib import Path
manifest, lock = Path("exec/Cargo.toml"), Path("Cargo.lock")
manifest.write_text(manifest.read_text().replace("[dependencies]\n",
    "[dependencies]\ncodex-backend-client = { workspace = true }\n", 1))
prefix, package = lock.read_text().split('name = "codex-exec"\n', 1)
lock.write_text(prefix + 'name = "codex-exec"\n' + package.replace(
    ' "codex-cloud-config",', ' "codex-backend-client",\n "codex-cloud-config",', 1))
PY
  mkdir -p exec/src/bin/connection
  cp "$here/connection/mod.rs" exec/src/bin/connection/
  cp "$here/octagon-cloud.rs" "$here/octagon-audit.rs" exec/src/bin/
  cargo build --locked --package codex-exec --bin octagon-cloud --bin octagon-audit
)
mkdir -p "$dest"
install -m 700 "$CARGO_TARGET_DIR/debug/octagon-cloud" "$dest/octagon-cloud"
install -m 700 "$CARGO_TARGET_DIR/debug/octagon-audit" "$dest/octagon-audit"
echo "Installed octagon-cloud and octagon-audit in $dest"
