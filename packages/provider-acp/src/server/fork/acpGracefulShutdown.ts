import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";

const wallClock = Clock.Clock.defaultValue();

export const makeAcpGracefulShutdownController = Effect.gen(function* () {
  const inProgressRef = yield* Ref.make(false);

  const runUnlessInProgress = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Ref.get(inProgressRef).pipe(
      Effect.flatMap((inProgress) => (inProgress ? Effect.void : effect)),
    );

  const makeGracefulShutdown = <TError, TPrompt, TStart extends { readonly _tag: string }>(input: {
    readonly timeout: Duration.Input | undefined;
    readonly stoppingRef: Ref.Ref<boolean>;
    readonly terminationErrorRef: Ref.Ref<Option.Option<TError>>;
    readonly activePromptRef: Ref.Ref<Option.Option<TPrompt>>;
    readonly startStateRef: Ref.Ref<TStart>;
    readonly endOutgoingIfIdle: Effect.Effect<boolean>;
    readonly child: Pick<ChildProcessSpawner.ChildProcessHandle, "exitCode">;
    readonly useWallClock?: boolean | undefined;
  }): { readonly gracefulShutdown: Effect.Effect<void> } | {} => {
    if (input.timeout === undefined) return {};
    const timeout = input.timeout;
    const waitExit = input.child.exitCode.pipe(Effect.ignore, Effect.timeoutOption(timeout));
    return {
      gracefulShutdown: Effect.uninterruptible(
        Effect.gen(function* () {
          if (
            (yield* Ref.get(input.stoppingRef)) ||
            Option.isSome(yield* Ref.get(input.terminationErrorRef)) ||
            Option.isSome(yield* Ref.get(input.activePromptRef)) ||
            (yield* Ref.get(input.startStateRef))._tag !== "Started"
          ) {
            return;
          }
          yield* Ref.set(inProgressRef, true);
          if (!(yield* input.endOutgoingIfIdle)) return;
          yield* Ref.set(input.stoppingRef, true);
          yield* input.useWallClock === false
            ? waitExit
            : Effect.provideService(waitExit, Clock.Clock, wallClock);
        }).pipe(Effect.ensuring(Ref.set(inProgressRef, false))),
      ),
    };
  };

  return { runUnlessInProgress, makeGracefulShutdown };
});
