import type * as EffectAcpSchema from "effect-acp/compat";

export type AcpResumeMode = "auto" | "load" | "resume";

type AcpResolvedResumeMethod = "load" | "resume";

export function resolveAcpResumeMethod(
  init: EffectAcpSchema.InitializeResponse,
  mode?: AcpResumeMode,
): AcpResolvedResumeMethod | null {
  const hasResume = init.agentCapabilities?.sessionCapabilities?.resume != null;
  if (mode === "resume") {
    return hasResume ? "resume" : null;
  }
  if (init.agentCapabilities?.loadSession === true) {
    return "load";
  }
  return hasResume ? "resume" : null;
}

export function acpAgentFingerprint(init: EffectAcpSchema.InitializeResponse): string {
  return JSON.stringify([
    init.agentInfo?.name ?? null,
    init.agentInfo?.version ?? null,
    init.protocolVersion ?? null,
    init.agentCapabilities?.loadSession === true,
    init.agentCapabilities?.sessionCapabilities?.resume != null,
  ]);
}

function isAcpResumeMethodUnsupportedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("_tag" in error)) {
    return false;
  }
  const candidate = error as {
    readonly _tag?: unknown;
    readonly code?: unknown;
    readonly method?: unknown;
  };
  return (
    candidate._tag === "AcpRequestError" &&
    candidate.code === -32601 &&
    (candidate.method === "session/load" || candidate.method === "session/resume")
  );
}

interface AcpResumeCapabilityTracker {
  readonly lastObservedInit: EffectAcpSchema.InitializeResponse | null;
  observeInitWhenNoActive(init: EffectAcpSchema.InitializeResponse, hasActiveSetup: boolean): void;
  commit(init: EffectAcpSchema.InitializeResponse): void;
  recordRejection(init: EffectAcpSchema.InitializeResponse, method: AcpResolvedResumeMethod): void;
  clearRejection(init: EffectAcpSchema.InitializeResponse, method: AcpResolvedResumeMethod): void;
  isRejected(init: EffectAcpSchema.InitializeResponse, method: AcpResolvedResumeMethod): boolean;
  canResumeAfterRestart(
    activeInit: EffectAcpSchema.InitializeResponse | null,
    mode?: AcpResumeMode,
  ): boolean;
}

export function createAcpResumeCapabilityTracker(): AcpResumeCapabilityTracker {
  const rejectedByFingerprint = new Map<string, Set<AcpResolvedResumeMethod>>();
  let lastObservedInit: EffectAcpSchema.InitializeResponse | null = null;

  const isRejected = (
    init: EffectAcpSchema.InitializeResponse,
    method: AcpResolvedResumeMethod,
  ): boolean => rejectedByFingerprint.get(acpAgentFingerprint(init))?.has(method) === true;

  return {
    get lastObservedInit() {
      return lastObservedInit;
    },

    observeInitWhenNoActive(init, hasActiveSetup) {
      if (!hasActiveSetup) {
        lastObservedInit = init;
      }
    },

    commit(init) {
      lastObservedInit = init;
      const keepFingerprint = acpAgentFingerprint(init);
      for (const fingerprint of rejectedByFingerprint.keys()) {
        if (fingerprint !== keepFingerprint) {
          rejectedByFingerprint.delete(fingerprint);
        }
      }
    },

    recordRejection(init, method) {
      const fingerprint = acpAgentFingerprint(init);
      let rejected = rejectedByFingerprint.get(fingerprint);
      if (rejected === undefined) {
        rejected = new Set();
        rejectedByFingerprint.set(fingerprint, rejected);
      }
      rejected.add(method);
    },

    clearRejection(init, method) {
      const fingerprint = acpAgentFingerprint(init);
      const rejected = rejectedByFingerprint.get(fingerprint);
      if (rejected === undefined) return;
      rejected.delete(method);
      if (rejected.size === 0) {
        rejectedByFingerprint.delete(fingerprint);
      }
    },

    isRejected,

    canResumeAfterRestart(activeInit, mode) {
      const init = activeInit ?? lastObservedInit;
      if (init === null) return false;
      const method = resolveAcpResumeMethod(init, mode);
      if (method === null) return false;
      return !isRejected(init, method);
    },
  };
}

export function recordInitialResumeRejection(input: {
  readonly tracker: AcpResumeCapabilityTracker;
  readonly failure: unknown;
  readonly initialCapturedInit: EffectAcpSchema.InitializeResponse | undefined;
  readonly fallbackInit: EffectAcpSchema.InitializeResponse;
  readonly resumeMethod?: AcpResumeMode | undefined;
}): void {
  if (!isAcpResumeMethodUnsupportedError(input.failure)) {
    return;
  }
  const initForRejection = input.initialCapturedInit ?? input.fallbackInit;
  const op = resolveAcpResumeMethod(initForRejection, input.resumeMethod);
  if (op !== null) {
    input.tracker.recordRejection(initForRejection, op);
  }
}

export function recordResumeMethodRejectionIfUnsupported(input: {
  readonly tracker: AcpResumeCapabilityTracker;
  readonly init: EffectAcpSchema.InitializeResponse;
  readonly op: AcpResolvedResumeMethod;
  readonly error: unknown;
}): void {
  if (!isAcpResumeMethodUnsupportedError(input.error)) {
    return;
  }
  input.tracker.recordRejection(input.init, input.op);
}
