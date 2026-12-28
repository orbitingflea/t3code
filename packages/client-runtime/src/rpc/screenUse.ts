import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

interface ScreenUse {
  /** The environment of the thread on screen, or nothing on a page without a thread. */
  readonly viewedEnvironmentId: () => unknown;
  /** Whether the app is open but nobody has used it for a while. */
  readonly isUserAway?: () => boolean;
}

let screenUse: ScreenUse = { viewedEnvironmentId: () => undefined };
const waiting = new Set<() => void>();

/** Each app registers how to read its screen, and calls {@link screenUseChanged} on changes. */
export function registerScreenUse(next: ScreenUse): void {
  screenUse = next;
}

export function screenUseChanged(): void {
  for (const attempt of Array.from(waiting)) attempt();
}

export function isEnvironmentViewed(environmentId: EnvironmentId): boolean {
  return screenUse.viewedEnvironmentId() === environmentId;
}

/**
 * Runs `run` now, or once the user is back. A host that stops when idle counts every request as
 * use, so periodic requests must go through here. Pass `environmentId` for data that lists show
 * for every environment: it also waits while a thread of another environment is on screen.
 */
export function runWhenInUse(run: () => void, environmentId?: EnvironmentId): () => void {
  const attempt = () => {
    if (screenUse.isUserAway?.() === true) return;
    const viewed = screenUse.viewedEnvironmentId();
    if (environmentId !== undefined && viewed != null && viewed !== environmentId) return;
    waiting.delete(attempt);
    run();
  };
  waiting.add(attempt);
  attempt();
  return () => waiting.delete(attempt);
}
