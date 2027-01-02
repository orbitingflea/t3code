---
name: verify-t3-invariants
description: Verify T3 Code formal invariants using Rattle proofs and targeted boundary tests. Use when editing `packages/message-line`, `packages/limit-recovery`, `apps/server/src/fork/launchHook/launchHookSessionProxy.ts` (rollover/generation state machine), or boundary invariant modules (`ProviderSessionManager`, `AntigravityAccountSwitchRecovery`, `IdleCompaction`, `CheckpointCaptureService`, `CheckpointRollbackService`), or when asked to prove or re-check T3 Code invariants.
---

# Verify T3 Code invariants

This skill verifies three stateful cores with Rattle (a Rust-like verifier whose contracts and trace theorems are checked in AnTT via Bazel) and wires targeted Vitest suites for lighter boundary invariants.

## Coverage and sync commit

sync_commit: 324cf73c73ac52b327a8e40de722fa70e57f521e

rollover_tree: 15c65941522d6cddcc43d7eab8e9ffa2660a4099

| Area                                               | Covered files and functions                                                                                                                                                                             | Verification layer                        | Artifact / command                                                                                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Message queue ordering (Core 1)                    | `packages/message-line/rattle` (`line/src/lib.rt`, `line/specs/Lib.antt`, `line/proofs/*.antt`, the same files of `next` and `steer`, `program/src/main.rt`, `program/proofs/Lib.antt`, `MODULE.bazel`) | Rattle proof over shipped WASM source     | `packages/message-line/rattle`                                                                                                                                |
| Launch-hook rollover & generation machine (Core 2) | `apps/server/src/fork/launchHook/launchHookSessionProxy.ts`                                                                                                                                             | Rattle state-machine model & trace proofs | `.agents/skills/verify-t3-invariants/rattle/rollover` (`src/lib.rt`, `specs/Lib.antt`, `proofs/Story.antt`)                                                   |
| Usage-limit recovery (Core 3)                      | `packages/limit-recovery/rattle` (`recovery/src/lib.rt`, `recovery/specs/Lib.antt`, `recovery/proofs/{Lib,Safety,Lifecycle}.antt`, `MODULE.bazel`)                                                      | Rattle proof over shipped WASM source     | `packages/limit-recovery/rattle`                                                                                                                              |
| Message-line WASM glue                             | `packages/message-line/src/index.ts`, `packages/message-line/src/{lineWasm,steerWasm}.generated.ts`                                                                                                     | Exhaustive boundary test (0–4 messages)   | `vp test run packages/message-line/src/index.test.ts`                                                                                                         |
| Limit-recovery WASM glue                           | `packages/limit-recovery/src/index.ts`, `packages/limit-recovery/src/limitRecoveryWasm.generated.ts`                                                                                                    | Exhaustive matrix & boundary test         | `vp test run packages/limit-recovery/src/index.test.ts`                                                                                                       |
| Launch-hook proxy runtime glue                     | `apps/server/src/fork/launchHook/launchHookSessionProxy.ts` (Effect fibers, safepoints, timers, event forwarding)                                                                                       | Targeted integration tests                | `vp test run apps/server/src/fork/launchHook/launchHookSessionProxy.test.ts`                                                                                  |
| Provider session release cleanup                   | `apps/server/src/orchestration-v2/ProviderSessionManager.ts`                                                                                                                                            | Targeted unit/integration tests           | `vp test run apps/server/src/orchestration-v2/ProviderSessionManager.test.ts`                                                                                 |
| Antigravity account-switch recovery                | `apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.ts`                                                                                                             | Targeted unit tests                       | `vp test run apps/server/src/fork/antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.test.ts`                                                  |
| Idle compaction eligibility                        | `apps/server/src/orchestration-v2/IdleCompaction.ts`                                                                                                                                                    | Targeted unit tests                       | `vp test run apps/server/src/orchestration-v2/IdleCompaction.test.ts`                                                                                         |
| Checkpoint capture & rollback                      | `apps/server/src/orchestration-v2/CheckpointCaptureService.ts`, `CheckpointRollbackService.ts`                                                                                                          | Targeted unit/integration tests           | `vp test run apps/server/src/orchestration-v2/CheckpointCaptureService.test.ts apps/server/src/orchestration-v2/CheckpointRollbackService.taskFolder.test.ts` |

The rollover model follows these locations in `launchHookSessionProxy.ts`.

- `MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN` L45, `step4ForGeneration` L386–394, `isRolloverSuppressingGeneration` L395–398, `emitSyntheticTerminal` L493–577, `canRolloverTurn` L579–589
- `startForwarder` L797–1075 [`provider_session.updated` L805–815, `turn === null` passthrough L837–840, `turn.terminal` L945–1034, stream exit L1040–1073]
- `tearDownCurrentInner` L1189–1199, `startRotation` L1201–1253
- `executeRotation` L1255–1697 [Step 1 L1334–1425, Step 2 L1427–1489, Step 3 L1491–1534, Step 4 L1536–1694]
- `Scope.addFinalizer` L1718–1733, `beginTurnTracking` / `maybeArmSafepointForNewTurn` / `runTurnStart` L1816–1881, `interruptTurn` L2082–2127

## Properties and user harm

### Core 1 — Message line (`packages/message-line/rattle`)

1. **Linearizability (`linearizable`).** Every sequence of queue steps matches a single plain queue acting one operation at a time. _User harm if broken:_ steers, queued prompts, and turn starts interleave inconsistently and diverge from what the UI shows.
2. **Exactly-once delivery (`exactly_once`).** Every sent message is either still waiting, delivered once, or removed once—never dropped and never delivered twice. _User harm if broken:_ a user's prompt vanishes silently or runs twice against the codebase.
3. **Send-now FIFO and priority (`now_in_order`, `later_in_order`, `now_goes_first`).** Messages sent "now" reach the agent in send order ahead of messages waiting for their own turn unless the user explicitly reorders or removes them. _User harm if broken:_ urgent steers get stuck behind queued follow-ups or arrive out of order.
4. **Own-turn messages move together (`exactly`, `together`, `keeps-order`, `once` in `next/proofs/Moves.antt`).** When a message moves to the next turn, every other waiting message that needs its own turn moves with it, whole, once and in order. _User harm if broken:_ a later skill or command runs before an earlier one.
5. **One place returns an unread steer (`returned_once` in `steer/proofs/Lib.antt`).** A steer that a stopped turn never read is sent again by exactly one of the mailbox, the run's end and the effect worker, and a steer that it read is never sent again. _User harm if broken:_ a child's question never reaches its parent, or a read message runs twice.
6. **Every steer settles, but not too early (`lands`, `answer_lands`, `waits` in `steer/proofs/Lib.antt`).** A steer stops blocking the line once its turn is over and its time to answer is up, whatever the provider did or did not answer; an answer settles it sooner, and until then the steer stays with its turn. _User harm if broken:_ one unanswered steer keeps every later message from being sent, or a message that the turn still takes is sent twice.
7. **An idle line drains (`first_message_starts`, `every_message_starts` in `line/proofs/Progress.antt`).** After a turn ends, the next start always gets the first message of a line that has one, and repeated starts get every message, in order. _User harm if broken:_ an idle thread shows waiting messages that never go out.

### Core 2 — Launch-hook rollover (`rattle/rollover` ↔ `launchHookSessionProxy.ts`)

1. **Generation-scoped suppression (`replacement_stopped_not_suppressed`).** During Step 4 of a rollover, `stopped` session events from the replacement generation are suppressed only after a replacement `usage_limit` is deferred, never merely because the outer phase is `swapping`. _User harm if broken:_ a crashed replacement session is silently swallowed and the UI shows a running turn that will never finish.
2. **Replacement stream-close liveness while turn is active (`replacement_stream_closed_no_hang`).** When the active replacement stream closes in Step 4 without a deferred `usage_limit`, abort or user stop, the proxy ends the outer stream and signals `stream_closed`. The model’s `step` records the intermediate signal and runs the awakened continuation through teardown to `idle` before returning. It needs no further input event. _User harm if broken:_ the turn hangs forever waiting on a dead replacement process.
3. **Step-4 `usage_limit` chaining (`step4_usage_limit_chains`, `step4_usage_limit_end_to_end`, `early_usage_limit_starts_rotation`).** An eligible `usage_limit` terminal starts rotation in `idle` even before `startTurn` finishes; during Step 4 on the replacement generation, it is deferred, suppresses that generation's `stopped`/stream-close noise, and chains directly to a new `swapping` cycle regardless of whether `startTurn`/`resumeTurn` succeeded, failed, or raced. _User harm if broken:_ hitting quota early or on the first replacement account fails the turn or leaks a stopped session instead of rotating to the next account.
4. **User-stop priority, clean Step-1 preservation, and timeout cleanup (`user_stop_beats_step4_usage_limit`, `user_stop_blocks_start_rotation`, `step1_clean_terminal_keeps_live_session`, `step1_clean_settlement_keeps_live_session`, `step1_timeout_tears_down_and_fails`).** Once the user requests Stop, no new rotation starts and no `usage_limit` is deferred. During `swapping` (Steps 2–4, including Step 4 with a pending `usage_limit`), user Stop aborts rollover, tears down, emits synthetic `interrupted`, and stops. During Step 1 (`interrupting`), a matching root terminal settles a pending interrupt as `completed` on completion, or as `user_interrupted` for any other terminal after Stop. Either clean outcome keeps the live session without rotating. On timeout or abort, rollover tears down, emits a terminal (`failed` on timeout, `interrupted` on abort), ends the proxy stream, and resets to `idle`. _User harm if broken:_ clicking Stop fails to halt account rotation and keeps spawning replacement sessions, tears down a healthy session that already settled cleanly, or leaves a timed-out interrupt stuck in `interrupting`.
5. **Rollover budget bound, Step-1 skip, and progress (`rollover_budget_bounded`, `step1_without_inner_turn_id_advances_to_step2`, `step4_exec_progress`).** Every reachable trace keeps `rolloverCount <= 3` (`MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN`), refuses further rotations (including chained Step-4 rotations) at 3, advances directly to Step 2 when a Step-1 deadline rollover has no inner turn ID yet and no settled interrupt, and strictly decreases `rollover_rank` on every active `executeRotation` step. _User harm if broken:_ repeated quota failures trap a turn in an endless rotation loop burning accounts, or a pre-turn-ID deadline stalls in Step 1.
6. **Single active generation, retire-before-swap, and active-turn terminal uniqueness (`single_active_generation`, `retire_before_swap`, `active_turn_terminal_at_most_once`).** `generation` is monotonic, `tearDownCurrentInner` clears the active generation and advances `generation` before Step 3 opens a replacement, stale-generation events are dropped, and at most one terminal is emitted while `activeTurn !== null`. _User harm if broken:_ two provider processes write to the same native thread concurrently or the proxy synthesizes duplicate terminal events for the active turn.

### Core 3 — Usage-limit recovery (`packages/limit-recovery/rattle`)

1. **Expired, invalid, or overdue failures never arm or dispatch (`expired_or_ineligible_skips`, `overdue_unarmed_never_arms` in `recovery/proofs/Safety.antt`).** Ineligible threads, invalid reset timestamps, already-expired reset windows (`reset_ms <= failed_at_ms`), and unarmed failures more than 24 hours past reset (`MaxOverdueArmMs`) always return `Skip`. _User harm if broken:_ a thread with a stale or missing reset timestamp loops on retries or unexpectedly resumes days later.
2. **Workflow-step protection (`workflow_step_never_auto_arms`, `legacy_workflow_step_rearms_not_dispatches`, `workflow_step_never_early_retries` in `recovery/proofs/Safety.antt`).** Workflow steps never auto-arm `auto_resume` without a refused-continuation carry-over, legacy armed workflow steps re-arm instead of dispatching until explicit user choice is known, and workflow steps never take early retries. _User harm if broken:_ an automated workflow step silently resumes without user consent or burns quota on early retries.
3. **Refused-continuation backoff and active-snooze respect (`refused_continuation_waits_for_reset`, `refused_continuation_never_early_retries`, `active_snooze_blocks_dispatch`, `next_thread_retry_respects_snooze`, `arm_snooze_requires_future_reset` in `recovery/proofs/Safety.antt`).** Refused continuations wait for `reset_ms` without early retries, active snoozes block dispatch and bound scheduled retry times, and arming snooze requires a future reset. _User harm if broken:_ a snoozed thread wakes early or a refused continuation hammers the provider before reset.
4. **Early-retry cap and reset boundary (`early_retry_strictly_before_reset`, `no_early_retry_at_or_after_reset`, `exhausted_attempt_waits_for_reset` in `recovery/proofs/Safety.antt`; `early_retries_capped_at_two`, `early_retry_failure_carries_auto_resume` in `recovery/proofs/Lifecycle.antt`).** Early retries fire strictly before `reset_ms` and are capped at two attempts (`EarlyRetryZero` at +2m, `EarlyRetryOne` at +28m) before falling back to `LimitResume` at `reset_ms`, while carrying `auto_resume` across early-retry failures. _User harm if broken:_ early retries loop without bound or drop auto-resume after a failed early attempt.
5. **Disabled auto-resume and arm-then-resume progress (`disabled_auto_resume_never_dispatches`, `disabled_auto_resume_schedules_nothing`, `eligible_armed_dispatches_at_reset`, `explicit_workflow_dispatches_at_reset` in `recovery/proofs/Safety.antt`; `arm_then_resume_at_reset`, `snooze_only_arm_never_dispatches` in `recovery/proofs/Lifecycle.antt`).** Snooze-only or disabled `auto_resume` threads never dispatch, while an eligible armed thread with `auto_resume = true`, resolved workflow status, and no active snooze always dispatches `LimitResume` once `reset_ms <= now_ms`. _User harm if broken:_ snooze-only threads resume unexpectedly, or eligible threads stay stuck after the quota resets.

## Run the check

```bash
# 1. Check committed and uncommitted changes in all covered runtime, WASM, and proof files since sync_commit
.agents/skills/verify-t3-invariants/scripts/verify.sh --check-sync

# 2. Run all three Rattle proofs fresh (fails if any target proof action hits cache; no unit tests)
.agents/skills/verify-t3-invariants/scripts/verify.sh --no-cache

# Run a single Rattle crate fresh
.agents/skills/verify-t3-invariants/scripts/verify.sh --only rollover --no-cache
.agents/skills/verify-t3-invariants/scripts/verify.sh --only message-line --no-cache
.agents/skills/verify-t3-invariants/scripts/verify.sh --only limit-recovery --no-cache

# 3. Run lightweight boundary glue tests (vp test run)
.agents/skills/verify-t3-invariants/scripts/verify.sh --glue

# Run all Rattle proofs and boundary glue tests
.agents/skills/verify-t3-invariants/scripts/verify.sh --no-cache --all
```

Environment setup:

- `RATTLE_MODULE_DIR` accepts an absolute path or a path relative to the caller. It defaults to `$HOME/rattle-tc/tc/rattle/rattle`. Use the `rattle/` directory from the revision pinned in each crate’s `MODULE.bazel`, with the compiler from `scripts/rattle/release.sh` installed at `build/rattle`. The runner checks the Git revision when available and uses GNU tar and `sha256sum` to check the compiler and proof inputs even for an extracted archive.
- `RATTLE_DISK_CACHE`: optional Bazel disk cache directory. Defaults to `$HOME/rattle-tc/cache` when present so `@rattle//library/*` does not rebuild from scratch.
- `BAZEL_BIN`: optional path to Bazel 9.3.1 (defaults to `bazel` in `PATH` or `$HOME/rattle-tc/bin/bazel`).
- `VP_BIN`: optional path to `vp` (defaults to `vp` in `PATH` or `node_modules/.bin/vp`).

`verify.sh` passes `--symlink_prefix=/ --lockfile_mode=off --execution_log_json_file=...`, shuts down Bazel on exit, inspects target-workspace proof actions (`//...` with mnemonic `RattleContracts`, `RattleTheorem`, `RattleTyping`, or `RattleVerdict`), and fails `--no-cache` if any target proof action hit cache. Cached passes alone are not fresh verification—use `--no-cache` before signing off.

## Cold-start workflow when editing covered code

1. Run `verify.sh --check-sync`. If no covered file appears in `git diff` or `git status`, no re-verification is needed.
2. **If you edited `launchHookSessionProxy.ts`:** Core 2 is a handwritten Rattle model of TypeScript code, so Rattle does **not** parse TypeScript directly. You **must** diff your TypeScript change against the corresponding function in `.agents/skills/verify-t3-invariants/rattle/rollover/src/lib.rt` first:
   - Mirror the exact TypeScript control flow, guards, and state updates into `rattle/rollover/src/lib.rt`.
   - Do **not** weaken `specs/Lib.antt` or `proofs/Story.antt` to make a broken change pass.
   - Run `verify.sh --only rollover --no-cache`.
3. **If you edited `packages/message-line/rattle/` or `packages/message-line/src/*Wasm.generated.ts`:** Run `verify.sh --only message-line --no-cache`, rebuild the WASM artifact with `packages/message-line/scripts/build.sh` if any `src/*.rt` file there changed, and then run `vp test run packages/message-line/src/index.test.ts`.
4. **If you edited `packages/limit-recovery/rattle/` or `packages/limit-recovery/src/limitRecoveryWasm.generated.ts`:** Run `verify.sh --only limit-recovery --no-cache`, rebuild the WASM artifact with `packages/limit-recovery/scripts/build.sh` if `rattle/recovery/src/lib.rt` changed, and then run `vp test run packages/limit-recovery/src/index.test.ts`.
5. Run `verify.sh --glue` (or the matching `vp test run` command from the Coverage table) to check runtime wiring and boundary invariants.

## Distinguishing a real bug from a modeling error

When `verify.sh` fails, read the failing goal name and `grind_qf` counterexample values printed by Rattle (translate field names straight back to `launchHookSessionProxy.ts`, `packages/message-line/rattle/line/src/lib.rt`, or `packages/limit-recovery/rattle/recovery/src/lib.rt`):

- **Real bug:** The counterexample state is reachable in the actual TypeScript or Rattle code (for example, `step4_expected_gen = 3`, `from_generation = 1`, `step4_usage_limit_deferred = false`, and `ForwardSessionStopped 3` returned `Suppressed`). Fix the runtime code (and mirror the fix in `lib.rt` for Core 2), then re-run `verify.sh --no-cache`.
- **Modeling error:** The counterexample relies on a state that cannot occur in the real code (for example, a missing invariant in `WellFormed` linking two fields that the code always updates together, or a mis-transcribed guard in `rattle/rollover/src/lib.rt`). Verify against the real TypeScript lines, tighten the invariant or fix the transcription in `lib.rt`, and re-run `verify.sh --no-cache`.
- **Never** add `unproved`, `proved = False`, or custom `axioms`, and never drop a clause from `specs/Lib.antt` or `proofs/Story.antt` unless the product requirement itself intentionally changed.

## Assumptions, bounds, and exclusions

### Outside assumptions (external providers and Effect runtime)

- The Step 4 wake-up abstracts the scheduling of `Effect.raceFirst` (lines 1628–1634). The runtime must schedule the signaled fiber and complete cancellation and teardown. Rattle checks the model’s response, while the proxy integration tests exercise the real race.
- Effect runs synchronous code between `yield*` points atomically on Node's single-threaded event loop, and `Deferred.doneUnsafe` (write-once) / `Semaphore.make(1)` honor their Effect semantics.
- Inner provider adapters emit at most one root `turn.terminal` per turn. After the first terminal clears `activeTurn`, `startForwarder` passes through any further same-generation events verbatim (`launchHookSessionProxy.ts:837-840`); the model reflects that passthrough (`ForwardedAfterTurnCleared`) rather than hiding it.
- Inner provider sessions emit events on their own `runtime.events` stream and close their scope when `closeScope` completes.
- `u64` generation counters stay below `MAX_GEN` (`u64::MAX - 15`) within a single session (the model guards overflow explicitly).

### Internal duties and observed proxy boundaries (outside the Rattle proof guarantee)

- **Code-to-model fidelity (Core 2):** `launchHookSessionProxy.ts` is TypeScript, not compiled from `rattle/rollover/src/lib.rt`. Keeping `lib.rt` faithful to `launchHookSessionProxy.ts` is an explicit maintenance duty verified by diff inspection and `launchHookSessionProxy.test.ts`.
- **Step-4 stream closure after a terminal already cleared `activeTurn`:** Because `step4ForGeneration` checks `turn !== null` (`launchHookSessionProxy.ts:390`), if a non-rollover terminal clears `activeTurn` while `continueEffect` is still pending and the replacement stream then closes, `startForwarder` ends the outer proxy stream without signaling `step4.signal`; `executeRotation` relies on `continueEffect` settling (or `abort`) before exiting via `if (turn.terminalEmitted) return false`. The model mirrors this exact behavior (`EffectOf ForwardStreamClosed` clause 5).
- **Unmodeled proxy mechanics:** The model starts after installation of the initial generation. Lease retries before installation, safepoint polling (`isSafepointReady`, streaming grace window, pending steers/runtime requests), `heldTerminalProviderTurnEvent` flushing, prompt replay vs continuation prompt text selection, `antigravity` proxy-407 filtering, and Effect fiber interruption timing are covered by `launchHookSessionProxy.test.ts`, not the Rattle rollover model.
- **Message-line WASM glue (Core 1):** `packages/message-line/src/index.ts` encodes/decodes ticket numbers across the WASM stdio boundary (`lineWasm.generated.ts`); `packages/message-line/src/index.test.ts` checks this glue exhaustively up to 4 messages.
- **Limit-recovery WASM glue (Core 3):** `packages/limit-recovery/src/index.ts` validates finite non-negative epoch milliseconds, clamps to `u64`, and maps string enums across the WASM boundary (`limitRecoveryWasm.generated.ts`); `packages/limit-recovery/src/index.test.ts` checks this glue against the mathematical specification across 2,592 flag/attempt/timing combinations. Server-side refill tracking, legacy request-chain attribution, and command construction (`apps/server/src/orchestration-v2/usageLimitRecovery.ts`, `apps/server/src/fork/usageLimitEarlyRetry.ts`) sit outside the Rattle proof.
- **Boundary modules:** `ProviderSessionManager`, `AntigravityAccountSwitchRecovery`, `IdleCompaction`, `CheckpointCaptureService`, and `CheckpointRollbackService` are verified by targeted Vitest suites, not Rattle proofs.

## Updating the verification and advancing `sync_commit`

The runtime, message-line, and limit-recovery baseline is a commit. The rollover baseline is the Git tree of the model directory, so a squash merge preserves it even when the proof and its baseline change together.

1. Run `.agents/skills/verify-t3-invariants/scripts/verify.sh --check-sync`. Inspect runtime, message-line, and limit-recovery changes against `sync_commit` and model changes with `git diff <rollover_tree> HEAD:.agents/skills/verify-t3-invariants/rattle/rollover`. Check staged and unstaged changes too.
2. Update the Rattle source/spec/proofs (or boundary tests) to match the current runtime code without weakening properties to hide bugs.
3. Confirm `verify.sh --no-cache` passes with fresh target proof actions, zero `unproved`, `proved = False`, or custom `axioms`, and `git status` shows no `bazel-*` symlinks or lockfile edits.
4. Confirm `verify.sh --glue` passes and every line citation in the coverage section and `rattle/rollover/src/lib.rt` matches `HEAD`.
5. Set `sync_commit` to the verified runtime commit. Stage the verified rollover files and set `rollover_tree` to the output of `git write-tree --prefix=.agents/skills/verify-t3-invariants/rattle/rollover/`. After committing, run `verify.sh --check-sync` again and confirm it lists no changes.

When upgrading Rattle, update the crate pins and `RATTLE_REVISION` together. Recompute `RATTLE_INPUTS_SHA256` with the pipeline in `check_rattle_module` from a clean checkout of the new pin with the release compiler verified by `fetch_compiler` in `scripts/rattle/release.sh`.

If your harness has the optional external `/maintain-formal-verification-skill` pstack skill installed (not bundled in this repository), you may use it to orchestrate multi-commit drift recovery; otherwise follow steps 1–5 above directly in any clean checkout.
