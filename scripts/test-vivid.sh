#!/usr/bin/env bash
# Runs the vivid integration tests in a Linux container with the CEC (and,
# for hotplug, video) device nodes passed through. Works with podman or
# docker; on macOS the podman machine VM must have vivid loaded (see
# scripts/vivid-setup.sh and the README).
#
#   CEC_TEST_TV=/dev/cec0 CEC_TEST_PLAYBACK=/dev/cec1 \
#   CEC_TEST_VIDEO=/dev/video0 CEC_TEST_CONNECT=2 scripts/test-vivid.sh [node --test args...]
#
# The TypeScript is compiled on the host (npm run build:ts). In the
# container (rust:1), cargo builds the test binding (feature test-helpers)
# and Node.js runs test/vivid. Nothing is fetched from npm in the
# container: Node itself is downloaded once from nodejs.org (checksum
# verified) into a named volume.
#
# Optional: CONTAINER_ENGINE (podman), IMAGE (rust:1), PLATFORM (linux/arm64
# on arm64 hosts, linux/amd64 otherwise), NODE_MAJOR (24), CEC_TEST_CTRL
# (the is_connected_to control id, if not vivid's first HDMI input),
# SKIP_TS_BUILD=1 to use dist/ as it is, CONTAINER_ARGS (extra options for
# the engine, word-split, e.g. "-v $PWD/../cec-rs:/cec-rs" to build against
# a local cec-playback through a [patch.crates-io] path). Named volumes cec-node-cargo-registry,
# cec-node-target and cec-node-nodejs keep downloads and builds between runs.
set -euo pipefail

: "${CEC_TEST_TV:?set CEC_TEST_TV to the vivid HDMI input CEC node (the TV), e.g. /dev/cec0}"
: "${CEC_TEST_PLAYBACK:?set CEC_TEST_PLAYBACK to the vivid HDMI output CEC node, e.g. /dev/cec1}"

engine="${CONTAINER_ENGINE:-podman}"
image="${IMAGE:-rust:1}"
node_major="${NODE_MAJOR:-24}"
case "$(uname -m)" in
  arm64 | aarch64) platform="${PLATFORM:-linux/arm64}" ;;
  *) platform="${PLATFORM:-linux/amd64}" ;;
esac
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -z "${SKIP_TS_BUILD:-}" ]]; then
  (cd "$root" && npm run --silent build:ts)
fi

args=(--rm --platform "$platform" --security-opt label=disable
  --device "$CEC_TEST_TV" --device "$CEC_TEST_PLAYBACK"
  -e CEC_TEST_TV -e CEC_TEST_PLAYBACK -e CEC_TEST_REQUIRE
  -e NODE_MAJOR="$node_major"
  -v "$root:/src" -w /src
  -v cec-node-cargo-registry:/usr/local/cargo/registry
  -v cec-node-target:/target -e CARGO_TARGET_DIR=/target
  -v cec-node-nodejs:/opt/node)
if [[ -n "${CEC_TEST_VIDEO:-}" ]]; then
  : "${CEC_TEST_CONNECT:?set CEC_TEST_CONNECT with CEC_TEST_VIDEO}"
  args+=(--device "$CEC_TEST_VIDEO" -e CEC_TEST_VIDEO -e CEC_TEST_CONNECT)
fi
if [[ -n "${CEC_TEST_CTRL:-}" ]]; then
  args+=(-e CEC_TEST_CTRL)
fi
if [[ -n "${CONTAINER_ARGS:-}" ]]; then
  # shellcheck disable=SC2206
  args+=(${CONTAINER_ARGS})
fi

# shellcheck disable=SC2016
exec "$engine" run "${args[@]}" "$image" bash -euo pipefail -c '
  if [[ ! -x /opt/node/bin/node ]] || [[ "$(/opt/node/bin/node -v)" != "v$NODE_MAJOR."* ]]; then
    case "$(uname -m)" in aarch64) arch=arm64 ;; x86_64) arch=x64 ;; *) arch=$(uname -m) ;; esac
    base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
    cd /opt/node && rm -rf ./*
    curl -fsSL "$base/SHASUMS256.txt" -o SHASUMS256.txt
    tarball=$(grep -o "node-v[0-9.]*-linux-$arch.tar.xz" SHASUMS256.txt | head -1)
    curl -fsSLO "$base/$tarball"
    grep " $tarball\$" SHASUMS256.txt | sha256sum -c - >/dev/null
    tar -xJf "$tarball" --strip-components=1 && rm "$tarball"
    cd /src
  fi
  case "$(uname -m)" in aarch64) tag=linux-arm64-gnu ;; x86_64) tag=linux-x64-gnu ;; armv7l) tag=linux-arm-gnueabihf ;; esac
  cargo build --quiet --features test-helpers
  mkdir -p build/test
  cp /target/debug/libcec_playback_node.so "build/test/cec-playback.$tag.node"
  echo "node $(/opt/node/bin/node -v), test binding build/test/cec-playback.$tag.node"
  exec /opt/node/bin/node --test --test-concurrency=1 --test-reporter=spec "$@" test/vivid/*.test.mts
' bash "$@"
