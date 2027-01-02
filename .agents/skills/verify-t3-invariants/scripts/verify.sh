#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SKILL_DIR/../../.." && pwd)"

MESSAGE_LINE_CRATE="$REPO_ROOT/packages/message-line/rattle"
LIMIT_RECOVERY_CRATE="$REPO_ROOT/packages/limit-recovery/rattle"
ROLLOVER_PATH=".agents/skills/verify-t3-invariants/rattle/rollover"
ROLLOVER_CRATE="$REPO_ROOT/$ROLLOVER_PATH"

NO_CACHE=0
RUN_RATTLE=1
RUN_GLUE=0
CHECK_SYNC=0
ONLY=""
CUSTOM_CRATE_DIR=""

COVERED_PATHS=(
  "apps/server/src/fork/launchHook/launchHookSessionProxy.ts"
  "packages/message-line/rattle"
  "packages/message-line/src/index.ts"
  "packages/message-line/src/lineWasm.generated.ts"
  "packages/message-line/src/steerWasm.generated.ts"
  "packages/limit-recovery/rattle"
  "packages/limit-recovery/src/index.ts"
  "packages/limit-recovery/src/limitRecoveryWasm.generated.ts"
  "apps/server/src/orchestration-v2/ProviderSessionManager.ts"
  "apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.ts"
  "apps/server/src/orchestration-v2/IdleCompaction.ts"
  "apps/server/src/orchestration-v2/CheckpointCaptureService.ts"
  "apps/server/src/orchestration-v2/CheckpointRollbackService.ts"
)

usage() {
  cat <<'EOF'
Usage: verify.sh [options]

Verify T3 Code formal invariants (Rattle proofs) and optional boundary glue tests.

Options:
  --no-cache           Force fresh Rattle proof checking for target crates (fails if any target proof hits cache)
  --only <crate>       Run only one Rattle crate: message-line | limit-recovery | rollover
  --crate-dir <path>   Run Rattle proof check against a specific Bazel crate directory
  --glue               Run lightweight boundary unit/integration tests (vp test run) only
  --all                Run both Rattle proofs and lightweight boundary tests
  --check-sync         Show committed and uncommitted changes in all covered runtime, WASM, and proof files since sync_commit
  -h, --help           Show this help

Environment variables:
  RATTLE_MODULE_DIR    Path to local Rattle Bazel module (default: $HOME/rattle-tc/tc/rattle/rattle if present)
  RATTLE_DISK_CACHE    Optional Bazel disk cache directory (default: $HOME/rattle-tc/cache if present)
  BAZEL_BIN            Optional path to bazel binary (default: bazel in PATH or $HOME/rattle-tc/bin/bazel)
  VP_BIN               Optional path to vp binary (default: vp in PATH or node_modules/.bin/vp)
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
  local dir=""
  if [[ -n "${RATTLE_MODULE_DIR:-}" ]]; then
    dir="$RATTLE_MODULE_DIR"
  elif [[ -f "$HOME/rattle-tc/tc/rattle/rattle/MODULE.bazel" ]]; then
    dir="$HOME/rattle-tc/tc/rattle/rattle"
  else
    echo "error: RATTLE_MODULE_DIR is not set and default checkout (\$HOME/rattle-tc/tc/rattle/rattle) was not found." >&2
    echo "Provide a Rattle module directory containing MODULE.bazel and the prebuilt compiler at build/rattle" >&2
    echo "from the release pinned in scripts/rattle/release.sh." >&2
    return 1
  fi
  if [[ ! -f "$dir/MODULE.bazel" ]]; then
    echo "error: RATTLE_MODULE_DIR does not contain MODULE.bazel: $dir" >&2
    return 1
  fi
  if [[ ! -x "$dir/build/rattle" ]]; then
    echo "error: RATTLE_MODULE_DIR is missing the prebuilt compiler binary: $dir/build/rattle" >&2
    echo "A source-only Rattle checkout fails with missing input '@@rattle+//:build/rattle'." >&2
    echo "Install the compiler pinned in scripts/rattle/release.sh at $dir/build/rattle." >&2
    return 1
  fi
  (CDPATH= cd -P -- "$dir" && pwd -P)
}

RATTLE_REVISION=3237c1496bb7566637d2bacf51c67d8c984d4e56
RATTLE_INPUTS_SHA256=457b3973262f067a98eca7eb5e9ef71ac35359cba80f259e98c638c242d79127

check_rattle_module() {
  local dir="$1" revision digest
  if [[ -e "$dir/../.git" || -e "$dir/.git" ]]; then
    revision="$(git -C "$dir" rev-parse HEAD)"
    if [[ "$revision" != "$RATTLE_REVISION" ]]; then
      echo "error: Rattle checkout is $revision, expected $RATTLE_REVISION" >&2
      return 1
    fi
  fi
  digest="$(cd "$dir" && LC_ALL=C tar --sort=name --mtime=@0 --owner=0 --group=0 --mode=0644 \
    --hard-dereference -chf - MODULE.bazel REPO.bazel BUILD.bazel bazel library logic antt build/rattle | sha256sum)"
  if [[ "${digest%% *}" != "$RATTLE_INPUTS_SHA256" ]]; then
    echo "error: Rattle proof inputs or compiler do not match $RATTLE_REVISION" >&2
    return 1
  fi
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
_ACTIVE_EXEC_LOG=""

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
  if [[ -n "$_ACTIVE_EXEC_LOG" && -f "$_ACTIVE_EXEC_LOG" ]]; then
    rm -f "$_ACTIVE_EXEC_LOG"
  fi
  _ACTIVE_BAZEL_BIN=""
  _ACTIVE_WORK_DIR=""
  _ACTIVE_OUT_BASE=""
  _ACTIVE_TMP_ROOT=""
  _ACTIVE_LOG_FILE=""
  _ACTIVE_EXEC_LOG=""
}
trap cleanup_active EXIT INT TERM

# Inspects Bazel's --execution_log_json_file for target-workspace Rattle proof actions ONLY
# (mnemonic in RattleContracts/RattleTheorem/RattleTyping/RattleVerdict and targetLabel starting with //).
report_target_proof_cache_status() {
  local exec_log="$1"
  local require_fresh="$2"
  python3 - "$exec_log" "$require_fresh" <<'PY'
import json
import sys

exec_log_path = sys.argv[1]
require_fresh = sys.argv[2] == "1"
proof_mnemonics = {"RattleContracts", "RattleTheorem", "RattleTyping", "RattleVerdict"}

with open(exec_log_path, "r", encoding="utf-8") as fh:
    content = fh.read()

dec = json.JSONDecoder()
idx = 0
fresh_actions = []
cached_actions = []

while idx < len(content):
    while idx < len(content) and content[idx].isspace():
        idx += 1
    if idx >= len(content):
        break
    obj, idx = dec.raw_decode(content, idx)
    lbl = obj.get("targetLabel", "")
    mn = obj.get("mnemonic", "")
    if not lbl.startswith("//") or mn not in proof_mnemonics:
        continue
    cache_hit = bool(obj.get("cacheHit", False))
    runner = obj.get("runner", "")
    if cache_hit or "cache" in runner.lower():
        cached_actions.append((lbl, mn, runner or "cache"))
    else:
        fresh_actions.append((lbl, mn, runner or "local"))

total = len(fresh_actions) + len(cached_actions)
if total == 0:
    print("  target proof actions (//...): 0 fresh, all served from Bazel action cache (CACHE HIT ONLY)")
    if require_fresh:
        print("error: --no-cache requested, but zero target proof actions executed fresh.", file=sys.stderr)
        sys.exit(1)
elif cached_actions:
    print(f"  target proof actions (//...): {len(fresh_actions)} fresh, {len(cached_actions)} cached (CACHE HIT OCCURRED)")
    if require_fresh:
        for lbl, mn, runner in cached_actions:
            print(f"error: --no-cache target proof action hit cache: {lbl} {mn} ({runner})", file=sys.stderr)
        sys.exit(1)
else:
    print(f"  target proof actions (//...): {len(fresh_actions)} fresh, 0 cached (all target proofs executed fresh)")
PY
}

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

  local pin
  pin="$(sed -nE 's/^ *commit = "([0-9a-f]{40})",$/\1/p' "$src_dir/MODULE.bazel")"
  if [[ "$pin" != "$RATTLE_REVISION" ]]; then
    echo "error: expected Rattle pin $RATTLE_REVISION in $src_dir/MODULE.bazel" >&2
    return 1
  fi

  local work_dir="$src_dir"
  local tmp_root=""
  local out_base=""
  local log_file=""
  local exec_log=""

  log_file="$(mktemp /tmp/t3-verify-rattle-log.XXXXXX)"
  exec_log="$(mktemp /tmp/t3-verify-rattle-exec.XXXXXX)"
  _ACTIVE_BAZEL_BIN="$bazel_bin"
  _ACTIVE_WORK_DIR="$work_dir"
  _ACTIVE_OUT_BASE=""
  _ACTIVE_TMP_ROOT=""
  _ACTIVE_LOG_FILE="$log_file"
  _ACTIVE_EXEC_LOG="$exec_log"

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
    # Inject a unique crate_env nonce into target rattle_library/rattle_binary rules so EVERY
    # workspace proof action (RattleContracts, RattleTheorem, RattleTyping, RattleVerdict) runs
    # fresh without altering .rt/.antt source text or invalidating @rattle//library/*.
    python3 - "$work_dir" "$nonce" <<'PY'
import os
import re
import sys

work_dir, nonce = sys.argv[1], sys.argv[2]
for root, _, files in os.walk(work_dir):
    for name in files:
        if name != "BUILD.bazel":
            continue
        path = os.path.join(root, name)
        with open(path, "r", encoding="utf-8") as fh:
            text = fh.read()
        if "crate_env" in text:
            updated = re.sub(
                r"(crate_env\s*=\s*\{)",
                rf'\1"T3_VERIFY_NONCE": "{nonce}", ',
                text,
            )
        else:
            updated = re.sub(
                r"(rattle_(?:library|binary)\s*\()",
                rf'\1\n    crate_env = {{"T3_VERIFY_NONCE": "{nonce}"}},',
                text,
            )
        if updated != text:
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(updated)
PY
  fi

  local -a startup_args=()
  if [[ -n "$out_base" ]]; then
    startup_args+=("--output_base=$out_base")
  fi

  local -a build_args=(
    "--symlink_prefix=/"
    "--lockfile_mode=off"
    "--execution_log_json_file=$exec_log"
    "--override_module=rattle=$rattle_dir"
  )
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
  echo "  ${elapsed_line:-INFO: Elapsed time: unknown}"
  echo "  ${proc_line:-INFO: processes summary unavailable}"

  local cache_rc=0
  report_target_proof_cache_status "$exec_log" "$NO_CACHE" || cache_rc=$?
  cleanup_active
  if [[ "$cache_rc" -ne 0 ]]; then
    echo "=== [Rattle] FAILED: $label (cache verification failed) ===" >&2
    return "$cache_rc"
  fi
  echo "=== [Rattle] PASSED: $label ==="
}

run_sync_check() {
  local sync_sha rollover_tree
  sync_sha="$(sed -nE 's/^sync_commit:[[:space:]]*([0-9a-f]+).*$/\1/p' "$SKILL_DIR/SKILL.md" | head -n 1)"
  rollover_tree="$(sed -nE 's/^rollover_tree:[[:space:]]*([0-9a-f]+)$/\1/p' "$SKILL_DIR/SKILL.md")"
  if [[ -z "$sync_sha" || -z "$rollover_tree" ]]; then
    echo "error: could not parse sync_commit or rollover_tree from $SKILL_DIR/SKILL.md" >&2
    return 1
  fi
  echo "=== [Sync Check] Comparing $sync_sha..HEAD on covered files ==="
  (
    cd "$REPO_ROOT"
    git diff --stat "$sync_sha..HEAD" -- "${COVERED_PATHS[@]}"
    git diff --stat "$rollover_tree" "HEAD:$ROLLOVER_PATH"
  )
  local dirty
  dirty="$(cd "$REPO_ROOT" && git status --porcelain -- "${COVERED_PATHS[@]}" "$ROLLOVER_PATH")"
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
      packages/limit-recovery/src/index.test.ts \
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
  check_rattle_module "$RATTLE_DIR_RESOLVED"
  DISK_CACHE_RESOLVED="$(resolve_disk_cache)"

  if [[ -n "$CUSTOM_CRATE_DIR" ]]; then
    run_rattle_crate "custom" "$CUSTOM_CRATE_DIR" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
  elif [[ -n "$ONLY" ]]; then
    case "$ONLY" in
      message-line)
        run_rattle_crate "message-line" "$MESSAGE_LINE_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
        ;;
      limit-recovery)
        run_rattle_crate "limit-recovery" "$LIMIT_RECOVERY_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
        ;;
      rollover)
        run_rattle_crate "rollover" "$ROLLOVER_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
        ;;
      *)
        echo "error: unknown --only crate '$ONLY' (expected: message-line | limit-recovery | rollover)" >&2
        exit 2
        ;;
    esac
  else
    run_rattle_crate "message-line" "$MESSAGE_LINE_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
    run_rattle_crate "limit-recovery" "$LIMIT_RECOVERY_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
    run_rattle_crate "rollover" "$ROLLOVER_CRATE" "$BAZEL_RESOLVED" "$RATTLE_DIR_RESOLVED" "$DISK_CACHE_RESOLVED"
  fi
fi

if [[ "$RUN_GLUE" -eq 1 ]]; then
  run_glue_tests
fi
