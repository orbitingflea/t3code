import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createThreadOpeningAtom, waitForThreadOpened } from "./liveVoiceOpening.ts";

function makeFixture() {
  const registry = AtomRegistry.make();
  const hasThread = Atom.make(false).pipe(Atom.keepAlive);
  const hasError = Atom.make(false).pipe(Atom.keepAlive);
  const deleted = Atom.make(false).pipe(Atom.keepAlive);
  const connected = Atom.make(true).pipe(Atom.keepAlive);
  const hasShell = Atom.make(false).pipe(Atom.keepAlive);
  const pendingMessage = Atom.make<{ readonly failure?: string } | null>(null).pipe(Atom.keepAlive);
  const undelivered = Atom.make(false).pipe(Atom.keepAlive);
  const outboxReady = Atom.make(true).pipe(Atom.keepAlive);

  const openingAtom = createThreadOpeningAtom({
    hasThread: (get) => get(hasThread),
    hasError: (get) => get(hasError),
    deleted: (get) => get(deleted),
    connected: (get) => get(connected),
    hasShell: (get) => get(hasShell),
    pendingMessage: (get) => get(pendingMessage),
    undelivered: (get) => get(undelivered),
    outboxReady: (get) => get(outboxReady),
  });

  return {
    registry,
    hasThread,
    hasError,
    deleted,
    connected,
    hasShell,
    pendingMessage,
    undelivered,
    outboxReady,
    openingAtom,
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("liveVoiceOpening", () => {
  it("does not wait when an undelivered pending message cannot be sent because the thread list is not live", async () => {
    const f = makeFixture();
    f.registry.set(f.pendingMessage, {});
    f.registry.set(f.undelivered, true);
    f.registry.set(f.outboxReady, false);

    expect(f.registry.get(f.openingAtom)).toBe(false);
    await waitForThreadOpened(f.registry, f.openingAtom, new AbortController().signal);
  });

  it("stops waiting if outbox readiness drops while an undelivered message is queued", async () => {
    const f = makeFixture();
    f.registry.set(f.pendingMessage, {});
    f.registry.set(f.undelivered, true);
    f.registry.set(f.outboxReady, true);

    let resolved = false;
    const waiting = waitForThreadOpened(
      f.registry,
      f.openingAtom,
      new AbortController().signal,
    ).then(() => {
      resolved = true;
    });

    await flushMicrotasks();
    expect(resolved).toBe(false);

    f.registry.set(f.outboxReady, false);
    await waiting;
    expect(resolved).toBe(true);
  });

  it("keeps waiting after outbox delivery until the thread loads, even if shell sync drops", async () => {
    const f = makeFixture();
    f.registry.set(f.pendingMessage, {});
    f.registry.set(f.undelivered, true);
    f.registry.set(f.outboxReady, true);

    let resolved = false;
    const waiting = waitForThreadOpened(
      f.registry,
      f.openingAtom,
      new AbortController().signal,
    ).then(() => {
      resolved = true;
    });

    await flushMicrotasks();
    expect(resolved).toBe(false);

    // Delivery finished: thread loading is no longer suppressed by the outbox.
    f.registry.set(f.undelivered, false);
    f.registry.set(f.outboxReady, false);
    await flushMicrotasks();
    expect(resolved).toBe(false);

    f.registry.set(f.hasThread, true);
    await waiting;
    expect(resolved).toBe(true);
  });
});
