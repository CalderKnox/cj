#!/usr/bin/env bash

# Install the pinned open-ontologies binary used by the V&V `check/ontology`
# lane. The project publishes a single pinned asset for Linux x86_64; every
# other platform/architecture is rejected explicitly instead of silently
# skipping the ontology gate (the lane is fail-closed).
#
# Alternative install strategy for non-Linux-x86_64 hosts: download the
# matching platform asset from the same release (or build the tool), make it
# executable, and point `OPEN_ONTOLOGIES_BIN` or `check.ontology.binary` at it.
# Running the V&V lanes on ubuntu-latest (Linux x86_64) is the tested CI path.
#
# Usage (setup-environment action sets the pinned env values):
#   OPEN_ONTOLOGIES_VERSION=v2.1.0 \
#   OPEN_ONTOLOGIES_ASSET=open-ontologies-x86_64-unknown-linux-gnu \
#   OPEN_ONTOLOGIES_SHA256=<64-hex> \
#     bash .github/scripts/install-open-ontologies.sh

set -euo pipefail

: "${OPEN_ONTOLOGIES_VERSION:?OPEN_ONTOLOGIES_VERSION is required}"
: "${OPEN_ONTOLOGIES_ASSET:?OPEN_ONTOLOGIES_ASSET is required}"
: "${OPEN_ONTOLOGIES_SHA256:?OPEN_ONTOLOGIES_SHA256 is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

if [[ ! "${OPEN_ONTOLOGIES_VERSION}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::Invalid OPEN_ONTOLOGIES_VERSION: ${OPEN_ONTOLOGIES_VERSION}" >&2
  exit 1
fi

if [[ ! "${OPEN_ONTOLOGIES_SHA256}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "::error::Invalid OPEN_ONTOLOGIES_SHA256: expected 64 lowercase hex characters" >&2
  exit 1
fi

if [ "${OPEN_ONTOLOGIES_ASSET}" != "open-ontologies-x86_64-unknown-linux-gnu" ]; then
  echo "::error::Unsupported pinned open-ontologies asset: ${OPEN_ONTOLOGIES_ASSET}. The pinned release asset is open-ontologies-x86_64-unknown-linux-gnu; install a platform-matching asset manually and set OPEN_ONTOLOGIES_BIN." >&2
  exit 1
fi

platform="$(uname -s)"
arch="$(uname -m)"

if [ "${platform}" != "Linux" ] || [ "${arch}" != "x86_64" ]; then
  echo "::error::open-ontologies ${OPEN_ONTOLOGIES_VERSION} is pinned for Linux x86_64 (asset ${OPEN_ONTOLOGIES_ASSET}); detected ${platform}/${arch}. Install a platform-matching release asset manually and set OPEN_ONTOLOGIES_BIN (or check.ontology.binary), or run V&V on ubuntu-latest. check/ontology fails closed and is never skipped." >&2
  exit 1
fi

tmp="${RUNNER_TEMP}/open-ontologies"
rm -f -- "${tmp}"

curl -fsSL --retry 3 --retry-all-errors --retry-delay 2 \
  "https://github.com/fabio-rovai/open-ontologies/releases/download/${OPEN_ONTOLOGIES_VERSION}/${OPEN_ONTOLOGIES_ASSET}" \
  -o "${tmp}"

if ! printf '%s  %s\n' "${OPEN_ONTOLOGIES_SHA256}" "${tmp}" | sha256sum -c -; then
  echo "::error::open-ontologies checksum verification failed for ${OPEN_ONTOLOGIES_ASSET}" >&2
  rm -f -- "${tmp}"
  exit 1
fi

chmod +x "${tmp}"

install_dir="${OPEN_ONTOLOGIES_INSTALL_DIR:-/usr/local/bin}"
mkdir -p -- "${install_dir}"

if [ -w "${install_dir}" ]; then
  mv -- "${tmp}" "${install_dir}/open-ontologies"
else
  sudo mv -- "${tmp}" "${install_dir}/open-ontologies"
fi

PATH="${install_dir}:${PATH}" open-ontologies --help >/dev/null
