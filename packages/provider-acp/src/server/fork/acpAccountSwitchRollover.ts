import type { ProviderTurnId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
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
export const buildAccountSwitchRolloverPrompt = (stopped: ReadonlyArray<Sub>): string =>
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
