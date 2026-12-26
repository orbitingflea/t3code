// oxlint-disable effecttsgo/node-builtin-import -- synchronous SHA-256 digests keep prompt delivery keys deterministic.
import * as NodeCrypto from "node:crypto";

import type { OrchestrationV2AcpPromptDelivery } from "@t3tools/contracts/fork/acpPromptDelivery";
import type {
  OrchestrationV2GoalCommand,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  t3AcpInstructions,
  t3AcpPromptWithInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";

export type AcpPromptHistoryReadMode =
  | {
      readonly kind: "verifyCursor";
      readonly stepCursor: number;
      readonly historyDigest: string;
    }
  | {
      readonly kind: "verifyPrompt";
      readonly beforeTipIdx: number;
      readonly requiredTexts: ReadonlyArray<string>;
      readonly expectedPrefixDigest?: string | undefined;
    };

export type AcpPromptHistorySnapshot =
  | { readonly kind: "missing" }
  | { readonly kind: "empty" }
  | { readonly kind: "unreadable" }
  | {
      readonly kind: "present";
      readonly epoch: string;
      readonly compacted: boolean;
      readonly tipIdx: number;
      readonly cursorStillValid?: boolean | undefined;
      readonly verifiedPrompt?:
        | {
            readonly stepCursor: number;
            readonly historyDigest: string;
            readonly prefixMatches: boolean;
          }
        | undefined;
    };

interface AcpPromptDeliveryDigests {
  readonly instructionsDigest?: string | undefined;
  readonly runtimeInstructionsDigest?: string | undefined;
  readonly appContext?: Readonly<Record<string, string>> | undefined;
}

export interface AcpPromptDeliveryBaseline {
  readonly beforeSnapshot: Exclude<AcpPromptHistorySnapshot, { readonly kind: "unreadable" }>;
  readonly reused: AcpPromptDeliveryDigests;
  readonly reusedHistoryDigest: string | undefined;
  readonly sent: AcpPromptDeliveryDigests;
  readonly requiredTexts: ReadonlyArray<string>;
  readonly compactionMarker: symbol | undefined;
}

type AcpPromptDeliveryAppContextEntry = NonNullable<
  ProviderAdapter.ProviderAdapterTurnInput["appContext"]
>[number];

const sha256Base64Url = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text).digest("base64url");

export function stripAcpPromptDelivery(
  metadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
): OrchestrationV2ProviderThreadNativeMetadata | null {
  if (metadata == null) return null;
  const { acpPromptDelivery: _dropped, ...rest } = metadata;
  return Object.values(rest).some((value) => value !== undefined) ? rest : null;
}

export function mergeNativeMetadata(
  base: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
  overlay: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
): OrchestrationV2ProviderThreadNativeMetadata | null {
  if (base == null && overlay == null) return null;
  const merged: OrchestrationV2ProviderThreadNativeMetadata = {
    ...base,
    ...overlay,
  };
  return Object.values(merged).some((value) => value !== undefined) ? merged : null;
}

function extractPromptDeliveryDigests(
  delivery: OrchestrationV2AcpPromptDelivery,
): AcpPromptDeliveryDigests {
  return {
    ...(delivery.instructionsDigest === undefined
      ? {}
      : { instructionsDigest: delivery.instructionsDigest }),
    ...(delivery.runtimeInstructionsDigest === undefined
      ? {}
      : { runtimeInstructionsDigest: delivery.runtimeInstructionsDigest }),
    ...(delivery.appContext === undefined || Object.keys(delivery.appContext).length === 0
      ? {}
      : { appContext: delivery.appContext }),
  };
}

function mergePromptDeliveryDigests(
  reused: AcpPromptDeliveryDigests,
  sent: AcpPromptDeliveryDigests,
): AcpPromptDeliveryDigests {
  const instructionsDigest = sent.instructionsDigest ?? reused.instructionsDigest;
  const runtimeInstructionsDigest =
    sent.runtimeInstructionsDigest ?? reused.runtimeInstructionsDigest;
  const mergedAppContext =
    reused.appContext === undefined && sent.appContext === undefined
      ? undefined
      : { ...reused.appContext, ...sent.appContext };
  return {
    ...(instructionsDigest === undefined ? {} : { instructionsDigest }),
    ...(runtimeInstructionsDigest === undefined ? {} : { runtimeInstructionsDigest }),
    ...(mergedAppContext === undefined || Object.keys(mergedAppContext).length === 0
      ? {}
      : { appContext: mergedAppContext }),
  };
}

function hasAnyPromptDeliveryDigest(digests: AcpPromptDeliveryDigests): boolean {
  return (
    digests.instructionsDigest !== undefined ||
    digests.runtimeInstructionsDigest !== undefined ||
    (digests.appContext !== undefined && Object.keys(digests.appContext).length > 0)
  );
}

export const resolveOptedInPromptDeliveryParts = Effect.fn(
  "AcpPromptDelivery.resolveOptedInPromptDeliveryParts",
)(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly sessionId: string;
  readonly messageText: string;
  readonly isNativeSlashCommand: boolean;
  readonly attachmentBlocks: ReadonlyArray<EffectAcpSchema.ContentBlock>;
  readonly instructionState: T3AcpInstructionState;
  readonly runtimeInstructions: string;
  readonly appContext: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
  readonly trimPromptText: boolean;
  readonly formatAppContextEntry: (entry: AcpPromptDeliveryAppContextEntry) => string;
  readonly readPromptHistoryEpoch: (
    sessionId: string,
    mode?: AcpPromptHistoryReadMode,
  ) => Effect.Effect<AcpPromptHistorySnapshot>;
  readonly getStoredDelivery: (sessionId: string) => OrchestrationV2AcpPromptDelivery | null;
  readonly clearStoredDelivery: (sessionId: string) => void;
  readonly getCompactionMarker: (sessionId: string) => symbol | undefined;
}) {
  const {
    driver,
    sessionId,
    messageText,
    isNativeSlashCommand,
    attachmentBlocks,
    instructionState,
    runtimeInstructions,
    trimPromptText,
  } = input;

  if (isNativeSlashCommand) {
    const promptText = trimPromptText ? messageText.trim() : messageText;
    const prompt: Array<EffectAcpSchema.ContentBlock> =
      promptText.length > 0 ? [{ type: "text", text: promptText }] : [];
    prompt.push(...attachmentBlocks);
    if (prompt.length === 0) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: "ACP turn requires non-empty text or attachments",
      });
    }
    return {
      prompt,
      instructionState: undefined,
      runtimeInstructions: undefined,
      appContextEntries: [] as ReadonlyArray<AcpPromptDeliveryAppContextEntry>,
      compactionMarker: input.getCompactionMarker(sessionId),
      deliveryBaseline: undefined as AcpPromptDeliveryBaseline | undefined,
    };
  }

  const stored = input.getStoredDelivery(sessionId);
  const current = yield* input.readPromptHistoryEpoch(
    sessionId,
    stored !== null
      ? {
          kind: "verifyCursor",
          stepCursor: stored.stepCursor,
          historyDigest: stored.historyDigest,
        }
      : undefined,
  );
  // Read compaction markers after the DB await so concurrent compactions still force resend.
  const compactionMarker = input.getCompactionMarker(sessionId);
  let reused: AcpPromptDeliveryDigests = {};
  let reusedHistoryDigest: string | undefined;
  if (
    current.kind === "present" &&
    stored !== null &&
    input.getStoredDelivery(sessionId) === stored &&
    current.epoch === stored.historyEpoch &&
    current.cursorStillValid === true
  ) {
    if (compactionMarker === undefined) {
      reused = extractPromptDeliveryDigests(stored);
      reusedHistoryDigest = stored.historyDigest;
    }
  } else {
    input.clearStoredDelivery(sessionId);
  }

  const instructionsDigest = sha256Base64Url(t3AcpInstructions(instructionState, driver));
  const sendInstructions = reused.instructionsDigest !== instructionsDigest;
  const text = sendInstructions
    ? t3AcpPromptWithInstructions({
        prompt: messageText,
        state: instructionState,
        provider: driver,
      })
    : messageText;
  const instructionsActuallySent = sendInstructions && text !== messageText;
  const runtimeInstructionsDigest = sha256Base64Url(runtimeInstructions);
  const sendRuntimeInstructions = reused.runtimeInstructionsDigest !== runtimeInstructionsDigest;
  const appContextEntries = (input.appContext ?? []).filter(
    (entry) => reused.appContext?.[entry.key] !== sha256Base64Url(entry.text),
  );
  const sentAppContext: Record<string, string> = {};
  for (const entry of appContextEntries) {
    sentAppContext[entry.key] = sha256Base64Url(entry.text);
  }
  const promptText = trimPromptText ? text.trim() : text;
  const prompt: Array<EffectAcpSchema.ContentBlock> =
    promptText.length > 0 ? [{ type: "text", text: promptText }] : [];
  prompt.push(...attachmentBlocks);
  if (prompt.length === 0) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver,
      detail: "ACP turn requires non-empty text or attachments",
    });
  }
  if (appContextEntries.length > 0) {
    prompt.unshift(
      ...appContextEntries.map((entry) => ({
        type: "text" as const,
        text: input.formatAppContextEntry(entry),
      })),
    );
  }
  if (sendRuntimeInstructions) {
    prompt.push({ type: "text", text: runtimeInstructions });
  }
  const requiredTexts = prompt.flatMap((block) =>
    block.type === "text" && block.text.length > 0 ? [block.text] : [],
  );
  const sent: AcpPromptDeliveryDigests = {
    ...(instructionsActuallySent ? { instructionsDigest } : {}),
    ...(sendRuntimeInstructions ? { runtimeInstructionsDigest } : {}),
    ...(Object.keys(sentAppContext).length > 0 ? { appContext: sentAppContext } : {}),
  };
  const deliveryBaseline: AcpPromptDeliveryBaseline | undefined =
    current.kind !== "unreadable" && requiredTexts.length > 0
      ? {
          beforeSnapshot: current,
          reused,
          reusedHistoryDigest,
          sent,
          requiredTexts,
          compactionMarker,
        }
      : undefined;
  return {
    prompt,
    instructionState: undefined,
    runtimeInstructions: undefined,
    appContextEntries,
    compactionMarker,
    deliveryBaseline,
  };
});

export function verifyPromptDeliveryOnFinalize<Runtime>(input: {
  readonly isOptedIn: boolean;
  readonly readPromptHistoryEpoch:
    | ((
        sessionId: string,
        mode?: AcpPromptHistoryReadMode,
        runtime?: Runtime,
      ) => Effect.Effect<AcpPromptHistorySnapshot>)
    | undefined;
  readonly nativeThreadId: string;
  readonly runtime: Runtime;
  readonly settledStatus: "completed" | "failed" | "interrupted" | "cancelled";
  readonly interrupted: boolean;
  readonly interruptRequested: boolean;
  readonly threadDisposition: "reusable" | "broken";
  readonly runtimeRestartRequired: boolean;
  readonly promptSequence: number;
  readonly baseline: AcpPromptDeliveryBaseline | undefined;
}): Effect.Effect<AcpPromptHistorySnapshot | undefined> {
  const { readPromptHistoryEpoch, baseline } = input;
  const canVerifyDelivery =
    input.isOptedIn &&
    readPromptHistoryEpoch !== undefined &&
    input.settledStatus === "completed" &&
    !input.interrupted &&
    !input.interruptRequested &&
    input.threadDisposition !== "broken" &&
    !input.runtimeRestartRequired &&
    input.promptSequence === 1 &&
    baseline !== undefined;
  if (!canVerifyDelivery) {
    return Effect.undefined;
  }
  return readPromptHistoryEpoch(
    input.nativeThreadId,
    {
      kind: "verifyPrompt",
      beforeTipIdx:
        baseline.beforeSnapshot.kind === "present" ? baseline.beforeSnapshot.tipIdx : -1,
      requiredTexts: baseline.requiredTexts,
      ...(baseline.reusedHistoryDigest === undefined
        ? {}
        : { expectedPrefixDigest: baseline.reusedHistoryDigest }),
    },
    input.runtime,
  );
}

export function commitPromptDeliveryOnFinalize(input: {
  readonly sessionId: string;
  readonly settledStatus: "completed" | "failed" | "interrupted" | "cancelled";
  readonly interrupted: boolean;
  readonly interruptRequested: boolean;
  readonly threadDisposition: "reusable" | "broken";
  readonly runtimeRestartRequired: boolean;
  readonly promptSequence: number;
  readonly baseline: AcpPromptDeliveryBaseline | undefined;
  readonly currentDeliveryBaseline: AcpPromptDeliveryBaseline | undefined;
  readonly after: AcpPromptHistorySnapshot | undefined;
  readonly getCompactionMarker: (sessionId: string) => symbol | undefined;
  readonly deleteCompactionMarker: (sessionId: string) => void;
  readonly setStoredDelivery: (
    sessionId: string,
    delivery: OrchestrationV2AcpPromptDelivery | null,
  ) => void;
}): void {
  const { sessionId, baseline, after } = input;
  const cleanCompletion =
    input.settledStatus === "completed" &&
    !input.interrupted &&
    !input.interruptRequested &&
    input.threadDisposition !== "broken" &&
    !input.runtimeRestartRequired;
  if (cleanCompletion && input.promptSequence === 0) {
    // Clean unsteered continuation: leave stored delivery unchanged.
    return;
  }
  if (
    cleanCompletion &&
    input.promptSequence === 1 &&
    baseline !== undefined &&
    input.currentDeliveryBaseline === baseline &&
    after !== undefined
  ) {
    const before = baseline.beforeSnapshot;
    const epochValid =
      after.kind === "present" &&
      (before.kind === "present" ? after.epoch === before.epoch : !after.compacted);
    if (
      input.getCompactionMarker(sessionId) === baseline.compactionMarker &&
      epochValid &&
      after.verifiedPrompt !== undefined
    ) {
      const carried =
        before.kind === "present" && after.verifiedPrompt.prefixMatches ? baseline.reused : {};
      const merged = mergePromptDeliveryDigests(carried, baseline.sent);
      if (hasAnyPromptDeliveryDigest(merged)) {
        input.setStoredDelivery(sessionId, {
          historyEpoch: after.epoch,
          stepCursor: after.verifiedPrompt.stepCursor,
          historyDigest: after.verifiedPrompt.historyDigest,
          ...merged,
        });
      } else {
        input.setStoredDelivery(sessionId, null);
      }
      if (baseline.sent.instructionsDigest !== undefined) {
        input.deleteCompactionMarker(sessionId);
      }
      return;
    }
    input.setStoredDelivery(sessionId, null);
    return;
  }
  input.setStoredDelivery(sessionId, null);
}

function setMapRefEntryUnsafe<K, V>(ref: Ref.Ref<Map<K, V>>, key: K, value: V): void {
  const updated = new Map(Ref.getUnsafe(ref));
  updated.set(key, value);
  ref.ref.current = updated;
}

function deleteMapRefEntryUnsafe<K, V>(ref: Ref.Ref<Map<K, V>>, key: K): void {
  const current = Ref.getUnsafe(ref);
  if (!current.has(key)) return;
  const updated = new Map(current);
  updated.delete(key);
  ref.ref.current = updated;
}

export interface AcpPromptDeliveryTurnView<Runtime> {
  readonly input: {
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly runOrdinal: number;
  };
  readonly runtime: Runtime;
  readonly nativeThreadId: string;
  readonly interrupted: boolean;
  readonly interruptRequested: boolean;
  readonly finalized: boolean;
  readonly promptSequence: number;
  contextUsage: ThreadTokenUsageSnapshot | null;
  nativeMetadata: OrchestrationV2ProviderThreadNativeMetadata | null;
}

export interface AcpPromptDeliveryFinalizeVerification {
  readonly baseline: AcpPromptDeliveryBaseline | undefined;
  readonly after: AcpPromptHistorySnapshot | undefined;
}

export interface AcpPromptDeliveryPublishOptions {
  readonly sessionScoped?: boolean;
  readonly status?: OrchestrationV2ProviderThread["status"];
  readonly clearPendingBackgroundTasks?: boolean;
}

export interface AcpPromptDeliveryControllerInput<
  Turn extends AcpPromptDeliveryTurnView<Runtime>,
  Runtime,
> {
  readonly driver: ProviderDriverKind;
  readonly isOptedIn: boolean;
  readonly readPromptHistoryEpoch:
    | ((
        sessionId: string,
        mode?: AcpPromptHistoryReadMode,
        runtime?: Runtime,
      ) => Effect.Effect<AcpPromptHistorySnapshot>)
    | undefined;
  readonly activeTurn: Ref.Ref<Turn | null>;
  readonly lastPromptedTurn?: Ref.Ref<Turn | null>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly runtimeRestartRequired: Ref.Ref<boolean>;
  readonly contextUsageBySessionId: Ref.Ref<Map<string, ThreadTokenUsageSnapshot>>;
  readonly nativeMetadataBySessionId: Ref.Ref<
    Map<string, OrchestrationV2ProviderThreadNativeMetadata>
  >;
  readonly providerThreadByNativeSessionId: Ref.Ref<Map<string, OrchestrationV2ProviderThread>>;
  readonly compactionMarkers: Ref.Ref<Map<string, symbol>>;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
  readonly getForegroundIdleOverlay: () =>
    | ((
        sessionId: string,
        providerThread: OrchestrationV2ProviderThread,
      ) => OrchestrationV2ProviderThread)
    | undefined;
  readonly withDeliveredInstructions?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => OrchestrationV2ProviderThread;
}

export function createAcpPromptDeliveryController<
  Turn extends AcpPromptDeliveryTurnView<Runtime>,
  Runtime,
>(input: AcpPromptDeliveryControllerInput<Turn, Runtime>) {
  const { isOptedIn } = input;
  const promptDeliveryBySessionId = new Map<string, OrchestrationV2AcpPromptDelivery | null>();
  const deliveryBaselineByTurn = new WeakMap<Turn, AcpPromptDeliveryBaseline>();
  const threadStateFinalizedTurns = new WeakSet<Turn>();
  let startingTurnSessionId: string | null = null;
  let deferredPublishWhileStarting = false;

  const shouldInterceptThreadPublish = () =>
    isOptedIn || input.getForegroundIdleOverlay() !== undefined;

  const buildNativeMetadataWithDeliveryOverlay = (
    sessionId: string,
    baseNativeMetadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
  ): OrchestrationV2ProviderThreadNativeMetadata | null => {
    const remembered = Ref.getUnsafe(input.nativeMetadataBySessionId).get(sessionId);
    if (!isOptedIn) {
      return mergeNativeMetadata(baseNativeMetadata, remembered);
    }
    const base = mergeNativeMetadata(stripAcpPromptDelivery(baseNativeMetadata), remembered);
    const delivery = promptDeliveryBySessionId.get(sessionId);
    if (delivery == null) return base;
    return base === null
      ? { acpPromptDelivery: delivery }
      : { ...base, acpPromptDelivery: delivery };
  };

  const overlayProviderThread = (
    sessionId: string,
    baseProviderThread: OrchestrationV2ProviderThread,
  ): OrchestrationV2ProviderThread => {
    const withDelivery: OrchestrationV2ProviderThread = isOptedIn
      ? {
          ...baseProviderThread,
          nativeMetadata: buildNativeMetadataWithDeliveryOverlay(
            sessionId,
            baseProviderThread.nativeMetadata,
          ),
        }
      : baseProviderThread;
    const foregroundOverlay = input.getForegroundIdleOverlay();
    return foregroundOverlay === undefined
      ? withDelivery
      : foregroundOverlay(sessionId, withDelivery);
  };

  const emitProviderThreadSync = (
    sessionId: string,
    baseProviderThread: OrchestrationV2ProviderThread,
    options?: { readonly sessionScoped?: boolean | undefined },
  ): OrchestrationV2ProviderThread => {
    const providerThread = overlayProviderThread(sessionId, baseProviderThread);
    setMapRefEntryUnsafe(input.providerThreadByNativeSessionId, sessionId, providerThread);
    const emittedProviderThread = input.withDeliveredInstructions
      ? input.withDeliveredInstructions(providerThread)
      : providerThread;
    Queue.offerUnsafe(input.events, {
      type: "provider_thread.updated",
      driver: input.driver,
      providerThread: emittedProviderThread,
      // The settled run must keep reading until the goal's clear arrives.
      ...(emittedProviderThread.goal != null ? { pendingBackgroundWork: true } : {}),
      ...(options?.sessionScoped === true ? { sessionScoped: true } : {}),
    });
    return providerThread;
  };

  const publishProviderThreadState = Effect.fnUntraced(function* (
    sessionId: string,
    publishOptions?: AcpPromptDeliveryPublishOptions,
  ) {
    const now = yield* DateTime.now;
    yield* Effect.sync(() => {
      if (startingTurnSessionId === sessionId) {
        deferredPublishWhileStarting = true;
        return;
      }
      const live = Ref.getUnsafe(input.activeTurn);
      if (
        live !== null &&
        live.nativeThreadId === sessionId &&
        live.finalized &&
        !threadStateFinalizedTurns.has(live)
      ) {
        return;
      }
      const knownProviderThread = Ref.getUnsafe(input.providerThreadByNativeSessionId).get(
        sessionId,
      );
      if (knownProviderThread === undefined) return;
      const isIdle =
        live === null || live.nativeThreadId !== sessionId || threadStateFinalizedTurns.has(live);
      const sessionScoped = publishOptions?.sessionScoped ?? isIdle;
      emitProviderThreadSync(
        sessionId,
        {
          ...knownProviderThread,
          // The settled turn's snapshot is still cached as active; no turn runs now.
          ...(publishOptions?.status !== undefined
            ? { status: publishOptions.status }
            : isIdle && knownProviderThread.status === "active"
              ? { status: "idle" as const }
              : {}),
          ...(publishOptions?.clearPendingBackgroundTasks === true
            ? { pendingBackgroundTasks: [] }
            : {}),
          contextUsage:
            Ref.getUnsafe(input.contextUsageBySessionId).get(sessionId) ??
            knownProviderThread.contextUsage ??
            null,
          ...(isOptedIn
            ? {}
            : {
                nativeMetadata:
                  Ref.getUnsafe(input.nativeMetadataBySessionId).get(sessionId) ??
                  knownProviderThread.nativeMetadata ??
                  null,
              }),
          // The server orders a late report against the turn's closing snapshot by this
          // stamp, and agents can send both within the same millisecond.
          updatedAt: sessionScoped
            ? DateTime.max(now, DateTime.add(knownProviderThread.updatedAt, { milliseconds: 1 }))
            : now,
        },
        { sessionScoped },
      );
    });
  });

  const resolveInitialMetadataSync = (
    sessionId: string,
    threadMetadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
  ): OrchestrationV2ProviderThreadNativeMetadata | null => {
    const base = isOptedIn ? stripAcpPromptDelivery(threadMetadata) : (threadMetadata ?? null);
    const merged = mergeNativeMetadata(
      base,
      Ref.getUnsafe(input.nativeMetadataBySessionId).get(sessionId),
    );
    if (merged !== null) {
      setMapRefEntryUnsafe(input.nativeMetadataBySessionId, sessionId, merged);
    }
    return merged;
  };

  return {
    shouldInterceptThreadPublish,
    overlayProviderThread,
    publishProviderThreadState,
    resolveInitialMetadataSync,

    mergeSessionInfoMetadata: (
      existing: OrchestrationV2ProviderThreadNativeMetadata | undefined,
      incoming: OrchestrationV2ProviderThreadNativeMetadata,
    ): OrchestrationV2ProviderThreadNativeMetadata | null =>
      mergeNativeMetadata(existing, isOptedIn ? stripAcpPromptDelivery(incoming) : incoming),

    beginStartingTurn: (sessionId: string) => {
      if (!shouldInterceptThreadPublish()) return;
      startingTurnSessionId = sessionId;
      deferredPublishWhileStarting = false;
    },

    finishStartingTurn: (): Effect.Effect<void> =>
      Effect.suspend(() => {
        const sid = startingTurnSessionId;
        if (sid === null) return Effect.void;
        const shouldFlush = deferredPublishWhileStarting;
        startingTurnSessionId = null;
        deferredPublishWhileStarting = false;
        return shouldFlush ? publishProviderThreadState(sid) : Effect.void;
      }),

    seedFromThread: (sessionId: string, providerThread: OrchestrationV2ProviderThread) => {
      if (!isOptedIn || promptDeliveryBySessionId.has(sessionId)) return;
      if (
        providerThread.status !== "error" &&
        providerThread.nativeMetadata?.acpPromptDelivery !== undefined
      ) {
        promptDeliveryBySessionId.set(sessionId, providerThread.nativeMetadata.acpPromptDelivery);
      } else if (providerThread.status === "error") {
        promptDeliveryBySessionId.set(sessionId, null);
      }
    },

    publishSyntheticStartedTurnSync: (args: {
      readonly sessionId: string;
      readonly threadId: ThreadId;
      readonly created: Turn;
      readonly runningTurn: OrchestrationV2ProviderTurn;
      readonly activeProviderThread: OrchestrationV2ProviderThread;
    }) => {
      startingTurnSessionId = null;
      deferredPublishWhileStarting = false;
      input.activeTurn.ref.current = args.created;
      input.stoppedRunQuarantine.ref.current = false;
      Queue.offerUnsafe(input.events, {
        type: "provider_turn.updated",
        driver: input.driver,
        threadId: args.threadId,
        providerTurn: args.runningTurn,
      });
      emitProviderThreadSync(args.sessionId, args.activeProviderThread);
    },

    commitStartedTurn: (args: {
      readonly context: Turn;
      readonly sessionId: string;
      readonly providerSessionId: ProviderSessionId;
      readonly startedAt: OrchestrationV2ProviderThread["updatedAt"];
      readonly goalCommand: OrchestrationV2GoalCommand | null;
      readonly isContinuationTurn?: boolean;
      readonly isRestartContinuation?: boolean;
      readonly deliveryBaseline: AcpPromptDeliveryBaseline | undefined;
      readonly runningAwaitedTaskIds?: ReadonlySet<string>;
      readonly runningTurnPayload: () => OrchestrationV2ProviderTurn;
    }) =>
      Effect.sync(() => {
        const initialNativeMetadata = resolveInitialMetadataSync(
          args.sessionId,
          args.context.input.providerThread.nativeMetadata,
        );
        const latestContextUsage =
          Ref.getUnsafe(input.contextUsageBySessionId).get(args.sessionId) ??
          args.context.input.providerThread.contextUsage ??
          null;
        args.context.contextUsage = latestContextUsage;
        args.context.nativeMetadata = initialNativeMetadata;
        if (isOptedIn && args.deliveryBaseline !== undefined) {
          deliveryBaselineByTurn.set(args.context, args.deliveryBaseline);
        }
        startingTurnSessionId = null;
        deferredPublishWhileStarting = false;
        input.activeTurn.ref.current = args.context;
        if (input.lastPromptedTurn !== undefined) {
          input.lastPromptedTurn.ref.current = args.context;
        }
        input.stoppedRunQuarantine.ref.current = false;
        Queue.offerUnsafe(input.events, {
          type: "provider_turn.updated",
          driver: input.driver,
          threadId: args.context.input.threadId,
          providerTurn: args.runningTurnPayload(),
        });
        const previousProviderThread = Ref.getUnsafe(input.providerThreadByNativeSessionId).get(
          args.sessionId,
        );
        const rawPendingBackgroundTasks =
          args.context.input.providerThread.pendingBackgroundTasks ??
          previousProviderThread?.pendingBackgroundTasks;
        const knownPendingBackgroundTasks =
          args.runningAwaitedTaskIds === undefined
            ? rawPendingBackgroundTasks
            : rawPendingBackgroundTasks?.filter(
                (task) => task.awaited !== true || args.runningAwaitedTaskIds!.has(task.taskId),
              );
        // Settling and refreshSettledGoal drop a goal nothing can continue, so a cached one is live.
        const goal =
          args.goalCommand?.type === "set"
            ? { objective: args.goalCommand.objective, status: "active" as const }
            : previousProviderThread !== undefined
              ? previousProviderThread.goal
              : args.isContinuationTurn || args.isRestartContinuation
                ? args.context.input.providerThread.goal
                : null;
        const activeProviderThread: OrchestrationV2ProviderThread = {
          ...args.context.input.providerThread,
          providerSessionId: args.providerSessionId,
          status: "active",
          contextUsage: latestContextUsage,
          nativeMetadata: initialNativeMetadata,
          ...(knownPendingBackgroundTasks === undefined
            ? {}
            : { pendingBackgroundTasks: knownPendingBackgroundTasks }),
          ...(goal != null || args.context.input.providerThread.goal != null
            ? { goal: goal ?? null }
            : {}),
          updatedAt: args.startedAt,
        };
        emitProviderThreadSync(args.sessionId, activeProviderThread);
      }),

    resolvePromptParts: (args: {
      readonly sessionId: string;
      readonly runtime: Runtime;
      readonly messageText: string;
      readonly isNativeSlashCommand: boolean;
      readonly attachmentBlocks: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly instructionState: T3AcpInstructionState;
      readonly runtimeInstructions: string;
      readonly appContext: ReadonlyArray<AcpPromptDeliveryAppContextEntry> | undefined;
      readonly trimPromptText: boolean;
      readonly formatAppContextEntry: (entry: AcpPromptDeliveryAppContextEntry) => string;
    }) => {
      const readPromptHistoryEpoch = input.readPromptHistoryEpoch!;
      return resolveOptedInPromptDeliveryParts({
        driver: input.driver,
        sessionId: args.sessionId,
        messageText: args.messageText,
        isNativeSlashCommand: args.isNativeSlashCommand,
        attachmentBlocks: args.attachmentBlocks,
        instructionState: args.instructionState,
        runtimeInstructions: args.runtimeInstructions,
        appContext: args.appContext,
        trimPromptText: args.trimPromptText,
        formatAppContextEntry: args.formatAppContextEntry,
        readPromptHistoryEpoch: (sid, mode) => readPromptHistoryEpoch(sid, mode, args.runtime),
        getStoredDelivery: (sid) => promptDeliveryBySessionId.get(sid) ?? null,
        clearStoredDelivery: (sid) => {
          promptDeliveryBySessionId.set(sid, null);
        },
        getCompactionMarker: (sid) => Ref.getUnsafe(input.compactionMarkers).get(sid),
      });
    },

    verifyOnFinalize: (
      context: Turn,
      settledStatus: "completed" | "failed" | "interrupted" | "cancelled",
      threadDisposition: "reusable" | "broken",
    ): Effect.Effect<AcpPromptDeliveryFinalizeVerification> => {
      const baseline = isOptedIn ? deliveryBaselineByTurn.get(context) : undefined;
      return verifyPromptDeliveryOnFinalize({
        isOptedIn,
        readPromptHistoryEpoch: input.readPromptHistoryEpoch,
        nativeThreadId: context.nativeThreadId,
        runtime: context.runtime,
        settledStatus,
        interrupted: context.interrupted,
        interruptRequested: context.interruptRequested,
        threadDisposition,
        runtimeRestartRequired: Ref.getUnsafe(input.runtimeRestartRequired),
        promptSequence: context.promptSequence,
        baseline,
      }).pipe(Effect.map((after) => ({ baseline, after })));
    },

    commitFinalizedTurn: (args: {
      readonly context: Turn;
      readonly settledStatus: "completed" | "failed" | "interrupted" | "cancelled";
      readonly threadDisposition: "reusable" | "broken";
      readonly verification: AcpPromptDeliveryFinalizeVerification;
      readonly pendingBackgroundTasks: ReadonlyArray<
        NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>[number]
      >;
      readonly goal?: OrchestrationV2ProviderThread["goal"] | undefined;
      readonly hasGoalUpdate?: boolean;
      readonly providerSessionId: ProviderSessionId;
      readonly threadUpdatedAt: OrchestrationV2ProviderThread["updatedAt"];
      readonly terminalEvent: ProviderAdapter.ProviderAdapterEvent;
    }) =>
      Effect.sync(() => {
        const { context } = args;
        if (isOptedIn) {
          commitPromptDeliveryOnFinalize({
            sessionId: context.nativeThreadId,
            settledStatus: args.settledStatus,
            interrupted: context.interrupted,
            interruptRequested: context.interruptRequested,
            threadDisposition: args.threadDisposition,
            runtimeRestartRequired: Ref.getUnsafe(input.runtimeRestartRequired),
            promptSequence: context.promptSequence,
            baseline: args.verification.baseline,
            currentDeliveryBaseline: deliveryBaselineByTurn.get(context),
            after: args.verification.after,
            getCompactionMarker: (sid) => Ref.getUnsafe(input.compactionMarkers).get(sid),
            deleteCompactionMarker: (sid) => {
              deleteMapRefEntryUnsafe(input.compactionMarkers, sid);
            },
            setStoredDelivery: (sid, delivery) => {
              promptDeliveryBySessionId.set(sid, delivery);
            },
          });
        }
        threadStateFinalizedTurns.add(context);
        const previousProviderThread = Ref.getUnsafe(input.providerThreadByNativeSessionId).get(
          context.nativeThreadId,
        );
        const goalEnded =
          context.input.providerThread.goal != null || previousProviderThread?.goal != null;
        const hadPendingBackgroundTasks =
          (context.input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0 ||
          (previousProviderThread?.pendingBackgroundTasks?.length ?? 0) > 0;
        const latestContextUsage =
          Ref.getUnsafe(input.contextUsageBySessionId).get(context.nativeThreadId) ??
          context.contextUsage;
        context.contextUsage = latestContextUsage;
        const updatedProviderThread: OrchestrationV2ProviderThread = {
          ...context.input.providerThread,
          providerSessionId: args.providerSessionId,
          status: args.threadDisposition === "broken" ? "error" : "active",
          lastRunOrdinal: context.input.runOrdinal,
          firstRunOrdinal: context.input.providerThread.firstRunOrdinal ?? context.input.runOrdinal,
          contextUsage: latestContextUsage,
          nativeMetadata: context.nativeMetadata,
          ...(args.pendingBackgroundTasks.length > 0 || hadPendingBackgroundTasks
            ? { pendingBackgroundTasks: args.pendingBackgroundTasks }
            : {}),
          ...(args.hasGoalUpdate !== undefined
            ? args.hasGoalUpdate
              ? { goal: args.goal ?? null }
              : {}
            : goalEnded
              ? { goal: null }
              : {}),
          updatedAt: args.threadUpdatedAt,
        };
        emitProviderThreadSync(context.nativeThreadId, updatedProviderThread);
        Queue.offerUnsafe(input.events, args.terminalEvent);
      }),

    onSessionCompacted: (sessionId: string, activeTurn: Turn | null) => {
      if (!isOptedIn) return;
      promptDeliveryBySessionId.set(sessionId, null);
      if (activeTurn !== null && activeTurn.nativeThreadId === sessionId) {
        deliveryBaselineByTurn.delete(activeTurn);
      }
    },

    clearTurnDelivery: (turn: Turn) => {
      if (!isOptedIn) return;
      deliveryBaselineByTurn.delete(turn);
      promptDeliveryBySessionId.set(turn.nativeThreadId, null);
    },

    invalidateTurnBaseline: (turn: Turn) => {
      if (!isOptedIn) return;
      deliveryBaselineByTurn.delete(turn);
    },

    onInterruptRequested: (turn: Turn) => {
      if (!isOptedIn || threadStateFinalizedTurns.has(turn)) return;
      deliveryBaselineByTurn.delete(turn);
      promptDeliveryBySessionId.set(turn.nativeThreadId, null);
    },

    clearAll: () => {
      promptDeliveryBySessionId.clear();
    },
  };
}
