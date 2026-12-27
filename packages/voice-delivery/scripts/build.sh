#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/voiceWasm.generated.ts.
package=$(realpath "$(dirname "$0")/..")
exec "$package/../../scripts/rattle/compile.sh" "$package" voiceWasm \
  --export-all rattle/voice/src/lib.rt
