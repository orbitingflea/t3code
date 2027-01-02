#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/limitRecoveryWasm.generated.ts.
package=$(realpath "$(dirname "$0")/..")
exec "$package/../../scripts/rattle/compile.sh" "$package" limitRecoveryWasm \
  --export-all rattle/recovery/src/lib.rt
