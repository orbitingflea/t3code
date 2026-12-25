import {
  ANYTASK_WS_METHODS,
  type AnytaskGetBoardInput,
  type AnytaskReadTaskInput,
} from "@t3tools/contracts/fork/anytaskDashboard";
import {
  type GetHostMonitorSnapshotInput,
  HOST_MONITOR_WS_METHODS,
} from "@t3tools/contracts/fork/hostMonitor";
import {
  type GetQuotaForecastBudgetsInput,
  type GetQuotaForecastHistoryInput,
  QUOTA_FORECAST_WS_METHODS,
} from "@t3tools/contracts/fork/quotaForecast";
import * as Effect from "effect/Effect";

import * as AnytaskBoard from "./anytask/AnytaskBoard.ts";
import * as HostMonitor from "./hostMonitor/HostMonitorService.ts";
import * as QuotaForecast from "./quotaPool/QuotaForecastService.ts";
import * as SpokenCall from "./spokenCall/SpokenCallService.ts";
import * as TreeChat from "./treeChat/TreeChatService.ts";
import * as ChatVoiceTranscription from "./voiceTranscription/ChatVoiceTranscriptionService.ts";

/** Built once per server, so every connection shares the same fork services. */
export const makeForkWsRpcHandlers = Effect.gen(function* () {
  const anytaskBoard = yield* AnytaskBoard.orUnavailable;
  const hostMonitor = yield* HostMonitor.orUnavailable;
  const quotaForecast = yield* QuotaForecast.orUnavailable;
  return {
    [ANYTASK_WS_METHODS.getBoard]: (input: AnytaskGetBoardInput) =>
      input.rollupOnly
        ? anytaskBoard.getThreadRollup(input.knownRollupVersion)
        : anytaskBoard.getBoard,
    [ANYTASK_WS_METHODS.readTask]: (input: AnytaskReadTaskInput) => anytaskBoard.readTask(input.id),
    [HOST_MONITOR_WS_METHODS.getSnapshot]: (input: GetHostMonitorSnapshotInput) =>
      hostMonitor.getSnapshot(input),
    [QUOTA_FORECAST_WS_METHODS.getHistory]: (input: GetQuotaForecastHistoryInput) =>
      quotaForecast.getHistory(input),
    [QUOTA_FORECAST_WS_METHODS.getBudgets]: (input: GetQuotaForecastBudgetsInput) =>
      quotaForecast.getBudgets(input),
    ...SpokenCall.makeSpokenCallWsRpcHandlers(yield* SpokenCall.orUnavailable),
    ...TreeChat.makeTreeChatWsRpcHandlers(yield* TreeChat.orUnavailable),
    ...ChatVoiceTranscription.makeVoiceTranscriptionWsRpcHandlers(
      yield* ChatVoiceTranscription.orUnavailable,
    ),
  };
});

export type ForkWsRpcHandlers = Effect.Success<typeof makeForkWsRpcHandlers>;
