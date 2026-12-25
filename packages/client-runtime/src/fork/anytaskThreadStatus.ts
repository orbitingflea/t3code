import {
  ANYTASK_WS_METHODS,
  type AnytaskGetBoardInput,
  type AnytaskState,
  rollupAnytaskThreadStatuses,
} from "@t3tools/contracts/fork/anytaskDashboard";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentRpcQueryAtomFamily } from "../state/runtime.ts";

export const ANYTASK_BOARD_POLL_INTERVAL_MS = 5_000;
export const ANYTASK_MOBILE_POLL_INTERVAL_MS = 15_000;
export const ANYTASK_UNAVAILABLE_POLL_INTERVAL_MS = 30_000;

export const EMPTY_ANYTASK_INPUT: AnytaskGetBoardInput = {};
export const ANYTASK_ROLLUP_ONLY_INPUT: AnytaskGetBoardInput = { rollupOnly: true };

export type DisplayAnytaskState = Exclude<AnytaskState, "todo">;

const ANYTASK_STATUS_EMOJI: Readonly<Record<DisplayAnytaskState, string>> = {
  blocked: "\u{1f514}",
  in_progress: "\u23e9",
  done: "\u2705",
};

const EMPTY_ANYTASK_THREAD_ROLLUP: Readonly<Record<string, AnytaskState>> = {};

export const EMPTY_ANYTASK_THREAD_ROLLUP_ATOM = Atom.make<Readonly<Record<string, AnytaskState>>>(
  EMPTY_ANYTASK_THREAD_ROLLUP,
).pipe(Atom.withLabel("environment-data:anytask-thread-rollup:empty"));

export const IDLE_ANYTASK_POLL_MOUNT_ATOM = Atom.make(null).pipe(
  Atom.withLabel("environment-data:anytask-board:idle"),
);

export function resolveDisplayAnytaskState(
  rollup: Readonly<Record<string, AnytaskState>>,
  threadId: ThreadId,
): DisplayAnytaskState | null {
  const value = Object.hasOwn(rollup, threadId) ? rollup[threadId] : undefined;
  return value === "blocked" || value === "in_progress" || value === "done" ? value : null;
}

export function formatAnytaskThreadStatusPrefix(state: DisplayAnytaskState | null): string | null {
  return state === null ? null : `${ANYTASK_STATUS_EMOJI[state]} `;
}

export function resolveAnytaskThreadStatusPrefix(
  rollup: Readonly<Record<string, AnytaskState>>,
  threadId: ThreadId,
): string | null {
  return formatAnytaskThreadStatusPrefix(resolveDisplayAnytaskState(rollup, threadId));
}

function threadRollupEqual(
  left: Readonly<Record<string, AnytaskState>>,
  right: Readonly<Record<string, AnytaskState>>,
): boolean {
  if (left === right) return true;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

export function createAnytaskBoardAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options?: {
    readonly input?: AnytaskGetBoardInput;
    readonly pollIntervalMs?: number;
  },
) {
  const defaultInput = options?.input ?? EMPTY_ANYTASK_INPUT;
  const pollIntervalMs = options?.pollIntervalMs ?? ANYTASK_BOARD_POLL_INTERVAL_MS;

  const retainedThreadRollupFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<Readonly<Record<string, AnytaskState>>>(EMPTY_ANYTASK_THREAD_ROLLUP).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:anytask-thread-rollup:${environmentId}`),
    ),
  );

  const baseAnytaskBoardAtom = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:anytask-board",
    tag: ANYTASK_WS_METHODS.getBoard,
    staleTimeMs: 0,
    execute: (input, _emit, previous) => {
      const knownRollupVersion = input.rollupOnly
        ? (Option.getOrUndefined(previous)?.rollupVersion ?? undefined)
        : undefined;
      return request(
        ANYTASK_WS_METHODS.getBoard,
        knownRollupVersion === undefined ? input : { ...input, knownRollupVersion },
      );
    },
    onAnswer: (target, snapshot, registry) =>
      Effect.sync(() => {
        const rollupAtom = retainedThreadRollupFamily(target.environmentId);
        const current = registry.get(rollupAtom);
        if (snapshot.status === "ready") {
          if (snapshot.unchanged === true) return;
          const next = snapshot.threadRollup ?? rollupAnytaskThreadStatuses(snapshot.tasks);
          if (!threadRollupEqual(current, next)) {
            registry.set(rollupAtom, next);
          }
        } else if (snapshot.status === "unavailable" && current !== EMPTY_ANYTASK_THREAD_ROLLUP) {
          registry.set(rollupAtom, EMPTY_ANYTASK_THREAD_ROLLUP);
        }
      }),
  });

  const pollingAnytaskBoardFamily = Atom.family((environmentId: EnvironmentId) => {
    const base = baseAnytaskBoardAtom({ environmentId, input: defaultInput });
    return Atom.transform(
      base,
      (get) => {
        const value = get(base);
        if (!value.waiting) {
          const snapshot = AsyncResult.getOrElse(value, () => null);
          const delayMs =
            snapshot?.status === "unavailable"
              ? ANYTASK_UNAVAILABLE_POLL_INTERVAL_MS
              : pollIntervalMs;
          // oxlint-disable-next-line effecttsgo/global-timers -- Atom subscriptions run outside an Effect runtime.
          const handle = setTimeout(() => get.refresh(base), delayMs);
          get.addFinalizer(() => clearTimeout(handle));
        }
        return value;
      },
      { initialValueTarget: base },
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:anytask-board:${environmentId}`));
  });

  return {
    anytaskBoardAtom(target: {
      readonly environmentId: EnvironmentId;
      readonly input: AnytaskGetBoardInput;
    }) {
      return pollingAnytaskBoardFamily(target.environmentId);
    },
    anytaskThreadRollupAtom(environmentId: EnvironmentId) {
      return retainedThreadRollupFamily(environmentId);
    },
  };
}
