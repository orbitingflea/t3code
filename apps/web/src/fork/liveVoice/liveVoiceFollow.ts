import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isLiveVoiceActiveIn } from "@t3tools/client-runtime/fork/live-voice-session";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect, useSyncExternalStore } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { liveVoiceSession, type WebLiveVoiceSession } from "./liveVoiceSession";
import { createBlocks, createLiveVoiceTarget, type LiveVoiceTargetInput } from "./liveVoiceTarget";

interface ShownComposer {
  readonly key: string;
  readonly follow: () => void;
}

/** Composers on screen, with the one the user turned to last at the end. */
const shownComposers: ShownComposer[] = [];
const shownListeners = new Set<() => void>();

/** Registers a composer that comes on screen; returns what to call once it is gone. */
export function showLiveVoiceComposer(composer: ShownComposer): () => void {
  shownComposers.push(composer);
  for (const listener of shownListeners) listener();
  return () => {
    shownComposers.splice(shownComposers.indexOf(composer), 1);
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
  if (index >= 0) shownComposers.push(...shownComposers.splice(index, 1));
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
  readonly shown: boolean;
  readonly controller?: WebLiveVoiceSession;
}): () => void {
  const { available, shown } = input;
  const controller = input.controller ?? liveVoiceSession;
  const { environmentId, threadId } = input.target;
  const threadKey = threadId ? scopedThreadKey(scopeThreadRef(environmentId, threadId)) : null;
  const key = shown ? threadKey : null;

  const follow = useStableCallback(() => {
    const target = available ? createLiveVoiceTarget(input.target) : null;
    if (target !== null) void controller.retarget(target);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this composer with the page-wide microphone session while it is on screen
  useLayoutEffect(() => {
    if (key === null) return;
    const hide = showLiveVoiceComposer({ key, follow });
    return () => {
      hide();
      if (
        isLiveVoiceActiveIn(controller.getSnapshot(), environmentId, threadId) &&
        !shownComposers.some((other) => other.key === key)
      ) {
        shownComposers.at(-1)?.follow();
      }
    };
  }, [controller, environmentId, follow, key, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the microphone session when this composer becomes current or able to take it
  useLayoutEffect(() => {
    if (available && key !== null && shownComposers.at(-1)?.key === key) follow();
    if (!threadKey || !input.target.createBlockReason) return;
    const entry = { key: threadKey };
    createBlocks.add(entry);
    return () => void createBlocks.delete(entry);
  }, [available, follow, input.target.createBlockReason, key, threadKey]);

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
