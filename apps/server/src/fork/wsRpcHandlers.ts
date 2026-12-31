import {
  ANYTASK_WS_METHODS,
  type AnytaskGetBoardInput,
  type AnytaskReadTaskInput,
  type AnytaskSnapshot,
  type AnytaskSubscribeBoardInput,
} from "@t3tools/contracts/fork/anytaskDashboard";
import {
  type GetHostMonitorSnapshotInput,
  HOST_MONITOR_WS_METHODS,
} from "@t3tools/contracts/fork/hostMonitor";
import {
  type GetQuotaForecastBudgetsInput,
  type GetQuotaForecastHistoryInput,
  type GetQuotaGlobalResetsInput,
  QUOTA_FORECAST_WS_METHODS,
} from "@t3tools/contracts/fork/quotaForecast";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as AnytaskBoard from "./anytask/AnytaskBoard.ts";
import * as HostMonitor from "./hostMonitor/HostMonitorService.ts";
import * as QuotaForecast from "./quotaPool/QuotaForecastService.ts";
import * as SecretDelivery from "./secretDelivery/SecretDeliveryService.ts";
import * as SpokenCall from "./spokenCall/SpokenCallService.ts";
import * as TreeChat from "./treeChat/TreeChatService.ts";
import * as ChatVoiceTranscription from "./voiceTranscription/ChatVoiceTranscriptionService.ts";

/** Built once per server, so every connection shares the same fork services. */
export const makeForkWsRpcHandlers = Effect.gen(function* () {
  const anytaskBoard = yield* AnytaskBoard.orUnavailable;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const isAppOnScreen = Effect.map(backgroundPolicy.snapshot, ({ leases }) =>
    leases.some((lease) => lease.visible),
  );
  // One reader per board, however many clients follow it; a new subscriber wakes it for a fresh read.
  const shareLatest = Stream.share({ capacity: 1, strategy: "sliding", replay: 1 });
  const shareBoard = Effect.fn("AnytaskBoard.shareBoard")(function* (
    read: Effect.Effect<AnytaskSnapshot>,
    refreshInterval: Duration.Input,
  ) {
    const refresh = yield* Queue.dropping<void>(1);
    const shared = yield* shareLatest(
      AnytaskBoard.boardChanges(
        Queue.clear(refresh).pipe(Effect.andThen(read)),
        isAppOnScreen,
        refreshInterval,
        Effect.asVoid(Queue.take(refresh)),
      ),
    );
    return Stream.suspend(() => {
      Queue.offerUnsafe(refresh, undefined);
      return shared;
    });
  });
  const boards = yield* shareBoard(anytaskBoard.getBoard, "5 seconds");
  const threadRollups = yield* shareBoard(anytaskBoard.getThreadRollup(), "15 seconds");
  const hostMonitor = yield* HostMonitor.orUnavailable;
  const quotaForecast = yield* QuotaForecast.orUnavailable;
  return {
    [ANYTASK_WS_METHODS.getBoard]: (input: AnytaskGetBoardInput) =>
      input.rollupOnly
        ? anytaskBoard.getThreadRollup(input.knownRollupVersion)
        : anytaskBoard.getBoard,
    [ANYTASK_WS_METHODS.subscribeBoard]: (input: AnytaskSubscribeBoardInput) =>
      input.rollupOnly ? threadRollups : boards,
    [ANYTASK_WS_METHODS.readTask]: (input: AnytaskReadTaskInput) => anytaskBoard.readTask(input.id),
    [HOST_MONITOR_WS_METHODS.getSnapshot]: (input: GetHostMonitorSnapshotInput) =>
      hostMonitor.getSnapshot(input),
    [QUOTA_FORECAST_WS_METHODS.getHistory]: (input: GetQuotaForecastHistoryInput) =>
      quotaForecast.getHistory(input),
    [QUOTA_FORECAST_WS_METHODS.getBudgets]: (input: GetQuotaForecastBudgetsInput) =>
      quotaForecast.getBudgets(input),
    [QUOTA_FORECAST_WS_METHODS.getGlobalResets]: (input: GetQuotaGlobalResetsInput) =>
      quotaForecast.getGlobalResets(input),
    ...SpokenCall.makeSpokenCallWsRpcHandlers(yield* SpokenCall.orUnavailable),
    ...SecretDelivery.makeSecretDeliveryWsRpcHandlers(yield* SecretDelivery.orUnavailable),
    ...TreeChat.makeTreeChatWsRpcHandlers(yield* TreeChat.orUnavailable),
    ...ChatVoiceTranscription.makeVoiceTranscriptionWsRpcHandlers(
      yield* ChatVoiceTranscription.orUnavailable,
    ),
  };
});

export type ForkWsRpcHandlers = Effect.Success<typeof makeForkWsRpcHandlers>;
