import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as RpcMessage from "effect/rpc/RpcMessage";

import * as AcpError from "../errors.ts";

export interface OutgoingIdleTracker {
  readonly pendingClientRequestCounts: ReadonlyMap<string, number>;
  readonly pendingAgentRequestCounts: ReadonlyMap<string, number>;
}

export interface TrackedOutgoingWriterState {
  readonly outstandingAcknowledgements: ReadonlySet<Deferred.Deferred<void, AcpError.AcpError>>;
  readonly idleTracker: OutgoingIdleTracker;
  readonly intentionalEnd: boolean;
  readonly terminalError?: AcpError.AcpError;
}

interface OutgoingWriteAdmission {
  readonly acknowledgement: Deferred.Deferred<void, AcpError.AcpError> | undefined;
  readonly clientRequestKey: string | undefined;
  readonly agentResponseKey: string | undefined;
  readonly decrementedAgent: boolean;
}

export const emptyOutgoingIdleTracker: OutgoingIdleTracker = {
  pendingClientRequestCounts: new Map(),
  pendingAgentRequestCounts: new Map(),
};

const NOOP_ADMISSION: OutgoingWriteAdmission = {
  acknowledgement: undefined,
  clientRequestKey: undefined,
  agentResponseKey: undefined,
  decrementedAgent: false,
};

const updateRequestCount = (
  counts: ReadonlyMap<string, number>,
  key: string,
  delta: 1 | -1,
): ReadonlyMap<string, number> => {
  const nextCount = (counts.get(key) ?? 0) + delta;
  if (delta < 0 && !counts.has(key)) return counts;
  const next = new Map(counts);
  if (nextCount <= 0) next.delete(key);
  else next.set(key, nextCount);
  return next;
};

export const admitOutgoingWrite = <S extends TrackedOutgoingWriterState>(
  state: S,
  message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
  acknowledgement: Deferred.Deferred<void, AcpError.AcpError> | undefined,
  requestIdentity: (requestId: AcpError.AcpRequestId) => string,
): readonly [readonly [AcpError.AcpError | undefined, OutgoingWriteAdmission], S] => {
  if (state.terminalError !== undefined) {
    return [[state.terminalError, NOOP_ADMISSION], state] as const;
  }
  if (state.intentionalEnd) {
    return [
      [
        new AcpError.AcpTransportError({
          detail: "The ACP output queue was closed before accepting a message",
          cause: "Output queue closed",
        }),
        NOOP_ADMISSION,
      ],
      state,
    ] as const;
  }
  const clientRequestKey =
    message._tag === "Request" && message.id !== "" ? requestIdentity(message.id) : undefined;
  const agentResponseKey = message._tag === "Exit" ? requestIdentity(message.requestId) : undefined;
  const decrementedAgent =
    agentResponseKey !== undefined &&
    state.idleTracker.pendingAgentRequestCounts.has(agentResponseKey);
  const admission: OutgoingWriteAdmission = {
    acknowledgement,
    clientRequestKey,
    agentResponseKey,
    decrementedAgent,
  };
  if (acknowledgement === undefined && clientRequestKey === undefined && !decrementedAgent) {
    return [[undefined, admission], state] as const;
  }
  return [
    [undefined, admission],
    {
      ...state,
      outstandingAcknowledgements:
        acknowledgement === undefined
          ? state.outstandingAcknowledgements
          : new Set(state.outstandingAcknowledgements).add(acknowledgement),
      idleTracker: {
        pendingClientRequestCounts:
          clientRequestKey === undefined
            ? state.idleTracker.pendingClientRequestCounts
            : updateRequestCount(state.idleTracker.pendingClientRequestCounts, clientRequestKey, 1),
        pendingAgentRequestCounts: decrementedAgent
          ? updateRequestCount(state.idleTracker.pendingAgentRequestCounts, agentResponseKey, -1)
          : state.idleTracker.pendingAgentRequestCounts,
      },
    },
  ] as const;
};

export const rollbackOutgoingWrite = <S extends TrackedOutgoingWriterState>(
  state: S,
  admission: OutgoingWriteAdmission,
): S => {
  const { acknowledgement, clientRequestKey, agentResponseKey, decrementedAgent } = admission;
  const updatedAcknowledgements =
    acknowledgement === undefined
      ? state.outstandingAcknowledgements
      : (() => {
          const next = new Set(state.outstandingAcknowledgements);
          next.delete(acknowledgement);
          return next;
        })();
  return {
    ...state,
    outstandingAcknowledgements: updatedAcknowledgements,
    idleTracker: {
      pendingClientRequestCounts:
        clientRequestKey === undefined
          ? state.idleTracker.pendingClientRequestCounts
          : updateRequestCount(state.idleTracker.pendingClientRequestCounts, clientRequestKey, -1),
      pendingAgentRequestCounts:
        decrementedAgent && agentResponseKey !== undefined
          ? updateRequestCount(state.idleTracker.pendingAgentRequestCounts, agentResponseKey, 1)
          : state.idleTracker.pendingAgentRequestCounts,
    },
  };
};

export const rollbackOutgoingWriteEffect = <S extends TrackedOutgoingWriterState>(
  stateRef: Ref.Ref<S>,
  admission: OutgoingWriteAdmission,
  error: AcpError.AcpError,
): Effect.Effect<void> =>
  admission.acknowledgement === undefined &&
  admission.clientRequestKey === undefined &&
  !admission.decrementedAgent
    ? Effect.void
    : Ref.update(stateRef, (state) => rollbackOutgoingWrite(state, admission)).pipe(
        Effect.andThen(
          admission.acknowledgement === undefined
            ? Effect.void
            : Deferred.fail(admission.acknowledgement, error).pipe(Effect.asVoid),
        ),
      );

export const recordIncomingAgentRequest = <S extends TrackedOutgoingWriterState>(
  state: S,
  requestKey: string,
): S => ({
  ...state,
  idleTracker: {
    ...state.idleTracker,
    pendingAgentRequestCounts: updateRequestCount(
      state.idleTracker.pendingAgentRequestCounts,
      requestKey,
      1,
    ),
  },
});

export const recordClientRequestResponse = <S extends TrackedOutgoingWriterState>(
  state: S,
  requestKey: string,
): S => ({
  ...state,
  idleTracker: {
    ...state.idleTracker,
    pendingClientRequestCounts: updateRequestCount(
      state.idleTracker.pendingClientRequestCounts,
      requestKey,
      -1,
    ),
  },
});

export const tryEndOutgoingIfIdle = <S extends TrackedOutgoingWriterState>(
  state: S,
  isBlockedExternally: boolean,
  endOutgoing: () => void,
): readonly [boolean, S] => {
  if (
    isBlockedExternally ||
    state.terminalError !== undefined ||
    state.intentionalEnd ||
    state.outstandingAcknowledgements.size > 0 ||
    state.idleTracker.pendingClientRequestCounts.size > 0 ||
    state.idleTracker.pendingAgentRequestCounts.size > 0
  ) {
    return [false, state] as const;
  }
  endOutgoing();
  return [true, { ...state, intentionalEnd: true }] as const;
};
