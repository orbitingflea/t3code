import { useAtomValue } from "@effect/atom-react";
import {
  isLiveVoiceActiveIn,
  type LiveVoiceTarget,
} from "@t3tools/client-runtime/fork/live-voice-session";
import { useEffect } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
import { liveVoiceConnectionAtom } from "../../state/voice.ts";
import { liveVoiceSession, useLiveVoiceSession } from "./liveVoiceSession.ts";

/**
 * Moves live voice to this thread when the user turns to it, where `available` says the thread
 * can take speech. Returns whether a conversation runs here.
 */
export function useLiveVoiceFollow(target: LiveVoiceTarget, available: boolean): boolean {
  const { environmentId, threadId, ownerKey, label } = target;
  const connected = useAtomValue(liveVoiceConnectionAtom(environmentId)) !== null;
  const follows = useIsFocused() && available && connected;
  useEffect(() => {
    if (follows) liveVoiceSession.retarget({ environmentId, threadId, ownerKey, label });
  }, [follows, environmentId, threadId, ownerKey, label]);
  return isLiveVoiceActiveIn(useLiveVoiceSession(), environmentId, threadId);
}
