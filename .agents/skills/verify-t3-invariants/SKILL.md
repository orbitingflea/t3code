---
name: verify-t3-invariants
description: Verify T3 Code formal invariants using Rattle proofs and targeted boundary tests. Use when editing `packages/message-line`, `apps/server/src/fork/launchHook/launchHookSessionProxy.ts` (rollover/generation state machine), or boundary invariant modules (`ProviderSessionManager`, `AntigravityAccountSwitchRecovery`, `IdleCompaction`, `CheckpointCaptureService`, `CheckpointRollbackService`), or when asked to prove or re-check T3 Code invariants.
---

# Verify T3 Code invariants

This skill verifies two stateful cores with Rattle (a Rust-like verifier whose contracts and trace theorems are checked in AnTT via Bazel) and wires targeted Vitest suites for lighter boundary invariants.

## Coverage and sync commit

sync_commit: f24dffa9388d408bf81b5afb50e64336a41ddf17

| Area                                               | Covered files and functions                                                                                                                                                                                                                                                                                                                                                                                          | Verification layer                               | Artifact / command                                                                                                                                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Message queue ordering (Core 1)                    | `packages/message-line/rattle/line/src/lib.rt` (`new_line`, `step`, `send_now`, `send_later`, `promote`, `remove`, `move_to`, `steer`, `start`, `accepted`, `refused`, `read`, `ended`)                                                                                                                                                                                                                              | Rattle proof over shipped WASM source            | `packages/message-line/rattle` (`line/specs/Lib.antt`, `line/proofs/Story.antt`)                                                                              |
| Launch-hook rollover & generation machine (Core 2) | `apps/server/src/fork/launchHook/launchHookSessionProxy.ts` (`MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN` L45, `step4ForGeneration` L439–445, `isRolloverSuppressingGeneration` L446–450, `emitSyntheticTerminal` L537–611, `startForwarder` L798–808 / L945–1046, `tearDownCurrentInner` L1244–1253, `startRotation` L1255–1297, `executeRotation` L1299–1668, `Scope.addFinalizer` L1682–1695, `interruptTurn` L1995–2026) | Rattle 1-to-1 state-machine model & trace proofs | `.agents/skills/verify-t3-invariants/rattle/rollover` (`src/lib.rt`, `specs/Lib.antt`, `proofs/Story.antt`)                                                   |
| Message-line WASM glue                             | `packages/message-line/src/index.ts` (`step`, `run`)                                                                                                                                                                                                                                                                                                                                                                 | Exhaustive boundary test (0–4 messages)          | `vp test run packages/message-line/src/index.test.ts`                                                                                                         |
| Launch-hook proxy runtime glue                     | `apps/server/src/fork/launchHook/launchHookSessionProxy.ts` (Effect fibers, safepoints, timers, event forwarding)                                                                                                                                                                                                                                                                                                    | Targeted integration tests                       | `vp test run apps/server/src/fork/launchHook/launchHookSessionProxy.test.ts`                                                                                  |
| Provider session release cleanup                   | `apps/server/src/orchestration-v2/ProviderSessionManager.ts`                                                                                                                                                                                                                                                                                                                                                         | Targeted unit/integration tests                  | `vp test run apps/server/src/orchestration-v2/ProviderSessionManager.test.ts`                                                                                 |
| Antigravity account-switch recovery                | `apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.ts`                                                                                                                                                                                                                                                                                                                          | Targeted unit tests                              | `vp test run apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.test.ts`                                                  |
| Idle compaction eligibility                        | `apps/server/src/orchestration-v2/IdleCompaction.ts`                                                                                                                                                                                                                                                                                                                                                                 | Targeted unit tests                              | `vp test run apps/server/src/orchestration-v2/IdleCompaction.test.ts`                                                                                         |
| Checkpoint capture & rollback                      | `apps/server/src/orchestration-v2/CheckpointCaptureService.ts`, `CheckpointRollbackService.ts`                                                                                                                                                                                                                                                                                                                       | Targeted unit/integration tests                  | `vp test run apps/server/src/orchestration-v2/CheckpointCaptureService.test.ts apps/server/src/orchestration-v2/CheckpointRollbackService.taskFolder.test.ts` |

## Properties and user harm

### Core 1 — Message line (`packages/message-line/rattle`)

1. **Linearizability (`linearizable`).** Every sequence of queue steps matches a single plain queue acting one operation at a time. _User harm if broken:_ steers, queued prompts, and turn starts interleave inconsistently and diverge from what the UI shows.
2. **Exactly-once delivery (`exactly_once`).** Every sent message is either still waiting, delivered once, or removed once—never dropped and never delivered twice. _User harm if broken:_ a user's prompt vanishes silently or runs twice against the codebase.
3. **Send-now FIFO and priority (`now_in_order`, `later_in_order`, `now_goes_first`).** Messages sent "now" reach the agent in send order ahead of messages waiting for their own turn unless the user explicitly reorders or removes them. _User harm if broken:_ urgent steers get stuck behind queued follow-ups or arrive out of order.

### Core 2 — Launch-hook rollover (`rattle/rollover` ↔ `launchHookSessionProxy.ts`)

1. **Generation-scoped suppression (`replacement_stopped_not_suppressed`).** During Step 4 of a rollover, `stopped` session events from the replacement generation are suppressed only after a replacement `usage_limit` is deferred, never merely because the outer phase is `swapping`. _User harm if broken:_ a crashed replacement session is silently swallowed and the UI shows a running turn that will never finish.
2. **Replacement stream-close liveness (`replacement_stream_closed_no_hang`).** If the replacement generation's event stream closes during Step 4 without a deferred `usage_limit`, the proxy ends the outer stream and signals `stream_closed` so `executeRotation` tears down and exits to `idle`. _User harm if broken:_ the turn hangs forever waiting on a dead replacement process.
3. **Step-4 `usage_limit` chaining (`step4_usage_limit_chains`, `step4_usage_limit_end_to_end`).** If the replacement generation hits an eligible `usage_limit` during Step 4, the forwarder defers it, suppresses that generation's `stopped`/stream-close noise, and `executeRotation` chains directly to a new `swapping` cycle from the replacement generation regardless of whether `startTurn`/`resumeTurn` succeeded, failed, or raced. _User harm if broken:_ hitting quota on the first replacement account fails the turn or leaks a stopped session instead of rotating to the next account.
4. **User-stop priority (`user_stop_beats_step4_usage_limit`, `user_stop_blocks_start_rotation`).** Once the user requests Stop, no new rotation starts, no `usage_limit` is deferred, and every in-flight rollover stage (including Step 4 with a pending `usage_limit`) aborts, tears down, emits an `interrupted` terminal, and stops. _User harm if broken:_ clicking Stop fails to halt account rotation and keeps spawning new provider sessions behind the user's back.
5. **Rollover budget bound (`rollover_budget_bounded`, `step4_exec_progress`).** Every reachable trace keeps `rolloverCount <= 3` (`MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN`), refuses further rotations (including chained Step-4 rotations) at 3, and strictly decreases `rollover_rank` on each active `executeRotation` step. _User harm if broken:_ repeated quota failures trap a turn in an endless rotation loop burning accounts.
6. **Single active generation, retire-before-swap, and at-most-once terminal (`single_active_generation`, `retire_before_swap`, `terminal_at_most_once`).** `generation` is monotonic, `tearDownCurrentInner` clears the active generation and advances `generation` before Step 3 opens a replacement, stale-generation events are dropped, and at most one terminal event is emitted per turn. _User harm if broken:_ two provider processes write to the same native thread concurrently or emit duplicate terminal events that corrupt thread state.

## Run the check

```bash
# 1. Check whether covered runtime files changed since sync_commit
.agents/skills/verify-t3-invariants/scripts/verify.sh --check-sync

# 2. Run both Rattle proofs fresh (no stale crate cache; no unit tests)
.agents/skills/verify-t3-invariants/scripts/verify.sh --no-cache

# Run a single Rattle crate fresh
.agents/skills/verify-t3-invariants/scripts/verify.sh --only rollover --no-cache
.agents/skills/verify-t3-invariants/scripts/verify.sh --only message-line --no-cache

# 3. Run lightweight boundary glue tests (vp test run)
.agents/skills/verify-t3-invariants/scripts/verify.sh --glue

# Run both Rattle proofs and boundary glue tests
.agents/skills/verify-t3-invariants/scripts/verify.sh --no-cache --all
```

Environment setup:

- `RATTLE_MODULE_DIR`: path to a local Rattle Bazel module checkout (`MODULE.bazel` inside `rattle/`). Defaults automatically to `$HOME/rattle-tc/tc/rattle/rattle` when present; otherwise Bazel falls back to `MODULE.bazel`'s `git_override`.
- `RATTLE_DISK_CACHE`: optional Bazel disk cache directory. Defaults to `$HOME/rattle-tc/cache` when present so `@rattle//library/*` does not rebuild from scratch.
- `BAZEL_BIN`: optional path to Bazel 9.3.1 (defaults to `bazel` in `PATH` or `$HOME/rattle-tc/bin/bazel`).

`verify.sh` passes `--symlink_prefix=/ --lockfile_mode=off`, shuts down Bazel on exit, prints Bazel's process summary line, and reports whether target proof actions ran fresh in a sandbox or hit cache. Cached passes alone are not fresh verification—use `--no-cache` before signing off.

## Cold-start workflow when editing covered code

1. Run `verify.sh --check-sync`. If no covered file appears in `git diff` or `git status`, no re-verification is needed.
2. **If you edited `launchHookSessionProxy.ts`:** Core 2 is a 1-to-1 Rattle model of TypeScript code, so Rattle does **not** parse TypeScript directly. You **must** diff your TypeScript change against the corresponding function in `.agents/skills/verify-t3-invariants/rattle/rollover/src/lib.rt` first:
   - Mirror the exact TypeScript control flow, guards, and state updates into `rattle/rollover/src/lib.rt`.
   - Do **not** weaken `specs/Lib.antt` or `proofs/Story.antt` to make a broken change pass.
   - Run `verify.sh --only rollover --no-cache`.
3. **If you edited `packages/message-line/rattle/`:** Run `verify.sh --only message-line --no-cache`, then rebuild the WASM artifact if `src/lib.rt` changed (`packages/message-line/scripts/build.sh`) and run `vp test run packages/message-line/src/index.test.ts`.
4. Run `verify.sh --glue` (or the matching `vp test run` command from the Coverage table) to check runtime wiring and boundary invariants.

## Distinguishing a real bug from a modeling error

When `verify.sh` fails, read the failing goal name and `grind_qf` counterexample values printed by Rattle (translate field names straight back to `launchHookSessionProxy.ts` or `packages/message-line/rattle/line/src/lib.rt`):

- **Real bug:** The counterexample state is reachable in the actual TypeScript or Rattle code (for example, `step4_expected_gen = 3`, `from_generation = 1`, `step4_usage_limit_deferred = false`, and `ForwardSessionStopped 3` returned `Suppressed`). Fix the runtime code (and mirror the fix in `lib.rt` for Core 2), then re-run `verify.sh --no-cache`.
- **Modeling error:** The counterexample relies on a state that cannot occur in the real code (for example, a missing invariant in `WellFormed` linking two fields that the code always updates together, or a mis-transcribed guard in `rattle/rollover/src/lib.rt`). Verify against the real TypeScript lines, tighten the invariant or fix the transcription in `lib.rt`, and re-run `verify.sh --no-cache`.
- **Never** add `unproved`, `proved = False`, or custom `axioms`, and never drop a clause from `specs/Lib.antt` or `proofs/Story.antt` unless the product requirement itself intentionally changed.

## Assumptions, bounds, and exclusions

### Outside assumptions (external providers and Effect runtime)

- Effect runs synchronous code between `yield*` points atomically on Node's single-threaded event loop, and `Deferred.doneUnsafe` / `Semaphore.make(1)` honor their Effect semantics.
- Inner provider sessions emit events on their own `runtime.events` stream and close their scope when `closeScope` completes.
- `u64` generation counters stay below `MAX_GEN` (`u64::MAX - 15`) within a single session (the model guards overflow explicitly).

### Internal duties (our own code outside the Rattle proof boundary)

- **Code-to-model fidelity (Core 2):** `launchHookSessionProxy.ts` is TypeScript, not compiled from `rattle/rollover/src/lib.rt`. Keeping `lib.rt` faithful to `launchHookSessionProxy.ts` is an explicit maintenance duty verified by diff inspection and `launchHookSessionProxy.test.ts`.
- **Unmodeled proxy mechanics:** Safepoint polling (`isSafepointReady`, streaming grace window, pending steers/runtime requests), `heldTerminalProviderTurnEvent` flushing, prompt replay vs continuation prompt text selection, `antigravity` proxy-407 filtering, and Effect fiber interruption timing are covered by `launchHookSessionProxy.test.ts`, not the Rattle rollover model.
- **Message-line WASM glue (Core 1):** `packages/message-line/src/index.ts` encodes/decodes ticket numbers across the WASM stdio boundary; `packages/message-line/src/index.test.ts` checks this glue exhaustively up to 4 messages.
- **Boundary modules:** `ProviderSessionManager`, `AntigravityAccountSwitchRecovery`, `IdleCompaction`, `CheckpointCaptureService`, and `CheckpointRollbackService` are verified by targeted Vitest suites, not Rattle proofs.

## Updating the verification and advancing `sync_commit`

When an intentional change alters covered code:

1. Update the Rattle source/spec/proofs (or boundary tests) to match the new behavior.
2. Confirm `bazel build` passes via `verify.sh --no-cache` with zero `unproved`, `proved = False`, or custom `axioms`, and confirm `git status` shows no `bazel-*` symlinks or lockfile edits.
3. Confirm every line citation in the Coverage table and `rattle/rollover/src/lib.rt` still matches the runtime source.
4. Update `sync_commit` at the top of this file to the commit SHA where fidelity was re-confirmed.

If covered code has drifted across multiple commits without re-verification, run `/maintain-formal-verification-skill` to bring the models, proofs, and `sync_commit` back into alignment.
