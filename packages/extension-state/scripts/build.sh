#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/extensionStateWasm.generated.ts.
package=$(realpath "$(dirname "$0")/..")
exec "$package/../../scripts/rattle/compile.sh" "$package" extensionStateWasm \
  --export-all rattle/state/src/lib.rt
