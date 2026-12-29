import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

interface ScreenUse {
  /** The environment of the thread on screen, or nothing on a page without a thread. */
  readonly viewedEnvironmentId: () => unknown;
  /** Whether nobody has used the app for a while, or it is in the background or hidden. */
  readonly isUserAway?: () => boolean;
}

let screenUse: ScreenUse = { viewedEnvironmentId: () => undefined };
const listeners = new Set<() => void>();

/** Each app registers how to read its screen, and calls {@link screenUseChanged} on changes. */
export function registerScreenUse(next: ScreenUse): void {
  screenUse = next;
}

export function onScreenUseChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function screenUseChanged(): void {
  for (const listener of Array.from(listeners)) listener();
}

function isUserAway(): boolean {
  return screenUse.isUserAway?.() === true;
}

/** Whether the user is here with this environment on screen. */
export function isEnvironmentViewed(environmentId: EnvironmentId): boolean {
  return !isUserAway() && screenUse.viewedEnvironmentId() === environmentId;
}

/**
 * Whether the user is here and could be looking at this environment's data. A page without a
 * thread, such as a list, shows data of every environment.
 */
export function isEnvironmentInUse(environmentId: EnvironmentId): boolean {
  if (isUserAway()) return false;
  const viewed = screenUse.viewedEnvironmentId();
  return viewed == null || viewed === environmentId;
}

/**
 * Runs `run` now, or once the user is back. A host that stops when idle counts every request as
 * use, so requests the user did not ask for must go through here. Pass `environmentId` for data
 * that lists show for every environment: it also waits while a thread of another environment is
 * on screen.
 */
export function runWhenInUse(run: () => void, environmentId?: EnvironmentId): () => void {
  return runWhen(
    () => (environmentId === undefined ? !isUserAway() : isEnvironmentInUse(environmentId)),
    run,
  );
}

function runWhen(ready: () => boolean, run: () => void): () => void {
  const attempt = () => {
    if (!ready()) return;
    listeners.delete(attempt);
    run();
  };
  listeners.add(attempt);
  attempt();
  return () => listeners.delete(attempt);
}

const waitUntil = (ready: () => boolean): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const cancel = runWhen(ready, () => resume(Effect.void));
    return Effect.sync(cancel);
  });

/** Waits until {@link isEnvironmentInUse}. */
export const awaitEnvironmentInUse = (environmentId: EnvironmentId) =>
  waitUntil(() => isEnvironmentInUse(environmentId));

/** Waits until {@link isEnvironmentViewed}. */
export const awaitEnvironmentViewed = (environmentId: EnvironmentId) =>
  waitUntil(() => isEnvironmentViewed(environmentId));
