import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface ThreadOpeningSources {
  readonly hasThread: (get: Atom.AtomContext) => boolean;
  readonly hasError: (get: Atom.AtomContext) => boolean;
  readonly deleted: (get: Atom.AtomContext) => boolean;
  readonly connected: (get: Atom.AtomContext) => boolean;
  readonly hasShell: (get: Atom.AtomContext) => boolean;
  readonly pendingMessage: (get: Atom.AtomContext) => { readonly failure?: string } | null;
  readonly undelivered: (get: Atom.AtomContext) => boolean;
  readonly outboxReady: (get: Atom.AtomContext) => boolean;
}

/** Whether a thread that was just created is still on its way here. */
export function createThreadOpeningAtom(sources: ThreadOpeningSources): Atom.Atom<boolean> {
  return Atom.make((get) => {
    if (
      sources.hasThread(get) ||
      sources.hasError(get) ||
      sources.deleted(get) ||
      !sources.connected(get)
    ) {
      return false;
    }
    const pending = sources.pendingMessage(get);
    if (pending === null) return sources.hasShell(get);
    if (pending.failure !== undefined) return false;
    return !sources.undelivered(get) || sources.outboxReady(get);
  });
}

/** Waits until `openingAtom` becomes false or `signal` aborts. */
export function waitForThreadOpened(
  registry: AtomRegistry.AtomRegistry,
  openingAtom: Atom.Atom<boolean>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  let stop = () => {};
  let onAbort = () => {};
  return new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    stop = registry.subscribe(
      openingAtom,
      (opening) => {
        if (!opening) resolve();
      },
      { immediate: true },
    );
  }).finally(() => {
    signal.removeEventListener("abort", onAbort);
    stop();
  });
}
