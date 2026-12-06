// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import type {
  OrchestrationV2AcpPromptDelivery,
  OrchestrationV2ProviderThreadNativeMetadata,
  ProviderDriverKind,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  t3AcpInstructionsText,
  t3AcpPromptWithInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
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
  ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]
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
  readonly appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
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

  const instructionsDigest = sha256Base64Url(
    t3AcpInstructionsText({ state: instructionState, provider: driver }),
  );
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
