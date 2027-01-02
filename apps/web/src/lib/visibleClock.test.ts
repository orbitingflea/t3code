import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ClockStore } from "@t3tools/client-runtime/clock";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadPopout } from "../threadPopoutStore";
import { visibleClock } from "./visibleClock";

function fakeWindow(visibilityState: DocumentVisibilityState) {
  const document = Object.assign(new EventTarget(), { visibilityState });
  const setVisibility = (next: DocumentVisibilityState) => {
    document.visibilityState = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const view = Object.assign(new EventTarget(), { document }) as unknown as Window;
  return { view, setVisibility };
}

/** The desktop app's main window, with fresh modules that listen to its bridge. */
async function desktopWindow(visibilityState: DocumentVisibilityState) {
  const { view, setVisibility } = fakeWindow(visibilityState);
  let setHidden: (hidden: boolean) => void = () => {};
  Object.assign(view, {
    desktopBridge: {
      onWindowHiddenStateChange: (listener: (hidden: boolean) => void) => {
        setHidden = listener;
        return () => {};
      },
    },
  });
  vi.stubGlobal("window", view);
  vi.resetModules();
  const [clock, activity] = await Promise.all([
    import("./visibleClock"),
    import("./documentActivity"),
  ]);
  return { view, setVisibility, setHidden, ...clock, ...activity };
}

function fakeClock() {
  const listeners = new Set<() => void>();
  const clock: ClockStore<number> = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => 0,
  };
  return { clock, listeners };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("visibleClock", () => {
  it("drops the clock while the window is hidden and notifies on return", () => {
    const { view, setVisibility } = fakeWindow("visible");
    const { clock, listeners } = fakeClock();
    const listener = vi.fn();

    const unsubscribe = visibleClock(clock, view).subscribe(listener);
    expect(listeners.size).toBe(1);

    setVisibility("hidden");
    expect(listeners.size).toBe(0);

    setVisibility("visible");
    expect(listeners.size).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it("does not start the clock in a hidden window", () => {
    const { view } = fakeWindow("hidden");
    const { clock, listeners } = fakeClock();

    visibleClock(clock, view).subscribe(() => {});
    expect(listeners.size).toBe(0);
  });

  it("drops the main window's clock when desktop reports it hidden", async () => {
    const { view, setHidden, visibleClock: freshVisibleClock } = await desktopWindow("visible");
    const { clock, listeners } = fakeClock();
    freshVisibleClock(clock, view).subscribe(() => {});
    expect(listeners.size).toBe(1);

    setHidden(true);
    expect(listeners.size).toBe(0);

    setHidden(false);
    expect(listeners.size).toBe(1);
  });

  it("counts no return while desktop keeps a hidden window's page running", async () => {
    const { view, setHidden, setVisibility, subscribePageReturn } = await desktopWindow("hidden");
    const onReturn = vi.fn();
    subscribePageReturn(onReturn);

    setHidden(true);
    setVisibility("visible");
    setVisibility("hidden");
    expect(onReturn).not.toHaveBeenCalled();

    setVisibility("visible");
    expect(onReturn).toHaveBeenCalledTimes(1);

    // A pop-out kept the page in use all along, so its main window coming back is no return.
    setHidden(true);
    setHidden(false);
    expect(onReturn).toHaveBeenCalledTimes(1);

    // The user comes back while a capture still runs.
    setVisibility("hidden");
    setHidden(true);
    setVisibility("visible");
    view.dispatchEvent(new Event("focus"));
    expect(onReturn).toHaveBeenCalledTimes(2);
  });

  it("keeps pop-out visibility listeners separate from the main window's desktop hidden state", async () => {
    const { view, setHidden, subscribeWindowInView } = await desktopWindow("visible");
    const popout = fakeWindow("visible");
    const shared = vi.fn();
    const popoutOnly = vi.fn();

    const stopMain = subscribeWindowInView(shared, view);
    const stopPopoutShared = subscribeWindowInView(shared, popout.view);
    const stopPopoutOnly = subscribeWindowInView(popoutOnly, popout.view);

    setHidden(true);
    expect(shared).toHaveBeenCalledTimes(1);
    expect(popoutOnly).not.toHaveBeenCalled();

    stopPopoutShared();
    stopPopoutOnly();

    setHidden(false);
    expect(shared).toHaveBeenCalledTimes(2);
    stopMain();
  });
});

function fakePopout(environmentId: EnvironmentId, threadId: ThreadId, view: Window): ThreadPopout {
  const threadRef = scopeThreadRef(environmentId, threadId);
  return {
    key: scopedThreadKey(threadRef),
    name: `popout:${threadId}`,
    threadRef,
    window: view,
    chat: {} as HTMLElement,
    popups: {} as HTMLElement,
    ChatView: (() => null) as unknown as ThreadPopout["ChatView"],
    stopMirroringStyles: () => {},
  };
}

function idleShellRow(
  environmentId: EnvironmentId,
  id: string,
  status: "running" | "completed",
  completedAt: string | null,
): EnvironmentThreadShell {
  return {
    environmentId,
    id: ThreadId.make(id),
    settledOverride: null,
    latestRun: { runId: `run-${id}`, status, completedAt },
    runtime: { status: status === "running" ? "running" : "ready" },
  } as unknown as EnvironmentThreadShell;
}

describe("startScreenUse", () => {
  async function bootScreenUse() {
    const { view, setHidden } = await desktopWindow("visible");
    const [screenUseModule, popoutStoreModule, rpcModule, threadsModule] = await Promise.all([
      import("./screenUse"),
      import("../threadPopoutStore"),
      import("@t3tools/client-runtime/rpc"),
      import("@t3tools/client-runtime/state/threads"),
    ]);
    const registry = AtomRegistry.make();
    const threadsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(Atom.keepAlive);
    const saved: Array<string> = [];
    const stopSaver = threadsModule.startIdleThreadPageSaver({
      registry,
      threadsAtom,
      save: (ref) => saved.push(ref.threadId),
    });
    const finishThread = (environmentId: EnvironmentId, id: string) => {
      const current = registry.get(threadsAtom);
      registry.set(threadsAtom, [...current, idleShellRow(environmentId, id, "running", null)]);
      registry.set(threadsAtom, [
        ...current,
        idleShellRow(environmentId, id, "completed", "2026-06-20T01:00:00.000Z"),
      ]);
    };
    const dispose = () => {
      stopSaver();
      registry.dispose();
      popoutStoreModule.useThreadPopoutStore.setState({
        popouts: [],
        citations: {},
        workingKey: null,
      });
    };
    return {
      view,
      setHidden,
      screenUseModule,
      popoutStoreModule,
      rpcModule,
      saved,
      finishThread,
      dispose,
    };
  }

  it("wakes waiting requests when a minimized working pop-out is restored while the main window is hidden", async () => {
    const {
      setHidden,
      screenUseModule,
      popoutStoreModule,
      rpcModule,
      saved,
      finishThread,
      dispose,
    } = await bootScreenUse();
    const mainEnv = EnvironmentId.make("env-main");
    const popoutEnv = EnvironmentId.make("env-popout");
    const popoutWindow = fakeWindow("visible");
    const popout = fakePopout(popoutEnv, ThreadId.make("thread-1"), popoutWindow.view);

    popoutStoreModule.useThreadPopoutStore.setState({
      popouts: [popout],
      citations: {},
      workingKey: popout.key,
    });

    const stop = screenUseModule.startScreenUse({
      readMainViewedEnvironmentId: () => mainEnv,
      subscribeMainViewedEnvironment: () => () => {},
    });
    try {
      setHidden(true);
      popoutWindow.setVisibility("hidden");

      finishThread(popoutEnv, "waiting-popout");
      expect(saved).toEqual([]);

      popoutWindow.setVisibility("visible");
      expect(saved).toEqual(["waiting-popout"]);

      popoutWindow.setVisibility("hidden");
      expect(rpcModule.isEnvironmentInUse(popoutEnv)).toBe(false);

      stop();
      expect(rpcModule.isEnvironmentInUse(popoutEnv)).toBe(true);
    } finally {
      stop();
      dispose();
    }
  });

  it("tracks visibility across pop-out switches and keeps main-window wakeups after pop-out close", async () => {
    const { setHidden, screenUseModule, popoutStoreModule, saved, finishThread, dispose } =
      await bootScreenUse();
    const mainEnv = EnvironmentId.make("env-main");
    const popoutAEnv = EnvironmentId.make("env-popout-a");
    const popoutBEnv = EnvironmentId.make("env-popout-b");
    const popoutAWindow = fakeWindow("visible");
    const popoutBWindow = fakeWindow("visible");
    const popoutA = fakePopout(popoutAEnv, ThreadId.make("thread-a"), popoutAWindow.view);
    const popoutB = fakePopout(popoutBEnv, ThreadId.make("thread-b"), popoutBWindow.view);

    const stop = screenUseModule.startScreenUse({
      readMainViewedEnvironmentId: () => mainEnv,
      subscribeMainViewedEnvironment: () => () => {},
    });
    try {
      setHidden(true);
      popoutStoreModule.useThreadPopoutStore.setState({
        popouts: [popoutA, popoutB],
        citations: {},
        workingKey: popoutA.key,
      });

      popoutStoreModule.useThreadPopoutStore.setState({ workingKey: popoutB.key });
      popoutAWindow.setVisibility("hidden");
      popoutBWindow.setVisibility("hidden");

      finishThread(popoutBEnv, "waiting-b");
      expect(saved).toEqual([]);

      popoutAWindow.setVisibility("visible");
      expect(saved).toEqual([]);

      popoutBWindow.setVisibility("visible");
      expect(saved).toEqual(["waiting-b"]);

      popoutStoreModule.useThreadPopoutStore.setState({
        popouts: [],
        citations: {},
        workingKey: null,
      });

      finishThread(mainEnv, "waiting-main");
      expect(saved).toEqual(["waiting-b"]);

      setHidden(false);
      expect(saved).toEqual(["waiting-b", "waiting-main"]);
    } finally {
      stop();
      dispose();
    }
  });
});
