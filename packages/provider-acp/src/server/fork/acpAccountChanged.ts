import * as Effect from "effect/Effect";

interface AccountRuntime {
  readonly accountChanged?: Effect.Effect<boolean>;
}

export const acpAccountChanged = (runtime: AccountRuntime): Effect.Effect<boolean> =>
  runtime.accountChanged ?? Effect.succeed(false);

/** Asks again when the runtime was replaced while the answer was on its way. */
export const acpAccountChangedProbe = (
  getRuntime: () => AccountRuntime,
): { readonly accountChanged?: Effect.Effect<boolean> } =>
  getRuntime().accountChanged === undefined
    ? {}
    : {
        accountChanged: Effect.gen(function* () {
          while (true) {
            const runtime = getRuntime();
            const changed = yield* acpAccountChanged(runtime);
            if (getRuntime() === runtime) return changed;
          }
        }),
      };
