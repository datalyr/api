#!/usr/bin/env bash
# Usage: .github/release-check.sh v1.2.3
# Stops a release whose tag, package version, changelog and commit do not belong together.
set -euo pipefail
TAG="${1:?tag missing}"
VERSION="$(node -p "require('./package.json').version")"
fail() { echo "::error::$1"; exit 1; }

[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "The tag is '$TAG'. It must look like v1.2.3."
[ "$TAG" = "v$VERSION" ] || fail "The tag is $TAG, but package.json says $VERSION."
[ "$(node -p "require('./package-lock.json').version")" = "$VERSION" ] || fail "package-lock.json has another version than package.json."
grep -qF "## [$VERSION] - " CHANGELOG.md || fail "CHANGELOG.md has no dated entry for $VERSION."
git merge-base --is-ancestor HEAD origin/main || fail "The tagged commit is not on main."
echo "$TAG can be released."
