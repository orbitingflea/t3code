#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/graphWasm.generated.ts and seqWasm.generated.ts.
set -euo pipefail
package=$(realpath "$(dirname "$0")/..")
compile="$package/../../scripts/rattle/compile.sh"
"$compile" "$package" graphWasm \
  --with graph=rattle/graph/src/lib.rt rattle/program/src/main.rt
"$compile" "$package" seqWasm --export-all rattle/seq/src/lib.rt
