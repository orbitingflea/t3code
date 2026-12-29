#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/settleScriptWasm.generated.ts.
package=$(realpath "$(dirname "$0")/..")
exec "$package/../../scripts/rattle/compile.sh" "$package" settleScriptWasm \
  --export-all rattle/settle/src/lib.rt
