import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SPOKEN_CALL_WS_METHODS,
  SpokenCallClientId,
  type SpokenCallInterruptReason,
  type SpokenCallPlaybackOutcome,
  type SpokenCallStreamEvent,
  type SpokenCallUtteranceId,
} from "@t3tools/contracts/fork/spokenCall";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/index.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "../state/runtime.ts";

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

const sessionLost = Stream.unwrap(
  Effect.map(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
    SubscriptionRef.changes(supervisor.session),
  ),
).pipe(
  Stream.filter(Option.isNone),
  Stream.map(() => ({ type: "session_lost" }) as const),
);

/** Connects this device to a thread's spoken replies, over the client's own connection runtime. */
export function createSpokenCallBridge<R, ER>(options: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly randomUUID: () => string;
}) {
  const subscriptionAtom = createEnvironmentRpcSubscriptionAtomFamily(options.runtime, {
    label: "fork:spoken-call:stream",
    tag: SPOKEN_CALL_WS_METHODS.subscribe,
    idleTtlMs: 0,
    transform: (stream) => Stream.merge(stream, sessionLost),
  });
  const reportClientStateCommand = createEnvironmentRpcCommand(options.runtime, {
    label: "fork:spoken-call:report-client-state",
    tag: SPOKEN_CALL_WS_METHODS.reportClientState,
  });
  const reportPlaybackCommand = createEnvironmentRpcCommand(options.runtime, {
    label: "fork:spoken-call:report-playback",
    tag: SPOKEN_CALL_WS_METHODS.reportPlayback,
  });

  return function connectSpokenCallBridge(input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly onPlay: (event: Extract<SpokenCallStreamEvent, { readonly type: "play" }>) => void;
    readonly onCancel: (event: Extract<SpokenCallStreamEvent, { readonly type: "cancel" }>) => void;
  }): SpokenCallBridge {
    const clientId = SpokenCallClientId.make(`call_${options.randomUUID()}`);
    const atom = subscriptionAtom({
      environmentId: input.environmentId,
      input: { threadId: input.threadId, clientId },
    });

    let disposed = false;
    let lastEvent: SpokenCallStreamEvent | { readonly type: "session_lost" } | null = null;
    let desiredUserSpeaking = false;
    let lastReportedUserSpeaking: boolean | null = null;

    const sendUserSpeaking = (userSpeaking: boolean, force = false) => {
      if (disposed) return;
      desiredUserSpeaking = userSpeaking;
      if (!force && lastReportedUserSpeaking === userSpeaking) return;
      lastReportedUserSpeaking = userSpeaking;
      void runAtomCommand(
        options.registry,
        reportClientStateCommand,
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

    const unsubscribe = options.registry.subscribe(
      atom,
      (state) => {
        if (disposed) return;
        const value = AsyncResult.value(state);
        if (Option.isNone(value)) return;
        const event = value.value;
        if (event === lastEvent) return;
        const previous = lastEvent;
        lastEvent = event;
        // The server ends a reply with its subscription, and "ready" opens a new one.
        if (
          previous?.type === "play" &&
          (event.type === "session_lost" || event.type === "ready")
        ) {
          input.onCancel({ type: "cancel", utteranceId: previous.utteranceId });
        }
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
          options.registry,
          reportPlaybackCommand,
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
  };
}
