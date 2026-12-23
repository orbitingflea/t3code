#!/bin/bash
# Checks the proofs of ../rattle. Needs Bazel and the toolchain that rattleup installs.
set -euo pipefail
cd "$(dirname "$0")/../rattle"
commit=$(sed -nE 's/^ *commit = "(.*)",$/\1/p' MODULE.bazel)
upstream=$(mktemp -d)
trap 'rm -rf "$upstream"' EXIT
git -C "$upstream" init -q
git -C "$upstream" fetch -q --depth 1 https://github.com/anthropics/rattle.git "$commit"
git -C "$upstream" checkout -q FETCH_HEAD
rattle-bazel-setup "$upstream/rattle"
bazel build --define checked=take --override_module="rattle=$upstream/rattle" //...
