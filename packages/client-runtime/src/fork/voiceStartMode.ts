import type { VoiceInputState } from "../voice-input/controller.ts";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

/**
 * What a composer shows, and which mode its next press uses, when a kept recording and the
 * composer's current mode can differ. A kept dictation is dictated again even where recordings are
 * now attached. A kept raw recording offers Retry only while the composer still takes audio.
 */
export function resolveVoiceStartMode(
  session: {
    readonly state: VoiceInputState;
    readonly ownerKey: string | null;
    readonly rawAudio: boolean;
  },
  composer: { readonly ownerKey: string | null; readonly acceptsRawAudio: boolean },
): { readonly state: VoiceInputState; readonly rawAudio: boolean } {
  const { acceptsRawAudio } = composer;
  const state = session.ownerKey === composer.ownerKey ? session.state : IDLE_STATE;
  if (!state.retainsRecording || session.rawAudio === acceptsRawAudio) {
    return { state, rawAudio: acceptsRawAudio };
  }
  return {
    state: session.rawAudio ? { ...state, retainsRecording: false } : state,
    rawAudio: false,
  };
}
