import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "../AcpSessionRuntime.ts";

type AcpRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type AcpResumeMethod = "load" | "resume";

interface AcpResumePreference {
  /** The agent can only continue a session this way. */
  readonly resumeMethod?: AcpResumeMethod | undefined;
  readonly preferResumeSession?: boolean | undefined;
}

export function resolveAcpResumeMethod(
  init: EffectAcpSchema.InitializeResponse,
  preference: AcpResumePreference,
): AcpResumeMethod | null {
  const advertised = {
    load: init.agentCapabilities?.loadSession === true,
    resume: init.agentCapabilities?.sessionCapabilities?.resume != null,
  };
  const order: ReadonlyArray<AcpResumeMethod> =
    preference.resumeMethod !== undefined
      ? [preference.resumeMethod]
      : preference.preferResumeSession === true
        ? ["resume", "load"]
        : ["load", "resume"];
  return order.find((method) => advertised[method]) ?? null;
}

function agentFingerprint(init: EffectAcpSchema.InitializeResponse): string {
  return JSON.stringify([
    init.agentInfo?.name ?? null,
    init.agentInfo?.version ?? null,
    init.protocolVersion ?? null,
    init.agentCapabilities?.loadSession === true,
    init.agentCapabilities?.sessionCapabilities?.resume != null,
  ]);
}

const RESUME_METHOD_BY_REQUEST = new Map<string | undefined, AcpResumeMethod>([
  ["session/load", "load"],
  ["session/resume", "resume"],
]);

/** The resume method an agent advertised but answered with "method not found". */
const unsupportedResumeMethod = (error: EffectAcpErrors.AcpError) =>
  error._tag === "AcpRequestError" && error.code === -32601
    ? RESUME_METHOD_BY_REQUEST.get(error.method)
    : undefined;

/**
 * Knows whether the session's current agent can continue a session after its process restarts.
 * Agents can advertise a method they reject, so a rejection holds until that agent accepts the
 * method or a different agent build answers `initialize`.
 */
export function createAcpResumeCapabilityTracker(preference: AcpResumePreference) {
  let agent: EffectAcpSchema.InitializeResponse | null = null;
  const rejected = new Set<AcpResumeMethod>();

  const observeAgent = (init: EffectAcpSchema.InitializeResponse) => {
    if (agent === null || agentFingerprint(agent) !== agentFingerprint(init)) rejected.clear();
    agent = init;
  };
  const trackMethod =
    (method: AcpResumeMethod) =>
    <A>(effect: Effect.Effect<A, EffectAcpErrors.AcpError>) =>
      effect.pipe(
        Effect.tap(() => Effect.sync(() => rejected.delete(method))),
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (unsupportedResumeMethod(error) === method) rejected.add(method);
          }),
        ),
      );

  return {
    observeAgent,
    get canResumeAfterRestart() {
      const method = agent === null ? null : resolveAcpResumeMethod(agent, preference);
      return method !== null && !rejected.has(method);
    },
    /** Changes the runtime in place, because flavors keep state keyed by the runtime they made. */
    trackRuntime: (runtime: AcpRuntime): AcpRuntime => {
      const { initialize, start, loadSession, resumeSession } = runtime;
      return Object.assign(runtime, {
        initialize: () =>
          initialize().pipe(Effect.tap((init) => Effect.sync(() => observeAgent(init)))),
        start: () =>
          start().pipe(
            Effect.tapError((error) => {
              const method = unsupportedResumeMethod(error);
              if (method === undefined) return Effect.void;
              return initialize().pipe(
                Effect.map((init) => {
                  observeAgent(init);
                  rejected.add(method);
                }),
                Effect.ignore,
              );
            }),
          ),
        loadSession: (...args) => loadSession(...args).pipe(trackMethod("load")),
        resumeSession: (...args) => resumeSession(...args).pipe(trackMethod("resume")),
      } satisfies Partial<AcpRuntime>);
    },
  };
}
