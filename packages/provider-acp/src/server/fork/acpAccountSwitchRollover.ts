import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderTurnId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as AcpSessionRuntime from "../AcpSessionRuntime.ts";

export const ACCOUNT_SWITCH_ROLLOVER_POLL_MS = 5_000;
export const ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS = 1_000;
export const ACCOUNT_SWITCH_ROLLOVER_CANCEL_TIMEOUT_MS = 10_000;
export const MAX_ACCOUNT_SWITCH_ROLLOVERS_PER_TURN = 3;
type Sub = { readonly nativeTaskId: string; readonly title: string | null };
type StopReason = null | "interrupted" | "timeout" | { readonly cause: unknown };
type TurnView = {
  readonly providerTurnId: ProviderTurnId;
  readonly promptSequence: number;
  readonly interruptRequested: boolean;
};
const buildAccountSwitchRolloverPrompt = (stopped: ReadonlyArray<Sub>): string =>
  stopped.length === 0
    ? "Continue where you left off."
    : `Continue where you left off. Active subagents were stopped during the process restart (${stopped.map((s) => (s.title?.trim() ? `${s.title.trim()} (${s.nativeTaskId})` : s.nativeTaskId)).join(", ")}); check their state or relaunch them if still needed.`;
const ABORTED = Symbol("aborted");
const makeActive = (c: TurnView) => ({
  turnId: c.providerTurnId,
  seq: c.promptSequence,
  settled: Deferred.makeUnsafe<"cancelled" | "ended" | "failed">(),
  aborted: Deferred.makeUnsafe<void>(),
  ic: false,
});

export function createAcpAccountSwitchRolloverController<Turn extends TurnView, E = never>(host: {
  readonly scope: Scope.Scope;
  readonly transitionPermit: Semaphore.Semaphore;
  readonly callbackPermit: Semaphore.Semaphore;
  readonly getRuntime: () => AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly closeScope: Effect.Effect<void>;
  readonly isLive: (c: Turn) => boolean;
  readonly isSafe: (c: Turn) => boolean;
  readonly onArmed: (c: Turn) => Effect.Effect<void>;
  readonly prepare: (c: Turn) => Effect.Effect<ReadonlyArray<Sub>>;
  readonly resume: (c: Turn) => Effect.Effect<void, E>;
  readonly continueTurn: (c: Turn, text: string) => Effect.Effect<void, E>;
  readonly stopTurn: (c: Turn, reason: StopReason) => Effect.Effect<void>;
}) {
  let trackedId: ProviderTurnId | undefined;
  let count = 0;
  let steer = false;
  let watcher: Fiber.Fiber<void, never> | undefined;
  let active: ReturnType<typeof makeActive> | null = null;
  let closing = false;
  const live = (c: Turn) => !closing && host.isLive(c);
  const safe = (c: Turn) =>
    count < MAX_ACCOUNT_SWITCH_ROLLOVERS_PER_TURN && !steer && live(c) && host.isSafe(c);
  const cb = <A, Err>(fx: Effect.Effect<A, Err>) => host.callbackPermit.withPermit(fx);
  const abort = (id?: ProviderTurnId) => {
    const a = active;
    if (a && (id === undefined || a.turnId === id)) Deferred.doneUnsafe(a.aborted, Exit.void);
  };
  const execute = Effect.fnUntraced(function* (c: Turn) {
    const arm = Effect.gen(function* () {
      const rt = host.getRuntime();
      if (!safe(c) || !rt.accountChanged || !rt.gracefulShutdown) return null;
      if (!(yield* rt.accountChanged)) return null;
      const r = makeActive(c);
      active = r;
      yield* host.onArmed(c);
      return { rt, r };
    });
    const armed = yield* cb(arm);
    if (!armed) return "retry" as const;
    const { rt, r } = armed;
    const race = <A>(fx: Effect.Effect<A>) =>
      Effect.raceFirst(fx, Effect.as(Deferred.await(r.aborted), ABORTED));
    const end = (reason?: StopReason) => {
      if (active === r) active = null;
      if (trackedId === c.providerTurnId) trackedId = watcher = undefined;
      return reason === undefined ? Effect.void : host.stopTurn(c, reason);
    };
    const stop = (reason?: StopReason, close = false) =>
      cb(Effect.suspend(() => end(reason))).pipe(
        Effect.andThen(close ? host.closeScope : Effect.void),
        Effect.as("stop" as const),
      );
    const cancel = yield* Effect.forkIn(Effect.ignore(rt.cancel), host.scope);
    const out = yield* race(Deferred.await(r.settled)).pipe(
      Effect.timeoutOrElse({
        duration: ACCOUNT_SWITCH_ROLLOVER_CANCEL_TIMEOUT_MS,
        orElse: () => Effect.succeed("timeout" as const),
      }),
      Effect.ensuring(Effect.forkDetach(Fiber.interrupt(cancel))),
    );
    if (out === "ended") return yield* stop();
    if (out === "timeout" || out === ABORTED) {
      const to = out === "timeout" && !c.interruptRequested && !closing;
      return yield* stop(to ? "timeout" : r.ic ? "interrupted" : null, to);
    }
    const prep = Effect.suspend(() => (live(c) ? host.prepare(c) : Effect.succeed(null)));
    const stopped = yield* cb(prep);
    if (!stopped) return yield* stop("interrupted");
    const gf = yield* Effect.forkDetach(Effect.ignore(rt.gracefulShutdown!));
    const grace = yield* race(Fiber.await(gf));
    yield* host.closeScope;
    if (grace === ABORTED || !live(c)) return yield* stop("interrupted");
    const res = yield* race(Effect.exit(host.resume(c)));
    if (res === ABORTED || Exit.isFailure(res)) {
      const err = res === ABORTED ? "interrupted" : { cause: Cause.squash(res.cause) };
      return yield* stop(err, true);
    }
    const cont = Effect.gen(function* () {
      if (active === r) active = null;
      const fail = (reason: StopReason) => Effect.as(end(reason), "stop" as const);
      if (!live(c)) return yield* fail("interrupted");
      count += 1;
      const text = buildAccountSwitchRolloverPrompt(stopped);
      const ex = yield* Effect.exit(host.continueTurn(c, text));
      if (Exit.isSuccess(ex)) return "rolled" as const;
      return yield* fail({ cause: Cause.squash(ex.cause) });
    });
    return yield* cb(cont);
  });
  return {
    onTurnStarted: Effect.fnUntraced(function* (c: Turn) {
      const init = host.getRuntime();
      if (closing || !init.accountChanged || !init.gracefulShutdown) return;
      trackedId = c.providerTurnId;
      count = 0;
      steer = false;
      const loop = Effect.gen(function* () {
        for (let changed = false; ;) {
          if (count >= MAX_ACCOUNT_SWITCH_ROLLOVERS_PER_TURN) return;
          yield* Effect.sleep(
            changed ? ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS : ACCOUNT_SWITCH_ROLLOVER_POLL_MS,
          );
          const rt = host.getRuntime();
          if (!live(c) || !rt.accountChanged || !rt.gracefulShutdown) return;
          changed = yield* rt.accountChanged;
          if (!changed || !safe(c)) continue;
          const out = yield* host.transitionPermit.withPermit(execute(c));
          if (out === "stop") return;
          if (out === "rolled") changed = false;
        }
      });
      watcher = yield* Effect.forkIn(loop, host.scope);
    }),
    setSteerPending: (c: Turn, pending: boolean) => {
      if (trackedId === c.providerTurnId) steer = pending;
    },
    isSafeTurn: (c: Turn) => safe(c),
    abortActiveRollover: (id: ProviderTurnId) => abort(id),
    interceptPrompt: (c: Turn, seq: number, res?: { readonly stopReason: string }) => {
      if (active?.turnId !== c.providerTurnId || active.seq !== seq) return false;
      const out = !res ? "failed" : res.stopReason === "cancelled" ? "cancelled" : "ended";
      const take = out !== "ended" && !c.interruptRequested && !closing;
      if (take) active.ic = true;
      Deferred.doneUnsafe(active.settled, Exit.succeed(take ? out : "ended"));
      return take;
    },
    stopTracking: (id?: ProviderTurnId) =>
      Effect.suspend(() => {
        if (id === undefined) closing = true;
        abort(id);
        if (!trackedId || (id !== undefined && trackedId !== id)) return Effect.void;
        const w = watcher;
        trackedId = watcher = undefined;
        return w ? Effect.asVoid(Effect.forkDetach(Fiber.interrupt(w))) : Effect.void;
      }),
  };
}

export type AcpAccountSwitchRolloverController<Turn extends TurnView> = ReturnType<
  typeof createAcpAccountSwitchRolloverController<Turn, unknown>
> & {
  readonly isSafeNow: () => boolean;
};

type Rt = AcpSessionRuntime.AcpSessionRuntime["Service"];
type StartRes = AcpSessionRuntime.AcpSessionRuntimeStartResult;
type Sized = { readonly size: number };
type SubagentView = {
  readonly task: OrchestrationV2Subagent;
  readonly childSessionId: string | null;
};
type TurnAdapterView<OutcomeCheck = unknown> = TurnView & {
  readonly nativeThreadId: string;
  readonly input: {
    readonly threadId: ThreadId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  };
  readonly tools: ReadonlyMap<string, unknown>;
  readonly subagents: ReadonlyMap<string, SubagentView>;
  runtime: Rt;
  finalized: boolean;
  interrupted: boolean;
  promptSettled: boolean;
  promptDispatched: Deferred.Deferred<void, never>;
  promptWireSettled: Deferred.Deferred<void, never>;
  foregroundIdle: Deferred.Deferred<void>;
  replyOpen: boolean;
  promptSentAt: number | null;
  inactivityWatchdog: Fiber.Fiber<void, never> | undefined;
  turnOutcomeCheck: OutcomeCheck | undefined;
  inactivityOutcomeCheck: OutcomeCheck | undefined;
};
type MapVal<M> = M extends ReadonlyMap<string, infer V> ? V : never;

export function createAcpAccountSwitchRolloverAdapterController<
  Turn extends TurnAdapterView<OutcomeCheck>,
  OutcomeCheck,
  Pending extends Sized,
  EStart,
  EConfig,
  EReady,
>(host: {
  readonly sessionScope: Scope.Scope;
  readonly runtimeTransitionPermit: Semaphore.Semaphore;
  readonly runtimeCallbackPermit: Semaphore.Semaphore;
  readonly runtimeCallbackGeneration: Ref.Ref<number>;
  readonly activeTurn: Ref.Ref<Turn | null>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly loadingSessionId: Ref.Ref<string | null>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly runtimeRestartRequired: Ref.Ref<boolean>;
  readonly pendingRuntimeRequests: Ref.Ref<Pending>;
  readonly hasRunningDetachedCommand: () => boolean;
  readonly openAgentRequests: () => Set<string>;
  readonly agentRequests: Sized;
  readonly steerInjections: Sized;
  readonly getRuntime: () => Rt;
  readonly takeRuntimeScope: () => Scope.Closeable | undefined;
  readonly foregroundIdleController:
    | {
        readonly getOpenSlot: (sessionId: string) => unknown;
        readonly isWireOpenOrStopping: () => boolean;
        readonly cancelTurnProbe: (turn: Turn) => Effect.Effect<void>;
      }
    | undefined;
  readonly promptInactivityTimeoutMillis: number | undefined;
  readonly onTurnRuntimeReady:
    | ((input: {
        readonly sessionId: string;
        readonly runtime: Rt;
        readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
      }) => Effect.Effect<void, EReady>)
    | undefined;
  readonly watchPromptOutcome:
    | ((sessionId: string, turnStart?: OutcomeCheck, runtime?: Rt) => Effect.Effect<OutcomeCheck>)
    | undefined;
  readonly promptFailure:
    | ((cause: unknown) => OrchestrationV2ProviderFailure | undefined)
    | undefined;
  readonly clearPromptDelivery: (turn: Turn) => void;
  readonly isBlockingTool: (tool: MapVal<Turn["tools"]>, turn: Turn) => boolean;
  readonly subagentBlocksSettlement: (status: OrchestrationV2Subagent["status"]) => boolean;
  readonly quarantineNativeTransport: (generation: number) => Effect.Effect<void>;
  readonly advanceCallbackGeneration: Effect.Effect<number>;
  readonly closeTextStreams: (turn: Turn) => Effect.Effect<void>;
  readonly emitSubagent: (
    turn: Turn,
    update: {
      readonly nativeTaskId: string;
      readonly prompt: string;
      readonly title: string | null;
      readonly model: string | null;
      readonly status: "cancelled";
      readonly childSessionId: string | null;
      readonly result: null;
    },
  ) => Effect.Effect<void>;
  readonly stopSubagentTranscriptFollower: (
    subagent: MapVal<Turn["subagents"]>,
  ) => Effect.Effect<void>;
  readonly startAcpRuntime: (
    threadId: ThreadId,
    sessionId: string,
  ) => Effect.Effect<StartRes, EStart>;
  readonly setActiveSessionSetup: (setup: StartRes) => Effect.Effect<void>;
  readonly configureSession: (
    setup: StartRes,
    selection: ModelSelection,
    runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  ) => Effect.Effect<void, EConfig>;
  readonly watchPromptInactivity: (
    turn: Turn,
    generation: number,
    timeoutMillis: number,
    dispatched: Deferred.Deferred<void, never>,
  ) => Effect.Effect<void>;
  readonly followPrompt: (
    turn: Turn,
    prompt: () => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
    settle: {
      readonly generation: number;
      readonly checkPromptOutcome: OutcomeCheck | undefined;
      readonly promptParts: null;
      readonly compactSession: undefined;
    },
  ) => Effect.Effect<void>;
  readonly requireRuntimeRestart: Effect.Effect<void>;
  readonly terminalizeOpenForegroundTools: (turn: Turn, status: "failed") => Effect.Effect<void>;
  readonly finalizeTurn: (
    turn: Turn,
    status: "interrupted" | "failed",
    failure?: OrchestrationV2ProviderFailure,
  ) => Effect.Effect<void>;
}): AcpAccountSwitchRolloverController<Turn> {
  const quarantine = Effect.gen(function* () {
    yield* host.quarantineNativeTransport(yield* Ref.get(host.runtimeCallbackGeneration));
    yield* host.advanceCallbackGeneration;
    host.openAgentRequests().clear();
  });

  const controller = createAcpAccountSwitchRolloverController<Turn, EStart | EConfig | EReady>({
    scope: host.sessionScope,
    transitionPermit: host.runtimeTransitionPermit,
    callbackPermit: host.runtimeCallbackPermit,
    getRuntime: host.getRuntime,
    closeScope: Effect.suspend(() => {
      const scope = host.takeRuntimeScope();
      return scope ? Scope.close(scope, Exit.void).pipe(Effect.ignore) : Effect.void;
    }),
    isLive: (c) =>
      Ref.getUnsafe(host.activeTurn) === c &&
      !(c.finalized || c.interrupted || c.interruptRequested),
    isSafe: (c) =>
      !c.promptSettled &&
      Deferred.isDoneUnsafe(c.promptDispatched) &&
      !Deferred.isDoneUnsafe(c.promptWireSettled) &&
      !host.foregroundIdleController?.getOpenSlot(c.nativeThreadId) &&
      !host.foregroundIdleController?.isWireOpenOrStopping() &&
      Ref.getUnsafe(host.pendingRuntimeRequests).size === 0 &&
      !host.hasRunningDetachedCommand() &&
      host.openAgentRequests().size + host.agentRequests.size + host.steerInjections.size === 0 &&
      ![...c.tools.values()].some((tool) => host.isBlockingTool(tool as MapVal<Turn["tools"]>, c)),
    onArmed: (c) => host.foregroundIdleController?.cancelTurnProbe(c) ?? Effect.void,
    prepare: Effect.fnUntraced(function* (c) {
      host.clearPromptDelivery(c);
      yield* quarantine;
      yield* host.closeTextStreams(c);
      const stopped: Array<Sub> = [];
      for (const s of c.subagents.values()) {
        if (!host.subagentBlocksSettlement(s.task.status)) continue;
        const id = s.task.nativeTaskRef?.nativeId ?? s.task.id;
        stopped.push({ nativeTaskId: id, title: s.task.title });
        yield* host.emitSubagent(c, {
          nativeTaskId: id,
          prompt: s.task.prompt,
          title: s.task.title,
          model: s.task.model,
          status: "cancelled",
          childSessionId: s.childSessionId,
          result: null,
        });
        yield* host.stopSubagentTranscriptFollower(s as MapVal<Turn["subagents"]>);
      }
      return stopped;
    }),
    resume: Effect.fnUntraced(function* (c) {
      const start = host.startAcpRuntime(c.input.threadId, c.nativeThreadId);
      const act = yield* Effect.ensuring(start, Ref.set(host.loadingSessionId, null));
      yield* Ref.set(host.activeSessionId, act.sessionId);
      yield* host.setActiveSessionSetup(act);
      const activeRuntime = host.getRuntime();
      yield* activeRuntime.drainEvents;
      const sel = (yield* Ref.get(host.activeSelection)) ?? c.input.modelSelection;
      yield* host.configureSession(act, sel, c.input.runtimePolicy);
      yield* Ref.set(host.runtimeRestartRequired, false);
      const ready = host.onTurnRuntimeReady;
      if (ready)
        yield* ready({
          sessionId: act.sessionId,
          runtime: activeRuntime,
          runtimePolicy: c.input.runtimePolicy,
        });
      c.runtime = activeRuntime;
    }),
    continueTurn: Effect.fnUntraced(function* (c, text) {
      const gen = yield* Ref.get(host.runtimeCallbackGeneration);
      const wo = host.watchPromptOutcome;
      const check = wo ? yield* wo(c.nativeThreadId, undefined, c.runtime) : undefined;
      c.turnOutcomeCheck = c.inactivityOutcomeCheck = check;
      c.foregroundIdle = Deferred.makeUnsafe();
      c.promptWireSettled = Deferred.makeUnsafe();
      c.promptDispatched = Deferred.makeUnsafe();
      c.replyOpen = false;
      c.promptSentAt = yield* Clock.currentTimeMillis;
      const ms = host.promptInactivityTimeoutMillis;
      if (ms !== undefined) {
        const wd = c.inactivityWatchdog;
        if (wd) yield* Effect.forkDetach(Fiber.interrupt(wd));
        const f = host.watchPromptInactivity(c, gen, ms, c.promptDispatched);
        c.inactivityWatchdog = yield* Effect.forkIn(f, host.sessionScope);
      }
      const opts = { dispatched: c.promptDispatched, released: c.foregroundIdle };
      const send = () => c.runtime.prompt({ prompt: [{ type: "text", text }] }, opts);
      yield* host
        .followPrompt(c, send, {
          generation: gen,
          checkPromptOutcome: check,
          promptParts: null,
          compactSession: undefined,
        })
        .pipe(Effect.forkIn(host.sessionScope));
    }),
    stopTurn: Effect.fnUntraced(function* (c, reason) {
      if (reason === "timeout") yield* quarantine;
      yield* host.requireRuntimeRestart;
      if (c.finalized || reason === null) return;
      if (reason === "interrupted") {
        if (!c.interruptRequested) return;
        c.interrupted = true;
        return yield* host.finalizeTurn(c, "interrupted");
      }
      yield* host.terminalizeOpenForegroundTools(c, "failed");
      const msg = "Account-switch rollover timed out.";
      const failure =
        reason === "timeout"
          ? makeProviderFailure({ class: "provider_error", message: msg, retryable: true })
          : (host.promptFailure?.(reason.cause) ??
            makeProviderFailure({ cause: reason.cause, class: "provider_error" }));
      yield* host.finalizeTurn(c, "failed", failure);
    }),
  });
  return {
    ...controller,
    isSafeNow: () => {
      const c = Ref.getUnsafe(host.activeTurn);
      return c !== null && controller.isSafeTurn(c);
    },
  };
}
