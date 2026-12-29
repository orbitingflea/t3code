#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/lineWasm.generated.ts and steerWasm.generated.ts.
set -euo pipefail
package=$(realpath "$(dirname "$0")/..")
compile="$package/../../scripts/rattle/compile.sh"
"$compile" "$package" lineWasm \
  --with line=rattle/line/src/lib.rt --with next=rattle/next/src/lib.rt \
  --with steer=rattle/steer/src/lib.rt rattle/program/src/main.rt
"$compile" "$package" steerWasm --export-all rattle/steer/src/lib.rt
