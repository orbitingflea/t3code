import {
  ANYTASK_WS_METHODS,
  type AnytaskSnapshot,
  type AnytaskState,
  type AnytaskSubscribeBoardInput,
  rollupAnytaskThreadStatuses,
} from "@t3tools/contracts/fork/anytaskDashboard";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createEnvironmentSubscriptionAtomFamily } from "../state/runtime.ts";

const ROLLUP_IDLE_TTL_MS = 5 * 60_000;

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

function nextThreadRollup(
  previous: Readonly<Record<string, AnytaskState>>,
  snapshot: AnytaskSnapshot | null,
): Readonly<Record<string, AnytaskState>> {
  if (snapshot?.status === "unavailable") return EMPTY_ANYTASK_THREAD_ROLLUP;
  if (snapshot?.status !== "ready") return previous;
  const next = snapshot.threadRollup ?? rollupAnytaskThreadStatuses(snapshot.tasks);
  return threadRollupEqual(previous, next) ? previous : next;
}

const UNSUPPORTED_BOARD: AnytaskSnapshot = {
  status: "unavailable",
  tasks: [],
  totalDoneCount: 0,
  threadRollup: null,
  message: "Update this server to see its tasks here.",
};

/** Task boards the server pushes on change, so watching one sends the environment no requests. */
export function createAnytaskBoardAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  input: AnytaskSubscribeBoardInput = {},
) {
  const boardAtom = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:anytask-board",
    // A server without this method answers with an unknown-tag defect. The subscription starts
    // again with the server's next session, while decode and transport errors keep retrying.
    subscribe: (subscribeInput: AnytaskSubscribeBoardInput) =>
      Stream.unwrap(
        Effect.map(Queue.unbounded<AnytaskSnapshot>(), (fallback) =>
          Stream.merge(
            subscribe(ANYTASK_WS_METHODS.subscribeBoard, subscribeInput, {
              onUnsupportedMethod: () =>
                Queue.offer(fallback, UNSUPPORTED_BOARD).pipe(Effect.asVoid),
            }),
            Stream.fromQueue(fallback),
          ),
        ),
      ),
  });
  const anytaskBoardAtom = (environmentId: EnvironmentId) => boardAtom({ environmentId, input });

  const anytaskThreadRollupAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      nextThreadRollup(
        Option.getOrElse(
          get.self<Readonly<Record<string, AnytaskState>>>(),
          () => EMPTY_ANYTASK_THREAD_ROLLUP,
        ),
        AsyncResult.getOrElse(get(anytaskBoardAtom(environmentId)), () => null),
      ),
    ).pipe(
      Atom.setIdleTTL(ROLLUP_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:anytask-thread-rollup:${environmentId}`),
    ),
  );

  return { anytaskBoardAtom, anytaskThreadRollupAtom };
}
