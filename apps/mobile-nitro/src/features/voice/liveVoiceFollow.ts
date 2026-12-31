import { useAtomValue } from "@effect/atom-react";
import { isLiveVoiceActiveIn } from "@t3tools/client-runtime/fork/live-voice-session";
import { useEffect, useSyncExternalStore } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
import { liveVoiceConnectionAtom } from "../../state/voice.ts";
import type { ComposerVoiceTarget } from "./liveVoiceDelivery.ts";
import { liveVoiceSession, useLiveVoiceSession } from "./liveVoiceSession.ts";

const focusedTargets = new Map<string, number>();
const focusedListeners = new Set<() => void>();

function subscribeFocused(listener: () => void): () => void {
  focusedListeners.add(listener);
  return () => focusedListeners.delete(listener);
}

/** Whether a focused composer for `ownerKey` is on screen. */
export function useLiveVoiceTargetFocused(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribeFocused,
    () => ownerKey !== null && (focusedTargets.get(ownerKey) ?? 0) > 0,
  );
}

/**
 * Moves live voice to this thread when the user turns to it, where `available` says the thread
 * can take speech. Returns whether a conversation runs here.
 */
export function useLiveVoiceFollow(
  target: ComposerVoiceTarget,
  available: boolean,
  fastAvailable = available,
): boolean {
  const { environmentId, threadId, ownerKey, label, startThread, persistUnsentTarget } = target;
  const connected = useAtomValue(liveVoiceConnectionAtom(environmentId)) !== null;
  const isFocused = useIsFocused();
  const snapshot = useLiveVoiceSession();
  useEffect(() => {
    if (!isFocused) return;
    focusedTargets.set(ownerKey, (focusedTargets.get(ownerKey) ?? 0) + 1);
    for (const listener of focusedListeners) listener();
    return () => {
      const next = (focusedTargets.get(ownerKey) ?? 1) - 1;
      if (next <= 0) focusedTargets.delete(ownerKey);
      else focusedTargets.set(ownerKey, next);
      for (const listener of focusedListeners) listener();
    };
  }, [isFocused, ownerKey]);
  const follows = isFocused && available && (!snapshot.fastAgent || fastAvailable) && connected;
  useEffect(() => {
    if (follows) {
      liveVoiceSession.retarget({
        environmentId,
        threadId,
        ownerKey,
        label,
        startThread,
        persistUnsentTarget,
      });
    }
  }, [follows, environmentId, threadId, ownerKey, label, startThread, persistUnsentTarget]);
  const isNewChat = startThread !== undefined;
  useEffect(() => {
    if (isNewChat) return liveVoiceSession.openNewChat({ environmentId, threadId });
  }, [isNewChat, environmentId, threadId]);
  return isLiveVoiceActiveIn(snapshot, environmentId, threadId);
}
