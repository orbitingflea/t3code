#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SKILL_DIR/../../.." && pwd)"

MESSAGE_LINE_CRATE="$REPO_ROOT/packages/message-line/rattle"
ROLLOVER_CRATE="$SKILL_DIR/rattle/rollover"

NO_CACHE=0
RUN_RATTLE=1
RUN_GLUE=0
CHECK_SYNC=0
ONLY=""
CUSTOM_CRATE_DIR=""

usage() {
  cat <<'EOF'
Usage: verify.sh [options]

Verify T3 Code formal invariants (Rattle proofs) and optional boundary glue tests.

Options:
  --no-cache           Force fresh Rattle proof checking for target crates (no stale crate cache)
  --only <crate>       Run only one Rattle crate: message-line | rollover
  --crate-dir <path>   Run Rattle proof check against a specific Bazel crate directory
  --glue               Run lightweight boundary unit/integration tests (vp test run) only
  --all                Run both Rattle proofs and lightweight boundary tests
  --check-sync         Show git diff of covered runtime files since the recorded sync commit
  -h, --help           Show this help

Environment variables:
  RATTLE_MODULE_DIR    Path to local Rattle Bazel module (default: $HOME/rattle-tc/tc/rattle/rattle if present)
  RATTLE_DISK_CACHE    Optional Bazel disk cache directory (default: $HOME/rattle-tc/cache if present)
  BAZEL_BIN            Optional path to bazel binary (default: bazel in PATH or $HOME/rattle-tc/bin/bazel)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-cache)
      NO_CACHE=1
      shift
      ;;
    --only)
      [[ $# -ge 2 ]] || { echo "error: --only requires an argument" >&2; exit 2; }
      ONLY="$2"
      shift 2
      ;;
    --crate-dir)
      [[ $# -ge 2 ]] || { echo "error: --crate-dir requires a path" >&2; exit 2; }
      CUSTOM_CRATE_DIR="$2"
      shift 2
      ;;
    --glue)
      RUN_RATTLE=0
      RUN_GLUE=1
      shift
      ;;
    --all)
      RUN_RATTLE=1
      RUN_GLUE=1
      shift
      ;;
    --check-sync)
      CHECK_SYNC=1
      RUN_RATTLE=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

resolve_bazel() {
  if [[ -n "${BAZEL_BIN:-}" ]]; then
    echo "$BAZEL_BIN"
    return 0
  fi
  if command -v bazel >/dev/null 2>&1; then
    command -v bazel
    return 0
  fi
  if [[ -x "$HOME/rattle-tc/bin/bazel" ]]; then
    echo "$HOME/rattle-tc/bin/bazel"
    return 0
  fi
  echo "error: bazel not found. Install Bazel 9.3.1 or set BAZEL_BIN." >&2
  return 1
}

resolve_rattle_module_dir() {
  if [[ -n "${RATTLE_MODULE_DIR:-}" ]]; then
    if [[ ! -f "$RATTLE_MODULE_DIR/MODULE.bazel" ]]; then
      echo "error: RATTLE_MODULE_DIR does not contain MODULE.bazel: $RATTLE_MODULE_DIR" >&2
      return 1
    fi
    echo "$RATTLE_MODULE_DIR"
    return 0
  fi
  if [[ -f "$HOME/rattle-tc/tc/rattle/rattle/MODULE.bazel" ]]; then
    echo "$HOME/rattle-tc/tc/rattle/rattle"
    return 0
  fi
  echo ""
  return 0
}

resolve_disk_cache() {
  if [[ -n "${RATTLE_DISK_CACHE:-}" ]]; then
    echo "$RATTLE_DISK_CACHE"
    return 0
  fi
  if [[ -d "$HOME/rattle-tc/cache" ]]; then
    echo "$HOME/rattle-tc/cache"
    return 0
  fi
  echo ""
  return 0
}

_ACTIVE_BAZEL_BIN=""
_ACTIVE_WORK_DIR=""
_ACTIVE_OUT_BASE=""
_ACTIVE_TMP_ROOT=""
_ACTIVE_LOG_FILE=""

cleanup_active() {
  if [[ -n "$_ACTIVE_OUT_BASE" && -n "$_ACTIVE_WORK_DIR" && -d "$_ACTIVE_WORK_DIR" ]]; then
    (cd "$_ACTIVE_WORK_DIR" && "$_ACTIVE_BAZEL_BIN" --output_base="$_ACTIVE_OUT_BASE" shutdown >/dev/null 2>&1) || true
  elif [[ -n "$_ACTIVE_WORK_DIR" && -d "$_ACTIVE_WORK_DIR" && -n "$_ACTIVE_BAZEL_BIN" ]]; then
    (cd "$_ACTIVE_WORK_DIR" && "$_ACTIVE_BAZEL_BIN" shutdown >/dev/null 2>&1) || true
  fi
  if [[ -n "$_ACTIVE_TMP_ROOT" && -d "$_ACTIVE_TMP_ROOT" ]]; then
    chmod -R u+w "$_ACTIVE_TMP_ROOT" >/dev/null 2>&1 || true
    rm -rf "$_ACTIVE_TMP_ROOT"
  fi
  if [[ -n "$_ACTIVE_LOG_FILE" && -f "$_ACTIVE_LOG_FILE" ]]; then
    rm -f "$_ACTIVE_LOG_FILE"
  fi
  _ACTIVE_BAZEL_BIN=""
  _ACTIVE_WORK_DIR=""
  _ACTIVE_OUT_BASE=""
  _ACTIVE_TMP_ROOT=""
  _ACTIVE_LOG_FILE=""
}
trap cleanup_active EXIT INT TERM

run_rattle_crate() {
  local label="$1"
  local src_dir="$2"
  local bazel_bin="$3"
  local rattle_dir="$4"
  local disk_cache="$5"

  if [[ ! -f "$src_dir/MODULE.bazel" ]]; then
    echo "error: Rattle crate directory missing MODULE.bazel: $src_dir" >&2
    return 1
  fi

  local work_dir="$src_dir"
  local tmp_root=""
  local out_base=""
  local log_file=""

  log_file="$(mktemp /tmp/t3-verify-rattle-log.XXXXXX)"
  _ACTIVE_BAZEL_BIN="$bazel_bin"
  _ACTIVE_WORK_DIR="$work_dir"
  _ACTIVE_OUT_BASE=""
  _ACTIVE_TMP_ROOT=""
  _ACTIVE_LOG_FILE="$log_file"

  if [[ "$NO_CACHE" -eq 1 ]]; then
    tmp_root="$(mktemp -d /tmp/t3-verify-rattle.XXXXXX)"
    work_dir="$tmp_root/crate"
    out_base="$tmp_root/output_base"
    _ACTIVE_WORK_DIR="$work_dir"
    _ACTIVE_OUT_BASE="$out_base"
    _ACTIVE_TMP_ROOT="$tmp_root"
    mkdir -p "$work_dir" "$out_base"
    cp -a "$src_dir/." "$work_dir/"
    # Remove any accidental bazel-* symlinks copied from source
    rm -f "$work_dir"/bazel-* "$work_dir"/MODULE.bazel.lock
    local nonce
    nonce="fresh-verify-$(date -u +%Y%m%dT%H%M%SZ)-$$-$RANDOM"
    while IFS= read -r -d '' rt_file; do
      printf '\n// %s\n' "$nonce" >> "$rt_file"
    done < <(find "$work_dir" -type f -name '*.rt' -print0)
    while IFS= read -r -d '' antt_file; do
      printf '\n-- %s\n' "$nonce" >> "$antt_file"
    done < <(find "$work_dir" -type f -name '*.antt' -print0)
  fi

  local -a startup_args=()
  if [[ -n "$out_base" ]]; then
    startup_args+=("--output_base=$out_base")
  fi

  local -a build_args=(
    "--symlink_prefix=/"
    "--lockfile_mode=off"
  )
  if [[ -n "$rattle_dir" ]]; then
    build_args+=("--override_module=rattle=$rattle_dir")
  else
    echo "note: RATTLE_MODULE_DIR not set and default local checkout absent; Bazel will use MODULE.bazel git_override (requires network)." >&2
  fi
  if [[ -n "$disk_cache" ]]; then
    build_args+=("--disk_cache=$disk_cache")
  fi

  echo "=== [Rattle] Verifying $label ($src_dir) [no_cache=$NO_CACHE] ==="
  local status=0
  (
    cd "$work_dir"
    "$bazel_bin" "${startup_args[@]}" build "${build_args[@]}" //...
  ) >"$log_file" 2>&1 || status=$?

  if [[ "$status" -ne 0 ]]; then
    cat "$log_file" >&2
    cleanup_active
    echo "=== [Rattle] FAILED: $label (exit $status) ===" >&2
    return "$status"
  fi

  local proc_line
  proc_line="$(grep -E '^INFO: [0-9]+ processes:' "$log_file" | tail -n 1 || true)"
  local elapsed_line
  elapsed_line="$(grep -E '^INFO: Elapsed time:' "$log_file" | tail -n 1 || true)"
  cleanup_active
  echo "  ${elapsed_line:-INFO: Elapsed time: unknown}"
  echo "  ${proc_line:-INFO: processes summary unavailable}"

  if echo "$proc_line" | grep -qE 'processwrapper-sandbox|linux-sandbox'; then
    echo "  cache status: fresh prover actions executed (sandboxed)"
  elif echo "$proc_line" | grep -qE 'action cache hit|disk cache hit'; then
    echo "  cache status: CACHE HIT ONLY (re-run with --no-cache to prove target crate fresh)"
  else
    echo "  cache status: completed"
  fi
  echo "=== [Rattle] PASSED: $label ==="
}

run_sync_check() {
  local sync_sha
  sync_sha="$(sed -nE 's/^sync_commit:[[:space:]]*([0-9a-f]+).*$/\1/p' "$SKILL_DIR/SKILL.md" | head -n 1)"
  if [[ -z "$sync_sha" ]]; then
    echo "error: could not parse sync_commit from $SKILL_DIR/SKILL.md" >&2
    return 1
  fi
  echo "=== [Sync Check] Comparing $sync_sha..HEAD on covered files ==="
  (
    cd "$REPO_ROOT"
    git diff --stat "$sync_sha..HEAD" -- \
      apps/server/src/fork/launchHook/launchHookSessionProxy.ts \
      packages/message-line/rattle/line/src/lib.rt \
      packages/message-line/rattle/line/specs/Lib.antt \
      packages/message-line/rattle/line/proofs/Story.antt \
      packages/message-line/src/index.ts \
      apps/server/src/orchestration-v2/ProviderSessionManager.ts \
      apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.ts \
      apps/server/src/orchestration-v2/IdleCompaction.ts \
      apps/server/src/orchestration-v2/CheckpointCaptureService.ts \
      apps/server/src/orchestration-v2/CheckpointRollbackService.ts
  )
  local dirty
  dirty="$(cd "$REPO_ROOT" && git status --porcelain -- \
    apps/server/src/fork/launchHook/launchHookSessionProxy.ts \
    packages/message-line/ \
    apps/server/src/orchestration-v2/ProviderSessionManager.ts \
    apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.ts \
    apps/server/src/orchestration-v2/IdleCompaction.ts \
    apps/server/src/orchestration-v2/CheckpointCaptureService.ts \
    apps/server/src/orchestration-v2/CheckpointRollbackService.ts)"
  if [[ -n "$dirty" ]]; then
    echo "Uncommitted edits in covered files:"
    echo "$dirty"
  else
    echo "No uncommitted edits in covered files."
  fi
}

resolve_vp() {
  if [[ -n "${VP_BIN:-}" ]]; then
    echo "$VP_BIN"
    return 0
  fi
  if command -v vp >/dev/null 2>&1; then
    command -v vp
    return 0
  fi
  if [[ -x "$REPO_ROOT/node_modules/.bin/vp" ]]; then
    echo "$REPO_ROOT/node_modules/.bin/vp"
    return 0
  fi
  echo "error: vp not found. Run 'node scripts/setup-worktree.ts' or set VP_BIN." >&2
  return 1
}

run_glue_tests() {
  local vp_bin
  vp_bin="$(resolve_vp)"
  echo "=== [Glue] Running lightweight boundary invariant tests ==="
  (
    cd "$REPO_ROOT"
    "$vp_bin" test run \
      packages/message-line/src/index.test.ts \
      apps/server/src/fork/launchHook/launchHookSessionProxy.test.ts \
      apps/server/src/orchestration-v2/ProviderSessionManager.test.ts \
      apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.test.ts \
      apps/server/src/orchestration-v2/IdleCompaction.test.ts \
      apps/server/src/orchestration-v2/CheckpointCaptureService.test.ts \
      apps/server/src/orchestration-v2/CheckpointRollbackService.taskFolder.test.ts
  )
  echo "=== [Glue] PASSED ==="
}

if [[ "$CHECK_SYNC" -eq 1 ]]; then
  run_sync_check
fi

if [[ "$RUN_RATTLE" -eq 1 ]]; then
  BAZEL_RESOLVED="$(resolve_bazel)"
  RATTLE_DIR_RESOLVED="$(resolve_rattle_module_dir)"
  DISK_CACHE_RESOLVED="$(resolve_disk_cache)"

  if [[ -n "$CUSTOM_CRATE_DIR" ]]; then
    run_rattle_crate "custom" "$CUSTOM_CRATE_DIR" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
  elif [[ -n "$ONLY" ]]; then
    case "$ONLY" in
      message-line)
        run_rattle_crate "message-line" "$MESSAGE_LINE_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
        ;;
      rollover)
        run_rattle_crate "rollover" "$ROLLOVER_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
        ;;
      *)
        echo "error: unknown --only crate '$ONLY' (expected: message-line | rollover)" >&2
        exit 2
        ;;
    esac
  else
    run_rattle_crate "message-line" "$MESSAGE_LINE_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
    run_rattle_crate "rollover" "$ROLLOVER_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
  fi
fi

if [[ "$RUN_GLUE" -eq 1 ]]; then
  run_glue_tests
fi
