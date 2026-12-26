# The pinned public Rattle toolchain. `prove.sh` and `compile.sh` source this file. It gives them a
# temporary directory `$work` and unpacks release archives into it. x86-64 Linux only; needs curl,
# tar, and zstd.
release=https://github.com/orbitingflea/rattle-toolchain/releases/download/rattle-3237c1496-wasm-4e50ba7
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fetch() {
  mkdir "$work/$1"
  curl -fsSL --retry 3 "$release/$2" -o "$work/$1.archive"
  echo "$3  $work/$1.archive" | sha256sum -c --quiet
  tar -xf "$work/$1.archive" -C "$work/$1"
}
fetch_compiler() {
  fetch compiler rattle-compiler-3237c1496-x86_64-linux.tar.zst \
    e4248ab7a923afc3f33580f912369f1a35b975ba89413018639951cb0d99f968
  compiler=$(find "$work/compiler" -path '*/build/rattle')
}
