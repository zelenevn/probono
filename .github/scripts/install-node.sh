#!/usr/bin/env bash
# Install an exact Node.js version from nodejs.org, verified against the published SHASUMS256,
# and put it first on PATH for the following steps. Used because only zelenevn-owned actions
# are allowed in this repository (no actions/setup-node).
set -euo pipefail
version="${1:?usage: install-node.sh vMAJOR.MINOR.PATCH}"
file="node-${version}-linux-x64.tar.xz"
dir="$RUNNER_TEMP/node"
mkdir -p "$dir"
cd "$dir"
curl -fsSLO "https://nodejs.org/dist/${version}/${file}"
curl -fsSLO "https://nodejs.org/dist/${version}/SHASUMS256.txt"
grep " ${file}\$" SHASUMS256.txt | sha256sum -c -
tar -xJf "$file"
echo "$dir/node-${version}-linux-x64/bin" >> "$GITHUB_PATH"
"$dir/node-${version}-linux-x64/bin/node" --version
