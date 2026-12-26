#!/bin/bash
# Compiles ../rattle to WebAssembly and writes ../src/transcriptWasm.generated.ts.
package=$(realpath "$(dirname "$0")/..")
exec "$package/../../scripts/rattle/compile.sh" "$package" transcriptWasm \
  --export-all rattle/transcript/src/lib.rt
