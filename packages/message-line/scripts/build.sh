#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/lineWasm.generated.ts.
package=$(realpath "$(dirname "$0")/..")
exec "$package/../../scripts/rattle/compile.sh" "$package" lineWasm \
  --with line=rattle/line/src/lib.rt rattle/program/src/main.rt
