import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isLiveVoiceActiveIn } from "@t3tools/client-runtime/fork/live-voice-session";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { liveVoiceSession, type WebLiveVoiceSession } from "./liveVoiceSession";
import { createBlocks, createLiveVoiceTarget, type LiveVoiceTargetInput } from "./liveVoiceTarget";

interface ShownComposer {
  readonly key: string;
  readonly follow: () => boolean | void;
  readonly isActive?: () => boolean;
  readonly ownerWindow?: Window;
  order?: number;
}

/** Composers on screen, with the one the user turned to last at the end. */
const shownComposers: ShownComposer[] = [];
const shownListeners = new Set<() => void>();
let nextComposerOrder = 0;
let pendingFollowAll = false;
const pendingFollowWindows = new Map<Window, number>();

function setComposerOrder(composer: ShownComposer, order: number): void {
  const index = shownComposers.indexOf(composer);
  if (index < 0 || (composer.order ?? 0) >= order) return;
  shownComposers.splice(index, 1);
  composer.order = order;
  const insertAt = shownComposers.findIndex((other) => (other.order ?? 0) > order);
  if (insertAt < 0) shownComposers.push(composer);
  else shownComposers.splice(insertAt, 0, composer);
}

function scheduleFollow(ownerWindow?: Window, fallbackOrder?: number): void {
  const alreadyScheduled = pendingFollowAll || pendingFollowWindows.size > 0;
  if (ownerWindow === undefined) {
    pendingFollowAll = true;
  } else {
    const previous = pendingFollowWindows.get(ownerWindow) ?? 0;
    pendingFollowWindows.set(ownerWindow, Math.max(previous, fallbackOrder ?? 0));
  }
  if (alreadyScheduled) return;
  queueMicrotask(() => {
    const followAll = pendingFollowAll;
    const windows = new Map(pendingFollowWindows);
    pendingFollowAll = false;
    pendingFollowWindows.clear();
    if (!followAll && shownComposers.some((composer) => composer.isActive?.())) return;
    for (let index = shownComposers.length - 1; index >= 0; index -= 1) {
      const composer = shownComposers[index];
      if (!composer) continue;
      const composerWindow = composer.ownerWindow ?? window;
      if (!followAll && !windows.has(composerWindow)) continue;
      if (composer.follow()) {
        const fallback = windows.get(composerWindow);
        if (!followAll && fallback !== undefined) setComposerOrder(composer, fallback);
        return;
      }
    }
  });
}

/** Registers a composer that comes on screen; returns what to call once it is gone. */
export function showLiveVoiceComposer(composer: ShownComposer): () => void {
  const order = (composer.order ??= ++nextComposerOrder);
  const index = shownComposers.findIndex((other) => (other.order ?? 0) > order);
  if (index < 0) shownComposers.push(composer);
  else shownComposers.splice(index, 0, composer);
  for (const listener of shownListeners) listener();
  return () => {
    const at = shownComposers.indexOf(composer);
    if (at >= 0) shownComposers.splice(at, 1);
    for (const listener of shownListeners) listener();
  };
}

function subscribeShown(listener: () => void): () => void {
  shownListeners.add(listener);
  return () => shownListeners.delete(listener);
}

/** Whether a composer of this thread is on screen. */
export function useLiveVoiceComposerShown(ref: ScopedThreadRef | null): boolean {
  return useSyncExternalStore(
    subscribeShown,
    () => ref !== null && shownComposers.some(({ key }) => key === scopedThreadKey(ref)),
  );
}

function raise(key: string): void {
  const index = shownComposers.findLastIndex((composer) => composer.key === key);
  if (index < 0) return;
  const [composer] = shownComposers.splice(index, 1);
  if (!composer) return;
  composer.order = ++nextComposerOrder;
  shownComposers.push(composer);
}

/** Makes a thread the current one for live voice, as starting a conversation in it does. */
export function raiseLiveVoiceComposer(ref: ScopedThreadRef): void {
  raise(scopedThreadKey(ref));
}

/**
 * Keeps live voice in the thread the user is looking at. With several threads on screen that is
 * the one opened or typed in last. Returns the handler for focus entering the composer's editor.
 */
export function useLiveVoiceFollow(input: {
  readonly target: LiveVoiceTargetInput;
  readonly available: boolean;
  readonly fastAvailable?: boolean;
  readonly shown: boolean;
  readonly controller?: WebLiveVoiceSession;
}): () => void {
  const ownerWindow = useOwnerWindow();
  const { available, fastAvailable = available, shown } = input;
  const controller = input.controller ?? liveVoiceSession;
  const { environmentId, threadId } = input.target;
  const threadKey = threadId ? scopedThreadKey(scopeThreadRef(environmentId, threadId)) : null;
  const key = shown ? threadKey : null;
  const composerRef = useRef<ShownComposer | null>(null);

  const isActive = useStableCallback(() =>
    isLiveVoiceActiveIn(controller.getSnapshot(), environmentId, threadId),
  );
  const follow = useStableCallback(() => {
    if (isActive()) return true;
    const canTake = available && (!controller.getSnapshot().fastAgent || fastAvailable);
    const target = canTake ? createLiveVoiceTarget(input.target) : null;
    if (target === null) return false;
    void controller.retarget(target);
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this composer with the page-wide microphone session while it is on screen
  useLayoutEffect(() => {
    if (key === null) return;
    if (composerRef.current?.key !== key || composerRef.current.ownerWindow !== ownerWindow) {
      composerRef.current = { key, ownerWindow, follow, isActive };
    }
    const composer = composerRef.current;
    const hide = showLiveVoiceComposer(composer);
    return () => {
      hide();
      if (isLiveVoiceActiveIn(controller.getSnapshot(), environmentId, threadId)) {
        scheduleFollow(ownerWindow, composer.order);
      }
    };
  }, [controller, environmentId, follow, isActive, key, ownerWindow, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the microphone session when this composer becomes current or able to take it
  useLayoutEffect(() => {
    if (available && key !== null && (fastAvailable || !controller.getSnapshot().fastAgent)) {
      scheduleFollow();
    }
    if (!threadKey) return;
    if (input.target.createBlockReason) createBlocks.add(threadKey);
    else if (available) createBlocks.delete(threadKey);
  }, [available, controller, fastAvailable, input.target.createBlockReason, key, threadKey]);

  return useStableCallback(() => {
    if (key === null) return;
    raise(key);
    follow();
  });
}

const hangUp = () => void liveVoiceSession.hangUp();

/** Ends the voice conversation running in this thread; null while there is none. */
export function useLiveVoiceHangUp(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): (() => void) | null {
  const active = useSyncExternalStore(liveVoiceSession.subscribe, () =>
    isLiveVoiceActiveIn(liveVoiceSession.getSnapshot(), environmentId, threadId),
  );
  return active ? hangUp : null;
}
