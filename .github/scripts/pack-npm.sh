#!/usr/bin/env bash
# Inputs are the two attested files downloaded by publish.yml, not a CD build.
set -euo pipefail

release="$RUNNER_TEMP/release"
archive="cj-$VERSION.tgz"
sha=$(shasum -a 256 "$release/$archive" | cut -d ' ' -f1)
jq -e --arg repo "$GITHUB_REPOSITORY" --arg commit "$COMMIT" --arg version "$VERSION" \
  --arg name "$archive" --arg sha "$sha" '
    .schemaVersion == 1 and .artifactMode == "release-rebuild" and .publishable == true and
    .repository == $repo and .commit == $commit and .tag == ("v" + $version) and
    .ref == ("refs/tags/v" + $version) and .package == {name:"cj",version:$version} and
    .tarball.name == $name and .tarball.sha256 == $sha
  ' "$release/artifact-manifest.json" >/dev/null

stage=$(mktemp -d "$RUNNER_TEMP/cj-scope.XXXXXXXX")
tar -xzf "$release/$archive" -C "$stage"
package="$stage/package"
jq -e --arg version "$VERSION" '
  .name == "cj" and .version == $version and .bin.cj == "./dist/cli.js" and
  .publishConfig == null and .scripts == null
' "$package/package.json" >/dev/null

# Preserve the executable and public API. Only npm metadata and its examples differ.
npm pkg set 'name=@calderknox/cj' --prefix "$package"
sed -E -e "s|https://github\\.com/CalderKnox/cj/releases/download/v[0-9.]+/cj-[0-9.]+\\.tgz|@calderknox/cj@$VERSION|g" \
  -e 's|from "cj"|from "@calderknox/cj"|g' "$package/README.md" > "$stage/README.md"
mv "$stage/README.md" "$package/README.md"

out="$RUNNER_TEMP/npm"
mkdir "$out"
npm pack "$package" --ignore-scripts --pack-destination "$out"
scoped="$out/calderknox-cj-$VERSION.tgz"
check=$(mktemp -d "$RUNNER_TEMP/cj-check.XXXXXXXX")
tar -xzf "$scoped" -C "$check"
diff -qr "$package/dist" "$check/package/dist"
jq -e --arg version "$VERSION" '.name == "@calderknox/cj" and .version == $version' "$check/package/package.json" >/dev/null
integrity=$(openssl dgst -sha512 -binary "$scoped" | openssl base64 -A)
echo "integrity=sha512-$integrity" >> "$GITHUB_OUTPUT"
