#!/bin/bash
# Checks the proofs of ../rattle. x86-64 Linux only; needs Bazel, curl, tar, zstd, and git.
set -euo pipefail
cd "$(dirname "$0")/../rattle"
release=https://github.com/orbitingflea/rattle-toolchain/releases/download/rattle-3237c1496-wasm-4e50ba7
compiler_url=$release/rattle-compiler-3237c1496-x86_64-linux.tar.zst
compiler_sha256=e4248ab7a923afc3f33580f912369f1a35b975ba89413018639951cb0d99f968
checked_url=$release/rattle-checked-3237c1496-x86_64-linux.tar.zst
checked_sha256=3dddeac7b6a5274433ddf7e79bd86def1d09c1df9415e5579da17a01b29623a9
commit=$(sed -nE 's/^ *commit = "(.*)",$/\1/p' MODULE.bazel)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fetch() {
  curl -fsSL --retry 3 "$2" -o "$work/$1.archive"
  echo "$3  $work/$1.archive" | sha256sum -c --quiet
}
fetch compiler "$compiler_url" "$compiler_sha256"
fetch checked "$checked_url" "$checked_sha256"
upstream="$work/upstream"
mkdir -p "$upstream"
git -C "$upstream" init -q
git -C "$upstream" fetch -q --depth 1 https://github.com/anthropics/rattle.git "$commit"
git -C "$upstream" checkout -q FETCH_HEAD
mkdir -p "$work/compiler" "$upstream/rattle/build"
tar -xf "$work/compiler.archive" -C "$work/compiler"
cp "$(find "$work/compiler" -path '*/build/rattle')" "$upstream/rattle/build/rattle"
tar -xf "$work/checked.archive" -C "$upstream/rattle" build/checked
bazel build --define checked=take --override_module="rattle=$upstream/rattle" //...
