#!/bin/bash
# Checks the proofs of a package: scripts/rattle/prove.sh packages/<name>. Also needs Bazel and git.
set -euo pipefail
source "$(dirname "$0")/release.sh"
cd "$1/rattle"
fetch_compiler
fetch checked rattle-checked-3237c1496-x86_64-linux.tar.zst \
  3dddeac7b6a5274433ddf7e79bd86def1d09c1df9415e5579da17a01b29623a9
commit=$(sed -nE 's/^ *commit = "(.*)",$/\1/p' MODULE.bazel)
upstream="$work/upstream"
mkdir "$upstream"
git -C "$upstream" init -q
git -C "$upstream" fetch -q --depth 1 https://github.com/anthropics/rattle.git "$commit"
git -C "$upstream" checkout -q FETCH_HEAD
mkdir -p "$upstream/rattle/build"
cp "$compiler" "$upstream/rattle/build/rattle"
cp -r "$work/checked/build/checked" "$upstream/rattle/build/checked"
bazel build --define checked=take --override_module="rattle=$upstream/rattle" //...
