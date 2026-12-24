import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { HIDDEN_THREAD_TAG } from "@t3tools/contracts/fork/sidebarHidden";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { ThreadSettlementUnsupportedError } from "../../hooks/useThreadActions";
import { readEnvironmentServerConfigLoaded, readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import {
  threadTriagePermitted,
  useOrchestrationCommand,
} from "../../state/use-orchestration-command";
import { useUiStateStore } from "../../uiStateStore";
import { SIDEBAR_HIDDEN_COPY } from "../forkCopy";

function loadShowThreadUndoNotice() {
  return import("../../hooks/showThreadUndoNotice");
}

function useSidebarHiddenActions() {
  const markThreadVisited = useUiStateStore((store) => store.markThreadVisited);
  const setThreadTagMutation = useOrchestrationCommand(
    threadEnvironment.setTag,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const pinThreadMutation = useOrchestrationCommand(threadEnvironment.pin, {
    reportFailure: false,
  });
  const reorderActiveThreadMutation = useOrchestrationCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const snoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.snooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const unsnoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsnooze,
    { reportFailure: false },
    threadTriagePermitted,
  );

  const unhideThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    return setThreadTagMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, tag: HIDDEN_THREAD_TAG, tagged: false },
    });
  };

  const runHideUndoPlan = (target: ScopedThreadRef, plan: ThreadUndo.ThreadUndoPlan) => {
    let cancelledOnDevice = false;
    return ThreadUndo.executeThreadUndo(
      plan,
      async (step) => {
        if (
          cancelledOnDevice &&
          !ThreadUndo.restoresAfterDeviceCancel(step, readThreadShell(target))
        ) {
          return AsyncResult.success(undefined);
        }
        switch (step.action) {
          case "unsettle": {
            const result = await unhideThread(target);
            cancelledOnDevice =
              result._tag === "Success" && ThreadUndo.cancelledOnDevice(result.value);
            return result;
          }
          case "unsnooze":
            return unsnoozeThreadMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, reason: "user" },
            });
          case "pin":
            return pinThreadMutation({
              environmentId: target.environmentId,
              input: {
                threadId: target.threadId,
                ...(step.orderKey == null ? {} : { orderKey: step.orderKey }),
              },
            });
          case "reorderActive":
            return reorderActiveThreadMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, orderKey: step.orderKey },
            });
          case "snooze":
            return snoozeThreadMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, snoozedUntil: step.snoozedUntil },
            });
        }
      },
      (result) => result._tag === "Success",
    );
  };

  const hideThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const thread = readThreadShell(target);
    const nowIso = new Date().toISOString();
    const wokeAt = thread ? threadWokeAt(thread, { now: nowIso }) : null;
    const undoPlan = ThreadUndo.planThreadUndo("settle", thread ?? undefined);
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    const action = ThreadUndo.begin("settle", scopedThreadKey(target));
    const result = await setThreadTagMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, tag: HIDDEN_THREAD_TAG, tagged: true },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(target), wokeAt);
    }
    const { showThreadUndoNotice } = await loadShowThreadUndoNotice();
    showThreadUndoNotice({
      action: "Settled",
      claim: action,
      undo: () => runHideUndoPlan(target, undoPlan),
      failureTitle: SIDEBAR_HIDDEN_COPY.failedToUndoHide,
    });
    return result;
  };

  return { hideThread, unhideThread };
}

export function useSidebarHiddenTriage(input: {
  readonly hiddenShelfEnabled: boolean;
  readonly settleThread: (target: ScopedThreadRef) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly unsettleThread: (
    target: ScopedThreadRef,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly failedToSettleTitle: string;
  readonly failedToUnsettleTitle: string;
}) {
  const { hideThread, unhideThread } = useSidebarHiddenActions();
  return {
    parkThread: (target: ScopedThreadRef): Promise<AtomCommandResult<unknown, unknown>> =>
      input.hiddenShelfEnabled ? hideThread(target) : input.settleThread(target),
    unparkThread: (target: ScopedThreadRef): Promise<AtomCommandResult<unknown, unknown>> =>
      input.hiddenShelfEnabled ? unhideThread(target) : input.unsettleThread(target),
    failedToParkTitle: input.hiddenShelfEnabled
      ? SIDEBAR_HIDDEN_COPY.failedToHide
      : input.failedToSettleTitle,
    failedToUnparkTitle: input.hiddenShelfEnabled
      ? SIDEBAR_HIDDEN_COPY.failedToUnhide
      : input.failedToUnsettleTitle,
  };
}
