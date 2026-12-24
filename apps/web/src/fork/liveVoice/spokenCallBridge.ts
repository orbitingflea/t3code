import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SPOKEN_CALL_WS_METHODS,
  SpokenCallClientId,
  type SpokenCallInterruptReason,
  type SpokenCallPlaybackOutcome,
  type SpokenCallStreamEvent,
  type SpokenCallUtteranceId,
} from "@t3tools/contracts/fork/spokenCall";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { connectionAtomRuntime } from "../../connection/runtime";

const spokenCallSubscriptionAtom = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "fork:spoken-call:stream",
    tag: SPOKEN_CALL_WS_METHODS.subscribe,
    idleTtlMs: 0,
  },
);

const reportSpokenCallClientStateCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:spoken-call:report-client-state",
  tag: SPOKEN_CALL_WS_METHODS.reportClientState,
});

const reportSpokenCallPlaybackCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:spoken-call:report-playback",
  tag: SPOKEN_CALL_WS_METHODS.reportPlayback,
});

export interface SpokenCallBridge {
  readonly setUserSpeaking: (userSpeaking: boolean) => void;
  readonly reportPlayback: (input: {
    readonly utteranceId: SpokenCallUtteranceId;
    readonly outcome: SpokenCallPlaybackOutcome;
    readonly spokenSentenceCount: number;
    readonly interruptReason?: SpokenCallInterruptReason | undefined;
    readonly error?: string | undefined;
  }) => void;
  readonly dispose: () => void;
}

export function connectSpokenCallBridge(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onPlay: (event: Extract<SpokenCallStreamEvent, { readonly type: "play" }>) => void;
  readonly onCancel: (event: Extract<SpokenCallStreamEvent, { readonly type: "cancel" }>) => void;
}): SpokenCallBridge {
  const clientId = SpokenCallClientId.make(`call_${randomUUID()}`);
  const atom = spokenCallSubscriptionAtom({
    environmentId: input.environmentId,
    input: { threadId: input.threadId, clientId },
  });

  let disposed = false;
  let lastEvent: SpokenCallStreamEvent | null = null;
  let desiredUserSpeaking = false;
  let lastReportedUserSpeaking: boolean | null = null;

  const sendUserSpeaking = (userSpeaking: boolean, force = false) => {
    if (disposed) return;
    desiredUserSpeaking = userSpeaking;
    if (!force && lastReportedUserSpeaking === userSpeaking) return;
    lastReportedUserSpeaking = userSpeaking;
    void runAtomCommand(
      appAtomRegistry,
      reportSpokenCallClientStateCommand,
      {
        environmentId: input.environmentId,
        input: { threadId: input.threadId, clientId, userSpeaking },
      },
      { reportFailure: false },
    ).then((result) => {
      if (result._tag === "Failure" && lastReportedUserSpeaking === userSpeaking) {
        lastReportedUserSpeaking = null;
      }
    });
  };

  const unsubscribe = appAtomRegistry.subscribe(
    atom,
    (state) => {
      if (disposed) return;
      const value = AsyncResult.value(state);
      if (Option.isNone(value)) return;
      const event = value.value;
      if (event === lastEvent) return;
      lastEvent = event;
      if (event.type === "ready") {
        if (desiredUserSpeaking) {
          sendUserSpeaking(true, true);
        } else {
          lastReportedUserSpeaking = false;
        }
        return;
      }
      if (event.type === "play") {
        input.onPlay(event);
      } else if (event.type === "cancel") {
        input.onCancel(event);
      }
    },
    { immediate: true },
  );

  return {
    setUserSpeaking: (userSpeaking) => sendUserSpeaking(userSpeaking),
    reportPlayback: (report) => {
      void runAtomCommand(
        appAtomRegistry,
        reportSpokenCallPlaybackCommand,
        {
          environmentId: input.environmentId,
          input: {
            threadId: input.threadId,
            clientId,
            utteranceId: report.utteranceId,
            outcome: report.outcome,
            spokenSentenceCount: report.spokenSentenceCount,
            ...(report.interruptReason === undefined
              ? {}
              : { interruptReason: report.interruptReason }),
            ...(report.error === undefined ? {} : { error: report.error }),
          },
        },
        { reportFailure: false },
      );
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribe();
    },
  };
}
